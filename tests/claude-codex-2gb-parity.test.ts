import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agentAgyHostPlugin } from '../electron/plugins/agent-agy/host';
import { AgyQuotaService } from '../electron/plugins/agent-agy/quota';
import { AGY_RPC } from '../src/plugins/agent-agy/types';
import type { AgentAdapterHostService } from '../src/shared/agentProtocol';
import assert from 'node:assert/strict';
import test from 'node:test';
import { ClaudePluginBridge, DEFAULT_CLAUDE_IDLE_TTL_MS } from '../electron/plugins/agent-claude/bridge';
import { DEFAULT_CODEX_IDLE_TTL_MS, VIEWED_CODEX_IDLE_TTL_MS } from '../electron/plugins/agent-codex/bridge';
import { useChatSessionStore } from '../src/plugins/pane-chat/chatStore';
import { AgyPluginBridge, DEFAULT_AGY_IDLE_TTL_MS, ANTIGRAVITY_IDLE_TIMEOUT_MS } from '../electron/plugins/agent-agy/bridge';
import { AgyProcessLineage } from '../electron/plugins/agent-agy/processLineage';
import { DEFAULT_PI_IDLE_TTL_MS } from '../electron/plugins/agent-pi/bridge';

test('open engine sessions have no default idle expiry; AGY still detects stalled responses', () => {
  assert.equal(ANTIGRAVITY_IDLE_TIMEOUT_MS, 30 * 60_000);
  assert.equal(DEFAULT_AGY_IDLE_TTL_MS, 0);
  assert.equal(DEFAULT_PI_IDLE_TTL_MS, 0);
  assert.equal(DEFAULT_CLAUDE_IDLE_TTL_MS, 0);
  assert.equal(DEFAULT_CODEX_IDLE_TTL_MS, 0);
  assert.equal(VIEWED_CODEX_IDLE_TTL_MS, 0);
});

test('AGY warmup waits for ACP startup and tolerates an unavailable CLI', async t => {
  const bridge = new AgyPluginBridge({ getConfig: () => ({}), emit() {}, quota: {} } as any);
  t.after(() => bridge.dispose());
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const daemon = t.mock.method(bridge as any, 'ensureDaemon', () => pending);
  let done = false;
  const startup = bridge.warmup().then(() => { done = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(done, false);
  finish();
  await startup;
  assert.equal(done, true);
  daemon.mock.mockImplementation(async () => { throw Error('CLI unavailable'); });
  await bridge.warmup();
});

test('AGY keeps idle bindings and bounds saved bindings and close generations', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100 });
  const bridge = new AgyPluginBridge({ getConfig: () => ({}), emit() {}, quota: {} } as any) as any;
  t.after(() => bridge.dispose());
  const binding = { tabSessionId: 'open', sessionId: 'saved', cwd: process.cwd(), inFlightPrompts: 0,
    postSettleHoldTimer: null, deferredDoneInfo: null, boundary: { settle() {} } };
  bridge.tabBindings.set('open', binding);
  bridge.scheduleBindingIdleReap(binding);
  t.mock.timers.tick(86_400_000);
  assert.equal(bridge.tabBindings.get('open'), binding);
  for (let i = 0; i < 257; i++) {
    await bridge.closeSession('closed-' + i);
    bridge.saveEvictedBinding({ ...binding, tabSessionId: 'saved-' + i });
  }
  assert.equal(bridge.evictedBindings.size, 64);
  assert.equal(bridge.evictedBindings.keys().next().value, 'saved-193');
  bridge.saveEvictedBinding({ ...binding, tabSessionId: 'saved-193' });
  bridge.saveEvictedBinding({ ...binding, tabSessionId: 'saved-257' });
  assert.ok(bridge.evictedBindings.has('saved-193'));
  assert.ok(!bridge.evictedBindings.has('saved-194'));
  assert.equal(bridge.tabCloseGen.size, 256);
  assert.equal(bridge.tabCloseGen.keys().next().value, 'closed-1');
});

