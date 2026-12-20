import type {
  AgentAdapterId,
  AgentDelegationMetadata,
  McpServerInjection,
} from '../../shared/agentProtocol';
import type { AgentErrorClass, ChatMode, OrchestrationMode } from '../../shared/types';
import type { WorkflowHubConfig } from '../workflow-hub/workflowTypes';

export type { OrchestrationMode };

export const ORCHESTRATOR_PLUGIN_ID = 'agent-orchestrator' as const;
export const ORCHESTRATOR_SERVICE_TOKEN = 'agent-orchestrator' as const;
export const ORCHESTRATOR_MCP_SERVER_NAME = 'agy-desk-orchestrator' as const;

export const ORCHESTRATOR_RPC = {
  SESSION_UX_GET: 'orchestrator:session-ux-get',
  SESSION_HUMAN_INPUT: 'orchestrator:session-human-input',
  SIDE_DECIDE: 'orchestrator:side-decide',
  PEER_LINK: 'orchestrator:peer-link',
  PEER_DECIDE_HOLD: 'orchestrator:peer-decide-hold',
  PEER_MARK_READ: 'orchestrator:peer-mark-read',
  STATUS_GET: 'agent-orchestrator:status.get',
  TASKS_LIST: 'agent-orchestrator:tasks.list',
  TASKS_DELEGATE: 'agent-orchestrator:tasks.delegate',
  TASKS_CANCEL: 'agent-orchestrator:tasks.cancel',
  ROUTING_PREVIEW: 'agent-orchestrator:routing.preview',
  COOLDOWNS_CLEAR: 'agent-orchestrator:cooldowns.clear',
  BRAKE_RESET: 'agent-orchestrator:brake.reset',
  CLI_CHECK: 'agent-orchestrator:cli.check',
  QUOTA_HEARTBEAT_RUN: 'agent-orchestrator:quota.heartbeat',
  SESSION_MODE_SET: 'agent-orchestrator:session.setMode',
  SESSION_MODE_CLEAR: 'agent-orchestrator:session.clearMode',
  WORKFLOWS_LIST: 'agent-orchestrator:workflows.list',
  WORKFLOWS_SAVE: 'agent-orchestrator:workflows.save',
  WORKFLOWS_DELETE: 'agent-orchestrator:workflows.delete',
  WORKFLOW_RUNS_LIST: 'agent-orchestrator:workflows.runsList',
  SESSION_WORKFLOW_SET: 'agent-orchestrator:session.setWorkflow',
} as const;

export const ORCHESTRATOR_BUS = {
  SESSION_UX_CHANGED: 'orchestrator:session-ux-changed',
  SIDE_STARTED: 'orchestrator:side-started',
  STATE_UPDATED: 'agent-orchestrator:state.updated',
  TASK_UPDATED: 'agent-orchestrator:task.updated',
  ROUTE_DECIDED: 'agent-orchestrator:route.decided',
  RESERVE_CONFIRM_REQUIRED: 'agent-orchestrator:reserve.confirm',
  WORKFLOWS_UPDATED: 'agent-orchestrator:workflows.updated',
} as const;

// ============================================================================
// Roles, Quota Evaluation, Cooldown & Routing Contracts
// ============================================================================

export type OrchestratorRole = 'planner' | 'coder' | 'reviewer' | 'researcher' | 'fast' | 'general';

export interface SessionOrchestrationOverride {
  readonly orchestrationMode: OrchestrationMode;
  readonly moonshotBoost: boolean;
}

export type OrchestrationRecipeId =
  | 'auto'
  | 'efficiency_astra'
  | 'performance_3way'
  | 'performance_opus'
  | 'claude_astra';

export type QuotaScopeKey = 'gemini' | 'claude' | 'codex';

export type QuotaHealthState = 'healthy' | 'warning' | 'danger' | 'depleted' | 'unknown';

export type UsageReservePolicy = 'auto' | 'confirm' | 'fail-closed';

