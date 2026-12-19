import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { PiUsage } from '../electron/plugins/agent-pi/usage';
import { initialTools, projectToolLoads, routerDefinition, sessionTools, toolGroups } from '../electron/plugins/agent-pi/router.mjs';
import { contextTool, resourceTools } from '../electron/plugins/agent-pi/runtimeTools.mjs';
import { toolPolicy } from '../electron/plugins/agent-pi/worker.mjs';

function workspace(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pi-tools-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  return { root, cwd };
}

test('Pi rebuilds a branch loadout from its deltas within the current mode and model', () => {
  const tools = (...names: string[]) => names.map(name => ({ name }));
  const auto = toolGroups('auto', true, true, [], true);
  const fresh = ['load_tools', 'read', 'ls', 'find', 'bash'];
  const readOnly = ['load_tools', 'read', 'ls', 'find', 'grep'];
  const branch = [
    { role: 'system', toolsAdded: tools('video_view', 'clock_now', 'grep', 'edit', 'write', 'unknown') },
    { role: 'user', toolsAdded: tools('manage_context') },
    { role: 'system', toolsRemoved: tools('edit', 'write'), toolsAdded: tools('edit', 'audio_read') },
  ];
  assert.deepEqual(initialTools(auto), fresh);
  assert.deepEqual([...sessionTools(auto, branch)], [...fresh, 'video_view', 'grep', 'edit', 'audio_read']);
  assert.deepEqual([...sessionTools(auto, [])], fresh);
  assert.deepEqual([...sessionTools(toolGroups('plan', false, false), branch)], readOnly);
  assert.deepEqual([...sessionTools(toolGroups('strict', true, false), branch)], readOnly);
  assert.deepEqual([...sessionTools(toolGroups('auto', false, false, tools('clock_now', 'clock_sleep')), [])],
    [...fresh, 'clock_now', 'clock_sleep']);
  assert.deepEqual([...sessionTools(toolGroups('auto', false, false, tools('delegate_review')), branch)],
    [...fresh, 'delegate_review', 'grep', 'edit']);
});

test('Pi anchors only confirmed tool additions and preserves the saved transcript and prior request prefix', () => {
  const user = { role: 'user', content: 'use files' };
  const action = { type: 'toolCall', id: 'call', name: 'load_tools' };
  const call = { role: 'assistant', content: [action] };
  const result = { role: 'toolResult', toolName: action.name, toolCallId: action.id,
    details: { enabledTools: ['read', 'grep'] } };
  const change = { role: 'system', content: [], sections: { tools: 'grep' }, toolsAdded: [{ name: 'grep' }] };
  const messages = [user, call, result, change];
  const saved = structuredClone(messages);
  const projected = projectToolLoads(messages);
  assert.deepEqual(projected, [user, change, call, result]);
  assert.equal(projectToolLoads(projected), projected);
  assert.deepEqual(projectToolLoads([...messages, user]).slice(0, messages.length), projected);
  assert.deepEqual(messages, saved);
  for (const batch of [
    [user, call, result, user, change],
    [user, call, { ...result, isError: true }, change],
    [user, call, { ...result, details: {} }, change],
    [user, call, { ...result, toolCallId: 'different' }, change],
    [user, { ...call, content: [action, { ...action, id: 'parallel' }] }, result, change],
    [user, call, result, { ...change, content: [{ type: 'text', text: 'instruction' }] }],
    [user, call, result, { ...change, sections: { cwd: 'another workspace' } }],
    [user, call, result, { ...change, toolsRemoved: [{ name: 'bash' }] }],
    [user, call, result, { ...change, toolsAdded: [{ name: 'write' }] }],
  ]) assert.equal(projectToolLoads(batch), batch);
});

test('Pi only offers available groups and cannot place files from a second root in official video tools', t => {
  const { root, cwd } = workspace(t);
  const groups = toolGroups('plan', true, true, [], true);
  assert.deepEqual(groups.media, ['video_view', 'get_metadata', 'video_read', 'audio_read']);
  assert.deepEqual(toolGroups('strict', true, false).media, ['video_read']);
  const keys = routerDefinition(groups).parameters.properties.groups.items.enum;
  assert.deepEqual(keys.sort(), ['context', 'files', 'media', 'skills']);
  assert.ok('shell' in toolGroups('auto', false, false));
  const local = path.join(cwd, 'local.mp4');
  const foreign = path.join(root, 'foreign.mp4');
  fs.writeFileSync(local, 'local');
  fs.writeFileSync(foreign, 'outside');
  fs.symlinkSync(foreign, path.join(cwd, 'link.mp4'));
  for (const name of ['get_metadata', 'video_view']) {
    const check = (input: object) => toolPolicy([cwd, root], 'turbo', name, input);
    assert.equal(check({ path: 'local.mp4' }), 'allow');
    assert.equal(check({ path: 'link.mp4' }), 'deny');
    assert.equal(check({ path: foreign }), 'deny');
    assert.equal(check({ path: local, source_ref: 'video-' + randomUUID() }), 'deny');
    assert.equal(check({ source_ref: 'https://example.test' }), 'deny');
    assert.equal(check({ source_ref: 'video-' + randomUUID() }), name === 'video_view' ? 'allow' : 'deny');
  }
});

