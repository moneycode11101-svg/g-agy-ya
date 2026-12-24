import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildAuthFailureMessage,
  buildAuthRequestErrorMessage,
  buildAuthRequiredFallbackMessage,
  buildAuthSuccessNotice,
  decideDelivery,
  effectiveLaneOf,
  getAdapterCliLabel,
  normalizeDeliveryMode,
  resolveSteerRpcOutcome,
  resolveTargetRuntimeState,
  type DeliveryDecision,
} from '../src/plugins/pane-chat/deliveryMatrix.ts';
import type { AgentDeliveryMode, AgentTargetRuntimeState } from '../src/shared/agentProtocol.ts';
import { appendSteeredUserMessage, useChatSessionStore } from '../src/plugins/pane-chat/chatStore.ts';

test('15-cell delivery matrix truth table (5 states x 3 modes) with steering-capable adapter', () => {
  const cases: ReadonlyArray<{
    readonly state: AgentTargetRuntimeState;
    readonly mode: AgentDeliveryMode;
    readonly expected: DeliveryDecision;
  }> = [
    // idle
    { state: 'idle', mode: 'auto', expected: { kind: 'admit', deliverAs: 'follow_up', expect: 'started' } },
    { state: 'idle', mode: 'steer', expected: { kind: 'refuse', reason: 'not_steerable' } },
    { state: 'idle', mode: 'follow_up', expected: { kind: 'admit', deliverAs: 'follow_up', expect: 'started' } },

    // mid_turn (steering supported & matching activeTurnId)
    {
      state: 'mid_turn',
      mode: 'auto',
      expected: { kind: 'admit', deliverAs: 'steer', expectedTurnId: 'turn-1', expect: 'steered' },
    },
    {
      state: 'mid_turn',
      mode: 'steer',
      expected: { kind: 'admit', deliverAs: 'steer', expectedTurnId: 'turn-1', expect: 'steered' },
    },
    { state: 'mid_turn', mode: 'follow_up', expected: { kind: 'admit', deliverAs: 'follow_up', expect: 'queued' } },

    // waiting_question (never mis-steers!)
    { state: 'waiting_question', mode: 'auto', expected: { kind: 'admit', deliverAs: 'follow_up', expect: 'queued' } },
    { state: 'waiting_question', mode: 'steer', expected: { kind: 'refuse', reason: 'not_steerable' } },
    {
      state: 'waiting_question',
      mode: 'follow_up',
      expected: { kind: 'admit', deliverAs: 'follow_up', expect: 'queued' },
    },

    // compacting (never mis-steers!)
    { state: 'compacting', mode: 'auto', expected: { kind: 'admit', deliverAs: 'follow_up', expect: 'queued' } },
    { state: 'compacting', mode: 'steer', expected: { kind: 'refuse', reason: 'not_steerable' } },
    { state: 'compacting', mode: 'follow_up', expected: { kind: 'admit', deliverAs: 'follow_up', expect: 'queued' } },

    // offline
    { state: 'offline', mode: 'auto', expected: { kind: 'queued_offline' } },
    { state: 'offline', mode: 'steer', expected: { kind: 'refuse', reason: 'turn_conflict' } },
    { state: 'offline', mode: 'follow_up', expected: { kind: 'queued_offline' } },
  ];

  assert.equal(cases.length, 15, 'must cover all 15 cells');

  for (const tc of cases) {
    const actual = decideDelivery({
      state: tc.state,
      mode: tc.mode,
      expectedTurnId: 'turn-1',
      activeTurnId: 'turn-1',
      adapterSupportsSteering: true,
    });
    assert.deepEqual(
      actual,
      tc.expected,
      `mismatch for (${tc.state}, ${tc.mode}): got ${JSON.stringify(actual)}`
    );
  }
});

test('mid_turn edge cases: non-steerable adapter, missing activeTurnId, and turn_conflict mismatch', () => {
  // Adapter does not support steering -> auto queues safely, steer refuses not_steerable
  assert.deepEqual(
    decideDelivery({
      state: 'mid_turn',
      mode: 'auto',
      expectedTurnId: 'turn-1',
      activeTurnId: 'turn-1',
      adapterSupportsSteering: false,
    }),
    { kind: 'admit', deliverAs: 'follow_up', expect: 'queued' }
  );
  assert.deepEqual(
    decideDelivery({
      state: 'mid_turn',
      mode: 'steer',
      expectedTurnId: 'turn-1',
      activeTurnId: 'turn-1',
      adapterSupportsSteering: false,
    }),
    { kind: 'refuse', reason: 'not_steerable' }
  );

  // Active turn ID not yet announced (e.g. Codex turn/start before turn/started) -> auto queues safely
  assert.deepEqual(
    decideDelivery({
      state: 'mid_turn',
      mode: 'auto',
      expectedTurnId: null,
      activeTurnId: null,
      adapterSupportsSteering: true,
    }),
    { kind: 'admit', deliverAs: 'follow_up', expect: 'queued' }
  );

  // Explicit steer with null/null or mismatched expectedTurnId -> refuse(turn_conflict)
  assert.deepEqual(
    decideDelivery({
      state: 'mid_turn',
      mode: 'steer',
      expectedTurnId: null,
      activeTurnId: null,
      adapterSupportsSteering: true,
    }),
    { kind: 'refuse', reason: 'turn_conflict' }
  );
  assert.deepEqual(
    decideDelivery({
      state: 'mid_turn',
      mode: 'steer',
      expectedTurnId: 'turn-old',
      activeTurnId: 'turn-new',
      adapterSupportsSteering: true,
    }),
    { kind: 'refuse', reason: 'turn_conflict' }
  );
  assert.deepEqual(
    decideDelivery({
      state: 'mid_turn',
      mode: 'steer',
      expectedTurnId: '',
      activeTurnId: 'turn-new',
      adapterSupportsSteering: true,
    }),
    { kind: 'refuse', reason: 'turn_conflict' }
  );
});

