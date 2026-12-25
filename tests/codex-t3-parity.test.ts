import os from 'node:os';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { CodexPluginBridge, type CodexRpcClientFactoryOpts, DEFAULT_CODEX_IDLE_TTL_MS, VIEWED_CODEX_IDLE_TTL_MS } from '../electron/plugins/agent-codex/bridge';
import { CodexAppServerClient, MAX_CONSECUTIVE_STRAY_LINES, stderrExcerpt } from '../electron/plugins/agent-codex/rpcClient';
import { CodexSteerReceipts, truncateOnCodePoints, mentionsCodexSkill, codexSkillMentionText } from '../electron/plugins/agent-codex/steerReceipts';
import { revertCodexThreadAfterTurn, forkCodexThread } from '../electron/plugins/agent-codex/threadRevert';
import { describeMcpElicitation, toMcpElicitationResponse } from '../electron/plugins/agent-codex/mcpElicitation';
import { codexFileChangePatch } from '../electron/plugins/agent-codex/fileChangePatch';
import { networkFingerprint, NetworkWatch, networkWatch } from '../electron/plugins/agent-core/networkWatch';
import { DEFAULT_CLAUDE_IDLE_TTL_MS } from '../electron/plugins/agent-claude/bridge';
import type { AgentEvent } from '../src/shared/types';

const prompt = { tabSessionId: 'tab', cwd: process.cwd(), agyConversationId: null, prompt: 'hello',
  model: 'gpt-6.3-astra', effort: 'ultra', mode: 'turbo' as const };

function setup(t: TestContext, idleTtlMs?: number) {
  const events: AgentEvent[] = [];
  const calls: { method: string; params: any }[] = [];
  let callbacks!: CodexRpcClientFactoryOpts;
  const responses: Record<string, unknown> = {
    'thread/start': { thread: { id: 'root' } },
    'thread/resume': { thread: { id: 'root' } },
    'turn/start': { turn: { id: 'turn' } },
    'skills/list': { data: [{ skills: [{ name: 'review', enabled: true }, { name: 'ignored', enabled: false }] }] },
  };
  const bridge = new CodexPluginBridge({
    idleTtlMs,
    getConfig: () => ({ defaultModel: 'default', defaultEffort: 'default', localPermission: 'auto', codexHome: '', cliPath: '' }),
    emit: e => events.push(e),
    createClient: opts => {
      callbacks = opts;
      return {
        isAlive: true, ensureStarted: async () => ({}), dispose() {},
        async request(method: string, params: unknown) {
          calls.push({ method, params });
          return responses[method] ?? {};
        },
      } as unknown as CodexAppServerClient;
    },
  });
  t.after(() => bridge.dispose());
  const notify = (method: string, params: Record<string, unknown>) =>
    callbacks.onNotification(method, { threadId: 'root', turnId: 'turn', ...params });
  const item = (item: Record<string, unknown>, threadId = 'root', method = 'item/completed') =>
    notify(method, { item, threadId, turnId: threadId === 'root' ? 'turn' : 'child-turn' });
  const request = (method: string, params: Record<string, unknown>) =>
    callbacks.onServerRequest(method, { threadId: 'root', ...params }, 'req', new AbortController().signal);
  const finish = (status = 'completed') => notify('turn/completed', { turn: { id: 'turn', status } });
  return { bridge, calls, events, notify, item, request, finish, responses };
}

test('stdio skips bounded noise, resets on JSON, reports diagnostics and opts out of turn diffs', () => {
  assert.match(fs.readFileSync('electron/plugins/agent-codex/rpcClient.ts', 'utf8'),
    /optOutNotificationMethods:\s*\['turn\/diff\/updated'\]/);
  assert.equal(MAX_CONSECUTIVE_STRAY_LINES, 100);
  let error = '';
  const client = new CodexAppServerClient({ onUnexpectedClose: reason => { error = reason; },
    onNotification() {}, onServerRequest: async () => ({}) });
  for (let i = 0; i < 100; i++) client['handleIncomingLine']('noise');
  client['handleIncomingLine']('{}');
  for (let i = 0; i < 100; i++) client['handleIncomingLine']('noise');
  assert.equal(error, '');
  client['handleIncomingLine']('noise');
  assert.match(error, /protocol error.*100/i);
  assert.equal(stderrExcerpt('source\nError [ERR_MODULE_NOT_FOUND]: missing\n at frame\nNode v22'), 'Error [ERR_MODULE_NOT_FOUND]: missing');
  assert.equal(stderrExcerpt("thread panicked at main.rs\nbad data\nnote: RUST_BACKTRACE=1"), 'thread panicked at main.rs | bad data');
});

