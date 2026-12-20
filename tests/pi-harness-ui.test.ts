import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server.edge';
import { PI_ADAPTER } from '../src/plugins/agent-pi/manifest';
import { modelMenuPosition, PiHarnessPicker } from '../src/plugins/pane-chat/ModelPickerPopover';
import { useChatSessionStore as chat, type ChatTabState } from '../src/plugins/pane-chat/chatStore';
import type { AgentSendPromptRequest } from '../src/shared/agentProtocol';
import { PI_HARNESS_MODES, type PiHarnessMode } from '../src/shared/piHarness';
import {
  loadSessionOrchestrationPref as load, restoredPiHarness, saveSessionOrchestrationPref as save,
} from '../src/shared/sessionOrchPrefs';

const uuid = '12345678-1234-4123-8123-123456789abc';
const first = 'pi1:' + 'a'.repeat(24) + ':' + uuid;
const second = 'pi1:' + 'b'.repeat(24) + ':' + uuid;

test('model picker fits both upper and lower split panes without clipping the mode selector', () => {
  const top = modelMenuPosition({ left: 691, top: 244, bottom: 268 }, 920, 740, 148);
  assert.equal(top.top, 276);
  assert.equal(top.bottom, undefined);
  assert.ok(top.top + top.maxHeight <= 730 && top.left + 300 <= 910);
  const lower = modelMenuPosition({ left: 16, top: 412, bottom: 438 }, 340, 480, 148);
  assert.equal(lower.bottom, 76);
  assert.equal(lower.top, undefined);
  assert.ok(lower.maxHeight + lower.bottom <= 470);
  const split = modelMenuPosition({ left: 5, top: 258, bottom: 282 }, 820, 540, 148);
  assert.ok(split.maxListHeight + 148 <= split.maxHeight);
});

function localPrefs(t: TestContext) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
  } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'localStorage', previous);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
  return values;
}

test('only the Pi picker shows task modes, the default and a description of the selected mode', () => {
  const render = (adapterId: string, piHarness?: PiHarnessMode, running = false) =>
    renderToStaticMarkup(createElement(PiHarnessPicker, { adapterId, piHarness, running, onSelectPiHarness: () => {} }));
  for (const other of ['agent-agy', 'agent-claude', 'agent-codex']) assert.equal(render(other, 'coding'), '');
  const initial = render('agent-pi');
  assert.match(initial, /value="efficiency" selected="">효율 \(기본\)/);
  assert.equal(initial.match(/<option /g)?.length, PI_HARNESS_MODES.length);
  assert.doesNotMatch(initial, /<button/);
  for (const option of PI_HARNESS_MODES) {
    const field = render('agent-pi', option.id);
    assert.ok(field.includes('value="' + option.id + '" selected=""'));
    assert.ok(field.includes(option.description));
  }
  assert.match(render('agent-pi', 'media', true), /기존 모드/);
});

test('Pi preferences round-trip by account and conversation, independently of orchestration', t => {
  const storage = localPrefs(t);
  save(first, { piHarness: 'efficiency' });
  const legacy = [null, '', uuid, 'pi1:bad:' + uuid, 'cx1:profile:' + uuid, first + ' '];
  for (const key of legacy) {
    save(key, { piHarness: 'design' });
    assert.equal(restoredPiHarness(key, 'coding', load(key)), 'efficiency');
  }
  assert.equal(storage.size, 0);
  assert.equal(restoredPiHarness(null, 'coding', null, 'draft-tab'), 'coding');
  assert.equal(restoredPiHarness(null, undefined, { piHarness: 'neural' }, 'draft-tab'), 'efficiency');
  assert.equal(restoredPiHarness('invalid', 'design', null, 'draft-tab'), 'efficiency');
  assert.equal(restoredPiHarness(null, 'design', null, ' '), 'efficiency');
  save(first, { orchestrationMode: 'performance', moonshotBoost: true });
  save(first, { piHarness: 'neural' });
  save(second, { piHarness: 'writing' });
  save(first + ' ', { piHarness: 'marketing' });
  assert.equal(restoredPiHarness(first, undefined, load(first)), 'neural');
  assert.equal(restoredPiHarness(first, 'unknown', load(first)), 'efficiency');
  assert.equal(restoredPiHarness(first, 'stem', load(first)), 'stem');
  assert.equal(restoredPiHarness(second, undefined, load(second)), 'writing');
  assert.equal(load(second.slice(0, -1) + 'f'), null);
  save(first, { moonshotBoost: false });
  assert.deepEqual(load(first), { orchestrationMode: 'performance', moonshotBoost: false, piHarness: 'neural' });
  save(first, { piHarness: 'efficiency' });
  assert.deepEqual(load(first), { orchestrationMode: 'performance', moonshotBoost: false });
  assert.equal(restoredPiHarness(first, undefined, load(first)), 'efficiency');
  save(second, { piHarness: 'efficiency' });
  assert.equal(load(second), null);
});

