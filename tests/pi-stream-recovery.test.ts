import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { PiUsage } from '../electron/plugins/agent-pi/usage';
import { streamRecovery } from '../electron/plugins/agent-pi/streamRecovery.mjs';
import { credentials, openChat } from '../electron/plugins/agent-pi/worker.mjs';
import { discoverPi } from '../electron/plugins/agent-pi/runtime';

const failure = { stopReason: 'error', errorMessage: 'WebSocket idle timeout after 300000ms', content: [] };

test('only a silent transport failure can spend one retry per prompt, isolated by chat', () => {
  let time = 0;
  const a = streamRecovery(() => time), b = streamRecovery(() => time);
  a.begin();
  b.begin();
  a.start();
  b.start();
  time = 2500;
  a.receive('response.created');
  time += 300000;
  assert.deepEqual(a.finish(failure), { retry: true, idleMs: 300000, quietMs: 302500 });
  assert.equal(a.finish(failure), undefined);
  a.start();
  assert.equal(a.finish(failure)?.retry, false);
  assert.equal(b.finish(failure)?.retry, true);
  a.begin();
  a.start();
  assert.equal(a.finish(failure)?.retry, true);
  a.begin();
  a.start();
  assert.equal(a.finish({ ...failure, errorMessage: 'WebSocket closed 1006' })?.retry, true);
  a.begin();
  a.start();
  a.stop();
  assert.equal(a.finish(failure)?.retry, false);
  time += 3600000; // execution, approval or sleep outside a provider request
  assert.equal(a.finish(failure), undefined);
});

test('partial text, reasoning, tool arguments, metering, nontransport errors and cancellation stay terminal', () => {
  const guard = streamRecovery();
  for (const type of ['response.output_text.delta', 'response.reasoning.delta',
    'response.function_call_arguments.delta', 'response.output_item.added', 'response.completed', 'unknown']) {
    guard.begin();
    guard.start();
    guard.receive(type);
    assert.equal(guard.finish(failure)?.retry, false, type);
  }
  for (const type of ['text_delta', 'thinking_delta', 'toolcall_start', 'toolcall_delta']) {
    guard.begin();
    guard.start();
    guard.progress({ type, delta: 'x' });
    assert.equal(guard.finish(failure)?.retry, false, type);
  }
  for (const change of [
    { content: [{ type: 'toolCall', id: 'pending' }] }, { usage: { output: 7 } },
    { usage: { cacheRead: 20 } }, { stopReason: 'aborted' }, { stopReason: 'stop' },
    ...['401', '429 usage_limit', 'not permitted', 'tool timeout', '503', 'timeout',
      'WebSocket closed 1008', 'WebSocket closed 1009 message too big', 'WebSocket closed 1011 auth failed',
      '403: WebSocket idle timeout after 300000ms'].map(errorMessage => ({ errorMessage })),
  ]) {
    guard.begin();
    guard.start();
    assert.ok(!guard.finish({ ...failure, ...change })?.retry);
  }
});

test('first interrupted reply is visible and does not fabricate a context or change the next cache hit', () => {
  const m = new PiUsage('example');
  const unmetered = m.record({ type: 'message', message: { role: 'assistant', timestamp: 1, stopReason: 'error',
    usage: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 } } })!;
  assert.equal(unmetered.invocations, 0);
  assert.equal(unmetered.piStats?.interruptions?.unmetered, 1);
  assert.equal(unmetered.piStats?.firstInput, undefined);
  assert.equal(unmetered.recentTurns.length, 0);
  const complete = m.record({ type: 'message', message: { role: 'assistant', timestamp: 2, stopReason: 'stop',
    usage: { input: 80, cacheWrite: 2, cacheRead: 18, output: 11 } } })!;
  assert.equal(complete.overallCacheHitPct, 18);
  const partial = m.record({ type: 'message', message: { role: 'assistant', timestamp: 3, stopReason: 'aborted',
    usage: { input: 5, cacheWrite: 1, cacheRead: 100, output: 6 } } })!;
  const i = partial.piStats!.interruptions!;
  assert.deepEqual([i.unmetered, i.input, i.output, i.cacheRead], [1, 6, 6, 100]);
  assert.equal(partial.currentContext, complete.currentContext);
  assert.equal(partial.overallCacheHitPct, complete.overallCacheHitPct);
  assert.equal(partial.sessionCumulative + i.input + i.output, 105);
  assert.equal(complete.piStats?.interruptions?.cancelled, 0);
});