export type SlotPriority = 'person' | 'work' | 'recovery';

export interface QuotaScopeEvaluation {
  readonly adapterId: AgentAdapterId;
  readonly quotaScope: QuotaScopeKey;
  readonly state: QuotaHealthState;
  readonly maxUsedPct: number | null;
  readonly hasWarning: boolean;
  readonly hasDanger: boolean;
  readonly resetAtMs: number | null;
  readonly updatedAt: string | null;
  /** Remaining % of the 5-hour rolling window (0..100), if reported. */
  readonly fiveHourRemainingPct?: number | null;
  readonly fiveHourResetAtMs?: number | null;
  /** Remaining % of the primary weekly window (0..100), excluding model-scoped sub-buckets. */
  readonly weeklyRemainingPct?: number | null;
  readonly weeklyResetAtMs?: number | null;
  /** Elapsed weekly % minus used weekly % (+35%p = expiring surplus, -25%p = burning ahead of pace). */
  readonly weeklyPaceDeltaPct?: number | null;
  /** Remaining daily budget ratio vs uniform 1/7/day pace (>1.0 surplus, <1.0 scarce). */
  readonly weeklyAbundanceRatio?: number | null;
  /** Composite 0..100 abundance / inverse-opportunity-cost score (higher = cheaper to burn right now). */
  readonly abundanceScore?: number | null;
}

export interface QuotaHeartbeatStatus {
  readonly enabled: boolean;
  readonly intervalMs: number;
  readonly lastRunAtMs: number | null;
  readonly nextRunAtMs: number | null;
  readonly lastDurationMs: number | null;
  readonly running: boolean;
  readonly lastError?: string | null;
}

export interface ProviderAbundanceSummary {
  readonly adapterId: AgentAdapterId;
  readonly quotaScope: QuotaScopeKey;
  readonly installed: boolean;
  readonly inCooldown: boolean;
  readonly state: QuotaHealthState;
  readonly abundanceScore: number | null;
  readonly fiveHourRemainingPct: number | null;
  readonly weeklyRemainingPct: number | null;
  readonly weeklyPaceDeltaPct: number | null;
  readonly weeklyAbundanceRatio: number | null;
  readonly maxUsedPct: number | null;
  readonly updatedAt: string | null;
}

export interface QuotaOptimalPlan {
  readonly mode: OrchestrationMode;
  readonly activeRecipeId: Exclude<OrchestrationRecipeId, 'auto'> | 'solo' | 'single_cli';
  readonly recipeTitle: string;
  readonly leadLabel: string;
  readonly workersLabel: string;
  readonly fallbackChain: string;
  readonly dynamicApplied: boolean;
  readonly reason: string;
  readonly coderOrder: readonly AgentAdapterId[];
  readonly reviewerOrder: readonly AgentAdapterId[];
  readonly parallelCoderMix?: readonly [AgentAdapterId, AgentAdapterId];
  readonly leadRecommendation?: {
    readonly adapterId: AgentAdapterId;
    readonly reason: string;
  } | null;
  readonly providers: readonly ProviderAbundanceSummary[];
  readonly computedAtMs: number;
}

export interface CooldownRecord {
  readonly adapterId: AgentAdapterId;
  readonly quotaScope: QuotaScopeKey;
  readonly reason: string;
  readonly errorClass: AgentErrorClass;
  readonly enteredAtMs: number;
  readonly expiresAtMs: number;
  readonly resetSource: 'quota_bucket' | 'parsed_clock' | 'backoff';
}

export interface RouteCandidate {
  readonly adapterId: AgentAdapterId;
  readonly model: string;
  readonly effort?: string;
  readonly quotaScope: QuotaScopeKey;
}

export interface RoleRoutingSnapshot {
  readonly role: OrchestratorRole;
  readonly primary: RouteCandidate;
  readonly fallbacks: readonly RouteCandidate[];
}