function setupChat(t: TestContext) {
  localPrefs(t);
  t.after(() => chat.setState(chat.getInitialState(), true));
  const requests: AgentSendPromptRequest[] = [];
  const state: ChatTabState = {
    sessionId: 's', adapterId: 'agent-pi', profileId: 'a'.repeat(24),
    externalSessionId: null, agyConversationId: null, cwd: '/project',
    model: 'example', effort: 'high', mode: 'strict', orchestrationMode: 'performance',
  };
  const store = chat.getState();
  store.setAvailableAdapters([PI_ADAPTER, { ...PI_ADAPTER, id: 'agent-codex' }]);
  store.setCallbacks({
    invokeRpc: async <T>(method: string, payload?: unknown) => {
      if (method.endsWith(':prompt.send')) requests.push(payload as AgentSendPromptRequest);
      return { ok: true, turnId: 'turn' } as T;
    },
    getPendingMessageMode: () => 'auto',
    updateTabStateBySession: (_, patch) => Object.assign(state, patch),
    updateTabTitleIfDefault: () => {},
    updateTabTitleBySession: () => {},
    findTabBySessionId: () => ({ groupId: 'g', tabId: 't', state }),
  });
  return { store, state, requests };
}

test('Pi respects the selected orchestration mode, steers by turn ID and keeps the submitted mode when a follow-up leaves the queue', async t => {
  const { store, state, requests } = setupChat(t);
  await store.sendPrompt('g', 't', state, 'first');
  assert.equal(requests[0].piHarness, 'efficiency');
  await store.sendPrompt('g', 't', state, 'adjust');
  assert.equal(requests[1].deliveryMode, 'steer');
  assert.equal(requests[1].expectedTurnId, 'turn');
  assert.equal(requests[1].piHarness, 'efficiency');
  state.piHarness = 'twin';
  await store.sendPrompt('g', 't', state, 'next', undefined, 'follow_up');
  state.piHarness = 'coding';
  assert.equal(requests.length, 2);
  store.handleAgentEvent({ type: 'done', tabSessionId: 's', exitCode: 0 });
  assert.equal(requests[2].prompt, 'next');
  assert.equal(requests[2].piHarness, 'twin');
  assert.equal(state.piHarness, 'coding');
  for (const req of requests) {
    assert.equal(req.orchestrationMode, 'performance');
    assert.equal(req.effort, 'high');
    assert.equal(req.mode, 'strict');
  }
});

test('Pi session opening persists its mode across tab disposal and keeps unrelated adapters untouched', async t => {
  const { store, state, requests } = setupChat(t);
  state.piHarness = 'media';
  save(first, { orchestrationMode: 'performance', moonshotBoost: true });
  store.handleAgentEvent({ type: 'session_init', adapterId: 'agent-pi', tabSessionId: 's', agyConversationId: first });
  store.cleanupSession('s');
  assert.deepEqual(load(first), { orchestrationMode: 'performance', moonshotBoost: true, piHarness: 'media' });
  assert.equal(restoredPiHarness(second, undefined, load(second)), 'efficiency');
  state.adapterId = 'agent-codex';
  state.externalSessionId = state.agyConversationId = null;
  await store.sendPrompt('g', 't', state, 'other');
  assert.equal('piHarness' in requests[0], false);
  assert.equal(requests[0].orchestrationMode, 'performance');
});

test('Pi session_init saves pinned orchestration preferences together with the harness', t => {
  const { store, state } = setupChat(t);
  state.piHarness = 'coding';
  state.orchestrationModePinned = state.moonshotBoostPinned = true;
  state.moonshotBoost = true;
  store.handleAgentEvent({ type: 'session_init', adapterId: 'agent-pi', tabSessionId: 's', agyConversationId: first });
  assert.deepEqual(load(first), { orchestrationMode: 'performance', moonshotBoost: true, piHarness: 'coding' });
});

test('permission RPC refusal raises a visible warning instead of silently clearing the prompt', async t => {
  const { store } = setupChat(t);
  t.mock.method(chat.getState().callbacks!, 'invokeRpc', async () => false);
  await store.respondPermission('s', 'expired', 'once');
  const warning = chat.getState().noticesBySession.s.at(-1);
  assert.equal(warning?.level, 'warn');
  assert.match(warning!.text, /승인/);
});
