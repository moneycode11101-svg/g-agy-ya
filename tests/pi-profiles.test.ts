import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createServer } from 'node:net';
import { callbackAvailable, credentials, prepareInput, toolPolicy, trimDuplicateMedia } from '../electron/plugins/agent-pi/worker.mjs';
import { PiAccounts, type Subscription } from '../electron/plugins/agent-pi/accounts';
import { PiBridge } from '../electron/plugins/agent-pi/bridge';
import { listPiSessions, loadPiSession, sessionsDir } from '../electron/plugins/agent-pi/history';
import { PiUsage } from '../electron/plugins/agent-pi/usage';
import { workerEnv } from '../electron/plugins/agent-pi/runtime';
import type { AgentEvent } from '../src/shared/types';
import type { AgentSendPromptRequest } from '../src/shared/agentProtocol';
import { sessionProfile } from '../src/shared/chatProfiles';

class Process extends EventEmitter {
  killed = false;
  calls: any[] = [];
  send(data: unknown) { this.calls.push(data); }
  kill() { this.killed = true; }
  output(data: unknown) { this.emit('message', data); }
}

function subscription(accountId: string): Subscription {
  return { type: 'oauth', accountId, access: randomUUID(), refresh: randomUUID(), expires: Date.now() + 1000000 };
}

function fixture(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'desk-pi-')));
  const keychain = new Map<string, string>();
  const storage = {
    isEncryptionAvailable: () => true,
    encryptString(value: string) {
      const id = randomUUID();
      keychain.set(id, value);
      return Buffer.from(id);
    },
    decryptString(blob: Buffer) { return keychain.get(blob.toString())!; },
  };
  const accounts = new PiAccounts(path.join(root, 'profiles'), storage);
  const events: AgentEvent[] = [];
  const children: Process[] = [];
  const urls: string[] = [];
  const bridge = new PiBridge(accounts, event => events.push(event), async url => { urls.push(url); }, () => {
    const child = new Process();
    children.push(child);
    return child as unknown as ChildProcess;
  });
  const request = (profileId: string, tabSessionId: string): AgentSendPromptRequest => ({
    tabSessionId, profileId, prompt: 'hello', agyConversationId: null, cwd: root,
    mode: 'strict', model: 'gpt-6.3-astra', effort: 'medium',
  });
  t.after(() => { bridge.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, accounts, storage, bridge, request, children, events, urls };
}

test('migrated Pi vaults retain their profile ID across login and reject account substitution', t => {
  const { root, storage } = fixture(t);
  t.mock.method(os, 'homedir', () => root);
  const legacy = new PiAccounts(path.join(root, '.gemini/antigravity/plugin-data/agent-pi'), storage);
  const current = new PiAccounts(path.join(root, '.jagya/userdata/plugins/agent-pi'), storage);
  const original = subscription('one');
  const id = legacy.save('studio', original);
  fs.cpSync(legacy.root, current.root, { recursive: true });
  fs.rmSync(legacy.root, { recursive: true });
  assert.deepEqual(current.read(id), original);
  assert.throws(() => current.save('other', original));
  assert.throws(() => current.save('studio', subscription('two'), id));
  const next = subscription('one');
  assert.equal(current.save('studio', next, id), id);
  assert.deepEqual(current.read(id), next);
  assert.deepEqual(current.list().map(p => p.id), [id]);
  const fresh = subscription('fresh');
  assert.notEqual(current.save('fresh', fresh), legacy.save('fresh', fresh));
});

test('workerEnv resolves relative JAGYA_HOME before the worker changes cwd', t => {
  const { root } = fixture(t);
  const old = process.env.JAGYA_HOME;
  t.after(() => {
    if (old === undefined) delete process.env.JAGYA_HOME;
    else process.env.JAGYA_HOME = old;
  });
  process.env.JAGYA_HOME = './isolated';
  assert.equal(workerEnv('', root).JAGYA_HOME, path.resolve('isolated'));
});