export type RouteProvenance =
  | 'direct_pin'
  | 'explicit_target'
  | 'user_role_override'
  | 'quota_optimized'
  | 'role_primary'
  | 'quota_fallback'
  | 'cooldown_fallback'
  | 'system_default';

export interface RouteResolutionRequest {
  readonly agentId?: string;
  readonly role?: OrchestratorRole;
  readonly targetAdapter?: AgentAdapterId;
  /** Soft routing preference used for dynamic parallel pair-balancing (never overrides explicit targetAdapter/pinDirect). */
  readonly preferredAdapter?: AgentAdapterId;
  readonly targetModel?: string;
  readonly targetEffort?: string;
  /** Explicit `__direct__` pinning: never fall back to another adapter or model. */
  readonly pinDirect?: boolean;
  readonly callerAdapterId?: AgentAdapterId;
  readonly reservePolicy?: UsageReservePolicy;
  readonly orchestrationMode?: OrchestrationMode;
}

export interface RouteResolutionDecision {
  readonly ok: boolean;
  readonly selected?: RouteCandidate;
  readonly provenance?: RouteProvenance;
  readonly requiresConfirmation?: boolean;
  readonly confirmationReason?: string;
  readonly attempted: readonly string[];
  readonly skippedReasons: readonly { readonly candidate: string; readonly reason: string }[];
  readonly error?: string;
}

export interface RouteExposureState {
  readonly textEmitted: boolean;
  readonly toolDispatched: boolean;
  readonly unsafeToRetry?: boolean;
}

export type RouteFallbackVerdict = 'stay' | 'hop' | 'context_overflow';

// ============================================================================
// Security, Delegation Ceiling & MCP Tool Gate Contracts
// ============================================================================

export type McpToolName =
  | 'load_orchestrator_tools'
  | 'orchestrator_capabilities'
  | 'delegate_task'
  | 'delegate_parallel'
  | 'wait_tasks'
  | 'task_status'
  | 'task_cancel'
  | 'send_message'
  | 'list_tasks'
  | 'start_session'
  | 'hand_off_to_session'
  | 'list_sessions'
  | 'get_session'
  | 'list_events'
  | 'search_session_transcripts';

export interface McpCallerScope {
  readonly token: string;
  readonly tabSessionId: string;
  readonly adapterId: AgentAdapterId;
  readonly cwd: string;
  readonly mode: ChatMode;
  readonly orchestrationMode?: OrchestrationMode;
  readonly moonshotBoost?: boolean;
  readonly depth: number;
  readonly maxDepth: number;
  readonly parentTaskId: string | null;
  /** `['*']` allows all orchestrator tools; explicit list restricts per-tool. */
  readonly allowedTools: readonly string[];
  /** Optional subset returned by `tools/list` for lazy loading; expanded on demand via `load_orchestrator_tools`. */
  readonly visibleTools?: readonly string[];
  readonly createdAtMs: number;
}

export type DelegatedModeResolutionResult =
  | { readonly ok: true; readonly mode: ChatMode }
  | { readonly ok: false; readonly code: 'mode_escalation_denied'; readonly message: string };

export type McpToolGateResult =
  | { readonly allowed: true; readonly exempt?: boolean }
  | {
      readonly allowed: false;
      readonly code:
        | 'unauthorized'
        | 'forbidden_tool'
        | 'max_depth_exceeded'
        | 'self_recursion_denied'
        | 'invalid_arguments';
      readonly reason: string;
    };

// ============================================================================
// Task Lifecycle, Inbox, Delegation Edge, Watchdog & Brake Contracts
// ============================================================================

export type OrchestratorTaskStatus =
  | 'queued'
  | 'running'
  | 'awaiting_user'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'stalled';

export type DelegationEdgeState = 'open' | 'replied' | 'auto_forwarded' | 'cancelled' | 'failed';

export type RunBrakeState = 'closed' | 'open' | 'half_open';

