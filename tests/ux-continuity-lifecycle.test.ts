import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { useLayoutStore as layout } from '../src/kernel/client/layoutStore';
import type { DeskClientContext, PaneTypeDefinition } from '../src/kernel/shared/types';
import { paneWebviewClient } from '../src/plugins/pane-webview';
import { useSlotRegistry } from '../src/kernel/client/slotRegistry';
import { paneChatClientPlugin } from '../src/plugins/pane-chat/client';
import { type ChatTabState, useChatSessionStore as chat } from '../src/plugins/pane-chat/chatStore';
import { formatElapsedKo } from '../src/plugins/pane-chat/AssistantTurnView';

test('webview registration keeps group tabs mounted and allows only manual hibernation', async () => {
  const definitions: PaneTypeDefinition[] = [];
  await paneWebviewClient.activate({
    panes: { registerType: (def: PaneTypeDefinition) => definitions.push(def) },
    bus: { subscribe() {} },
    commands: { register() {} },
    slots: { register() {} },
  } as unknown as DeskClientContext);
  const webview = definitions.find(def => def.type === 'webview');
  assert.equal(webview?.keepAlive, 'group');
  assert.deepEqual(webview?.hibernation, { policy: 'manual' });
});

async function activateChat(t: TestContext, prompt?: Promise<unknown>) {
  const calls: string[] = [];
  let receive!: (event: { payload: unknown }) => void;
  const disposers: Array<() => void> = [];
  t.after(() => {
    for (const dispose of disposers.reverse()) dispose();
    chat.setState(chat.getInitialState(), true);
    layout.getState().flushPersist();
    layout.setState(layout.getInitialState(), true);
  });
  await paneChatClientPlugin.activate({
    panes: { registerType(def: PaneTypeDefinition) {
      disposers.push(useSlotRegistry.getState().registerPaneType('pane-chat', def));
    } },
    scope: { onDispose: (dispose: () => void) => disposers.push(dispose) },
    config: { get: () => ({ confirmCloseRunning: false }) },
    services: {
      getAll: () => [{ impl: { id: 'agent-agy', capabilities: { steering: true } } }],
      whenAvailable() {}, provide() {},
    },
    bus: { subscribe(channel: string, handler: typeof receive) {
      if (channel === 'agent:event') receive = handler;
      return () => {};
    } },
    commands: { register() {} },
    slots: { register() {} },
    rpc: { async invoke(method: string) {
      calls.push(method);
      if (method === 'agent-agy:prompt.send') return prompt;
    } },
  } as unknown as Parameters<typeof paneChatClientPlugin.activate>[0]);
  return { calls, emit: (payload: unknown) => receive({ payload }) };
}

function mountChat(sessionId: string, delegatedObserver = false) {
  const state: ChatTabState = {
    sessionId, delegatedObserver, adapterId: 'agent-agy', externalSessionId: null,
    agyConversationId: null, cwd: '/', model: 'test', effort: '', mode: 'auto',
  };
  const tab = { id: 'tab', title: 'Chat', paneType: 'chat', ownerPluginId: 'pane-chat', state };
  layout.setState({ focusedGroupId: 'g', groups: { g: { id: 'g', activeTabId: tab.id, tabs: [tab] } } });
  return state;
}

test('focus changes retain all 15 open transcripts; cleanup releases only the closed session', async t => {
  const { calls } = await activateChat(t);
  const tabs = Array.from({ length: 15 }, (_, i) => ({
    id: 'tab-' + i, title: 'Chat', paneType: 'chat', ownerPluginId: 'pane-chat',
    state: { sessionId: 'session-' + i },
  }));
  const messages = Object.fromEntries(tabs.map(({ state: { sessionId: id } }) =>
    [id, [{ id, role: 'assistant' as const, text: id, createdAt: 1 }]]));
  layout.setState({ focusedGroupId: 'g', groups: { g: { id: 'g', activeTabId: tabs[0].id, tabs } } });
  chat.setState({ messagesBySession: messages });
  for (const tab of tabs) {
    layout.getState().setActiveTab('g', tab.id);
    assert.equal(chat.getState().messagesBySession, messages);
  }

  const closed = tabs[0].state.sessionId;
  chat.setState({
    runningSessions: { [closed]: true },
    unflushedTurnBySession: { [closed]: 'turn' },
    syncGenerationBySession: { [closed]: 1 },
    keepHistoryBySession: { [closed]: true },
  });
  await layout.getState().closeTab('g', tabs[0].id);
  assert.ok(calls.includes('agent-agy:sessions.close'));
  for (const [key, value] of Object.entries(chat.getState())) {
    if (value && typeof value === 'object') assert.ok(!Object.hasOwn(value, closed), key);
  }
  for (const { state: { sessionId } } of tabs.slice(1)) {
    assert.equal(chat.getState().messagesBySession[sessionId], messages[sessionId]);
  }
});