test('Pi denies real targets of linked private trees, including recursive parent searches', t => {
  const { root } = fixture(t);
  const home = path.join(root, 'home');
  t.mock.method(os, 'homedir', () => home);
  const old = process.env.JAGYA_HOME;
  t.after(() => {
    if (old === undefined) delete process.env.JAGYA_HOME;
    else process.env.JAGYA_HOME = old;
  });
  process.env.JAGYA_HOME = path.join(home, 'active');
  const names = ['.jagya/userdata', 'active/userdata', '.pi/agent', '.codex-work', '.gemini/antigravity/plugin-data/agent-pi'];
  for (const [i, name] of names.entries()) {
    const link = path.join(home, name);
    const target = path.join(root, String(i), 'private');
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.mkdirSync(target, { recursive: true });
    fs.symlinkSync(target, link, 'junction');
    fs.writeFileSync(path.join(target, 'data'), 'test');
    assert.equal(toolPolicy([root], 'strict', 'read', { path: path.join(target, 'data') }), 'deny', name);
    assert.equal(toolPolicy([root], 'strict', 'grep', { path: path.dirname(target) }), 'deny', name);
  }
  assert.equal(toolPolicy([home], 'strict', 'read', { path: '.PI\\AGENT\\data' }), 'deny');
});

test('Pi account metadata is passive and a locked keychain never falls back to plaintext', t => {
  const { accounts, storage } = fixture(t);
  assert.deepEqual(accounts.list(), []);
  assert.equal(accounts.keychain, null);
  const credential = subscription('one');
  const id = accounts.save('studio', credential);
  assert.equal(accounts.read(id).access, credential.access);
  const vault = path.join(accounts.root, 'studio.' + id + '.vault');
  assert.equal(fs.statSync(vault).mode & 0o777, 0o600);
  assert.ok(!fs.readFileSync(vault, 'utf8').includes(credential.refresh));
  assert.ok(!JSON.stringify(accounts.list()).includes(credential.access));
  assert.throws(() => accounts.save('another', credential));
  assert.throws(() => accounts.save('STUDIO', subscription('two')));
  assert.throws(() => accounts.save('../beta', subscription('two')));
  assert.throws(() => accounts.save('studio', subscription('other'), id));
  assert.throws(() => accounts.save('studio', { ...credential, type: 'api_key' } as never, id));
  assert.deepEqual(accounts.read(id), credential);
  const next = subscription('one');
  accounts.save('studio', next, id);
  assert.deepEqual(accounts.read(id), next);
  storage.isEncryptionAvailable = () => false;
  assert.equal(accounts.list()[0].label, 'studio');
  assert.throws(() => accounts.read(id));
  assert.throws(() => accounts.save('beta', subscription('two')));
  assert.equal(fs.readdirSync(accounts.root).length, 1);
});

test('Pi login cancels, retries the same name, and ignores results from the old process', async t => {
  const { bridge, children, accounts, urls } = fixture(t);
  const first = bridge.startLogin('studio');
  assert.equal((await bridge.startLogin('other')).ok, false);
  assert.equal(bridge.login.cancel(), true);
  assert.ok(children[0].killed);
  assert.equal((await first).ok, false);
  const retry = bridge.startLogin('studio');
  children[0].output({ type: 'save', credential: subscription('wrong') });
  children[0].emit('exit');
  assert.equal(accounts.list().length, 0);
  children[1].output({ type: 'browser', url: 'https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback' });
  children[1].output({ type: 'save', credential: subscription('correct') });
  const result = await retry;
  assert.ok(result.ok && result.profileId);
  assert.equal(accounts.read(result.profileId).accountId, 'correct');
  const rejected = bridge.startLogin('studio', result.profileId);
  children[2].output({ type: 'browser', url: 'https://invalid.example/oauth/authorize' });
  assert.equal((await rejected).ok, false);
  assert.equal(urls.length, 1);
  assert.equal(accounts.read(result.profileId).accountId, 'correct');
});