test('Pi context folding is reversible, branch-local and cannot remove instructions or routing', async () => {
  const log: any[] = [];
  const remember = (data: unknown) => log.push({ type: 'custom', customType: 'desk.pi.fold', data });
  const memory = contextTool([], remember);
  const full = { role: 'toolResult', toolName: 'video_view', toolCallId: 'c1',
    content: [{ type: 'text', text: 'video' }, { type: 'image', data: 'test' }] };
  const messages = [{ role: 'user', content: 'keep' }, full, { ...full, toolName: 'load_tools', toolCallId: 'c2' }];
  const before = structuredClone(messages);
  assert.deepEqual(memory.project(messages), before);
  const data = JSON.parse((await memory.tool.execute('id', { action: 'list' })).content[0].text);
  assert.equal(data.length, 1);
  const id = data[0].id;
  assert.equal(data[0].media, true);
  assert.equal(data[0].chars, 5);
  await assert.rejects(memory.tool.execute('id', { action: 'fold', ids: [id, 'unlisted'] }));
  assert.equal(log.length, 0);
  await memory.tool.execute('id', { action: 'fold', ids: [id, id] });
  const replay = contextTool(log, remember);
  const projected = replay.project(messages);
  assert.deepEqual(messages, before);
  assert.equal(projected[0], messages[0]);
  assert.equal(projected[2], messages[2]);
  assert.match(projected[1].content[0].text, /Folded/);
  assert.equal(projected[1].content.length, 1);
  assert.deepEqual(contextTool([], remember).project(messages), before);
  await replay.tool.execute('id', { action: 'restore', ids: [id] });
  assert.deepEqual(contextTool(log, remember).project(messages), before);
});

test('Pi resource discovery discloses names only, and read checks permission and identity again', async t => {
  const { root, cwd } = workspace(t);
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  t.mock.method(os, 'homedir', () => home);
  const doc = path.join(cwd, 'AGENTS.md');
  fs.writeFileSync(doc, 'project only');
  const skill = path.join(cwd, '.pi', 'skills', 'demo');
  fs.mkdirSync(skill, { recursive: true });
  fs.writeFileSync(path.join(skill, 'SKILL.md'), 'skill instructions');
  fs.writeFileSync(path.join(home, 'AGENTS.md'), 'global only');
  let approve = false;
  let swap = false;
  const [list, read] = resourceTools(cwd, async () => {
    if (swap) {
      fs.unlinkSync(doc);
      fs.symlinkSync(path.join(home, 'AGENTS.md'), doc);
    }
    return approve;
  });
  const text = (await list.execute('call', {})).content[0].text;
  assert.ok(!text.includes('project only') && !text.includes(cwd) && !text.includes(home));
  const rows = JSON.parse(text).entries;
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((r: { scope: string; kind: string }) => [r.scope, r.kind]), [
    ['project', 'instruction'], ['global', 'instruction'], ['project', 'skill'],
  ]);
  const { id } = rows[0];
  await assert.rejects(read.execute('call', { id }), /approved/);
  approve = true;
  assert.equal(JSON.parse((await read.execute('call', { id })).content[0].text).content, 'project only');
  swap = true;
  await assert.rejects(read.execute('call', { id }), /changed/);
});

test('Pi live and restored totals count tool timings once, separating uploads and review contexts', () => {
  const usage = { input: 80, cacheRead: 300, cacheWrite: 20, output: 5 };
  const custom = (key: string, data: any) => ({ type: 'custom' as const, customType: 'desk.pi.' + key, data });
  const tool = { toolName: 'video_view', toolCallId: 'video-A', isError: true };
  const result = { type: 'message' as const, message: { role: 'toolResult', ...tool, timestamp: 1 } };
  const duration = custom('tool', { ...tool, elapsedMs: 42 });
  const usageRows = [
    { type: 'message' as const, message: { role: 'assistant', timestamp: 10, usage } },
    custom('video', { usage: { ...usage, input: 1234, cacheWrite: 0 } }),
    custom('review', { usage }),
    custom('fold', { action: 'fold', ids: ['fedcba9876543210', 'invalid'] }),
  ];
  const meter = new PiUsage('tab');
  for (const event of [...usageRows, duration, result, duration]) meter.record(event);
  const replay = new PiUsage('tab');
  for (const event of [...usageRows, result, duration, result]) replay.record(event);
  assert.deepEqual(meter.metrics, replay.metrics);
  const m = meter.metrics!;
  assert.equal(m.currentContext, 405);
  assert.equal(m.overallCacheHitPct, 75);
  assert.equal(m.sessionCumulative, 210);
  assert.deepEqual(m.piStats, { input: 160, cacheRead: 600, cacheWrite: 40, output: 10, toolCalls: 1, toolErrors: 1,
    compactions: 0, folded: 1, video: { files: 1, input: 1234, cacheRead: 300, output: 5 },
    tools: [{ name: 'video_view', count: 1, errors: 1, elapsedMs: 42, timed: 1 }] });
  meter.record(custom('fold', { action: 'restore', ids: ['fedcba9876543210'] }));
  assert.equal(meter.metrics?.piStats?.folded, 0);
  assert.equal(m.piStats?.folded, 1);
});