for (const method of ['thread/start', 'thread/resume']) {
  test(method + ' carries effort, roots, compaction and tier', async t => {
    const { bridge, calls } = setup(t);
    assert.ok((await bridge.sendPrompt({ ...prompt, mode: 'auto', serviceTier: 'Fast', addDirs: ['/tmp'],
      externalSessionId: method.endsWith('resume') ? 'root' : null })).ok);
    const params = calls.find(c => c.method === method)!.params;
    assert.equal(params.config.model_reasoning_effort, 'ultra');
    assert.deepEqual(params.config['features.async_compaction'], { enabled: true, model_async_compact_threshold_percent: 85 });
    assert.ok(params.writableRoots.includes('/tmp'));
    assert.equal(calls.at(-1)!.params.serviceTier, 'fast');
  });
}

test('receipt is per thread and matching clientId only; mentions and Unicode truncation', () => {
  const receipts = new CodexSteerReceipts();
  const id = receipts.begin('a');
  const item = { type: 'userMessage', clientId: id };
  assert.equal(receipts.record('b', 'item/completed', item), false);
  assert.equal(receipts.record('a', 'item/started', { ...item, clientId: 'other' }), false);
  assert.equal(receipts.record('a', 'item/started', item), true);
  assert.equal(receipts.record('a', 'item/completed', item), false);
  assert.deepEqual(receipts.drain('a'), []);
  assert.equal(codexSkillMentionText('€review €20'), '$review €20');
  assert.ok(mentionsCodexSkill('$review!', new Set(['review'])));
  assert.equal(truncateOnCodePoints('a😀b', 2), 'a');
  assert.equal(truncateOnCodePoints('a😀b', 3), 'a😀');
});

test('skill steer is queued, tier applied first, ACK alone does not confirm delivery', async t => {
  const { bridge, calls, notify, item, finish, events } = setup(t);
  await bridge.sendPrompt(prompt);
  notify('turn/started', { turn: { id: 'turn' } });
  const steer = { ...prompt, deliveryMode: 'steer' as const, expectedTurnId: 'turn' };
  assert.deepEqual(await bridge.sendPrompt({ ...steer, prompt: '$review' }), { ok: false, steerRefused: 'skill_requires_turn_start' });
  assert.ok(!calls.some(c => c.method === 'turn/steer'));
  await bridge.sendPrompt({ ...steer, prompt: '$ignored', serviceTier: 'Ultrafast' });
  assert.equal(calls.filter(c => c.method === 'skills/list').length, 1);
  assert.deepEqual(calls.slice(-2).map(c => c.method), ['thread/settings/update', 'turn/steer']);
  const id = calls.at(-1)!.params.clientUserMessageId;
  assert.ok(id);
  item({ type: 'userMessage', clientId: id });
  await bridge.sendPrompt(steer);
  assert.notEqual(calls.at(-1)!.params.clientUserMessageId, id);
  finish('interrupted');
  assert.ok(events.some(e => e.type === 'notice' && e.text.includes('1건')));
});

test('revert stops child and terminal, resumes unloaded history, locates cross-page boundary and invalidates usage', async () => {
  const calls: string[] = [];
  const client = { async request(method: string, params: any) {
    calls.push(method);
    if (method === 'thread/read') return { thread: { historyMode: 'paginated', status: { type: 'notLoaded' } } };
    if (method === 'thread/resume') assert.equal(params.excludeTurns, true);
    if (method === 'thread/turns/list') {
      assert.equal(params.sortDirection, 'desc');
      assert.equal(params.itemsView, 'summary');
      return params.cursor ? { data: [{ id: 'kept' }] } : { data: [{ id: 'latest' }, { id: 'cut' }], nextCursor: 'next' };
    }
    if (method === 'thread/revert') assert.deepEqual(params, { threadId: 'root', beforeTurnId: 'cut' });
    return {};
  } } as Pick<CodexAppServerClient, 'request'>;
  await revertCodexThreadAfterTurn(client, 'root', 'kept', [{ threadId: 'child', turnId: 't', processIds: ['p'] }],
    () => calls.push('cleared'));
  assert.deepEqual(calls, ['turn/interrupt', 'thread/backgroundTerminals/terminate', 'thread/read', 'thread/resume',
    'thread/turns/list', 'thread/turns/list', 'thread/revert', 'cleared']);
});

test('fork unarchives only once and preserves lastTurnId', async () => {
  const calls: string[] = [];
  await forkCodexThread({ async request<T>(method: string, params: unknown) {
    calls.push(method);
    if (method === 'thread/fork') assert.deepEqual(params, { threadId: 'root', lastTurnId: 'kept', excludeTurns: true });
    if (calls.length === 1) throw Error('session root is archived');
    return {} as T;
  } }, 'root', 'kept');
  assert.deepEqual(calls, ['thread/fork', 'thread/unarchive', 'thread/fork']);
});