export type WatchdogStage =
  | 'idle'
  | 'connecting'
  | 'requesting'
  | 'streaming'
  | 'tool_running'
  | 'awaiting_user'
  | 'retrying'
  | 'settled';

export type LivenessState =
  | 'advanced'
  | 'completed'
  | 'blocked'
  | 'plan_only'
  | 'empty_response'
  | 'needs_followup'
  | 'failed';

export interface OrchestratorTaskRecord {
  readonly agentId?: string;
  readonly taskId: string;
  readonly clientRequestId?: string;
  readonly title: string;
  readonly prompt: string;
  readonly role: OrchestratorRole;
  readonly parentSessionId: string;
  readonly parentAdapterId: AgentAdapterId;
  readonly childSessionId: string;
  readonly adapterId: AgentAdapterId;
  readonly model: string;
  readonly effort: string;
  readonly mode: ChatMode;
  readonly cwd: string;
  readonly depth: number;
  readonly waitMode: 'wait' | 'async';
  readonly status: OrchestratorTaskStatus;
  readonly watchdogStage: WatchdogStage;
  readonly provenance?: RouteProvenance;
  readonly planOnlyContinuations: number;
  readonly toolCallCount?: number;
  readonly createdAtMs: number;
  readonly startedAtMs: number | null;
  readonly endedAtMs: number | null;
  readonly lastActivityAtMs: number;
  readonly partialOutputPreview: string;
  readonly finalOutput: string | null;
  readonly error: string | null;
  readonly errorClass?: AgentErrorClass;
  readonly terminalReason?: string;
}

export interface DelegateTaskInput {
  readonly agent?: string;
  readonly title?: string;
  readonly prompt: string;
  readonly role?: OrchestratorRole;
  readonly targetAdapter?: AgentAdapterId;
  readonly targetModel?: string;
  readonly effort?: string;
  readonly mode?: ChatMode;
  readonly waitMode?: 'wait' | 'async';
  readonly timeoutMs?: number;
  readonly pinDirect?: boolean;
  readonly clientRequestId?: string;
  readonly cwd?: string;
  readonly addDirs?: readonly string[];
}

export interface DelegateTaskResult {
  readonly ok: boolean;
  readonly taskId?: string;
  readonly childSessionId?: string;
  readonly adapterId?: AgentAdapterId;
  readonly model?: string;
  readonly mode?: ChatMode;
  readonly status?: OrchestratorTaskStatus;
  readonly output?: string | null;
  readonly partialOutput?: string;
  readonly promotedToAsync?: boolean;
  readonly error?: string;
  readonly errorCode?: string;
}

export interface ProviderSlotSnapshot {
  readonly adapterId: AgentAdapterId;
  readonly active: number;
  readonly limit: number;
  readonly queued: number;
}

export interface OrchestratorCliAdapterStatus {
  readonly adapterId: AgentAdapterId;
  readonly displayName: string;
  readonly installed: boolean;
  readonly cliVersion: string | null;
  readonly modelCount: number;
  readonly quotaState: QuotaHealthState;
  readonly maxUsedPct: number | null;
  readonly inCooldown: boolean;
}

export interface OrchestratorCliCheckResult {
  readonly checkedAtMs: number;
  readonly durationMs: number;
  readonly adapters: readonly OrchestratorCliAdapterStatus[];
  readonly installedIds: readonly AgentAdapterId[];
  readonly activeRecipeId: Exclude<OrchestrationRecipeId, 'auto'> | 'solo' | 'single_cli';
}