test('effectiveLaneOf & normalizeDeliveryMode preserve legacy queue compatibility', () => {
  assert.equal(normalizeDeliveryMode('queue'), 'follow_up');
  assert.equal(normalizeDeliveryMode('auto'), 'auto');
  assert.equal(normalizeDeliveryMode('steer'), 'steer');
  assert.equal(normalizeDeliveryMode('follow_up'), 'follow_up');

  assert.equal(
    effectiveLaneOf({ kind: 'admit', deliverAs: 'follow_up', expect: 'started' }),
    'start'
  );
  assert.equal(
    effectiveLaneOf({ kind: 'admit', deliverAs: 'follow_up', expect: 'queued' }),
    'follow_up'
  );
  assert.equal(
    effectiveLaneOf({ kind: 'admit', deliverAs: 'steer', expectedTurnId: 't1', expect: 'steered' }),
    'steer'
  );
});

test('resolveTargetRuntimeState enforces safety precedence over mid_turn', () => {
  // offline dominates everything
  assert.equal(
    resolveTargetRuntimeState({
      adapterAvailable: false,
      hasQuestionPrompt: true,
      hasPermissionPrompt: true,
      isCompacting: true,
      isRunning: true,
    }),
    'offline'
  );

  // question or permission prompt dominates compacting & mid_turn
  assert.equal(
    resolveTargetRuntimeState({
      adapterAvailable: true,
      hasQuestionPrompt: true,
      hasPermissionPrompt: false,
      isCompacting: true,
      isRunning: true,
    }),
    'waiting_question'
  );
  assert.equal(
    resolveTargetRuntimeState({
      adapterAvailable: true,
      hasQuestionPrompt: false,
      hasPermissionPrompt: true,
      isCompacting: false,
      isRunning: true,
    }),
    'waiting_question'
  );

  // compacting dominates mid_turn
  assert.equal(
    resolveTargetRuntimeState({
      adapterAvailable: true,
      hasQuestionPrompt: false,
      hasPermissionPrompt: false,
      isCompacting: true,
      isRunning: true,
    }),
    'compacting'
  );

  // running -> mid_turn, otherwise idle
  assert.equal(
    resolveTargetRuntimeState({
      adapterAvailable: true,
      hasQuestionPrompt: false,
      hasPermissionPrompt: false,
      isCompacting: false,
      isRunning: true,
    }),
    'mid_turn'
  );
  assert.equal(
    resolveTargetRuntimeState({
      adapterAvailable: true,
      hasQuestionPrompt: false,
      hasPermissionPrompt: false,
      isCompacting: false,
      isRunning: false,
    }),
    'idle'
  );
});

test('resolveSteerRpcOutcome handles steer success, steerRefused downgrade to queue, and errors', () => {
  assert.deepEqual(resolveSteerRpcOutcome({ ok: true, steered: true, turnId: 'turn-42' }), {
    action: 'steered_in_flight',
    turnId: 'turn-42',
  });

  // Codex -32600 / Claude slash / AGY < 1.5.4 refusals downgrade cleanly to queue
  assert.deepEqual(resolveSteerRpcOutcome({ ok: false, steerRefused: 'turn_conflict' }), {
    action: 'downgrade_to_queue',
    reason: 'turn_conflict',
  });
  assert.deepEqual(resolveSteerRpcOutcome({ ok: false, steerRefused: 'not_steerable' }), {
    action: 'downgrade_to_queue',
    reason: 'not_steerable',
  });

  assert.deepEqual(resolveSteerRpcOutcome({ ok: false, authRequired: true }), {
    action: 'auth_required',
    error: undefined,
  });

  assert.deepEqual(resolveSteerRpcOutcome({ ok: false, error: 'transport closed' }), {
    action: 'error',
    error: 'transport closed',
  });
});