test('MCP URL cancels, typed required form round trips through question_request', async t => {
  const { bridge, request, events } = setup(t);
  await bridge.sendPrompt(prompt);
  const method = 'mcpServer/elicitation/request';
  assert.deepEqual(await request(method, { mode: 'url', serverName: 'agy-desk-orchestrator' }), { action: 'cancel' });
  const form = { mode: 'form', _meta: { persist: 'session' }, requestedSchema: {
    properties: { color: { type: 'string', enum: ['r'], enumNames: ['Red'] }, allow: { type: 'boolean' } },
    required: ['color', 'allow'],
  } };
  assert.deepEqual(describeMcpElicitation(form).map(q => q.id), ['color', 'allow']);
  assert.deepEqual(toMcpElicitationResponse(form, null), { action: 'cancel' });
  assert.deepEqual(toMcpElicitationResponse(form, { allow: 'true' }), { action: 'cancel' });
  const pending = request(method, form);
  const e = events.at(-1);
  assert.ok(e?.type === 'question_request');
  assert.ok(bridge.respondQuestion('tab', e.request.requestId, { color: 'Red', allow: 'false' }));
  assert.deepEqual(await pending, { action: 'accept', content: { color: 'r', allow: false }, _meta: { persist: 'session' } });
});

test('unified file patches preserve contents, final newlines and move headers', () => {
  const patch = codexFileChangePatch([{ path: 'a', kind: { type: 'add' }, diff: 'alpha\nbeta\n' },
    { path: 'b', kind: { type: 'delete' }, diff: 'old' },
    { path: 'old', kind: { type: 'update', move_path: 'new' }, diff: '' }]);
  assert.match(patch, /@@ -0,0 \+1,2 @@\n\+alpha\n\+beta\n/);
  assert.match(patch, /@@ -1,1 \+0,0 @@\n-old\n\\ No newline/);
  assert.match(patch, /rename from old\nrename to new/);
});

test('child activity and approvals after parent completion bypass active-turn guard, not network safety', async t => {
  const { bridge, item, finish, events, request } = setup(t);
  await bridge.sendPrompt(prompt);
  finish();
  item({ type: 'subAgentActivity', kind: 'started', id: 'a', agentThreadId: 'child' });
  item({ type: 'imageView', id: 'image', path: 'img.png' }, 'child', 'item/started');
  assert.ok(events.some(e => e.type === 'tool_use' && e.tabSessionId === 'tab' && e.tool.id === 'image'));
  const pending = request('item/commandExecution/requestApproval', {
    threadId: 'child', proposedNetworkPolicyAmendments: [{ action: 'allow', host: 'example.org' }],
  });
  const event = events.at(-1);
  assert.ok(event?.type === 'permission_request' && event.tabSessionId === 'tab');
  assert.match(event.request.argsSummary, /network example.org/);
  bridge.respondPermission('tab', event.request.requestId, 'decline');
  assert.deepEqual(await pending, { decision: 'decline' });
  assert.equal(events.filter(e => e.type === 'done').length, 1);
});

test('fingerprint is stable, ignores loopback and emits once per change', () => {
  const ipv4 = { family: 'IPv4', address: '10.1.1.1', internal: false } as const;
  const ipv6 = { family: 'IPv6', address: 'fe80::1', internal: false } as const;
  let fingerprint = networkFingerprint({ en0: [ipv4, ipv6] } as any);
  assert.equal(fingerprint, networkFingerprint({ en0: [ipv6, ipv4], lo: [{ ...ipv4, internal: true }] } as any));
  const watcher = new NetworkWatch(() => fingerprint);
  let count = 0;
  const stop = watcher.subscribe(() => count++);
  watcher.check();
  fingerprint = '';
  watcher.check();
  watcher.check();
  stop();
  assert.equal(count, 1);
});

test('default TTLs keep viewed and background threads open', async t => {
  assert.equal(DEFAULT_CLAUDE_IDLE_TTL_MS, 0);
  assert.equal(DEFAULT_CODEX_IDLE_TTL_MS, 0);
  assert.equal(VIEWED_CODEX_IDLE_TTL_MS, 0);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10_000 });
  const { bridge, finish } = setup(t);
  await bridge.sendPrompt(prompt);
  finish();
  for (const viewed of [true, false]) {
    bridge.setTabViewed('tab', viewed);
    t.mock.timers.tick(86_400_000);
    assert.equal(bridge.getActiveThreadCount(), 1);
  }
});