test('AGY retains departed group and session leaders only while children reference them', () => {
  const pid = process.pid + 100;
  const lineage = new AgyProcessLineage(pid);
  const leader = { pid, ppid: 1, pgid: pid, sid: pid, startedMs: 1, zombie: false };
  const child = { ...leader, pid: pid + 1, startedMs: 2 };
  lineage.observe([leader, child]);
  lineage.observe([child]);
  const sibling = { ...child, pid: pid + 2 };
  assert.deepEqual(lineage.observe([sibling]).live, [sibling]);
  assert.ok(lineage['groups'].has(pid));
  assert.ok(lineage['sessions'].has(pid));
  lineage.observe([{ ...sibling, zombie: true }]);
  assert.equal(lineage['groups'].size, 0);
  assert.equal(lineage['sessions'].size, 0);
  assert.deepEqual(lineage.observe([child]).live, []);
});

for (const next of ['default', 'medium'] as const) {
  test(`Claude high → ${next} selects resume only when clearing effort`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100 });
    const runs: Record<string, unknown>[] = [];
    const efforts: unknown[] = [];
    const sdk = {
      query({ prompt, options }: { prompt: AsyncIterable<unknown>; options: Record<string, unknown> }) {
        runs.push(options);
        return {
          async initializationResult() { return { models: [] }; },
          async applyFlagSettings(flags: Record<string, unknown>) {
            if ('effortLevel' in flags) efforts.push(flags.effortLevel);
          },
          async *[Symbol.asyncIterator]() {
            for await (const _ of prompt) {
              yield { type: 'result', subtype: 'success', result: 'ok', session_id: options.resume ?? options.sessionId };
            }
          },
          close() {},
        };
      },
    };
    const bridge = new ClaudePluginBridge({
      getConfig: () => ({ defaultModel: 'default', defaultEffort: 'default', localPermission: 'auto', configDir: '', cliPath: '' }),
      quota: { getCachedSnapshot: () => ({ buckets: [] }), getInflightModelsPromise: () => null } as any,
      sdkLoader: async () => sdk,
      emit() {},
    });
    t.after(() => bridge.dispose());
    const close = t.mock.method(bridge, 'closeWorker');
    const req = { tabSessionId: 'tab', agyConversationId: null, cwd: process.cwd(),
      model: 'sonnet', prompt: 'hello', mode: 'auto' as const };
    assert.ok((await bridge.sendPrompt({ ...req, effort: 'high' })).ok);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(runs[0].effort, 'high');
    assert.ok(runs[0].sessionId);
    t.mock.timers.tick(86_400_000);
    assert.equal(close.mock.callCount(), 0);
    assert.ok((await bridge.sendPrompt({ ...req, effort: next })).ok);
    if (next === 'default') {
      assert.deepEqual(close.mock.calls.map(c => c.arguments), [['tab', { preserveSession: true }]]);
      assert.equal(runs.length, 2);
      assert.equal(runs[1].resume, runs[0].sessionId);
      assert.ok(!('effort' in runs[1]));
      assert.deepEqual(efforts, []);
    } else {
      assert.equal(close.mock.callCount(), 0);
      assert.equal(runs.length, 1);
      assert.deepEqual(efforts, ['medium']);
    }
  });
}

test('chat keeps ten inactive transcripts and evicts the oldest on the eleventh', t => {
  const store = useChatSessionStore;
  const initial = store.getState();
  t.after(() => store.setState(initial, true));
  const ids = Array.from({ length: 11 }, (_, i) => 'inactive-' + i);
  for (const count of [10, 11]) {
    store.setState({ messagesBySession: Object.fromEntries(ids.slice(0, count).map(id => [id, []])) });
    store.getState().evictInactiveSessions(new Set());
    assert.deepEqual(Object.keys(store.getState().messagesBySession), ids.slice(count - 10, count));
  }
});