test('getAdapterCliLabel and auth fallback strings branch per adapter without agy CLI hardcoding', () => {
  assert.equal(getAdapterCliLabel('agent-agy'), 'agy CLI');
  assert.equal(getAdapterCliLabel('agent-claude'), 'Claude Code CLI');
  assert.equal(getAdapterCliLabel('agent-codex'), 'Codex CLI');
  assert.equal(getAdapterCliLabel('custom-agent'), 'custom-agent');

  for (const [adapterId, expectedLabel] of [
    ['agent-agy', 'agy CLI'],
    ['agent-claude', 'Claude Code CLI'],
    ['agent-codex', 'Codex CLI'],
  ] as const) {
    const msgs = [
      buildAuthRequiredFallbackMessage(adapterId),
      buildAuthSuccessNotice(adapterId),
      buildAuthFailureMessage(adapterId),
      buildAuthRequestErrorMessage(adapterId),
    ];
    for (const msg of msgs) {
      assert.ok(msg.includes(expectedLabel), `expected "${msg}" to include "${expectedLabel}"`);
      if (adapterId !== 'agent-agy') {
        assert.ok(
          !msg.includes('agy CLI'),
          `non-agy adapter ${adapterId} must never mention "agy CLI": got "${msg}"`
        );
      }
    }
  }
});

test('chatStore.ts has zero hardcoded "agy CLI" auth strings and wires deliveryMatrix + turn_state', () => {
  const chatStorePath = path.resolve(process.cwd(), 'src/plugins/pane-chat/chatStore.ts');
  const source = fs.readFileSync(chatStorePath, 'utf8');

  assert.equal(
    source.includes('agy CLI'),
    false,
    'chatStore.ts must not contain hardcoded "agy CLI" auth fallback strings'
  );
  assert.ok(source.includes('decideDelivery('), 'chatStore.ts must route prompts through decideDelivery');
  assert.ok(
    source.includes('resolveSteerRpcOutcome('),
    'chatStore.ts must handle steerRefused downgrade via resolveSteerRpcOutcome'
  );
  assert.ok(source.includes("ev.type === 'turn_state'"), 'chatStore.ts must handle turn_state events');
  assert.ok(
    source.includes('ev.sessionInvalidated === true'),
    'chatStore.ts must clear externalSessionId/agyConversationId on sessionInvalidated'
  );
});

test('appendSteeredUserMessage seals active assistant and post-steer deltas render below steered user bubble', () => {
  const preTool = {
    id: 'tool-pre-1',
    name: 'invoke_subagent',
    input: {},
    status: 'running' as const,
    startedAt: 1000,
  };
  const initial = [
    { id: 'u1', role: 'user' as const, text: 'start', createdAt: 900 },
    {
      id: 'a1',
      role: 'assistant' as const,
      text: 'working on it',
      tools: [preTool],
      blocks: [
        { id: 'tx1', type: 'text' as const, text: 'working on it' },
        { id: 'tb-tool-pre-1', type: 'tool' as const, tool: preTool },
      ],
      createdAt: 950,
      streaming: true,
    },
  ];
  const steer1 = {
    id: 'u2',
    role: 'user' as const,
    text: 'focus on CLI wiring',
    createdAt: 1100,
    steered: true,
  };

  const afterSteer1 = appendSteeredUserMessage(initial, steer1, 1100);
  assert.equal(afterSteer1.length, 3);
  assert.equal(afterSteer1[1].id, 'a1');
  assert.equal(afterSteer1[1].streaming, false);
  assert.equal(afterSteer1[2].id, 'u2');

  const sid = 'sess-steer-order-test';
  useChatSessionStore.getState().cleanupSession(sid);
  useChatSessionStore.setState((prev) => ({
    messagesBySession: { ...prev.messagesBySession, [sid]: afterSteer1 },
    runningSessions: { ...prev.runningSessions, [sid]: true },
  }));

  useChatSessionStore.getState().handleAgentEvent({
    type: 'text_delta',
    tabSessionId: sid,
    delta: 'got it, auditing CLI wiring',
  });
  useChatSessionStore.getState().handleAgentEvent({
    type: 'tool_result',
    tabSessionId: sid,
    toolId: 'tool-pre-1',
    output: 'subagent done',
  });

  const msgs = useChatSessionStore.getState().messagesBySession[sid] || [];
  assert.equal(msgs.length, 4);
  assert.deepEqual(
    msgs.map((m) => [m.role, m.text]),
    [
      ['user', 'start'],
      ['assistant', 'working on it'],
      ['user', 'focus on CLI wiring'],
      ['assistant', 'got it, auditing CLI wiring'],
    ]
  );
  assert.equal(msgs[1].tools?.[0]?.status, 'done');
  assert.equal(msgs[3].streaming, true);

  const emptyList = [
    { id: 'u1', role: 'user' as const, text: 'hi', createdAt: 100 },
    { id: 'a-empty', role: 'assistant' as const, text: '', tools: [], blocks: [], createdAt: 110, streaming: true },
  ];
  const afterEmptySteer = appendSteeredUserMessage(emptyList, steer1, 120);
  assert.deepEqual(
    afterEmptySteer.map((m) => m.id),
    ['u1', 'u2']
  );

  useChatSessionStore.getState().cleanupSession(sid);
});