test('busy Pi callback keeps the browser closed and permits retry with the same profile name', async t => {
  const server = createServer();
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  t.after(() => { if (server.listening) server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  assert.equal(await callbackAvailable(addr.port), false);
  const { bridge, children, accounts, urls } = fixture(t);
  const result = bridge.startLogin('studio');
  children[0].output({ type: 'callback_unavailable' });
  assert.match((await result).error!, /1455/);
  assert.equal(urls.length, 0);
  assert.equal(accounts.list().length, 0);
  await new Promise<void>(resolve => server.close(() => resolve()));
  assert.equal(await callbackAvailable(addr.port), true);
  const retry = bridge.startLogin('studio');
  children[1].output({ type: 'browser', url: 'https://auth.openai.com/oauth/authorize?redirect_uri=https://invalid.example' });
  assert.equal((await retry).ok, false);
  assert.equal(urls.length, 0);
  assert.equal(accounts.list().length, 0);
});

test('three Pi profiles start on demand, isolate events and route steering, permission and cancellation per tab', async t => {
  const { accounts, bridge, children, request, events } = fixture(t);
  const ids = ['alpha', 'bravo', 'charlie'].map(name => accounts.save(name, subscription(name)));
  assert.equal(children.length, 0);
  const requests = ids.map((id, i) => request(id, 't' + i));
  const starts = await Promise.all(requests.map(req => bridge.send(req)));
  assert.ok(starts.every(result => result.ok && result.turnId));
  assert.equal(children.length, 3);
  for (const child of children) child.output({ type: 'ready' });
  for (const [i, child] of children.entries()) {
    const { turn, tab } = child.calls[0];
    assert.equal(tab, 't' + i);
    assert.equal(turn, starts[i].turnId);
    assert.ok(child.calls[0].dir.startsWith(accounts.profile(ids[i]).homePath + path.sep));
    child.output({ type: 'event', tab, turn, event: { type: 'opened' } });
    const meter = new PiUsage(child.calls[0].conversationId);
    const metrics = meter.record({ type: 'message', message: { role: 'assistant', timestamp: 100,
      usage: { input: 400, cacheRead: 100, cacheWrite: 0, output: 8 } } });
    child.output({ type: 'event', tab, turn, event: { type: 'metrics', metrics } });
  }
  const opened = events.filter(event => event.type === 'session_init');
  assert.equal(new Set(opened.map(event => event.agyConversationId)).size, 3);
  assert.equal(sessionProfile('agent-pi', opened[1].agyConversationId), ids[1]);
  const usage = events.find(event => event.type === 'metrics')!.metrics;
  assert.equal(usage.currentContext, 508);
  assert.equal(usage.lastTurnTokens, 408);
  assert.equal(usage.lastCacheHitPct, 20);
  const spoof = { type: 'event', tab: 't0', turn: starts[0].turnId, event: { type: 'text_delta', delta: 'leak' } };
  children[1].output(spoof);
  assert.ok(!events.some(event => event.type === 'text_delta'));
  const invalid = await bridge.send({ ...requests[0], deliveryMode: 'steer', expectedTurnId: starts[1].turnId });
  assert.equal(invalid.steerRefused, 'turn_conflict');
  const steer = bridge.send({ ...requests[0], deliveryMode: 'steer', expectedTurnId: starts[0].turnId });
  const sent = children[0].calls.at(-1);
  assert.equal(sent.type, 'steer');
  children[0].output({ type: 'steered', key: sent.key, ok: true });
  assert.equal((await steer).steered, true);
  const permission = { type: 'permission_request', request: { requestId: 'same', options: [{ optionId: 'once' }, { optionId: 'deny' }] } };
  children[0].output({ ...spoof, event: permission });
  assert.equal(bridge.respond('t1', 'same', 'once'), false);
  assert.equal(bridge.respond('t0', 'same', 'session'), false);
  assert.equal(bridge.respond('t0', 'same', 'once'), true);
  assert.equal(bridge.respond('t0', 'same', 'once'), false);
  assert.equal(children[0].calls.at(-1).allow, true);
  const video = { type: 'permission_request', request: { requestId: 'clip',
    options: [{ optionId: 'video:alpha' }, { optionId: 'deny' }] } };
  children[0].output({ ...spoof, event: video });
  assert.equal(bridge.respond('t0', 'clip', 'once'), false);
  assert.equal(bridge.respond('t0', 'clip', 'video:beta'), false);
  assert.equal(bridge.respond('t1', 'clip', 'video:alpha'), false);
  assert.equal(bridge.respond('t0', 'clip', 'video:alpha'), true);
  assert.equal(children[0].calls.at(-1).option, 'video:alpha');
  assert.equal(bridge.respond('t0', 'clip', 'video:alpha'), false);
  assert.equal((await bridge.send({ ...requests[0], profileId: ids[1] })).ok, false);
  assert.equal((await bridge.startLogin('alpha', ids[0])).ok, false);
  assert.ok((await bridge.send(request(ids[0], 'next'))).ok);
  assert.equal(children.length, 3);
  bridge.cancel('t2');
  assert.equal(children[2].calls.at(-1).type, 'cancel');
  const pending = { type: 'event', tab: 't2', turn: starts[2].turnId };
  const before = events.length;
  children[2].output({ ...pending, event: { type: 'text_delta', delta: 'late' } });
  children[2].output({ ...pending, event: { type: 'metrics', metrics: usage } });
  assert.equal(events.length, before);
  const cancelled = new PiUsage(children[2].calls[0].conversationId);
  const finalMetrics = cancelled.record({ type: 'message', message: { role: 'assistant', timestamp: 101, stopReason: 'aborted' } });
  children[2].output({ ...pending, event: { type: 'metrics', metrics: finalMetrics } });
  assert.equal(events.length, before + 1);
  assert.equal(events.at(-1)?.type, 'metrics');
  children[2].output({ type: 'done', tab: 't2', turn: starts[2].turnId, result: 'cancelled' });
  assert.ok(events.some(event => event.type === 'done' && event.tabSessionId === 't2' && event.exitCode === 130));
  bridge.close('t0');
  assert.equal(children[0].killed, false);
  bridge.close('next');
  assert.equal(children[0].killed, true);
  assert.equal(children[1].killed, false);
  assert.ok((await bridge.send(request(ids[0], 'new'))).ok);
  children[0].emit('exit');
  children[3].output({ type: 'ready' });
  assert.equal(children[3].calls[0].tab, 'new');
});

test('Pi catalog is passive on restore and live results are scoped to a single profile and worker', async t => {
  const { accounts, bridge, children, request } = fixture(t);
  const a = accounts.save('alpha', subscription('a'));
  const b = accounts.save('bravo', subscription('b'));
  assert.ok((await bridge.models(a))[0].supportedEfforts.includes('persistent'));
  assert.equal(children.length, 0);
  const first = bridge.models(a, true);
  const shared = bridge.models(a, true);
  const second = bridge.models(b, true);
  for (const child of children) child.output({ type: 'ready' });
  assert.equal(children[0].calls.length, 1);
  const items = [{ value: 'gpt-6.3-astra', supportedEfforts: ['low'], defaultEffort: 'low' }];
  children[1].output({ type: 'models', key: children[0].calls[0].key, items });
  children[0].output({ type: 'models', key: children[0].calls[0].key, items });
  children[1].output({ type: 'models', key: children[1].calls[0].key, items: [{ ...items[0], supportedEfforts: ['medium'] }] });
  assert.deepEqual(await first, items);
  assert.deepEqual(await shared, items);
  assert.deepEqual((await second)[0].supportedEfforts, ['medium']);
  assert.deepEqual(await bridge.models(a, true), items);
  assert.equal(children[0].calls.length, 1);
  assert.equal((await bridge.send({ ...request(a, 'a'), effort: 'persistent' })).ok, false);
  assert.equal((await bridge.send(request(b, 'b'))).ok, true);
  assert.equal(children[1].calls[1].effort, 'medium');
  const refresh = bridge.models(a, true, true);
  children[0].emit('exit');
  await assert.rejects(refresh);
  assert.deepEqual(await bridge.models(a), items);
});

test('Pi resumes only the requested account and transcript, and refuses moved paths, links and foreign IDs', async t => {
  const { accounts, bridge, root, children, request } = fixture(t);
  const id = accounts.save('alpha', subscription('alpha'));
  const other = accounts.save('bravo', subscription('bravo'));
  const conversation = randomUUID();
  const dir = sessionsDir(accounts.profile(id));
  const file = path.join(dir, '2026-12-19T12-00-00-000Z_' + conversation + '.jsonl');
  const sessionId = 'pi1:' + id + ':' + conversation;
  const rows = [
    { type: 'session', cwd: root, id: conversation },
    { type: 'message', id: 'one', message: { role: 'user', timestamp: 123, content: [{ type: 'text', text: 'topic' }] } },
    { type: 'message', id: 'two', message: { role: 'assistant', timestamp: 124, content: [{ type: 'text', text: 'reply' }] } },
  ];
  fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n'));
  assert.equal((await listPiSessions(accounts, 10))[0].conversationId, sessionId);
  assert.deepEqual((await loadPiSession(accounts, sessionId)).messages.map(m => m.text), ['topic', 'reply']);
  const req = { ...request(id, 'restored'), externalSessionId: sessionId };
  for (const patch of [{ profileId: other }, { externalSessionId: 'cx1:' + id + ':legacy' },
    { externalSessionId: '../outside' }, { externalSessionId: 'pi1:' + id + ':' + randomUUID() },
    { cwd: 'relative' }, { cwd: path.join(root, 'gone') }, { agyConversationId: 'unrelated' }]) {
    assert.equal((await bridge.send({ ...req, ...patch })).ok, false);
  }
  assert.equal(children.length, 0);
  assert.ok((await bridge.send(req)).ok);
  assert.equal((await bridge.send({ ...req, tabSessionId: 'duplicate' })).ok, false);
  children[0].output({ type: 'ready' });
  assert.equal(children[0].calls[0].file, file);
  children[0].emit('exit');
  assert.equal(bridge.getActiveTurnId('restored'), null);
  const resumed = await bridge.send({ ...req, externalSessionId: undefined });
  assert.ok(resumed.ok);
  children[1].output({ type: 'ready' });
  assert.equal(children[1].calls[0].file, file);
  assert.equal(bridge.getActiveTurnId('restored'), resumed.turnId);
  bridge.close('restored');
  fs.renameSync(file, path.join(root, 'outside'));
  fs.symlinkSync(path.join(root, 'outside'), file);
  await assert.rejects(loadPiSession(accounts, sessionId));
  assert.equal((await bridge.send(req)).ok, false);
  const home = accounts.profile(other).homePath;
  fs.symlinkSync(root, home);
  assert.equal((await bridge.send(request(other, 'linked'))).ok, false);
});

test('Pi keeps cached media stable across batches and retains motion, timing, sound and user boundaries', () => {
  for (const name of ['video_read', 'audio_read']) {
    const type = name === 'video_read' ? 'input_image' : 'input_audio';
    const call = (id: string, data = 'original', start = 0, caption = '0–1') => [
      { type: 'function_call', call_id: id, name, arguments: JSON.stringify({ path: 'take.mp4', start }) },
      { type: 'function_call_output', call_id: id, output: [{ type: 'input_text', text: caption }, { type, data }] },
    ];
    const payload = { input: [...call('first'), ...call('second')] };
    const saved = structuredClone(payload);
    const reduced = trimDuplicateMedia(payload);
    assert.deepEqual(reduced.input.slice(0, 3), payload.input.slice(0, 3));
    assert.equal(reduced.input[3].call_id, 'second');
    assert.match(reduced.input[3].output, /earlier/);
    assert.deepEqual(payload, saved);
    assert.equal(trimDuplicateMedia(reduced), reduced);
    const [a, b, c, d] = payload.input;
    const batch = trimDuplicateMedia({ input: [a, c, b, d] });
    assert.match(batch.input[2].output, /later/);
    assert.deepEqual(batch.input[3], d);
    const next = trimDuplicateMedia({ input: [a, c, b, d, ...call('third')] });
    assert.deepEqual(next.input.slice(0, 4), batch.input);
    assert.match(next.input[5].output, /earlier/);
    for (const later of [call('b', 'originaL'), call('b', 'original', 1), call('b', 'original', 0, '1–2'),
      [{ role: 'user', content: 'repeat' }, ...call('b')], [{ type: 'function_call_output', call_id: 'other', output: 'missing audio' }]]) {
      const keep = { input: [...call('a'), ...later] };
      assert.equal(trimDuplicateMedia(keep), keep);
    }
  }
});

test('Pi counts cache writes once, preserves cold starts and weights cache hits by input volume', () => {
  const meter = new PiUsage('test');
  meter.record({ type: 'custom', customType: 'desk.pi.context', data: { size: 180000, enabled: true, reserve: 16384, model: 'demo' } });
  const add = (input: number, cacheRead: number, stopReason = 'stop') => meter.record({ type: 'message', message: {
    role: 'assistant', timestamp: 123, stopReason, usage: { input, cacheRead, cacheWrite: 10, output: 8 },
  } });
  assert.equal(add(9990, 0)?.recentTurns[0].cacheMiss, false);
  assert.equal(add(80, 10)?.overallCacheHitPct, 0.099);
  assert.equal(meter.metrics?.piStats?.afterFirstCacheHitPct, 10);
  assert.equal(add(0, 0, 'aborted')?.piStats?.interruptions?.cancelled, 1);
  assert.equal(add(0, 0, 'error')?.piStats?.interruptions?.errors, 1);
  assert.equal(meter.metrics?.piStats?.interruptions?.input, 20);
  assert.equal(meter.metrics?.piStats?.interruptions?.output, 16);
  assert.equal(meter.metrics?.invocations, 2);
  assert.equal(meter.metrics?.sessionCumulative, 10106);
  assert.equal(meter.metrics?.lastTurnTokens, 10106);
  assert.equal(meter.metrics?.autoCompactThreshold, 163616);
  meter.record({ type: 'message', message: { role: 'user', timestamp: 124 } });
  assert.equal(add(4000, 3000)?.lastTurnTokens, 4018);
  assert.deepEqual(meter.metrics?.recentTurns.map(row => row.invocation), [3, 2, 1]);
});

test('Pi attachments carry bounded images and scoped media paths without transferring the full clip', t => {
  const { root } = fixture(t);
  const cwd = path.join(root, 'project');
  fs.mkdirSync(cwd);
  const files = ['still.png', 'movie "1".mp4', 'voice.wav', 'main.ts'].map(name => path.join(cwd, name));
  for (const file of files) fs.writeFileSync(file, 'fixture');
  const options = { cwd, addDirs: [], modelId: 'gpt-6.3-astra' };
  const msg = { prompt: 'Compare', images: files };
  const result = prepareInput(msg, options, true);
  assert.deepEqual(result.images, [{ type: 'image', data: Buffer.from('fixture').toString('base64'), mimeType: 'image/png' }]);
  assert.deepEqual(JSON.parse(result.prompt.split('[첨부 파일] ')[1]), [
    { path: 'movie "1".mp4', tools: ['video_read', 'audio_read'] },
    { path: 'voice.wav', tools: ['audio_read'] },
    { path: 'main.ts', tools: ['read'] },
  ]);
  assert.throws(() => prepareInput(msg, options, false), /media/);
  assert.throws(() => prepareInput(msg, { ...options, modelId: 'other' }, true), /audio/);
  const outside = path.join(root, 'outside.mp4');
  fs.writeFileSync(outside, 'fixture');
  const linked = path.join(cwd, 'link.mp4');
  fs.symlinkSync(outside, linked);
  for (const file of [outside, linked, '../movie.mp4']) {
    assert.throws(() => prepareInput({ ...msg, images: [file] }, { ...options, addDirs: [root] }, true), /attachment/);
  }
  for (const relative of ['.codex', '.codex-misc-app', '.codex-workers', '.pi/agent', '.gemini/antigravity/plugin-data/agent-pi',
    '.jagya/userdata/plugins/agent-pi', '.jagya/userdata']) {
    for (const tool of ['read', 'write', 'edit', 'ls', 'grep', 'find']) {
      assert.equal(toolPolicy([os.homedir()], 'accept-edits', tool, { path: relative + '/unused' }), 'deny');
    }
  }
  assert.equal(toolPolicy([os.homedir()], 'strict', 'grep', { path: '.' }), 'deny');
  assert.equal(toolPolicy([os.homedir()], 'strict', 'ls', { path: '.' }), 'allow');
});

test('Pi worker rejects foreign provider updates, disables ambient credentials and enforces tool boundaries', async t => {
  const { root } = fixture(t);
  const active = subscription('alpha');
  const store = credentials(active, () => {});
  assert.equal(await store.read('another'), undefined);
  assert.deepEqual(await store.list(), [{ providerId: 'openai-codex', type: 'oauth' }]);
  await assert.rejects(store.modify('openai-codex', () => subscription('bravo')));
  await assert.rejects(store.modify('another', () => active));
  const env = workerEnv('/usr/bin:.:../bin', root);
  assert.equal(env.PATH, '/usr/bin');
  for (const key of ['OPENAI_API_KEY', 'CODEX_HOME', 'NODE_OPTIONS', 'PI_API_KEY', 'CODEX_SQLITE_HOME']) assert.ok(!(key in env));
  fs.symlinkSync(path.dirname(root), path.join(root, 'link'));
  for (const name of ['write', 'edit', 'bash']) {
    assert.equal(toolPolicy([root], 'strict', name, { path: 'test' }), 'deny');
    assert.equal(toolPolicy([root], 'plan', name, { path: 'test' }), 'deny');
    assert.equal(toolPolicy([root], 'auto', name, { path: 'test' }), 'ask');
  }
  assert.equal(toolPolicy([root], 'auto', 'read', { path: '../outside' }), 'deny');
  assert.equal(toolPolicy([root], 'auto', 'read', { path: 'link/data' }), 'deny');
  assert.equal(toolPolicy([root], 'turbo', 'bash', { command: 'pwd' }), 'allow');
  assert.equal(toolPolicy([root], 'accept-edits', 'write', { path: 'file' }), 'allow');
});

test('expired and evicted Pi grants deny exactly one worker request and advance the queue', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });
  const { accounts, bridge, children, request, events } = fixture(t);
  const id = accounts.save('alpha', subscription('a'));
  const start = await bridge.send(request(id, 'first'));
  const child = children[0];
  child.output({ type: 'ready' });
  const ask = (tab: string, turn: string | undefined, requestId: string) =>
    child.output({ type: 'event', tab, turn, event: { type: 'permission_request',
      request: { requestId, options: [{ optionId: 'once' }, { optionId: 'deny' }] } } });
  ask('first', start.turnId, 'stale');
  ask('first', start.turnId, 'next');
  t.mock.timers.tick(300_000);
  const denied = (requestId: string) => ({ type: 'answer', tab: 'first', requestId, allow: false, option: null });
  assert.deepEqual(child.calls.at(-1), denied('stale'));
  assert.ok(events.some(e => e.type === 'permission_cleared' && e.requestId === 'stale'));
  assert.equal(bridge.respond('first', 'stale', 'once'), false);
  t.mock.timers.setTime(Date.now() + 301_000);
  assert.equal(bridge.respond('first', 'next', null), true);
  assert.deepEqual(child.calls.at(-1), denied('next'));
  ask('first', start.turnId, 'oldest');
  for (let i = 0; i < 64; i++) {
    const tab = 'other-' + i;
    ask(tab, (await bridge.send(request(id, tab))).turnId, 'p');
  }
  assert.deepEqual(child.calls.at(-1), denied('oldest'));
  assert.equal(bridge.respond('first', 'oldest', 'once'), false);
  assert.equal(child.calls.filter(m => m.type === 'answer').length, 3);
});

