import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { paneTerminalHost } from '../electron/plugins/pane-terminal';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgyPluginBridge, DEFAULT_AUTO_COMPACT_THRESHOLD_K, resolveModelWithEffort } from '../electron/plugins/agent-agy/bridge';
import { parseAgyDaemonKey } from '../electron/plugins/agent-agy/agentProfiles';
import { resolveCodexBinary } from '../electron/plugins/agent-codex/rpcClient';
import { CodexPluginBridge, DEFAULT_CODEX_IDLE_TTL_MS, VIEWED_CODEX_IDLE_TTL_MS } from '../electron/plugins/agent-codex/bridge';
import { withProfileProbe } from '../electron/plugins/agent-codex/quota';
import { PiBridge } from '../electron/plugins/agent-pi/bridge';
import { ClaudePluginBridge, DEFAULT_CLAUDE_IDLE_TTL_MS } from '../electron/plugins/agent-claude/bridge';
import { useChatSessionStore } from '../src/plugins/pane-chat/chatStore';
import { AGENT_AGY_MANIFEST } from '../src/plugins/agent-agy/manifest';
import { AGENT_CODEX_MANIFEST } from '../src/plugins/agent-codex/manifest';
import { FALLBACK_CODEX_MODELS } from '../src/plugins/agent-codex/types';
import { AGENT_ORCHESTRATOR_MANIFEST } from '../src/plugins/agent-orchestrator/manifest';
import { AGENT_PI_MANIFEST } from '../src/plugins/agent-pi/manifest';
import { useLayoutStore } from '../src/kernel/client/layoutStore';

test('new chats use direct agent defaults and Pi requires opt-in', () => {
  const field = (manifest: typeof AGENT_AGY_MANIFEST, key: string) => manifest.configSchema?.find(f => f.key === key);
  assert.equal(field(AGENT_AGY_MANIFEST, 'defaultAgentProfile')?.defaultValue, 'default');
  assert.equal(field(AGENT_ORCHESTRATOR_MANIFEST, 'orchestrationMode')?.defaultValue, 'solo');
  assert.equal(AGENT_PI_MANIFEST.defaultEnabled, false);
  const effort = field(AGENT_CODEX_MANIFEST, 'defaultEffort');
  assert.equal(effort?.defaultValue, 'default');
  assert.ok(effort?.options?.some(option => option.value === 'persistent'));
  assert.ok(FALLBACK_CODEX_MODELS.find(m => m.value === 'gpt-6.3-astra')?.supportedEfforts?.includes('persistent'));
});

test('configured and standalone Codex binaries precede app bundles', t => {
  const local = path.join(os.homedir(), '.local/bin/codex');
  t.mock.method(fs, 'existsSync', (p: string) => p === '/custom' || p === local || p.startsWith('/Applications/'));
  assert.equal(resolveCodexBinary('/custom'), '/custom');
  assert.equal(resolveCodexBinary(), local);
});

test('AGY preserves literal model IDs and reaps the correct daemon key', async t => {
  assert.equal(DEFAULT_AUTO_COMPACT_THRESHOLD_K, 400);
  for (const model of ['gemini-pro-orchestrator-neon', 'other-model']) {
    assert.equal(resolveModelWithEffort(model, 'high', {} as any), model);
  }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const bridge = new AgyPluginBridge({ getConfig: () => ({}), emit() {}, quota: {} } as any);
  const internals = bridge as any;
  const killed: string[] = [];
  const key = 'sandbox:default';
  assert.equal(parseAgyDaemonKey(key).sandbox, true);
  for (const id of [key, 'default:lean', 'default:default']) {
    internals.daemons.set(id, { key: id, pending: new Map(), proc: { kill() { killed.push(id); } } });
    internals.tabBindings.set(id, { daemonKey: id, sessionId: id, tabSessionId: id });
    await bridge.closeSession(id);
  }
  assert.deepEqual(killed, [key]);
  t.mock.timers.tick(300_000);
  assert.deepEqual(killed, [key, 'default:lean']);
  bridge.dispose();
});

