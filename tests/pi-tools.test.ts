import { execFileSync } from 'node:child_process';
import { workerEnv } from '../electron/plugins/agent-pi/runtime';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { PiUsage } from '../electron/plugins/agent-pi/usage';
import { referenceDraft } from '../electron/plugins/agent-pi/reference';
import { deskPreamble, hasDeskPreamble } from '../electron/plugins/agent-pi/prompt';
import { initialTools, projectToolLoads, routerDefinition, sessionTools, toolGroups } from '../electron/plugins/agent-pi/router.mjs';
import { jobTools, contextTool, projectRepeatedResults, resourceTools } from '../electron/plugins/agent-pi/runtimeTools.mjs';
import { toolPolicy } from '../electron/plugins/agent-pi/worker.mjs';

function workspace(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pi-tools-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  return { root, cwd };
}

test('Pi reference drafts are bounded, explicit UTF-8 snapshots without local paths', async t => {
  const { cwd } = workspace(t);
  const selected = path.join(cwd, '입고.md');
  const data = '첫 행\n```txt\n값\n```\n';
  fs.writeFileSync(selected, data);
  const draft = await referenceDraft(selected);
  assert.equal(draft, '[참고자료] 입고.md\n````\n' + data + '````');
  fs.writeFileSync(selected, 'changed');
  assert.ok(draft.includes(data));
  const linked = path.join(cwd, 'linked.txt');
  fs.symlinkSync(selected, linked);
  await assert.rejects(referenceDraft(linked));
  const hard = path.join(cwd, 'another.txt');
  fs.linkSync(selected, hard);
  await assert.rejects(referenceDraft(hard));
  fs.mkdirSync(path.join(cwd, '.codex-workers'));
  for (const [name, value] of [
    ['too-big.csv', 'x'.repeat(32769)], ['blank.txt', ' \n'], ['invalid.txt', Buffer.from([0xff, 0x00])],
    ['binary.md', 'text\0'], ['.hidden.txt', 'text'], ['.codex-workers/data.md', 'text'], ['other.json', '{}'],
  ] as const) {
    const file = path.join(cwd, name);
    fs.writeFileSync(file, value);
    await assert.rejects(referenceDraft(file));
  }
  const tsv = path.join(cwd, '가.TSV');
  fs.writeFileSync(tsv, 'x'.repeat(32768));
  assert.ok((await referenceDraft(tsv)).includes('x'.repeat(32768)));
});

test('Pi restores the prompt version from the branch, ignoring user content and unrelated metadata', () => {
  const start = { role: 'system', sections: { preamble: deskPreamble } };
  const legacy = { role: 'system', sections: { preamble: 'old Pi preamble' } };
  const delta = { role: 'system', sections: { additional_workspaces: '[]' } };
  assert.equal(hasDeskPreamble([]), false);
  assert.equal(hasDeskPreamble([{ type: 'message', message: legacy }]), false);
  assert.equal(hasDeskPreamble([{ type: 'message', message: { ...start, role: 'user' } }]), false);
  assert.equal(hasDeskPreamble([{ type: 'custom', message: start }]), false);
  assert.equal(hasDeskPreamble([{ type: 'message', message: start }, { type: 'message', message: delta }]), true);
  assert.equal(hasDeskPreamble([{ type: 'compaction', systemMessage: start }]), true);
  assert.equal(hasDeskPreamble([{ type: 'message', message: start }, { type: 'compaction', systemMessage: legacy }]), false);
});