const pi = discoverPi();

test('installed SDK resumes after the last approved tool without replaying the command or the prompt', {
  skip: !pi.sdk, timeout: 15000,
}, async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'desk-pi-resume-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sdk = await import(pathToFileURL(pi.sdk!).href);
  const modules = ['../node_modules', '../../..'].map(p => path.resolve(path.dirname(pi.sdk!), p))
    .find(dir => fs.existsSync(path.join(dir, '@earendil-works/pi-ai/dist/index.js')));
  assert.ok(modules);
  const ai = await import(pathToFileURL(path.join(modules, '@earendil-works/pi-ai/dist/index.js')).href);
  const runtime = await sdk.ModelRuntime.create({
    credentials: credentials({ type: 'oauth', accountId: 'offline', access: randomUUID(),
      refresh: randomUUID(), expires: Date.now() + 3600000 }, () => assert.fail()),
    modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
  });
  const fake = ai.createFauxCore({ tokensPerSecond: 100000 });
  const msg = ai.fauxAssistantMessage;
  const write = msg([ai.fauxToolCall('bash', { command: "printf '.' >> writes" })], { stopReason: 'toolUse' });
  const replies = [write, null, msg('ok'), null, null, null];
  const requests: string[][] = [];
  runtime.streamSimple = async (model: any, ctx: any, opts: any) => {
    requests.push(ctx.messages.map((m: any) => m.role + ':' + (m.toolName ?? '')));
    await opts.onPayload({ model: model.id, input: [] }, model);
    const next = replies.shift();
    if (next) {
      fake.setResponses([next]);
      return fake.streamSimple(model, ctx, opts);
    }
    if (next === undefined) throw new Error('Unexpected extra request');
    await opts.onProviderStreamEvent({ type: 'response.created' }, model);
    const stream = ai.createAssistantMessageEventStream();
    stream.push({ type: 'error', reason: 'error', error: msg([], failure) });
    stream.end();
    return stream;
  };
  const events: any[] = [];
  const approvals: string[] = [];
  const id = randomUUID();
  const chat = await openChat(sdk, runtime, {
    cwd: root, agentDir: root, id, dir: root, modelId: 'gpt-6.3-astra', mode: 'auto',
    addDirs: [], effort: 'high', conversationId: id,
  }, async (e: any) => { approvals.push(e.toolName); return true; }, (e: any) => events.push(e));
  const session = chat.session;
  t.after(() => session.dispose());
  chat.begin([]);
  await session.prompt('write once');
  assert.equal(session.messages.at(-1).content[0]?.text, 'ok');
  assert.deepEqual(approvals, ['bash']);
  assert.equal(fs.readFileSync(path.join(root, 'writes'), 'utf8'), '.');
  assert.deepEqual(requests[2], requests[1]);
  assert.equal(requests[2].filter(x => x === 'user:').length, 1);
  assert.equal(requests[2].at(-1), 'toolResult:bash');
  assert.equal(events.filter(e => e.type === 'notice').length, 1);
  const live = events.filter(e => e.type === 'metrics').at(-1).metrics;
  const replay = new PiUsage(id);
  for (const row of session.sessionManager.getBranch()) replay.record(row);
  assert.deepEqual(replay.metrics?.piStats, live.piStats);
  const { retries, resumed, errors, disconnects, unmetered } = live.piStats.interruptions;
  assert.deepEqual([retries, resumed, errors, disconnects, unmetered], [1, 1, 1, 1, 1]);
  assert.equal(live.piStats.toolCalls, 1);
  chat.begin([]);
  await session.prompt('two failures');
  assert.equal(session.messages.at(-1).stopReason, 'error');
  assert.equal(requests.length, 5);
  chat.begin([]);
  session.subscribe((event: any) => {
    if (event.type === 'auto_retry_start') setImmediate(() => { chat.recovery.stop(); void session.abort(); });
  });
  await session.prompt('cancel during retry backoff');
  assert.equal(requests.length, 6);
  const end = events.filter(e => e.type === 'metrics').at(-1).metrics.piStats.interruptions;
  assert.deepEqual([end.disconnects, end.retries, end.resumed], [4, 2, 1]);
  assert.equal(fs.readFileSync(path.join(root, 'writes'), 'utf8'), '.');
});