export interface OrchestratorStatusSnapshot {
  readonly enabled: boolean;
  readonly mcpListening: boolean;
  readonly mcpPort: number | null;
  readonly orchestrationMode?: OrchestrationMode;
  readonly moonshotBoost?: boolean;
  readonly recipePreset?: OrchestrationRecipeId;
  readonly sessionModes?: Readonly<Record<string, SessionOrchestrationOverride>>;
  readonly installedAdapters?: readonly AgentAdapterId[];
  readonly activeTaskCount: number;
  readonly queuedTaskCount: number;
  readonly tasks: readonly OrchestratorTaskRecord[];
  readonly slots: readonly ProviderSlotSnapshot[];
  readonly quotaStates: readonly QuotaScopeEvaluation[];
  readonly quotaHeartbeat?: QuotaHeartbeatStatus;
  readonly optimalPlan?: QuotaOptimalPlan;
  readonly optimalPlansByMode?: Readonly<Partial<Record<OrchestrationMode, QuotaOptimalPlan>>>;
  readonly cooldowns: readonly CooldownRecord[];
  readonly brakeState: RunBrakeState;
  readonly brakeReason: string | null;
  readonly updatedAtMs: number;
}

export interface SessionInjectionResult {
  readonly mcpServer: McpServerInjection;
  readonly systemPromptAppend?: string;
  /** Optional one-shot turn-level mode activation/change directive (emitted once per mode change). */
  readonly turnDirective?: string;
}

/**
 * Host service registered under `ORCHESTRATOR_SERVICE_TOKEN` (`'agent-orchestrator'`)
 * so L2 adapters can optionally pull session-scoped loopback MCP injection with zero hard coupling.
 */
export interface OrchestratorHostService {
  prepareSessionInjection(params: {
    tabSessionId: string;
    adapterId: AgentAdapterId;
    cwd: string;
    mode: ChatMode;
    orchestrationMode?: OrchestrationMode;
    moonshotBoost?: boolean;
    model?: string;
    effort?: string;
    agentProfile?: string;
    delegatedFrom?: AgentDelegationMetadata;
    skipTurnDirective?: boolean;
    /** Opt in to committing directive state only after transport acceptance. */
    deferTurnDelivery?: (confirm: () => void, soloDirective?: string) => void;
  }): SessionInjectionResult | null;
  consumePendingTurnDirective?(tabSessionId: string): string | null;
  setSessionMode(
    tabSessionId: string,
    opts: { orchestrationMode?: OrchestrationMode; moonshotBoost?: boolean }
  ): SessionOrchestrationOverride;
  clearSessionMode(tabSessionId: string): void;
  getStatusSnapshot(): OrchestratorStatusSnapshot;
  delegateFromHost(
    caller: {
      tabSessionId: string;
      adapterId: AgentAdapterId;
      cwd: string;
      mode: ChatMode;
    },
    input: DelegateTaskInput
  ): Promise<DelegateTaskResult>;
  cancelTask(taskId: string, reason?: string): Promise<{ ok: boolean; error?: string }>;
}

// ============================================================================
// Plugin Config Schema Contract (1:1 with manifest.ts)
// ============================================================================

export interface OrchestratorPluginConfig extends Record<string, unknown> {
  enabled: boolean;
  orchestrationMode?: OrchestrationMode;
  moonshotBoost?: boolean;
  recipePreset?: OrchestrationRecipeId;
  quotaAutoOptimize?: boolean;
  quotaHeartbeatIntervalMin?: number;
  enableMcpInjection: boolean;
  usageReservePolicy: UsageReservePolicy;
  warningThresholdPct: number;
  dangerThresholdPct: number;
  maxDelegationDepth: number;
  agyMaxConcurrency: number;
  claudeMaxConcurrency: number;
  codexMaxConcurrency: number;
  piMaxConcurrency: number;
  plannerAdapter: AgentAdapterId;
  coderAdapter: AgentAdapterId;
  reviewerAdapter: AgentAdapterId;
  researcherAdapter: AgentAdapterId;
  fastAdapter: AgentAdapterId;
  enablePlanOnlyContinuation: boolean;
  newTaskPromptMode?: 'ask' | 'here' | 'new_session';
  peerMessagePolicy?: 'hold' | 'auto';
  delegationPrompts?: Partial<Record<OrchestrationMode, string>>;
  workflowHub?: WorkflowHubConfig;
}
