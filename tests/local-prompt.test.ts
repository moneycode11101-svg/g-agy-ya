import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { messagesFromSteps } from '../electron/plugins/agent-agy/transcript';
import { loadClaudeTranscript } from '../electron/plugins/agent-claude/transcript';
import { threadPrompt } from '../electron/plugins/agent-codex/localPrompt';
import { assetText } from '../electron/plugins/agent-core/assetText';
import type { RuntimeAssetsProjection } from '../src/kernel/shared/types';

async function fixture(t: TestContext) {
  const home = await mkdtemp(path.join(os.tmpdir(), 'prompt-test-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  return home;
}

test('agy retains last request settings and preceding system messages separately from chat', () => {
  const metadata = '<ADDITIONAL_METADATA>cwd</ADDITIONAL_METADATA><USER_SETTINGS_CHANGE>turbo</USER_SETTINGS_CHANGE>';
  const directive = '<SYSTEM_MESSAGE>directive</SYSTEM_MESSAGE>';
  const messages = messagesFromSteps([
    { type: 'USER_INPUT', content: 'old' },
    { type: 'SYSTEM_MESSAGE', content: 'old rule' },
    { type: 'PLANNER_RESPONSE', content: 'old reply' },
    { type: 'USER_INPUT', content: '<USER_REQUEST>new</USER_REQUEST>' + directive + metadata },
    { type: 'PLANNER_RESPONSE', content: 'first' },
    { type: 'SYSTEM_MESSAGE', content: 'new rule' },
    { type: 'PLANNER_RESPONSE', content: 'second' },
    { type: 'SYSTEM_MESSAGE', content: 'afterwards' },
  ]);
  assert.equal(messages.at(-2)?.text, 'new');
  assert.equal(messages.at(-1)?.turnContext?.directive, directive);
  assert.equal(messages.at(-1)?.turnContext?.recordedMessages, 'new rule');
  assert.equal(messages.at(-1)?.turnContext?.requestMetadata, metadata.replace('><USER_', '>\n\n<USER_'));
});

test('Claude matches the last answer to its actual request shape and ignores other sessions', async t => {
  const home = await fixture(t);
  const dir = path.join(home, 'projects', 'workspace');
  await mkdir(dir, { recursive: true });
  const rows = [
    { type: 'user', message: { content: 'question' } },
    { type: 'api-request-shape', shapeHash: 'match', shape: { system: [{ type: 'text', text: 'actual' }], tools: [{ name: 'read' }] } },
    { type: 'api-request-shape', sessionId: 'foreign', shapeHash: 'match', shape: { system: 'other' } },
    { type: 'api-request-shape', shapeHash: 'unused', shape: { system: 'unused' } },
    { type: 'api-request', shapeHash: 'match' },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'reply' }] } },
    { type: 'api-request', shapeHash: 'unused' },
  ];
  await writeFile(path.join(dir, 'demo.jsonl'), rows.map(row => JSON.stringify({ sessionId: 'demo', ...row })).join('\n'));
  const context = loadClaudeTranscript('demo', undefined, home).messages.at(-1)?.turnContext;
  assert.equal(context?.systemPrompt, 'actual');
  assert.deepEqual(context.activeTools, ['read']);
});

test('Codex base text is bound to both home and thread', async t => {
  const root = await fixture(t);
  const dir = path.join(root, 'sessions');
  await mkdir(dir);
  const file = path.join(dir, 'example.jsonl');
  await writeFile(file, JSON.stringify({ type: 'session_meta', payload: { id: 'match', base_instructions: { text: 'local' } } }) + '\n{}');
  assert.equal(await threadPrompt(root, 'match', file), 'local');
  assert.equal(await threadPrompt(root, 'wrong', file), undefined);
  assert.equal(await threadPrompt(dir, 'match', file), undefined);
});

test('engine references resolve shared markdown links and exclude unrelated assets', async t => {
  const cwd = await fixture(t);
  const file = path.join(cwd, 'GEMINI.md');
  await writeFile(path.join(cwd, 'CLAUDE.md'), 'shared');
  await symlink('CLAUDE.md', file);
  const scan = { assets: [{ id: 'rule', kind: 'rule', sourcePath: file }, { id: 'mcp', kind: 'mcp', sourcePath: file }] } as RuntimeAssetsProjection;
  assert.equal(await assetText(scan, { id: 'rule', cwd, file }), 'shared');
  await assert.rejects(assetText(scan, { id: 'mcp', cwd, file }));
  await assert.rejects(assetText(scan, { id: 'rule', cwd, file: path.join(cwd, 'other.md') }));
});