test('busy followups are queueable and closing the last tab stops after catalog and quota settle', async t => {
  const { accounts, bridge, children, request } = fixture(t);
  const id = accounts.save('alpha', subscription('a'));
  const req = request(id, 'first');
  assert.ok((await bridge.send(req)).ok);
  const child = children[0];
  child.output({ type: 'ready' });
  for (const deliveryMode of ['follow_up', 'auto'] as const) {
    assert.deepEqual(await bridge.send({ ...req, deliveryMode }), { ok: false, steerRefused: 'not_steerable' });
  }
  const catalog = bridge.models(id, true);
  const quota = bridge.profileQuota(id);
  bridge.close('first');
  assert.ok(!child.killed);
  child.output({ ...child.calls.find(m => m.type === 'quota'), buckets: [] });
  await quota;
  assert.ok(!child.killed);
  child.output({ ...child.calls.find(m => m.type === 'models'), items: [] });
  await catalog;
  assert.ok(child.killed);
});

test('background quota does not reset the Pi idle deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { accounts, bridge, children } = fixture(t);
  const id = accounts.save('alpha', subscription('a'));
  const catalog = bridge.models(id, true);
  const child = children[0];
  child.output({ type: 'ready' });
  child.output({ ...child.calls.at(-1), items: [] });
  await catalog;
  t.mock.timers.tick(29 * 60_000);
  const quota = bridge.profileQuota(id);
  child.output({ ...child.calls.at(-1), buckets: [] });
  await quota;
  t.mock.timers.tick(60_000);
  assert.ok(child.killed);
});

test('restored user messages and sidebar titles hide orchestration directives', async t => {
  const { root, accounts } = fixture(t);
  const id = accounts.save('alpha', subscription('a'));
  const conversation = randomUUID();
  const file = path.join(sessionsDir(accounts.profile(id)), '2026-12-19T12-00-00-000Z_' + conversation + '.jsonl');
  const rows = [
    { type: 'session', cwd: root, id: conversation },
    { type: 'message', id: 'a', message: { role: 'user', content: 'topic\n<SYSTEM_MESSAGE>private</SYSTEM_MESSAGE>' } },
    { type: 'message', id: 'b', message: { role: 'user', content: [{ type: 'text', text: 'hello\n<SYSTEM_MESSAGE>tail' }] } },
  ];
  fs.writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n'));
  const [summary] = await listPiSessions(accounts, 5);
  assert.equal(summary.title, '[alpha] topic');
  assert.deepEqual((await loadPiSession(accounts, summary.conversationId)).messages.map(m => m.text), ['topic', 'hello']);
});