test('Codex Astra respects model defaults and releases the last app-server after unsubscribe', async () => {
  const calls: string[] = [];
  let notify: any;
  let params: any;
  const bridge = new CodexPluginBridge({
    idleTtlMs: 15,
    getConfig: () => ({ cliPath: '', codexHome: '/nonexistent-test-home', defaultModel: 'default', defaultEffort: 'default', localPermission: 'auto' }),
    emit() {},
    createClient(opts) {
      notify = opts.onNotification;
      return {
        isAlive: true, async ensureStarted() {},
        async request(method: string, input: unknown) {
          calls.push(method);
          if (method === 'thread/start') return { thread: { id: 'thread' } };
          if (method === 'turn/start') { params = input; return { turn: { id: 'turn' } }; }
          if (method === 'model/list') return { data: [{ id: 'gpt-6.3-astra', contextWindow: 301000 }] };
          return {};
        },
        dispose() { calls.push('dispose'); },
      } as any;
    },
  });
  try {
    const result = await bridge.sendPrompt({ tabSessionId: 'tab', prompt: 'hello', cwd: process.cwd(),
      model: 'gpt-6.3-astra', effort: 'default', mode: 'auto', agyConversationId: null });
    assert.equal(result.ok, true);
    assert.ok(!('effort' in params));
    assert.equal((bridge as any).tabToThread.get('tab').contextWindow, 272_000);
    await bridge.listModels(true);
    assert.equal((bridge as any).contextWindowFor('gpt-6.3-astra'), 301000);
    notify('turn/started', { threadId: 'thread', turn: { id: 'turn' } });
    notify('turn/completed', { threadId: 'thread', turn: { id: 'turn', status: 'completed' } });
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.deepEqual(calls.slice(-2), ['thread/unsubscribe', 'dispose']);
  } finally { bridge.dispose(); }
});

test('history and quota probes share two slots', async () => {
  let count = 0, peak = 0;
  await Promise.all(Array.from({ length: 8 }, () => withProfileProbe(async () => {
    peak = Math.max(peak, ++count);
    await new Promise(resolve => setImmediate(resolve));
    count--;
  })));
  assert.equal(peak, 2);
});

test('Pi keeps open tabs until last close and expires catalog-only runners', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100 });
  const bridge = new PiBridge({} as any, () => {}, async () => {}) as any;
  const sent: string[] = [];
  const runner = { profile: { id: 'p' }, ready: true, steering: new Map(),
    child: { send: (msg: any) => sent.push(msg.tab), kill: () => sent.push('kill') } };
  bridge.runners.set('p', runner);
  const idle = { profileId: 'p', conversationId: 'saved', opened: true, lastActiveAt: Date.now() };
  bridge.tabs.set('first', idle);
  bridge.tabs.set('last', { ...idle });
  bridge.scheduleIdle(runner);
  t.mock.timers.tick(86_400_000);
  assert.deepEqual(sent, []);
  bridge.close('first');
  assert.deepEqual(sent, ['first']);
  bridge.close('last');
  assert.deepEqual(sent, ['first', 'last', 'kill']);
  assert.equal(bridge.runners.size, 0);

  const catalog = { ...runner, stopWhenIdle: false };
  bridge.runners.set('p', catalog);
  bridge.scheduleIdle(catalog);
  t.mock.timers.tick(1_799_999);
  assert.equal(bridge.runners.size, 1);
  t.mock.timers.tick(1);
  assert.equal(bridge.runners.size, 0);
  assert.equal(sent.at(-1), 'kill');
});