test('closing a delegated observer releases transcripts but keeps worker approvals live', async t => {
  const { calls, emit } = await activateChat(t);
  const sid = 'orch-child-1';
  mountChat(sid, true);
  const request = { requestId: 'first', toolName: 'read', title: 'Read', argsSummary: '', options: [] };
  emit({ type: 'permission_request', tabSessionId: sid, request });
  emit({ type: 'text_delta', tabSessionId: sid, delta: 'observed' });
  assert.ok(chat.getState().messagesBySession[sid]?.length);
  await layout.getState().closeTab('g', 'tab');
  assert.deepEqual(calls, ['agent-agy:sessions.unwatch']);
  assert.ok(!Object.hasOwn(chat.getState().messagesBySession, sid));
  assert.deepEqual(chat.getState().permissionPrompts[sid], request);

  emit({ type: 'assistant_chunk', tabSessionId: sid, text: 'unobserved' });
  // Also exercise the renderer's native assistant chunk event.
  emit({ type: 'text_delta', tabSessionId: sid, delta: 'unobserved' });
  emit({ type: 'metrics', tabSessionId: sid, metrics: {
    conversationId: sid, model: 'test', invocations: 1, currentContext: 1, contextWindow: 100,
    usedPct: 1, lastCacheRead: 0, lastInputTokens: 1, lastCacheHitPct: 0, lastCallAt: null,
    lastTurnTokens: 1, lastTurnCalls: 1, lastTurnOutput: 1, tokPerSec: null, sessionCumulative: 1,
    overallCacheHitPct: 0, toolDeltas: [], recentTurns: [], quotaBuckets: [], quotaUpdatedAt: null,
  } });
  assert.ok(!Object.hasOwn(chat.getState().messagesBySession, sid));
  assert.ok(!Object.hasOwn(chat.getState().metricsBySession, sid));
  emit({ type: 'permission_request', tabSessionId: sid, request: { ...request, requestId: 'next' } });
  assert.equal(chat.getState().permissionPrompts[sid].requestId, 'next');
  emit({ type: 'permission_cleared', tabSessionId: sid, requestId: 'next' });
  assert.ok(!Object.hasOwn(chat.getState().permissionPrompts, sid));
});

for (const delivery of ['follow_up', 'steer'] as const) {
  for (const result of [new Error('late'), { ok: false, authRequired: true }, { ok: false, steerRefused: 'turn_conflict' }, { ok: true, turnId: 'late' }]) {
    test('closed ' + delivery + ' ignores late RPC ' + (result instanceof Error ? 'rejection' : JSON.stringify(result)), async t => {
      let settle!: () => void;
      const pending = new Promise((resolve, reject) => {
        settle = () => result instanceof Error ? reject(result) : resolve(result);
      });
      const { calls } = await activateChat(t, pending);
      const sid = 'pending';
      const state = mountChat(sid);
      if (delivery === 'steer') {
        chat.setState({ runningSessions: { [sid]: true }, activeTurnIdBySession: { [sid]: 'turn' } });
      }
      const sent = chat.getState().sendPrompt('g', 'tab', state, 'hello', undefined, delivery);
      assert.ok(calls.includes('agent-agy:prompt.send'));
      await layout.getState().closeTab('g', 'tab');
      settle();
      await sent;
      for (const [key, value] of Object.entries(chat.getState())) {
        if (value && typeof value === 'object') assert.ok(!Object.hasOwn(value, sid), key);
      }
    });
  }
}

test('elapsed labels hide sub-second durations and preserve Korean rounding and units', () => {
  assert.equal(formatElapsedKo(-1), '');
  assert.equal(formatElapsedKo(999), '');
  assert.equal(formatElapsedKo(1000), '1초');
  assert.equal(formatElapsedKo(3000), '3초');
  assert.equal(formatElapsedKo(11_500), '12초');
  assert.equal(formatElapsedKo(60_000), '1분');
  assert.equal(formatElapsedKo(65_000), '1분 5초');
});