test('explicit idle TTL respects active child and background command', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 10_000 });
  const { bridge, item, finish } = setup(t, 600_000);
  await bridge.sendPrompt(prompt);
  finish();
  t.mock.timers.tick(599_999);
  assert.equal(bridge.getActiveThreadCount(), 1);
  item({ type: 'collabAgentToolCall', tool: 'spawnAgent', receiverThreadIds: ['child'], id: 'spawn' });
  t.mock.timers.tick(1);
  assert.equal(bridge.getActiveThreadCount(), 1);
  item({ type: 'commandExecution', id: 'cmd', processId: 'p' }, 'child', 'item/started');
  bridge.setTabViewed('tab', false);
  t.mock.timers.tick(600_000);
  item({ type: 'subAgentActivity', kind: 'completed', agentThreadId: 'child', id: 'end' });
  t.mock.timers.tick(600_000);
  assert.equal(bridge.getActiveThreadCount(), 1);
  item({ type: 'commandExecution', id: 'cmd' }, 'child');
  t.mock.timers.tick(600_000);
  assert.equal(bridge.getActiveThreadCount(), 0);
});

test('reasoning completion emits missing text once, with paragraph boundaries', async t => {
  const { bridge, notify, item, events } = setup(t);
  await bridge.sendPrompt(prompt);
  notify('item/reasoning/summaryTextDelta', { itemId: 'r', summaryIndex: 0, delta: 'one' });
  item({ type: 'reasoning', id: 'r', summary: ['one', 'two'] });
  assert.equal(events.flatMap(e => e.type === 'thinking_delta' ? [e.delta] : []).join(''), 'one\n\ntwo');
});

test('history retains image-only messages and token usage; model catalog includes extended efforts', async t => {
  const { bridge, responses } = setup(t);
  responses['thread/read'] = { thread: { tokenUsage: { last: { totalTokens: 333 } }, turns: [
    { items: [{ type: 'userMessage', content: [{ type: 'localImage', path: 'one.png' }] }] },
  ] } };
  responses['model/list'] = { data: [{ id: 'astra', supportedReasoningEfforts: ['none', 'ultra', 'persistent'] }] };
  const history = await bridge.loadSession('root');
  assert.equal(history.metrics?.currentContext, 333);
  assert.deepEqual(history.messages[0].images, ['one.png']);
  assert.deepEqual((await bridge.listModels())[0].supportedEfforts, ['none', 'ultra', 'persistent']);
});

test('network changes spare a live turn and release an idle thread before the next send', async t => {
  let address = '10.0.0.1';
  t.mock.method(os, 'networkInterfaces', () => ({ en0: [{ family: 'IPv4', internal: false, address }] }));
  const { bridge, calls, finish } = setup(t);
  await bridge.sendPrompt(prompt);
  address = '10.0.0.2';
  networkWatch.check();
  assert.equal(bridge.getActiveThreadCount(), 1);
  finish();
  address = '10.0.0.3';
  assert.ok((await bridge.sendPrompt(prompt)).ok);
  assert.deepEqual(calls.filter(c => c.method.startsWith('thread/')).map(c => c.method),
    ['thread/start', 'thread/unsubscribe', 'thread/resume']);
});

test('revert uses child turn announced before spawn, and never reverts a legacy thread', async t => {
  const { bridge, calls, item, notify, finish, responses } = setup(t);
  await bridge.sendPrompt(prompt);
  notify('turn/started', { threadId: 'child', turn: { id: 'child-turn' } });
  item({ type: 'subAgentActivity', id: 'task', agentThreadId: 'child', kind: 'started' });
  item({ type: 'commandExecution', processId: 'terminal', id: 'cmd' }, 'child', 'item/started');
  finish();
  responses['thread/read'] = { thread: { id: 'root', historyMode: 'legacy' } };
  await assert.rejects(bridge.revertThread('root', 'keep'), /legacy history/);
  assert.deepEqual(calls.slice(-3), [
    { method: 'turn/interrupt', params: { threadId: 'child', turnId: 'child-turn' } },
    { method: 'thread/backgroundTerminals/terminate', params: { threadId: 'child', processId: 'terminal' } },
    { method: 'thread/read', params: { threadId: 'root', includeTurns: false } },
  ]);
});

test('no-op revert is safe to retry and repeated cursors cannot cause an infinite loop', async t => {
  const { bridge, calls, responses } = setup(t);
  responses['thread/read'] = { thread: { id: 'root', historyMode: 'paginated' } };
  responses['thread/turns/list'] = { data: [{ id: 'kept' }] };
  await bridge.revertThread('root', 'kept');
  responses['thread/turns/list'] = { data: [], nextCursor: 'stuck' };
  await assert.rejects(bridge.revertThread('root', 'missing'), /repeated a cursor/);
  assert.ok(!calls.some(c => c.method === 'thread/revert'));
});

test('viewed thread expires at an explicit twenty-minute TTL', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2000 });
  const { bridge, finish } = setup(t, 1_200_000);
  await bridge.sendPrompt(prompt);
  finish();
  t.mock.timers.tick(1_199_999);
  assert.equal(bridge.getActiveThreadCount(), 1);
  t.mock.timers.tick(1);
  assert.equal(bridge.getActiveThreadCount(), 0);
});