test('AGY preserves group and session ownership across an unreadable descendant', () => {
  const pid = process.pid + 100;
  const lineage = new AgyProcessLineage(pid);
  const leader = { pid, ppid: 1, pgid: pid, sid: pid, startedMs: 1, zombie: false };
  const child = { ...leader, pid: pid + 1, ppid: pid, startedMs: 2 };
  lineage.observe([leader, child]);
  assert.deepEqual(lineage.observe({ entries: [], unreadable: [child.pid] }).unresolved, [child.pid]);
  assert.ok(lineage['groups'].has(pid));
  assert.ok(lineage['sessions'].has(pid));
  lineage.observe([]);
  assert.equal(lineage['groups'].size, 0);
  assert.equal(lineage['sessions'].size, 0);
  assert.equal(lineage['memberMeta'].size, 0);
});

test('AGY cannot resurrect an opening tab after close generation churn', async t => {
  const bridge = new AgyPluginBridge({ getConfig: () => ({}), emit() {}, quota: {} } as any);
  t.after(() => bridge.dispose());
  let ready!: (daemon: unknown) => void;
  const pending = new Promise(resolve => { ready = resolve; });
  t.mock.method(bridge as any, 'ensureDaemon', () => pending);
  const result = bridge.sendPrompt({ tabSessionId: 'A', prompt: 'hello', cwd: process.cwd() } as any);
  assert.ok(bridge['openingTabs'].has('A'));
  await bridge.closeSession('A');
  for (let i = 0; i < 320; i++) await bridge.closeSession(String(i));
  assert.equal(bridge['tabCloseGen'].get('A'), 1);
  assert.equal(bridge['tabCloseGen'].size, 256);
  ready({ profileMcp: new Set(), agentVersion: null });
  assert.deepEqual(await result, { ok: false, error: '세션이 종료되었습니다.' });
  assert.equal(bridge['tabBindings'].has('A'), false);
});

test('AGY shares pending models and version subprocesses and releases completed probes', async t => {
  const calls: string[] = [];
  const exec = t.mock.method(childProcess, 'execFile', (_: string, args: string[], opts: any, cb: Function) => {
    calls.push(args[0]);
    if (args[0] === '--version') assert.equal(opts.timeout, 2000);
    queueMicrotask(() => cb(null, args[0] === '--version' ? '1.2.3\n' : ''));
  });
  syncBuiltinESMExports();
  t.after(() => { exec.mock.restore(); syncBuiltinESMExports(); });
  const bridge = new AgyPluginBridge({
    getConfig: () => ({}), emit() {}, quota: {}, resolveBinary: () => 'agy', persistSideEffects: false,
  } as any);
  t.after(() => bridge.dispose());
  const [a, b, v1, v2] = await Promise.all([
    bridge.listModels(), bridge.listModels(), bridge.detectVersionAsync(), bridge.detectVersionAsync(),
  ]);
  assert.deepEqual(a, b);
  assert.deepEqual([v1, v2], ['1.2.3', '1.2.3']);
  assert.deepEqual(calls, ['models', '--version']);
  await bridge.listModels();
  await bridge.detectVersionAsync();
  assert.deepEqual(calls, ['models', '--version', 'models']);
});