test('Pi releases idle open tabs without interrupting an approval, then stops the runner', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100 });
  const bridge = new PiBridge({} as any, () => {}, async () => {}, undefined, undefined, undefined, 900_000) as any;
  const sent: string[] = [];
  const runner = { profile: { id: 'p' }, ready: true, steering: new Map(),
    child: { send: (msg: any) => sent.push(msg.tab), kill: () => sent.push('kill') } };
  bridge.runners.set('p', runner);
  const idle = { profileId: 'p', conversationId: 'saved', opened: true, lastActiveAt: Date.now() };
  const waiting = { ...idle, active: { permissions: [{}], runner } };
  bridge.tabs.set('idle', idle);
  bridge.tabs.set('waiting', waiting);
  bridge.scheduleIdle(runner);
  t.mock.timers.tick(900_000);
  assert.deepEqual(sent, ['idle']);
  assert.equal(bridge.tabs.get('idle').conversationId, 'saved');
  bridge.tabs.set('waiting', { ...idle, released: false, lastActiveAt: Date.now() });
  bridge.scheduleIdle(runner);
  t.mock.timers.tick(900_000);
  assert.deepEqual(sent, ['idle', 'waiting', 'kill']);
  assert.equal(bridge.runners.size, 0);
});

test('Claude embeds local raster data and retains unsupported path references', t => {
  const file = path.join(process.cwd(), 'test-image.png');
  const prompt = (ClaudePluginBridge.prototype as any).formatPrompt;
  const stat = t.mock.method(fs, 'statSync', () => ({ size: 3, isFile: () => true }));
  const read = t.mock.method(fs, 'readFileSync', () => 'YWJj');
  try {
    assert.deepEqual(prompt({ prompt: 'look', images: [file, '/tmp/a.pdf'] }), [
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YWJj' } },
      { type: 'text', text: '[첨부 파일: /tmp/a.pdf]\n\nlook' },
    ]);
  } finally { stat.mock.restore(); read.mock.restore(); }
});

test('open workers and threads do not expire by default', () => {
  assert.equal(DEFAULT_CLAUDE_IDLE_TTL_MS, 0);
  assert.equal(DEFAULT_CODEX_IDLE_TTL_MS, 0);
  assert.equal(VIEWED_CODEX_IDLE_TTL_MS, 0);
});

