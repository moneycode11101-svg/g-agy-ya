import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { test, type TestContext } from 'node:test';
import { inspectorTarget } from '../src/plugins/runtime-context-inspector/target';
import { CodexProfiles } from '../electron/plugins/agent-codex/profiles';
import type { AgentEvent } from '../src/shared/types';
import type { AgentSendPromptRequest } from '../src/shared/agentProtocol';

test('asset inspection follows the conversation profile and never substitutes a new chat default', () => {
  const tab = { adapterId: 'agent-codex', cwd: '/project', profileId: 'new' };
  assert.deepEqual(inspectorTarget(tab), tab);
  assert.deepEqual(inspectorTarget({ ...tab, externalSessionId: 'cx1:old:thread' }), { ...tab, profileId: 'old' });
  assert.equal(inspectorTarget({ ...tab, agyConversationId: 'legacy' })?.profileId, undefined);
  assert.equal(inspectorTarget({ ...tab, profileId: undefined }), null);
  assert.equal(inspectorTarget({ ...tab, adapterId: 'agent-pi' }), null);
});

const cli = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const home = process.env.CODEX_HOME;
const name = path.basename(home);
if (process.argv[2] === 'login') {
  fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({tokens:{account_id: name}}));
  process.exit(0);
}
const emit = obj => console.log(JSON.stringify(obj));
const turn = { id: 'same-turn' };
const thread = { id: 'same-thread', name, turns: [{ items: [{ type: 'userMessage', content: [{ text: name }] }] }] };
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (!method || id === undefined) return;
  fs.appendFileSync(path.join(home, 'calls'), JSON.stringify({ method, params, pid: process.pid }) + '\\n');
  let result = {};
  if (method === 'thread/list') result = { data: [thread] };
  if (['thread/start', 'thread/read', 'thread/resume'].includes(method)) result = { thread };
  if (method === 'turn/start') result = { turn };
  if (method === 'turn/steer') result = { turnId: turn.id };
  if (method === 'model/list') result = { data: [{ id: name }] };
  emit({ id, result });
  if (method === 'turn/start') emit({ method: 'turn/started', params: { threadId: thread.id, turn } });
});
`;

function fixture(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-profile-test-')));
  const workersDir = path.join(root, 'workers');
  const cliPath = path.join(root, 'test.cjs');
  fs.writeFileSync(cliPath, cli, { mode: 0o700 });
  const homes = ['original', 'one', 'two', 'three'].map((name, index) => {
    const home = path.join(index ? workersDir : root, name);
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, 'auth.json'), JSON.stringify({ tokens: { account_id: name } }));
    return home;
  });
  const events: AgentEvent[] = [];
  const config = { cliPath, codexHome: homes[0], defaultModel: '', defaultEffort: '', localPermission: 'strict' as const };
  const make = () => new CodexProfiles({ workersDir, getConfig: () => config, emit: e => events.push(e) });
  const pool = make();
  t.after(() => {
    pool.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const requests = homes.slice(1).map((home, n): AgentSendPromptRequest => ({
    tabSessionId: 'tab-' + n, codexProfileId: pool.profiles().find(p => p.homePath === home)!.id,
    agyConversationId: null, prompt: 'ask-' + n, cwd: home, model: 'test', effort: 'low', mode: 'strict',
  }));
  const calls = (home: string) => fs.readFileSync(path.join(home, 'calls'), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line));
  return { pool, make, requests, homes, config, events, calls, workersDir };
}

test('background history refreshes only the changed profile and manual refresh reads all', async t => {
  const { pool, homes, calls, requests } = fixture(t);
  const reads = () => homes.map(home => calls(home).filter(row => row.method === 'thread/list').length);
  await pool.listSessions(20);
  await pool.listSessions(12, true);
  assert.deepEqual(reads(), [1, 1, 1, 1]);
  assert.equal((await pool.sendPrompt(requests[1])).ok, true);
  const sessions = await pool.listSessions(20, true);
  assert.deepEqual(reads(), [1, 1, 2, 1]);
  assert.equal(new Set(sessions.map(s => s.conversationId)).size, 4);
  await pool.listSessions(20);
  assert.deepEqual(reads(), [2, 2, 3, 2]);
});

test('three concurrent profiles own their processes, cwd, events, steering, cancellation and restored history', async t => {
  const { pool, make, requests, homes, config, events, calls } = fixture(t);
  const results = await Promise.all(requests.map(req => pool.sendPrompt(req)));
  for (const result of results) assert.ok(result.ok, result.error);
  const started = events.filter(e => e.type === 'session_init');
  assert.equal(new Set(started.map(e => e.agyConversationId)).size, 3);
  const pids = new Set();
  for (const req of requests) {
    const all = calls(req.cwd);
    const start = all.find(c => c.method === 'thread/start');
    assert.equal(start.params.cwd, req.cwd);
    pids.add(start.pid);
    assert.equal(all.filter(c => c.method === 'turn/start').length, 1);
    assert.equal(all.find(c => c.method === 'turn/start').params.input[0].text, req.prompt);
    const session = started.find(e => e.tabSessionId === req.tabSessionId)!;
    req.externalSessionId = session.agyConversationId;
    assert.equal((await pool.loadSession(req.externalSessionId)).messages[0].text, path.basename(req.cwd));
    assert.equal(pool.forTab(req.tabSessionId)?.getActiveTurnId(req.tabSessionId), 'same-turn');
  }
  assert.equal(pids.size, 3);
  assert.ok(!fs.existsSync(path.join(homes[0], 'calls')));
  config.codexHome = homes[3];
  pool.onConfigChanged();
  const wrong = await pool.sendPrompt({ ...requests[0], codexProfileId: requests[1].codexProfileId });
  assert.equal(wrong.ok, false);
  const steer = await pool.sendPrompt({ ...requests[1], deliveryMode: 'steer', expectedTurnId: 'same-turn' });
  assert.equal(steer.steered, true);
  await pool.forTab('tab-0')!.cancelTurn('tab-0');
  assert.equal(calls(homes[1]).filter(c => c.method === 'turn/interrupt').length, 1);
  for (const home of homes.slice(2)) assert.equal(calls(home).some(c => c.method === 'turn/interrupt'), false);
  assert.equal(calls(homes[2]).filter(c => c.method === 'turn/steer').length, 1);
  await pool.closeSession('tab-0');
  assert.equal(pool.forTab('tab-2')?.getActiveTurnId('tab-2'), 'same-turn');
  pool.dispose();
  const restored = make();
  t.after(() => restored.dispose());
  const sessions = await restored.listSessions(20);
  assert.equal(sessions.length, 3);
  for (const req of requests) {
    assert.ok(sessions.some(s => s.conversationId === req.externalSessionId));
    const result = await restored.sendPrompt({ ...req, codexProfileId: undefined });
    assert.ok(result.ok, result.error);
    assert.equal(calls(req.cwd).find(c => c.method === 'thread/resume').params.threadId, 'same-thread');
  }
});

test('missing, redirected or replaced logins, invalid directories and unknown ids cannot fall back', async t => {
  const { pool, requests, homes } = fixture(t);
  const [req] = requests;
  for (const patch of [
    { codexProfileId: '../two' }, { cwd: '../two' }, { cwd: path.join(req.cwd, 'gone') },
    { externalSessionId: 'cx1:broken' }, { externalSessionId: 'legacy-default' },
  ]) assert.equal((await pool.sendPrompt({ ...req, ...patch })).ok, false);
  fs.writeFileSync(path.join(req.cwd, 'auth.json'), JSON.stringify({ tokens: { account_id: 'other' } }));
  assert.equal((await pool.sendPrompt(req)).ok, false);
  fs.unlinkSync(path.join(req.cwd, 'auth.json'));
  assert.equal((await pool.sendPrompt(req)).ok, false);
  for (const home of homes) assert.equal(fs.existsSync(path.join(home, 'calls')), false);
});

test('login is restricted to fresh profiles and leaves existing homes and running turns intact', async t => {
  const { pool, requests, homes, workersDir } = fixture(t);
  const originals = homes.map(home => fs.readFileSync(path.join(home, 'auth.json'), 'utf8'));
  assert.equal((await pool.sendPrompt(requests[0])).ok, true);
  for (const name of ['../outside', '/tmp/path', 'one', '', '.']) assert.equal((await pool.startLogin(undefined, name)).ok, false);
  assert.equal((await pool.startLogin('tab-0')).ok, false);
  const login = pool.startLogin(undefined, 'test-new');
  assert.equal((await pool.startLogin(undefined, 'race')).ok, false);
  assert.equal((await login).ok, true);
  assert.ok(pool.profiles().some(p => p.homePath === path.join(workersDir, 'test-new')));
  assert.deepEqual(homes.map(home => fs.readFileSync(path.join(home, 'auth.json'), 'utf8')), originals);
  assert.equal(pool.forTab('tab-0')?.getActiveTurnId('tab-0'), 'same-turn');
});

test('managed defaults remain selectable while login and session lookup never cross to other profiles', async t => {
  const { pool, requests, config, homes } = fixture(t);
  assert.equal((await pool.startLogin()).ok, false);
  const { codexProfileId, ...req } = requests[0];
  assert.equal((await pool.sendPrompt({ ...req, externalSessionId: 'pi1:' + codexProfileId + ':thread' })).ok, false);
  assert.equal((await pool.sendPrompt({ ...req, profileId: codexProfileId, codexProfileId: requests[1].codexProfileId })).ok, false);
  config.codexHome = homes[1];
  const same = pool.profiles().filter(p => p.homePath === homes[1]);
  assert.equal(same.length, 1);
  assert.equal(same[0].managed, true);
  assert.equal(same[0].label, 'one');
  assert.equal((await pool.sendPrompt({ ...req, profileId: codexProfileId })).ok, true);
  assert.equal((await pool.sendPrompt({ ...req, profileId: requests[1].codexProfileId })).ok, false);
});

test('a cancelled Codex login can retry the same new name, without touching configured authentication', async t => {
  const { pool, config, workersDir, homes } = fixture(t);
  fs.writeFileSync(config.cliPath, cli.replace("if (process.argv[2] === 'login') {", `if (process.argv[2] === 'login') {
    const attempt = path.join(home, 'attempt');
    if (!fs.existsSync(attempt)) {
      fs.writeFileSync(attempt, '');
      setInterval(() => {}, 500);
      return;
    }`));
  const originals = homes.map(home => fs.statSync(path.join(home, 'auth.json')).mtimeMs);
  const first = pool.startLogin(undefined, 'retry');
  const marker = path.join(workersDir, 'retry', 'attempt');
  for (let i = 0; i < 200 && !fs.existsSync(marker); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(fs.existsSync(marker));
  assert.ok(pool.cancelLogin());
  assert.equal((await first).ok, false);
  assert.equal(pool.profiles().some(p => p.label === 'retry'), false);
  assert.ok((await pool.startLogin(undefined, 'retry')).ok);
  assert.equal(pool.profiles().filter(p => p.label === 'retry').length, 1);
  assert.deepEqual(homes.map(home => fs.statSync(path.join(home, 'auth.json')).mtimeMs), originals);
});