test('Pi rebuilds a branch loadout from its deltas within the current mode and model', () => {
  const tools = (...names: string[]) => names.map(name => ({ name }));
  const auto = toolGroups('auto', true, true, [], true);
  const fresh = ['load_tools', 'read', 'ls', 'find', 'bash', 'grep'];
  const readOnly = ['load_tools', 'read', 'ls', 'find', 'grep'];
  const branch = [
    { role: 'system', toolsAdded: tools('video_view', 'clock_now', 'grep', 'edit', 'write', 'unknown') },
    { role: 'user', toolsAdded: tools('manage_context') },
    { role: 'system', toolsRemoved: tools('edit', 'write'), toolsAdded: tools('edit', 'audio_read') },
  ];
  assert.deepEqual(initialTools(auto), fresh);
  assert.deepEqual(initialTools(auto, true), fresh.slice(0, 5));
  assert.deepEqual(initialTools(toolGroups('plan', false, false), true), readOnly);
  assert.equal(routerDefinition(auto).description.includes('files adds text search'), false);
  assert.equal(routerDefinition(auto, true).description.includes('files adds text search'), true);
  for (const names of [['clock_now', 'clock_sleep'], ['delegate_review']]) {
    const current = toolGroups('auto', true, true, names.map(name => ({ name })), true);
    assert.deepEqual(routerDefinition(current), routerDefinition(auto));
    assert.deepEqual(initialTools(current), [...fresh, ...names]);
  }
  assert.deepEqual([...sessionTools(auto, branch)], [...fresh, 'video_view', 'edit', 'audio_read']);
  assert.deepEqual([...sessionTools(auto, branch, true)],
    ['load_tools', 'read', 'ls', 'find', 'bash', 'video_view', 'grep', 'edit', 'audio_read']);
  assert.deepEqual([...sessionTools(auto, [])], fresh);
  assert.deepEqual([...sessionTools(toolGroups('plan', false, false), branch)], readOnly);
  assert.deepEqual([...sessionTools(toolGroups('strict', true, false), branch)], readOnly);
  assert.deepEqual([...sessionTools(toolGroups('auto', false, false, tools('clock_now', 'clock_sleep')), [])],
    [...fresh, 'clock_now', 'clock_sleep']);
  assert.deepEqual([...sessionTools(toolGroups('auto', false, false, tools('delegate_review')), branch)],
    [...fresh, 'delegate_review', 'edit']);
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

test('Pi anchors the page reader only for results that activated it', () => {
  const update = { role: 'system', toolsAdded: [{ name: 'manage_context' }] };
  for (const [name, deskResult] of [['bash', 'match'], ['read', 'page']]) {
    const action = { type: 'toolCall', name, id: 'single' };
    const call = { role: 'assistant', content: [action] };
    const result = { role: 'toolResult', toolName: name, toolCallId: action.id,
      details: { deskResult, deskContextAdded: true } };
    const requests = [call, result, update];
    const saved = structuredClone(requests);
    assert.deepEqual(projectToolLoads(requests), [update, call, result]);
    assert.deepEqual(requests, saved);
    for (const batch of [
      [call, { ...result, details: { deskResult } }, update],
      [call, { ...result, isError: true }, update],
      [call, { ...result, details: { deskResult: 'changes', deskContextAdded: true } }, update],
      [call, result, { ...update, toolsAdded: [{ name: 'bash' }] }],
      [call, result, { ...update, toolsAdded: [...update.toolsAdded, { name: 'edit' }] }],
      [{ ...call, content: [action, { ...action, id: 'parallel' }] }, result, update],
    ]) assert.equal(projectToolLoads(batch), batch);
  }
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

test('Pi only references an identical, recently visible full result and preserves past requests', () => {
  const text = '0123456789'.repeat(60);
  const changed = text.slice(0, -1) + 'x';
  const user = { role: 'user', content: 'check again' };
  const pair = (id: string, output = text, name = 'bash', arg = 'cat x', extra = {}) => [
    { role: 'assistant', content: [{ type: 'toolCall', id, name, arguments: { command: arg } }] },
    { role: 'toolResult', toolName: name, toolCallId: id, content: [{ type: 'text', text: output }], ...extra },
  ];
  const history = [...pair('a'), user, ...pair('b'), ...pair('c', changed), ...pair('d', changed), ...pair('e')];
  const saved = structuredClone(history);
  const result = projectRepeatedResults(history);
  assert.deepEqual(history, saved);
  for (const index of [4, 8]) assert.match(result[index].content[0].text, /Identical/);
  for (const index of [1, 5, 6, 10]) assert.equal(result[index], history[index]);
  for (let i = 1; i <= history.length; i++) {
    assert.deepEqual(projectRepeatedResults(history.slice(0, i)), result.slice(0, i));
  }
  assert.equal(projectRepeatedResults(result), result);
  const table = Array.from({ length: 70 }, (_, i) => 'row ' + i + ',one').join('\n');
  const edited = table.replace('row 11,one', 'row 11,사과');
  const again = edited.replace('row 20,one', 'row 20,two');
  const updates = [...pair('1', table), ...pair('2', edited), ...pair('3', edited), ...pair('4', again)];
  const sparse = projectRepeatedResults(updates);
  assert.match(sparse[3].content[0].text, /Only line 12 changed from "row 11,one" to "row 11,사과"/);
  assert.match(sparse[5].content[0].text, /Identical/);
  assert.equal(sparse[7], updates[7]);
  for (const value of [again, table + '\n', table.replace('row 11,one', ''), table.replace('row 11,one', text)]) {
    const keep = [...pair('1', table), ...pair('2', value)];
    assert.equal(projectRepeatedResults(keep), keep);
  }
  for (const name of ['grep', 'read', 'find', 'ls']) {
    const same = [...pair('a', text, name), ...pair('b', text, name)];
    assert.match(projectRepeatedResults(same)[3].content[0].text, /Identical/);
  }
  for (const extra of [{ isError: true }, { details: { truncation: {} } }, { details: { fullOutputPath: '/tmp/x' } },
    { content: [{ type: 'text', text }, { type: 'image', data: '' }] }, { toolCallId: 'unrelated' }]) {
    const keep = [...pair('a'), ...pair('b', text, 'bash', 'cat x', extra)];
    assert.equal(projectRepeatedResults(keep), keep);
  }
  for (const keep of [
    [...pair('a'), ...pair('b', text, 'bash', 'cat y')],
    [...pair('a', 'short'), ...pair('b', 'short')],
    [...pair('a', text, 'write'), ...pair('b', text, 'write')],
    [...pair('a'), { role: 'system' }, ...pair('b')],
    [...pair('a'), { role: 'compactionSummary' }, ...pair('b')],
    [...pair('a'), ...Array(33).fill(user), ...pair('b')],
    [...pair('a'), ...pair('b', 'error', 'bash', 'cat x', { isError: true }), ...pair('c')],
    pair('b'),
  ]) assert.equal(projectRepeatedResults(keep), keep);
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

test('Pi cache reports include the first call and never round a miss up to 99%', () => {
  const meter = new PiUsage('tab');
  const add = (input: number, cacheRead: number, cacheWrite = 0) => meter.record({ type: 'message', message: {
    role: 'assistant', timestamp: 1, usage: { input, cacheRead, cacheWrite, output: 1 },
  } })!;
  const first = add(500, 500);
  assert.equal(first.piStats?.afterFirstCacheHitPct, undefined);
  const second = add(10_000, 989_999, 1);
  assert.equal(second.piStats?.firstInput, 1000);
  assert.equal(second.piStats?.afterFirstCacheHitPct, 98.999);
  assert.equal(second.lastCacheHitPct, 98.999);
  assert.equal(second.overallCacheHitPct, 98.95);
  const third = add(0, 100);
  assert.equal(third.piStats?.afterFirstCacheHitPct, 99);
  assert.ok(third.overallCacheHitPct < 99);
  for (let i = 0; i < 30; i++) add(1, 99);
  assert.equal(meter.metrics?.piStats?.firstInput, 1000);
  assert.equal(meter.metrics?.piStats?.afterFirstCacheHitPct, 99);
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
    firstInput: 400, afterFirstCacheHitPct: 75,
    compactions: 0, folded: 1, video: { files: 1, input: 1234, cacheRead: 300, output: 5 },
    tools: [{ name: 'video_view', count: 1, errors: 1, elapsedMs: 42, timed: 1 }] });
  meter.record(custom('fold', { action: 'restore', ids: ['fedcba9876543210'] }));
  assert.equal(meter.metrics?.piStats?.folded, 0);
  assert.equal(m.piStats?.folded, 1);
});

test('Pi worker canonicalizes temporary paths and respects explicit module caches', t => {
  const { root, cwd } = workspace(t);
  const alias = path.join(root, 'alias');
  fs.symlinkSync(cwd, alias);
  const saved = { ...process.env };
  t.after(() => {
    for (const key of ['TMPDIR', 'CLANG_MODULE_CACHE_PATH']) {
      if (saved[key] == null) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
  process.env.TMPDIR = alias;
  delete process.env.CLANG_MODULE_CACHE_PATH;
  const env = workerEnv('/bin', cwd);
  assert.equal(env.TMPDIR, cwd);
  assert.equal(env.CLANG_MODULE_CACHE_PATH, path.join(cwd, 'agy-pi-clang-cache'));
  process.env.CLANG_MODULE_CACHE_PATH = cwd;
  assert.equal(workerEnv('/bin', cwd).CLANG_MODULE_CACHE_PATH, cwd);
});

test('Pi deferred jobs wait for any/all exits, preserve failed logs and terminate on disposal', { timeout: 15000 }, async t => {
  const { cwd } = workspace(t);
  const groups = toolGroups('auto', false, false);
  assert.deepEqual(groups.jobs, ['run_job', 'wait_jobs']);
  assert.ok(!('jobs' in toolGroups('plan', false, false)));
  for (const command of ['ls', 'npm test', 'apply_patch <<EOF\nEOF', 'rm -rf /']) {
    for (const mode of ['plan', 'auto', 'turbo']) {
      assert.equal(toolPolicy([cwd], mode, 'run_job', { command, label: 'ls' }),
        toolPolicy([cwd], mode, 'bash', { command }));
    }
  }
  const jobs = jobTools(cwd);
  const [run, wait] = jobs.tools;
  const dirs: string[] = [];
  t.after(async () => {
    await jobs.dispose();
    for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
  });
  const start = async (command: string) => {
    const job = JSON.parse((await run.execute('run', { command })).content[0].text);
    assert.equal(job.status, 'running');
    dirs.push(path.dirname(job.logPath));
    return job;
  };
  const join = async (ids: string[], mode: string) =>
    JSON.parse((await wait.execute('wait', { ids, mode })).content[0].text);
  execFileSync('/usr/bin/mkfifo', ['gate'], { cwd });
  const blocked = await start('cat gate');
  const log = 'before\n'.repeat(300) + 'error: undefined symbol\n' + 'after\n'.repeat(12000) + 'final failure\n';
  fs.writeFileSync(path.join(cwd, 'log'), log);
  const failed = await start('cat log >&2; exit 7');
  const ids = [blocked.jobId, failed.jobId];
  const first = await join(ids, 'any');
  assert.equal(first.length, 1);
  assert.equal(first[0].exitCode, 7);
  assert.ok(first[0].summary.length < 3400);
  assert.match(first[0].summary, /error: undefined symbol[\s\S]*final failure/);
  assert.equal(fs.readFileSync(failed.logPath, 'utf8'), log);
  const timeout = await wait.execute('wait', { ids: [blocked.jobId], timeoutSec: 0.01 });
  assert.equal(JSON.parse(timeout.content[0].text)[0].status, 'running');
  const all = join(ids, 'all');
  await fs.promises.writeFile(path.join(cwd, 'gate'), 'done');
  const results = await all;
  assert.equal(results.length, 2);
  assert.equal(results[0].summary, 'done');
  assert.equal(results[0].exitCode, 0);
  const pending = await start('cat gate');
  await jobs.dispose();
  assert.throws(() => process.kill(pending.pid, 0), { code: 'ESRCH' });
});

test('dispose kills a TERM-ignoring descendant even after its shell exits', { timeout: 10000 }, async t => {
  const { cwd } = workspace(t);
  const jobs = jobTools(cwd);
  const [run, wait] = jobs.tools;
  const pidFile = path.join(cwd, 'ready');
  let pid = 0;
  try {
    const command = `/bin/bash -c 'trap "" TERM; echo $$ > ready; exec sleep 60' >/dev/null 2>&1 & exit 0`;
    const job = JSON.parse((await run.execute('run', { command })).content[0].text);
    await wait.execute('wait', { ids: [job.jobId] });
    for (let i = 0; i < 200 && !pid; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
      if (fs.existsSync(pidFile)) pid = Number(fs.readFileSync(pidFile, 'utf8'));
    }
    assert.ok(pid > 1);
    process.kill(pid, 0);
  } finally { await jobs.dispose(); }
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('run_job caps disk usage and dispose removes the completed log directory', async t => {
  const jobs = jobTools(workspace(t).cwd);
  const [run, wait] = jobs.tools;
  const job = JSON.parse((await run.execute('run', { command: 'head -c 9437184 /dev/zero' })).content[0].text);
  try {
    const [result] = JSON.parse((await wait.execute('wait', { ids: [job.jobId] })).content[0].text);
    assert.equal(result.status, 'succeeded');
    assert.equal(result.logTruncated, true);
    assert.ok(fs.statSync(job.logPath).size <= 8 * 1024 * 1024);
    assert.match(result.summary, /Log truncated/);
  } finally { await jobs.dispose(); }
  assert.equal(fs.existsSync(path.dirname(job.logPath)), false);
});

test('run_job uses non-login bash with the supplied worker environment', async t => {
  const jobs = jobTools(workspace(t).cwd, { DESK_JOB_TEST: 'filtered value' });
  const [run, wait] = jobs.tools;
  try {
    const command = '[[ "$BASH" == /bin/bash && "$-" != *l* ]] && ! shopt -q login_shell && printf %s "$DESK_JOB_TEST"';
    const job = JSON.parse((await run.execute('run', { command })).content[0].text);
    const [result] = JSON.parse((await wait.execute('wait', { ids: [job.jobId] })).content[0].text);
    assert.equal(result.exitCode, 0);
    assert.equal(result.summary, 'filtered value');
  } finally { await jobs.dispose(); }
});