test('chat LRU keeps visible, active, queued and attention tabs plus ten recent inactive tabs', () => {
  const store = useChatSessionStore;
  const ids = ['active', 'run', 'permission', 'question', 'queue', 'old', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k'];
  const messages = Object.fromEntries(ids.map(sid => [sid, [{ id: sid, text: sid, turnContext: {} }]]));
  store.setState({ messagesBySession: messages, runningSessions: { run: true }, permissionPrompts: { permission: {} },
    questionPrompts: { question: {} }, queuedPromptsBySession: { queue: [{}] },
    unflushedTurnBySession: { old: 'old' } } as any);
  store.getState().evictInactiveSessions(new Set(['active', 'a']), 11);
  store.getState().evictInactiveSessions(new Set(['active']));
  assert.deepEqual(Object.keys(store.getState().messagesBySession), [...ids.slice(0, 5), 'a', ...ids.slice(8)]);
  assert.equal(store.getState().unflushedTurnBySession.old, undefined);
});

test('slash command mirror follows focused adapter and never inherits AGY commands', () => {
  const store = useChatSessionStore;
  store.getState().setCallbacks({} as any);
  const focus = (adapterId: string) => useLayoutStore.setState({ focusedGroupId: 'g',
    groups: { g: { id: 'g', activeTabId: 't', tabs: [{ id: 't', paneType: 'chat', state: { sessionId: 'active', adapterId } }] } } } as any);
  focus('agent-agy');
  const commands = [{ name: 'agy-only', description: '' }];
  const codex = [{ name: 'codex-only', description: '' }];
  store.getState().handleAgentEvent({ type: 'commands_update', adapterId: 'agent-codex', commands: codex });
  store.getState().handleAgentEvent({ type: 'commands_update', commands });
  assert.deepEqual(store.getState().availableCommands, commands);
  for (const id of ['agent-codex', 'agent-claude', 'agent-pi']) {
    focus(id);
    assert.deepEqual(store.getState().availableCommands, id === 'agent-codex' ? codex : []);
    if (id === 'agent-codex') {
      store.getState().handleAgentEvent({ type: 'commands_update', adapterId: id, commands: [] });
      assert.deepEqual(store.getState().availableCommands, []);
    }
  }
  focus('agent-agy');
  assert.deepEqual(store.getState().availableCommands, commands);
  store.getState().setCallbacks(null);
});

test('reactivating an evicted tab immediately reloads its transcript', async () => {
  const store = useChatSessionStore;
  const state = { sessionId: 'cold', adapterId: 'agent-codex', externalSessionId: 'thread' };
  store.setState({ messagesBySession: { cold: [] } });
  store.getState().evictInactiveSessions(new Set(), 0);
  assert.equal(store.getState().messagesBySession.cold, undefined);
  store.getState().setCallbacks({
    findTabBySessionId: () => ({ state }),
    invokeRpc: async () => ({ messages: [{ role: 'assistant', id: 'disk', text: 'restored' }] }),
  } as any);
  try {
    useLayoutStore.setState({ focusedGroupId: 'g', groups: {
      g: { id: 'g', activeTabId: 't', tabs: [{ id: 't', paneType: 'chat', state }] },
    } } as any);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(store.getState().messagesBySession.cold[0].text, 'restored');
  } finally {
    store.getState().setCallbacks(null);
  }
});

test('terminal reaps broken pipes, finalizes confirmed exits once and ignores stale closes', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const prior = Object.getOwnPropertyDescriptor(globalThis, '__dirname');
  Object.defineProperty(globalThis, '__dirname', { configurable: true, value: process.cwd() });
  const helper = () => Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    exitCode: null as number | null, signalCode: null, killed: false, kill: t.mock.fn(),
  });
  const procs: ReturnType<typeof helper>[] = [];
  const spawn = t.mock.method(childProcess, 'spawn', () => {
    const proc = helper();
    procs.push(proc);
    return proc;
  });
  syncBuiltinESMExports();
  const exits: any[] = [];
  let create!: (request: { terminalId: string }) => { ok: boolean };
  let dispose!: () => void;
  t.after(() => {
    dispose?.();
    spawn.mock.restore();
    syncBuiltinESMExports();
    if (prior) Object.defineProperty(globalThis, '__dirname', prior);
    else Reflect.deleteProperty(globalThis, '__dirname');
  });
  paneTerminalHost.activate({
    rpc: { onNotify() {}, handle(id: string, fn: typeof create) {
      if (id === 'pane-terminal:create') create = fn;
    } },
    scope: { onDispose(fn: () => void) { dispose = fn; } },
    bus: { publish(_: string, event: unknown) { exits.push(event); } },
  } as never);
  const attach = () => assert.equal(create({ terminalId: 'tab' }).ok, true);
  attach();
  procs[0].stdin.emit('error', Error('EPIPE'));
  procs[0].stdin.destroy();
  t.mock.timers.tick(60_000);
  assert.deepEqual(procs[0].kill.mock.calls[0].arguments, ['SIGTERM']);
  attach();
  procs[1].stdin.destroy();
  attach();
  assert.equal(procs[1].kill.mock.callCount(), 1);
  procs[1].emit('close', 0);
  procs[2].killed = true;
  t.mock.timers.tick(60_000);
  attach();
  assert.equal(procs.length, 3);
  assert.equal(exits.length, 0);
  procs[2].exitCode = 7;
  t.mock.timers.tick(60_000);
  assert.equal(exits.length, 1);
  assert.equal(exits[0].code, 7);
  assert.equal(exits[0].exitCode, 7);
  procs[2].emit('close', 7);
  attach();
  procs[3].emit('error', Error('spawn failed'));
  procs[3].emit('close', -1);
  assert.deepEqual(exits.map(e => [e.type, e.terminalId, e.code]), [['exit', 'tab', 7], ['exit', 'tab', -1]]);
});
