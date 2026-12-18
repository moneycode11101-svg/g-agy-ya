import type {
  AgentDeliveryMode,
  AgentSendPromptResult,
  AgentSteerRefusalReason,
  AgentTargetRuntimeState,
} from '../../shared/agentProtocol';

export type DeliveryDecision =
  | {
      readonly kind: 'admit';
      readonly deliverAs: 'steer' | 'follow_up';
      readonly expectedTurnId?: string | null;
      readonly expect: 'started' | 'queued' | 'steered';
    }
  | { readonly kind: 'refuse'; readonly reason: AgentSteerRefusalReason }
  | { readonly kind: 'queued_offline' };

export type EffectiveDeliveryLane = 'start' | 'steer' | 'follow_up';

export type ChatPromptDeliveryOption = 'queue' | 'immediate' | AgentDeliveryMode;

export interface DecideDeliveryParams {
  readonly state: AgentTargetRuntimeState;
  readonly mode: AgentDeliveryMode;
  readonly expectedTurnId: string | null;
  readonly activeTurnId: string | null;
  readonly adapterSupportsSteering: boolean;
}

export interface TargetRuntimeStateInput {
  readonly adapterAvailable: boolean;
  readonly hasQuestionPrompt: boolean;
  readonly hasPermissionPrompt: boolean;
  readonly isCompacting: boolean;
  readonly isRunning: boolean;
}

export type SteerRpcOutcome =
  | { readonly action: 'steered_in_flight'; readonly turnId?: string }
  | { readonly action: 'downgrade_to_queue'; readonly reason: AgentSteerRefusalReason }
  | { readonly action: 'auth_required'; readonly error?: string }
  | { readonly action: 'error'; readonly error: string };

/**
 * Resolves the effective lane for an admitted delivery decision:
 * an idle session's `follow_up` admission starts a fresh turn.
 */
export function effectiveLaneOf(
  decision: Extract<DeliveryDecision, { readonly kind: 'admit' }>
): EffectiveDeliveryLane {
  if (decision.deliverAs === 'steer') return 'steer';
  return decision.expect === 'started' ? 'start' : 'follow_up';
}

/**
 * Maps legacy `queue` setting values alongside canonical `AgentDeliveryMode` values.
 * (`immediate` is handled separately as an explicit cancel-and-send path.)
 */
export function normalizeDeliveryMode(
  mode: Exclude<ChatPromptDeliveryOption, 'immediate'>
): AgentDeliveryMode {
  if (mode === 'queue') return 'follow_up';
  return mode;
}

/**
 * Derives the target session's 5-state runtime phase with strict safety priority:
 * `offline` > `waiting_question` (question or permission card) > `compacting` > `mid_turn` > `idle`.
 */
export function resolveTargetRuntimeState(input: TargetRuntimeStateInput): AgentTargetRuntimeState {
  if (!input.adapterAvailable) return 'offline';
  if (input.hasQuestionPrompt || input.hasPermissionPrompt) return 'waiting_question';
  if (input.isCompacting) return 'compacting';
  if (input.isRunning) return 'mid_turn';
  return 'idle';
}

/**
 * Pure 15-cell delivery matrix:
 * `{idle, mid_turn, waiting_question, compacting, offline} x {auto, steer, follow_up}`.
 *
 * Guarantees:
 * - Never mis-steers during `waiting_question`, `compacting`, `idle`, or `offline`.
 * - Requires both `adapterSupportsSteering` and a non-empty matching `activeTurnId` to steer.
 * - `follow_up` always starts an idle turn or safely queues behind any busy state.
 */
export function decideDelivery(params: DecideDeliveryParams): DeliveryDecision {
  const { state, mode, expectedTurnId, activeTurnId, adapterSupportsSteering } = params;
  const normalizedActiveTurnId =
    typeof activeTurnId === 'string' && activeTurnId.length > 0 ? activeTurnId : null;
  const normalizedExpectedTurnId =
    typeof expectedTurnId === 'string' && expectedTurnId.length > 0 ? expectedTurnId : null;

  if (state === 'offline') {
    return mode === 'steer'
      ? { kind: 'refuse', reason: 'turn_conflict' }
      : { kind: 'queued_offline' };
  }

  if (mode === 'steer') {
    if (state !== 'mid_turn') {
      return { kind: 'refuse', reason: 'not_steerable' };
    }
    if (!adapterSupportsSteering) {
      return { kind: 'refuse', reason: 'not_steerable' };
    }
    if (
      normalizedExpectedTurnId === null ||
      normalizedActiveTurnId === null ||
      normalizedExpectedTurnId !== normalizedActiveTurnId
    ) {
      return { kind: 'refuse', reason: 'turn_conflict' };
    }
    return {
      kind: 'admit',
      deliverAs: 'steer',
      expectedTurnId: normalizedExpectedTurnId,
      expect: 'steered',
    };
  }

  if (mode === 'auto' && state === 'mid_turn' && adapterSupportsSteering && normalizedActiveTurnId !== null) {
    return {
      kind: 'admit',
      deliverAs: 'steer',
      expectedTurnId: normalizedActiveTurnId,
      expect: 'steered',
    };
  }

  return {
    kind: 'admit',
    deliverAs: 'follow_up',
    expect: state === 'idle' ? 'started' : 'queued',
  };
}

/**
 * Pure interpreter for adapter `prompt.send` results when `deliveryMode: 'steer'` was sent.
 * Any `steerRefused` response downgrades cleanly to the prompt queue with zero data loss.
 */
export function resolveSteerRpcOutcome(
  res: AgentSendPromptResult | null | undefined
): SteerRpcOutcome {
  if (res && res.ok) {
    return { action: 'steered_in_flight', turnId: res.turnId };
  }
  if (res && res.steerRefused) {
    return { action: 'downgrade_to_queue', reason: res.steerRefused };
  }
  if (res && res.authRequired) {
    return { action: 'auth_required', error: res.error };
  }
  return { action: 'error', error: res?.error || '스티어링 전달에 실패했습니다.' };
}

/**
 * Returns the user-facing CLI display label for auth notices and fallback messages.
 */
export function getAdapterCliLabel(adapterId: string): string {
  switch (adapterId) {
    case 'agent-agy':
      return 'agy CLI';
    case 'agent-claude':
      return 'Claude Code CLI';
    case 'agent-pi':
      return 'Pi';
    case 'agent-codex':
      return 'Codex CLI';
    default:
      return adapterId || 'CLI';
  }
}

export function buildAuthRequiredFallbackMessage(adapterId: string): string {
  return `로컬 ${getAdapterCliLabel(adapterId)} 로그인이 풀렸습니다. 아래 버튼으로 바로 다시 로그인할 수 있습니다.`;
}

export function buildAuthSuccessNotice(adapterId: string): string {
  return `${getAdapterCliLabel(adapterId)} 로그인이 완료되었습니다.`;
}

export function buildAuthFailureMessage(adapterId: string): string {
  return `${getAdapterCliLabel(adapterId)} 로그인에 실패했습니다.`;
}

export function buildAuthRequestErrorMessage(adapterId: string): string {
  return `${getAdapterCliLabel(adapterId)} 로그인 요청에 실패했습니다.`;
}