for (const scenario of ['warmup', 'timeout', 'dispose']) {
  test('AGY host shares startup gate: ' + scenario, async t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-startup-'));
    const prior = Object.getOwnPropertyDescriptor(globalThis, '__dirname');
    const previous = process.env.AGY_GEMINI_DIR;
    const disposers: Array<() => void> = [];
    const dispose = () => { for (const fn of disposers.splice(0).reverse()) fn(); };
    t.after(() => {
      dispose();
      if (prior) Object.defineProperty(globalThis, '__dirname', prior);
      else Reflect.deleteProperty(globalThis, '__dirname');
      if (previous === undefined) delete process.env.AGY_GEMINI_DIR;
      else process.env.AGY_GEMINI_DIR = previous;
      fs.rmSync(home, { recursive: true, force: true });
    });
    Object.defineProperty(globalThis, '__dirname', { configurable: true, value: home });
    process.env.AGY_GEMINI_DIR = path.join(home, '.gemini');
    t.mock.method(os, 'homedir', () => home);
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100 });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const warmup = t.mock.method(AgyPluginBridge.prototype, 'warmup', () => pending);
    let activeProbes = 0;
    let maxActiveProbes = 0;
    const trackProbe = async <T>(value: T) => {
      activeProbes += 1;
      maxActiveProbes = Math.max(maxActiveProbes, activeProbes);
      await new Promise(resolve => setImmediate(resolve));
      activeProbes -= 1;
      return value;
    };
    const quota = t.mock.method(AgyQuotaService.prototype, 'fetchLiveQuota', () => trackProbe({ buckets: [] }));
    const cached = t.mock.method(AgyQuotaService.prototype, 'getCachedSnapshot', () => ({ buckets: [] }));
    t.mock.method(AgyQuotaService.prototype, 'startWatcher', () => () => {});
    const models = t.mock.method(AgyPluginBridge.prototype, 'listModels', () => trackProbe([]));
    const probe = t.mock.method(AgyPluginBridge.prototype, 'detectVersionAsync', () => new Promise(() => {}));
    t.mock.method(AgyPluginBridge.prototype, 'detectVersion', () => assert.fail('sync version probe'));
    let service!: AgentAdapterHostService;
    let focus!: () => void;
    let rpcModels!: () => Promise<unknown>;
    await agentAgyHostPlugin.activate({
      config: { get: () => ({}), onChange: () => () => {} },
      scope: { onDispose: (fn: () => void) => disposers.push(fn) },
      host: { onWindowFocus(fn: () => void) { focus = fn; }, registerRuntimeAssetProvider() {} },
      services: { provide(_: string, adapter: AgentAdapterHostService) { service = adapter; } },
      rpc: { handle(id: string, fn: typeof rpcModels) { if (id === AGY_RPC.MODELS_LIST) rpcModels = fn; } },
    } as never);
    focus();
    const requests = [service.getQuota(false), service.listModels(false), rpcModels()];
    cached.mock.mockImplementation(() => ({ buckets: [{}] }));
    assert.deepEqual(await service.getQuota(false), { buckets: [{}] });
    let resolved = false;
    const info = Promise.resolve(service.getRuntimeInfo()).then(value => { resolved = true; return value; });
    const flush = () => new Promise(resolve => setImmediate(resolve));
    await flush();
    assert.equal(resolved, false);
    assert.equal(warmup.mock.callCount(), 1);
    assert.equal(probe.mock.callCount(), 0);
    assert.equal(quota.mock.callCount(), 0);
    assert.equal(models.mock.callCount(), 0);
    if (scenario === 'dispose') dispose();
    if (scenario === 'timeout') {
      t.mock.timers.tick(2_000);
      await flush();
      assert.equal(probe.mock.callCount(), 1);
      t.mock.timers.tick(800);
      await flush();
      assert.equal(resolved, true);
      t.mock.timers.tick(5_199);
      await flush();
      assert.equal(quota.mock.callCount(), 0);
      assert.equal(models.mock.callCount(), 0);
      t.mock.timers.tick(1);
    } else {
      if (scenario === 'warmup') (warmup.mock.calls[0].this as any).cachedVersion = '1.5.22';
      finish();
    }
    await Promise.all(requests);
    await flush();
    await flush();
    const runtime = await info;
    if (scenario === 'warmup') assert.equal(runtime.cliVersion, '1.5.22');
    assert.equal(probe.mock.callCount(), scenario === 'timeout' ? 1 : 0);
    assert.equal(maxActiveProbes, scenario === 'dispose' ? 0 : 1);
    assert.equal(quota.mock.callCount(), scenario === 'dispose' ? 0 : 4);
    assert.equal(models.mock.callCount(), scenario === 'dispose' ? 0 : 2);
  });
}
