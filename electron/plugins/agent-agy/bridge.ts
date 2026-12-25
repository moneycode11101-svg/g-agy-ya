// Antigravity ACP parity adapted from t3code (MIT; see acpProtocol.ts).
import {
  antigravityApprovalOptions, antigravityToolOutlivesPrompt, copyBoundedText,
  createAntigravityPromptSteerBoundary, extractAntigravityElicitationForm,
  extractAntigravityUserInputQuestion, isAntigravityForwardedChildToolUpdate,
  isAntigravityUserInputRequest, makeAntigravityUpdateStepsPlans, makeAntigravityUserInputResponse,
  normalizeAntigravityToolCall, stripAntigravityAuthStdout, ToolStream, type Answers,
} from './acpProtocol';
import {
  acceptsUnadvertisedHttpMcp, antigravityAuthMethodId, antigravityModelOptions,
  antigravitySessionMeta, antigravitySessionMode, antigravityThinkingConfig, buildAntigravityPrompt,
  configChoices, readAntigravityProfileMcpNames, waitForAntigravityProfileMcpServers,
  type ConfigOption, type ModeState,
} from './acpConfig';
import { antigravityEditPatch, readAntigravityPreEditFile } from './editLocation';
import { antigravitySessionBelongsToOtherWorkspace, appSummaryOnly } from './sessionFiles';
import { classifyAntigravityFailure, diskFullBeforeExit, watchAntigravityPromptOutcome, type TurnFailure } from './turnOutcome';
import { antigravitySubagentLaunches, describeAntigravitySubagentLaunches, discoverArtifacts, readAntigravityChildrenAtWork } from './childWork';
import {
  READONLY_ORCHESTRATOR_AGENT_PROFILE,
  isReadonlyOrchestratorModel,
  resolveReadonlyOrchestratorBackendModel,
  withReadonlyOrchestratorModels,
} from '../../../src/plugins/agent-agy/readonlyOrchestrator';
import { turnContextEvent } from '../agent-core/turnContext';
import { ChildProcess, execFile, execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AccountQuotaSnapshot,
  AgentErrorClass,
  AgyEvent,
  ChatMode,
  ChatStepItem,
  PermissionOption,
  QuestionItem,
  SessionMetrics,
} from '../../../src/shared/types';
import {
  preservePromptText,
  safeTruncateUtf16,
  stripInjectedSystemMessages,
  type AgentModelOption,
  type AgentSendPromptRequest,
  type AgentSendPromptResult,
  type McpServerInjection,
} from '../../../src/shared/agentProtocol';
import {
  isAlwaysAllowBlockedByPolicy,
  loadAdminPolicy,
  type AdminPolicySnapshot,
} from '../shared/adminPolicy';
import {
  FALLBACK_AGY_MODELS,
  type AgyModelOption,
  type AgyPluginConfig,
} from '../../../src/plugins/agent-agy/types';
import { ORCHESTRATOR_MCP_TOOLS } from '../agent-orchestrator/mcpServer';
import { ORCHESTRATOR_MCP_SERVER_NAME } from '../../../src/plugins/agent-orchestrator/types';
import {
  buildAgyAcpArgs,
  buildAgyDaemonKey,
  parseAgyDaemonKey,
  listAgyAgentProfiles,
  normalizeAgentProfileId,
} from './agentProfiles';
import { TextDeltaCoalescer } from '../agent-core/textDeltaCoalescer';
import { ContextRecovery, isContextOverflow, isEffectiveCompaction } from '../agent-core/contextRecovery';
import { IdleCompactionScheduler } from '../agent-core/idleCompaction';
import { LimitAutoResumeEngine } from '../agent-core/limitAutoResume';
import { networkWatch } from '../agent-core/networkWatch';
import {
  agyHasOutstandingQuota,
  agyLimitRejection,
  resolveAgyIdleSettings,
  isAgyAppOnlySession,
  isTransientResumeError,
} from './maintenance';
import { loadCachedAdapterModels, saveCachedAdapterModels } from '../shared/modelCache';
import { AgyProcessLineage, readProcessTable, terminateLineage } from './processLineage';
import { AgyQuotaService, buildAgySpawnEnv, resolveAgyBinary } from './quota';
import {
  analyzeSingleSession,
  estimatePostCheckpointContext,
  inferContextWindow,
  inspectTranscriptCompactionState,
  registerOwnSession,
  resolveTranscriptPath,
  watchSingleSession,
  type TranscriptCheckpointInfo,
} from './transcript';

const CLI_ONLY_SLASH_RE = /^\/(usage|help|changelog)\b/i;
const AUTH_REQUIRED_RE = /authentication required|not logged in|please sign in|unauthenticated/i;

export const AGY_PROMPT_STEERING_MIN_VERSION = [1, 5, 4] as const;
export const ANTIGRAVITY_IDLE_TIMEOUT_MS = 30 * 60_000;
export const POST_SETTLE_HOLD_MS = ANTIGRAVITY_IDLE_TIMEOUT_MS;
export const DEFAULT_AGY_IDLE_TTL_MS = 0;
const MAX_EVICTED_BINDING_CACHE = 64;
const MAX_TAB_CLOSE_GEN = 256;
export const ONE_SHOT_TIMEOUT_MS = 300_000;
const TURN_TEXT_TAIL_MAX_CHARS = 4096;
const EXIT_GRACE_MS = 250;
const LINEAGE_SAMPLE_INTERVAL_MS = 10_000;

export const DEFAULT_AUTO_COMPACT_THRESHOLD_K = 400;
export const MIN_AUTO_COMPACT_THRESHOLD_K = 150;
export const MAX_AUTO_COMPACT_THRESHOLD_K = 500;
export const MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES = 3;
export const DEFAULT_AUTO_COMPACT_TIMEOUT_MS = 90_000;

export const WITHHELD_AGY_COMMANDS = new Set<string>(['logout']);

function setBounded<T>(map: Map<string, T>, key: string, value: T, limit: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) map.delete(map.keys().next().value!);
}

const DEFAULT_ACP_AUTH_METHODS: Array<{ id: string; label: string; description?: string }> = [
  {
    id: 'oauth-personal',
    label: 'Google 계정으로 CLI 로그인',
    description: '브라우저에서 로그인하면 로컬 agy CLI 세션이 자동 갱신됩니다',
  },
  {
    id: 'oauth-business',
    label: 'Gemini Enterprise 로그인',
    description: '기업·조직 계정으로 로그인',
  },
];

// ============================================================================
// Exported Pure Helpers (Workarounds ①~⑧, unit-testable in isolation)
// ============================================================================

export function parseAgySemver(version: string | null | undefined): readonly [number, number, number] | null {
  if (!version) return null;
  const match = /(?:^|[^\d])(?:v|agy_acp_server_)?(\d+)\.(\d+)\.(\d+)/i.exec(version.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareSemver(
  version: string | null | undefined,
  target: readonly [number, number, number]
): number {
  const parsed = parseAgySemver(version);
  if (!parsed) return -1;
  for (let i = 0; i < 3; i += 1) {
    if (parsed[i] !== target[i]) {
      return parsed[i] > target[i] ? 1 : -1;
    }
  }
  return 0;
}

/** `agy >= 1.5.4` supports mid-turn `session/prompt` steering without the 1.5.0-1.5.3 second-approval hang. */
export function supportsAgyPromptSteering(version: string | null | undefined): boolean {
  return compareSemver(version, AGY_PROMPT_STEERING_MIN_VERSION) >= 0;
}

export interface AgyInitializeCapabilities {
  readonly agentVersion: string | null;
  readonly supportsPromptSteering: boolean;
  readonly supportsSystemPromptAppend: boolean;
  readonly supportsHttpMcp: boolean;
  readonly supportsSessionClose: boolean;
}

export function parseInitializeCapabilities(initRes: unknown): AgyInitializeCapabilities {
  const rec = initRes && typeof initRes === 'object' ? (initRes as Record<string, unknown>) : null;
  const agentInfo =
    rec?.agentInfo && typeof rec.agentInfo === 'object'
      ? (rec.agentInfo as Record<string, unknown>)
      : null;
  const agentVersion =
    typeof agentInfo?.version === 'string' && agentInfo.version.trim()
      ? agentInfo.version.trim()
      : null;

  const agentCaps =
    rec?.agentCapabilities && typeof rec.agentCapabilities === 'object'
      ? (rec.agentCapabilities as Record<string, unknown>)
      : null;
  const meta =
    agentCaps?._meta && typeof agentCaps._meta === 'object'
      ? (agentCaps._meta as Record<string, unknown>)
      : null;
  const agyMeta =
    meta?.antigravity && typeof meta.antigravity === 'object'
      ? (meta.antigravity as Record<string, unknown>)
      : null;
  const sysPrompt =
    agyMeta?.systemPrompt && typeof agyMeta.systemPrompt === 'object'
      ? (agyMeta.systemPrompt as Record<string, unknown>)
      : null;
  const mcpCaps =
    agentCaps?.mcpCapabilities && typeof agentCaps.mcpCapabilities === 'object'
      ? (agentCaps.mcpCapabilities as Record<string, unknown>)
      : null;
  const sessionCaps =
    agentCaps?.sessionCapabilities && typeof agentCaps.sessionCapabilities === 'object'
      ? (agentCaps.sessionCapabilities as Record<string, unknown>)
      : null;

  return {
    agentVersion,
    supportsPromptSteering: supportsAgyPromptSteering(agentVersion),
    supportsSystemPromptAppend: sysPrompt?.append === true,
    supportsHttpMcp: mcpCaps?.http === true,
    supportsSessionClose: sessionCaps?.close !== undefined && sessionCaps?.close !== null && sessionCaps?.close !== false,
  };
}

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Filters withheld built-in commands such as `/logout` that would clear the shared CLI session. */
export function filterAgyAvailableCommands(
  commands: readonly { name: string; description: string }[]
): Array<{ name: string; description: string }> {
  return commands.filter((cmd) => {
    const normalized = cmd.name.trim().replace(/^\/+/, '').toLowerCase();
    return Boolean(normalized) && !WITHHELD_AGY_COMMANDS.has(normalized);
  });
}

/** Returns the withheld slash command name (e.g. `logout`) if `prompt` invokes one directly, else `null`. */
export function matchWithheldAgyCommand(prompt: string): string | null {
  const match = /^\/+([^\s/]+)/.exec(prompt.trim());
  if (!match) return null;
  const cmd = match[1].toLowerCase();
  return WITHHELD_AGY_COMMANDS.has(cmd) ? cmd : null;
}

export function isCompactSlashCommand(prompt: string): boolean {
  return /^\/compact(?:\s|$)/i.test(prompt.trim());
}

/**
 * Resolves effective Gemini auto-compact settings from plugin config (default: enabled @ 400K tokens).
 * Accepts `autoCompactThresholdK` in thousands (150..500), or raw token counts (>= 10_000) defensively.
 */
export function resolveAutoCompactConfig(cfg?: Partial<AgyPluginConfig>): {
  enabled: boolean;
  thresholdTokens: number;
  thresholdK: number;
} {
  const enabled = cfg?.autoCompactEnabled !== false;
  const raw = Number(cfg?.autoCompactThresholdK);
  let thresholdK = DEFAULT_AUTO_COMPACT_THRESHOLD_K;
  if (Number.isFinite(raw) && raw > 0) {
    const normalizedK = raw >= 10_000 ? Math.round(raw / 1000) : Math.round(raw);
    thresholdK = Math.min(
      MAX_AUTO_COMPACT_THRESHOLD_K,
      Math.max(MIN_AUTO_COMPACT_THRESHOLD_K, normalizedK)
    );
  }
  return {
    enabled,
    thresholdK,
    thresholdTokens: thresholdK * 1000,
  };
}

/**
 * Returns true when the session is running a Gemini 1M model eligible for client-side
 * threshold auto-compaction below agy's native ~512K checkpoint ceiling.
 */
export function isGeminiAutoCompactEligible(
  model: string,
  contextWindow: number,
  thresholdTokens: number
): boolean {
  if (thresholdTokens <= 0) return false;
  const m = String(model || '').toLowerCase();
  if (m.includes('claude') || m.includes('gpt') || /\bo[134]\b/.test(m)) {
    return false;
  }
  if (m.includes('gemini')) {
    return contextWindow <= 0 || thresholdTokens < contextWindow;
  }
  return contextWindow >= 500_000 && thresholdTokens < contextWindow;
}

export function formatCompactTokensKo(tokens: number): string {
  const n = Math.max(0, Math.round(tokens));
  if (n >= 10_000) {
    const man = n / 10_000;
    const text = man >= 100 ? Math.round(man).toLocaleString('en-US') : man.toFixed(1).replace(/\.0$/, '');
    return `${text}만`;
  }
  return n.toLocaleString('en-US');
}

export interface AutoCompactTriggerInput {
  readonly phase: 'pre_turn' | 'post_turn';
  readonly enabled: boolean;
  readonly thresholdTokens: number;
  readonly currentContextTokens: number;
  readonly contextWindow: number;
  readonly model: string;
  readonly compactedSinceLastTurn: boolean;
  readonly consecutiveFailures: number;
  readonly isSlashCommand: boolean;
  readonly isSteer: boolean;
  readonly isDelegatedWorker: boolean;
}

export function shouldTriggerAutoCompact(input: AutoCompactTriggerInput): {
  trigger: boolean;
  reason: string;
} {
  if (!input.enabled) return { trigger: false, reason: 'disabled' };
  if (input.consecutiveFailures >= MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES) {
    return { trigger: false, reason: 'circuit_breaker' };
  }
  if (input.isSlashCommand) return { trigger: false, reason: 'slash_command' };
  if (input.isSteer) return { trigger: false, reason: 'steer' };
  if (input.phase === 'post_turn' && input.isDelegatedWorker) {
    return { trigger: false, reason: 'delegated_worker_post_turn' };
  }
  if (input.compactedSinceLastTurn) return { trigger: false, reason: 'already_compacted' };
  if (!isGeminiAutoCompactEligible(input.model, input.contextWindow, input.thresholdTokens)) {
    return { trigger: false, reason: 'model_not_eligible' };
  }
  if (input.currentContextTokens < input.thresholdTokens) {
    return { trigger: false, reason: 'below_threshold' };
  }
  return { trigger: true, reason: 'threshold_reached' };
}

/**
 * Selects strictly an `allow_once` option (`kind === 'allow_once' || optionId === 'allow'`).
 * Never selects `allow_always` so cached approvals never leak across later `strict`/`plan` switches.
 */
export function selectAllowOnceOption(options: readonly PermissionOption[]): PermissionOption | null {
  return options.find((o) => o.kind === 'allow_once' || o.optionId === 'allow') ?? null;
}

/**
 * Recognizes tool permission prompts targeting agy-desk's own loopback orchestrator MCP server
 * (`t3code/AntigravityAcpSupport.ts:208-237`).
 */
export function isInternalOrchestratorMcpCall(
  toolCall: Record<string, unknown>,
  serverName: string = ORCHESTRATOR_MCP_SERVER_NAME
): boolean {
  const title = typeof toolCall.title === 'string' ? toolCall.title.trim() : '';
  const name = typeof toolCall.name === 'string' ? toolCall.name.trim() : '';
  const rawInput =
    toolCall.rawInput && typeof toolCall.rawInput === 'object'
      ? (toolCall.rawInput as Record<string, unknown>)
      : toolCall.args && typeof toolCall.args === 'object'
        ? (toolCall.args as Record<string, unknown>)
        : null;

  if (
    (name === 'call_mcp_tool' || /^MCP Tool [A-Za-z0-9_]+\??$/.test(title)) &&
    rawInput?.ServerName === serverName
  ) {
    return true;
  }

  // Never treat a shell command whose title mimics an MCP tool as an internal MCP call.
  if (typeof rawInput?.CommandLine === 'string') {
    return false;
  }

  const escaped = escapeRegExp(serverName);
  const directTitleRe = new RegExp(`^Run mcp_${escaped}_[A-Za-z0-9_]+\\??$`);
  if (directTitleRe.test(title)) {
    return true;
  }

  if (name.startsWith(`mcp_${serverName}_`)) {
    return true;
  }

  return false;
}

export function isAlwaysAllowOption(opt: PermissionOption): boolean {
  const k = (opt.kind || '').toLowerCase();
  const id = (opt.optionId || '').toLowerCase();
  const name = (opt.name || '').toLowerCase();
  return k === 'allow_always' || k.includes('always') || id.includes('always') || name.includes('always');
}

/**
 * Removes `Always allow` options when organization administrator policy blocks them
 * so a blocked rule can never be selected or restored mid-turn.
 */
export function filterBlockedPermissionOptions(
  options: readonly PermissionOption[],
  alwaysAllowBlocked: boolean
): PermissionOption[] {
  if (!alwaysAllowBlocked) return [...options];
  return options.filter((opt) => !isAlwaysAllowOption(opt));
}

export interface AgyPermissionDecision {
  readonly action: 'auto_approve' | 'ask_user' | 'cancel';
  readonly optionId?: string;
  readonly reason?: string;
}

const COORDINATOR_READ_TOOLS = new Set([
  'read_file', 'list_dir', 'find_by_name', 'grep_search', 'view_file',
  'view_file_outline', 'view_code_item', 'list_resources', 'read_resource',
]);

export function decideAgyPermission(params: {
  readonlyCoordinator?: boolean;
  mode: ChatMode | null;
  toolCall: Record<string, unknown>;
  options: readonly PermissionOption[];
  toolCallId?: string;
  orchestratorServerName?: string;
  adminPolicy?: AdminPolicySnapshot | null;
  argsSummary?: string;
}): AgyPermissionDecision {
  const toolCallId = String(
    params.toolCallId || params.toolCall.toolCallId || params.toolCall.id || ''
  );

  if (params.readonlyCoordinator) {
    const call = params.toolCall;
    const server = params.orchestratorServerName ?? ORCHESTRATOR_MCP_SERVER_NAME;
    const blocked = { action: 'cancel', reason: 'readonly_coordinator_blocked' } as const;
    const kind = String(call.kind ?? '').trim().toLowerCase();
    const raw = call.rawInput as Record<string, unknown> | undefined;
    const args = call.args as Record<string, unknown> | undefined;
    if (!params.mode || ['edit', 'write', 'delete', 'move', 'shell', 'terminal', 'fetch'].includes(kind) ||
        [raw, args].some(input => input != null && (typeof input !== 'object' ||
          'CommandLine' in input || ('ServerName' in input && input.ServerName !== server)))) {
      return blocked;
    }

    const name = call.name;
    if (toolCallId.startsWith('interaction_')) {
      if (kind === 'execute' || (name !== undefined && name !== 'ask_question') ||
          raw?.ToolName !== undefined || args?.ToolName !== undefined) return blocked;
      return { action: 'ask_user', reason: 'interaction_protected' };
    }

    // Unlike the legacy matcher, require server and registered tool identity in rawInput.
    const title = typeof call.title === 'string' ? call.title.trim() : '';
    const titleTool = /^MCP Tool ([A-Za-z0-9_]+)\??$/.exec(title)?.[1];
    const tool = raw?.ToolName;
    const internal = raw?.ServerName === server && typeof tool === 'string' &&
      ORCHESTRATOR_MCP_TOOLS.some(entry => entry.name === tool) &&
      (args?.ToolName === undefined || args.ToolName === tool) &&
      (!titleTool || titleTool === tool) &&
      (name === 'call_mcp_tool' || name === `mcp_${server}_${tool}` ||
        (name === undefined && titleTool === tool));
    const read = typeof name === 'string' && COORDINATOR_READ_TOOLS.has(name) &&
      kind !== 'execute' && !titleTool && raw?.ToolName === undefined && args?.ToolName === undefined;
    if (!internal && !read) return blocked;
    const once = params.options.find(option => option.kind === 'allow_once' && !isAlwaysAllowOption(option));
    if (!once) return { action: 'ask_user', reason: 'no_allow_once_option' };
    return {
      action: 'auto_approve',
      optionId: once.optionId,
      reason: internal ? 'internal_orchestrator_mcp' : 'readonly_coordinator_read',
    };
  }

  // `interaction_*` asks the user a question/choice — never auto-approve, even in turbo mode!
  if (toolCallId.startsWith('interaction_')) {
    return { action: 'ask_user', reason: 'interaction_protected' };
  }

  if (!params.mode) {
    return { action: 'cancel', reason: 'no_binding' };
  }

  const toolName = String(params.toolCall.name || params.toolCall.title || '');

  if (
    params.adminPolicy &&
    isAlwaysAllowBlockedByPolicy(params.adminPolicy, toolName, params.argsSummary)
  ) {
    return { action: 'ask_user', reason: 'admin_policy_always_allow_blocked' };
  }

  if (params.mode === 'accept-edits' && params.toolCall.kind === 'edit') {
    const once = selectAllowOnceOption(params.options);
    if (once) return {action: 'auto_approve', optionId: once.optionId, reason: 'edit_allow_once'};
  }

  if (params.mode === 'turbo') {
    const allowOnce = selectAllowOnceOption(params.options);
    if (allowOnce) {
      return { action: 'auto_approve', optionId: allowOnce.optionId, reason: 'turbo_allow_once' };
    }
    return { action: 'ask_user', reason: 'no_allow_once_option' };
  }

  if (
    (params.mode === 'auto' || params.mode === 'accept-edits' || params.mode === 'plan') &&
    isInternalOrchestratorMcpCall(params.toolCall, params.orchestratorServerName)
  ) {
    const allowOnce = selectAllowOnceOption(params.options);
    if (allowOnce) {
      return {
        action: 'auto_approve',
        optionId: allowOnce.optionId,
        reason: 'internal_orchestrator_mcp',
      };
    }
    return { action: 'ask_user', reason: 'no_allow_once_option' };
  }

  return { action: 'ask_user', reason: 'user_approval_required' };
}

const TRAILING_EXECUTOR_ERROR_RE =
  /\n⚠\ufe0f?\s*((?:agent executor error|failed to construct executor|UNAUTHENTICATED \(code 401\)): [^\r\n]+)\n?$/;
const STANDALONE_EXECUTOR_ERROR_RE =
  /^(?:⚠\ufe0f?\s*)?((?:agent executor error|failed to construct executor|UNAUTHENTICATED \(code 401\)): [^\r\n]+|Agent connection was lost and could not be re-established: Failed to rebuild agent: [\s\S]+)\n?$/;
const TRAILING_REBUILD_FAILED_RE =
  /\n(?:⚠\ufe0f?\s*)?(Agent connection was lost and could not be re-established: Failed to rebuild agent: [\s\S]+)\n?$/;
const TRAILING_QUOTA_NOTICE_RE =
  /\n⚠\ufe0f?\s*([^\r\n]*(?:quota exhausted|usage limit|capacity exhausted|reset[^\r\n]*in\s+\d+)[^\r\n]*)\n?$/i;
const STANDALONE_QUOTA_NOTICE_RE =
  /^⚠\ufe0f?\s*([^\r\n]*(?:quota exhausted|usage limit|capacity exhausted|reset[^\r\n]*in\s+\d+)[^\r\n]*)\n?$/i;

const QUOTA_EXHAUSTED_RE = /quota exhausted|usage limit|capacity exhausted|reset.*in\s+\d+/i;
const REBUILD_FAILED_RE = /Failed to rebuild agent:/i;

export interface AgyTurnFailureNotice {
  readonly message: string;
  readonly errorClass: AgentErrorClass;
  readonly sessionInvalidated: boolean;
}

/**
 * Promotes `agy` in-band executor/quota/rebuild error notices emitted before a misleading
 * `stopReason: "end_turn"` into structured turn failures while letting normal quoted prose pass.
 */
export function detectAgyTurnFailureNotice(
  text: string,
  opts?: { truncated?: boolean }
): AgyTurnFailureNotice | null {
  if (!text) return null;

  let matchedMessage: string | null = null;

  const trailingExec = TRAILING_EXECUTOR_ERROR_RE.exec(text);
  if (trailingExec?.[1]) {
    matchedMessage = trailingExec[1].trim();
  }

  if (!matchedMessage) {
    const trailingRebuild = TRAILING_REBUILD_FAILED_RE.exec(text);
    if (trailingRebuild?.[1]) {
      matchedMessage = trailingRebuild[1].trim();
    }
  }

  if (!matchedMessage) {
    const trailingQuota = TRAILING_QUOTA_NOTICE_RE.exec(text);
    if (trailingQuota?.[1]) {
      matchedMessage = trailingQuota[1].trim();
    }
  }

  if (!matchedMessage && !opts?.truncated) {
    const trimmed = text.trim();
    const standaloneExec = STANDALONE_EXECUTOR_ERROR_RE.exec(trimmed);
    if (standaloneExec?.[1]) {
      matchedMessage = standaloneExec[1].trim();
    } else {
      const standaloneQuota = STANDALONE_QUOTA_NOTICE_RE.exec(trimmed);
      if (standaloneQuota?.[1]) {
        matchedMessage = standaloneQuota[1].trim();
      }
    }
  }

  if (!matchedMessage) return null;

  const sessionInvalidated = REBUILD_FAILED_RE.test(matchedMessage);
  let errorClass: AgentErrorClass = 'provider_error';
  if (sessionInvalidated) {
    errorClass = 'session_invalidated';
  } else if (AUTH_REQUIRED_RE.test(matchedMessage)) {
    errorClass = 'auth_required';
  } else if (QUOTA_EXHAUSTED_RE.test(matchedMessage)) {
    errorClass = 'usage_limit';
  } else if (/rate limit|429|too many requests/i.test(matchedMessage)) {
    errorClass = 'rate_limited';
  } else if (/overloaded|503|529|unavailable/i.test(matchedMessage)) {
    errorClass = 'overloaded';
  } else if (isContextOverflow(matchedMessage) || /context.*(?:length|window|overflow|limit)|too many tokens/i.test(matchedMessage)) {
    errorClass = 'context_overflow';
  }

  return {
    message: matchedMessage,
    errorClass,
    sessionInvalidated,
  };
}

/**
 * Determines whether an unfinished tool call should hold the turn open past `end_turn`
 * (`paseo/provider.ts:200-213`). Daemons and recurring cron schedules do not hold the turn.
 */
export function keepsTurnOpen(toolName: string, rawArgs: unknown): boolean {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    return true;
  }
  const rec = rawArgs as Record<string, unknown>;
  if (rec.IsDaemon === true) return false;
  if (
    toolName === 'schedule' &&
    typeof rec.CronExpression === 'string' &&
    rec.CronExpression.trim().length > 0
  ) {
    return false;
  }
  return true;
}

/**
 * Serializes `McpServerInjection[]` into ACP `session/new` / `session/resume` `mcpServers` entries.
 *
 * CRITICAL (`agy 1.5.20` 실측 + `t3code/AcpSessionRuntime.ts:2382-2395`):
 * If `supportsHttpMcp !== true`, HTTP entries are NEVER sent (the ACP server rejects session
 * creation over a single unsupported `{ type: 'http' }` entry); stdio entries are sent instead.
 */
export function buildAcpMcpServers(
  servers: readonly McpServerInjection[] | undefined,
  supportsHttpMcp: boolean
): Array<Record<string, unknown>> {
  if (!servers || servers.length === 0) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const srv of servers) {
    if (supportsHttpMcp && srv.http) {
      out.push({
        type: 'http',
        name: srv.name,
        url: srv.http.url,
        headers: Object.entries(srv.http.headers ?? {}).map(([name, value]) => ({ name, value })),
      });
    } else if (srv.stdio) {
      out.push({
        name: srv.name,
        command: srv.stdio.command,
        args: [...srv.stdio.args],
        env: Object.entries(srv.stdio.env ?? {}).map(([name, value]) => ({ name, value })),
      });
    }
  }
  return out;
}

export function buildAcpSessionMeta(
  systemPromptAppend: string | undefined,
  supportsSystemPromptAppend: boolean
): Record<string, unknown> | undefined {
  if (!supportsSystemPromptAppend || !systemPromptAppend || !systemPromptAppend.trim()) {
    return undefined;
  }
  return {
    antigravity: {
      systemPrompt: {
        append: systemPromptAppend,
      },
    },
  };
}

function hashKey(input: string): string {
  if (!input) return '';
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex').slice(0, 16);
}

function classifyRpcError(msg: string): { errorClass: AgentErrorClass; sessionInvalidated: boolean } {
  if (REBUILD_FAILED_RE.test(msg) || /\b(?:session|conversation) not found\b/i.test(msg)) {
    return { errorClass: 'session_invalidated', sessionInvalidated: true };
  }
  if (AUTH_REQUIRED_RE.test(msg)) {
    return { errorClass: 'auth_required', sessionInvalidated: false };
  }
  if (QUOTA_EXHAUSTED_RE.test(msg)) {
    return { errorClass: 'usage_limit', sessionInvalidated: false };
  }
  if (/rate limit|429|too many requests/i.test(msg)) {
    return { errorClass: 'rate_limited', sessionInvalidated: false };
  }
  if (/overloaded|503|529|unavailable/i.test(msg)) {
    return { errorClass: 'overloaded', sessionInvalidated: false };
  }
  if (isContextOverflow(msg) || /context.*(?:length|window|overflow|limit)|too many tokens/i.test(msg)) {
    return { errorClass: 'context_overflow', sessionInvalidated: false };
  }
  return { errorClass: 'provider_error', sessionInvalidated: false };
}

function isAuthRequiredError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '');
  return AUTH_REQUIRED_RE.test(msg);
}

function summarizeToolArgs(name: string, title?: string, input?: unknown): string {
  const o = input && typeof input === 'object' ? (input as Record<string, unknown>) : null;
  if (o && typeof o.toolSummary === 'string' && o.toolSummary.trim()) {
    return o.toolSummary.trim();
  }
  if (title && title.trim() && title.trim() !== name) {
    const t = title.replace(/\s+/g, ' ').trim();
    return t.length > 72 ? t.slice(0, 72) + '…' : t;
  }
  if (!o) return '';
  const cand =
    o.Path ??
    o.path ??
    o.AbsolutePath ??
    o.TargetFile ??
    o.DirectoryPath ??
    o.SearchPath ??
    o.CommandLine ??
    o.command ??
    o.Query ??
    o.query ??
    o.Url ??
    o.url ??
    o.file_path ??
    '';
  const s = String(cand).replace(/\s+/g, ' ').trim();
  if (!s) return '';
  if (s.includes('/') && !s.includes(' ')) return path.basename(s);
  return s.length > 64 ? s.slice(0, 64) + '…' : s;
}

function formatToolOutput(rawOutput: unknown, content?: unknown): string {
  if (typeof rawOutput === 'string') return copyBoundedText(rawOutput, 1200);
  if (rawOutput && typeof rawOutput === 'object') {
    const r = rawOutput as Record<string, unknown>;
    if (typeof r.output === 'string') return copyBoundedText(r.output, 1200);
    if (typeof r.content === 'string') return copyBoundedText(r.content, 1200);
    if (typeof r.stdout === 'string') return copyBoundedText(r.stdout, 1200);
    if (typeof r.error === 'string') return copyBoundedText(r.error, 1200);
    try {
      return copyBoundedText(JSON.stringify(rawOutput, null, 2), 1200);
    } catch {
      return '';
    }
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (rec.type === 'content' && rec.content && typeof rec.content === 'object') {
        const inner = rec.content as Record<string, unknown>;
        if (typeof inner.text === 'string') parts.push(inner.text);
      } else if (typeof rec.text === 'string') {
        parts.push(rec.text);
      }
    }
    return copyBoundedText(parts.join('\n'), 1200);
  }
  return '';
}

function parseStepsPayload(args: unknown): ChatStepItem[] | null {
  if (!args || typeof args !== 'object') return null;
  const rawSteps = (args as Record<string, unknown>).steps;
  if (!Array.isArray(rawSteps)) return null;
  const out: ChatStepItem[] = [];
  for (const s of rawSteps) {
    if (!s || typeof s !== 'object') continue;
    const rec = s as Record<string, unknown>;
    const title = typeof rec.title === 'string' ? rec.title.trim() : '';
    const st = typeof rec.status === 'string' ? rec.status : 'pending';
    if (!title) continue;
    const status: ChatStepItem['status'] =
      st === 'in_progress' || st === 'done' || st === 'skipped' || st === 'failed' ? st : 'pending';
    out.push({ title, status });
  }
  return out.length > 0 ? out : null;
}

export function normalizeReadonlyOrchestratorPrompt(
  req: AgentSendPromptRequest,
  defaultModel?: string
): AgentSendPromptRequest {
  const model = req.model && req.model !== 'default' ? req.model : defaultModel;
  if (!model || !isReadonlyOrchestratorModel(model)) return req;
  if (req.delegatedFrom) {
    return { ...req, model: 'gemini-4-neon-high', effort: 'default', agentProfile: 'default' };
  }
  // Preserve the parent's permission ceiling for delegated workers.
  return {
    ...req,
    model,
    agentProfile: READONLY_ORCHESTRATOR_AGENT_PROFILE,
    orchestrationMode: !req.orchestrationMode || req.orchestrationMode === 'solo'
      ? 'efficiency' : req.orchestrationMode,
  };
}

export function resolveModelWithEffort(
  reqModel: string,
  reqEffort: string,
  cfg: Readonly<AgyPluginConfig>
): string {
  const effectiveModel = reqModel && reqModel !== 'default' ? reqModel : cfg.defaultModel || '';
  if (!effectiveModel || effectiveModel === 'default') return '';

  const neon = resolveReadonlyOrchestratorBackendModel(effectiveModel);
  if (neon) {
    return ['medium', 'high', 'xhigh'].includes(reqEffort) ? `gemini-4-neon-${reqEffort}` : neon;
  }

  const modelHasEmbeddedTier = /-(low|medium|high|xhigh|max)$/i.test(effectiveModel);
  const effectiveEffort =
    reqEffort && reqEffort !== 'default'
      ? reqEffort
      : modelHasEmbeddedTier
        ? 'default'
        : cfg.defaultEffort || 'default';

  if (effectiveEffort && effectiveEffort !== 'default') {
    const base = effectiveModel.replace(/-(low|medium|high|xhigh|max)$/i, '');
    const candidate = base + '-' + effectiveEffort;
    // Use known CLI tiers only; orchestrators and other literal IDs have no variants.
    if (FALLBACK_AGY_MODELS.some(model => model.value === candidate)) return candidate;
  }
  return effectiveModel;
}

function mapChatModeToAcpMode(mode: ChatMode): string {
  switch (mode) {
    case 'turbo':
      return 'yolo';
    case 'auto':
      return 'auto';
    case 'accept-edits':
      return 'auto_edit';
    case 'plan':
      return 'plan';
    case 'strict':
      return 'default';
    default:
      return 'auto';
  }
}

type DaemonKey = string;

interface PendingRpc {
  resolve: (res: unknown) => void;
  reject: (err: Error) => void;
}

interface AcpDaemon {
  authMethods?: {id: string}[];
  profileMcp: Set<string>;
  idleTimer?: NodeJS.Timeout;
  key: DaemonKey;
  proc: ChildProcess;
  assetRevision: number;
  lineBuf: string;
  stderrBuf: string;
  nextId: number;
  pending: Map<number, PendingRpc>;
  initPromise: Promise<void>;
  closed: boolean;
  stale: boolean;
  agentVersion: string | null;
  supportsPromptSteering: boolean;
  supportsSystemPromptAppend: boolean;
  supportsHttpMcp: boolean;
  supportsSessionClose: boolean;
  lineage: AgyProcessLineage | null;
  lineageTimer: ReturnType<typeof setInterval> | null;
  exitGraceTimer: ReturnType<typeof setTimeout> | null;
}

interface DeferredDoneInfo {
  stopReason: string;
}

// A failure in the recovery command itself must not generate a second RPC
// through a provider backoff or authentication gate.
function isCompactRefusal(value: unknown, depth = 3): boolean {
  if (typeof value === 'string' || typeof value === 'number') {
    const text = String(value).replace(/[_-]/g, ' ');
    return AUTH_REQUIRED_RE.test(text) || QUOTA_EXHAUSTED_RE.test(text) ||
      /\b(?:401|403|429|unauthorized|forbidden|rejected|auth required|authentication failed|rate limit\w*|usage limit|quota|too many requests|resource exhausted|retry after)\b/i.test(text);
  }
  if (!value || typeof value !== 'object' || depth <= 0) return false;
  const rec = value as Record<string, unknown>;
  return rec.retryAfter != null || rec.retry_after != null ||
    ['message', 'code', 'status', 'type', 'error', 'data', 'rateLimitInfo', 'stopReason'].some(
      key => isCompactRefusal(rec[key], depth - 1)
    );
}

function hasNewCheckpoint(
  before: TranscriptCheckpointInfo | null,
  after: TranscriptCheckpointInfo | null
): boolean {
  return after !== null && (after.checkpointCount > (before?.checkpointCount ?? 0) ||
    (!before?.compactedAfterLastPlanner && after.compactedAfterLastPlanner));
}

interface BackgroundCompact {
  kind: 'post_turn' | 'idle' | 'recovery';
  controller: AbortController;
  task: Promise<boolean>;
}

interface AgyMaintenance {
  idle: IdleCompactionScheduler;
  recovery: ContextRecovery;
  limit: LimitAutoResumeEngine;
  inputGeneration: number;
  finishingForCompact?: boolean;
  background?: BackgroundCompact;
}

interface TabSessionBinding {
  configOptions: ConfigOption[];
  requestedEffort?: string;
  modes?: ModeState;
  boundary: ReturnType<typeof createAntigravityPromptSteerBoundary>;
  plans: ReturnType<typeof makeAntigravityUpdateStepsPlans>;
  stream: ToolStream;
  patches: Map<string,string>;
  childCalls: Set<string>;
  artifacts: Map<string,number>;
  checkOutcome?: () => TurnFailure | undefined;
  stallTimer?: NodeJS.Timeout;
  readonlyCoordinator: boolean;
  maintenance?: AgyMaintenance;
  lastMetrics?: SessionMetrics;
  tabSessionId: string;
  daemonKey: DaemonKey;
  sessionId: string;
  cwd: string;
  addDirsKey: string;
  mcpConfigKey: string;
  systemPromptHash: string;
  model: string;
  mode: ChatMode;
  acpMode: string;
  inTurn: boolean;
  activeTurnId: string | null;
  inFlightPrompts: number;
  turnToken: number;
  activePromptPromise: Promise<void> | null;
  cancelledByUser: boolean;
  hasActiveWatcher: boolean;
  emittedToolIds: Set<string>;
  runningTools: Map<string, { name: string; outlivesTurn: boolean }>;
  postSettleHoldTimer: ReturnType<typeof setTimeout> | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  deferredDoneInfo: DeferredDoneInfo | null;
  turnTextTail: string;
  turnTextTruncated: boolean;
  isCompacting: boolean;
  cancelCompact?: () => void;
  suppressOutputForCompact: boolean;
  compactEmittedTextLen: number;
  compactObservedUsed: number;
  compactRefusal?: boolean;
  skipNextPreCompact?: boolean;
  lastObservedContextTokens: number;
  lastObservedContextWindow: number;
  receivedUsageThisTurn: boolean;
  turnHadToolCalls: boolean;
  turnStartPlannerCount: number;
  turnStartCheckpointCount: number;
  compactedSinceLastTurn: boolean;
  consecutiveAutoCompactFailures: number;
  autoCompactCircuitTripped: boolean;
  lastTurnWasSlashCommand: boolean;
  lastTurnWasCompactCommand: boolean;
  lastTurnWasDelegated: boolean;
}

interface PendingPermission {
  requestId: string;
  rpcId: number | string;
  daemon: AcpDaemon;
  tabSessionId: string;
  sessionId: string;
  options: PermissionOption[];
  alwaysAllowBlocked: boolean;
}

interface OneShotRun {
  proc: ChildProcess;
  lineage: AgyProcessLineage | null;
  timeoutTimer: ReturnType<typeof setTimeout> | null;
  exitGraceTimer: ReturnType<typeof setTimeout> | null;
}

/**
 * Official Antigravity ACP (`agy acp --stdio`) persistent bridge.
 *
 * Preserves the unmodified official `agy` binary and all built-in tools (2026-12-01 AGY ToS §6)
 * while applying the 8 production workarounds:
 * 1. `clientCapabilities.fs.writeTextFile = false` (preserves native diff edits) + capability probing
 * 2. `agy >= 1.5.4` mid-turn `session/prompt` steering (zero cancel, preserves running tools/subagents)
 * 3. `allow_once`-only auto-approval, `interaction_*` protection, `/logout` withholding, internal MCP auto-allow
 * 4. `AGY_CLI_DISABLE_AUTO_UPDATE="true"` via `buildAgySpawnEnv()`
 * 5. False `end_turn` failure promotion (`\n⚠ agent executor error`, quota notices, rebuild failures)
 * 6. `ToolsOutliveTurn` / `deferTurnOnRunningTools` + 30-minute post-settle hold
 * 7. `exit` detection (250ms grace) + `(pid, startedMs)` PGID lineage cleanup
 * 8. `TextDeltaCoalescer` (50ms), persistent `modelCache`, `turn_state`, stdio/HTTP MCP & `systemPrompt.append`,
 *    and `agy -p` `#76` 300s `SIGKILL` + empty exit-0 guard.
 */
export class AgyPluginBridge {
  private readonly openingDaemons = new Map<string, DaemonKey>();
  private daemons = new Map<DaemonKey, AcpDaemon>();
  private tabBindings = new Map<string, TabSessionBinding>();
  private sessionToTab = new Map<string, string>();
  private evictedBindings = new Map<string, { sessionId: string; cwd: string }>();
  private readonly openingTabs = new Map<string, string | null>();
  private readonly compactRequests = new Set<string>();
  private readonly closingSessions = new Map<string, Promise<void>>();
  private readonly isAppOnlySession: (sessionId: string) => boolean;
  private tabCloseGen = new Map<string, number>();
  // ACP session/update has no prompt id. Do not attach a new turn to a cancelled writer.
  private drainingPrompts = new Set<string>();
  private pendingQuestions = new Map<string, {
    tabSessionId: string; daemon: AcpDaemon; rpcId: string | number; respond: (answers: Answers | null) => unknown;
  }>();
  private pendingPermissions = new Map<string, PendingPermission>();
  private oneShotRuns = new Map<string, OneShotRun>();
  private sessionWatchers = new Map<string, () => void>();
  private lastMetricsSig = new Map<string, string>();
  private readonly getConfig: () => Readonly<AgyPluginConfig>;
  private readonly quota: AgyQuotaService;
  private readonly emit: (ev: AgyEvent) => void;
  private readonly onModelsUpdated?: (models: AgentModelOption[]) => void;
  private readonly resolveBinary: () => string;
  private readonly inspectTranscript: (sessionId: string) => TranscriptCheckpointInfo | null;
  private readonly analyzeSession: (
    sessionId: string,
    quotaSnapshot?: AccountQuotaSnapshot
  ) => SessionMetrics | null;
  private readonly persistSideEffects: boolean;
  private readonly appVersion: string;
  private readonly idleTtlMs: number;
  private readonly autoCompactTimeoutMs: number;
  private readonly recoveryDelayMs?: number;
  private readonly textCoalescer: TextDeltaCoalescer;
  private readonly thinkingCoalescer: TextDeltaCoalescer;
  private assetRevision = 0;
  private cachedVersion: string | null = null;
  private inFlightVersion: Promise<string> | null = null;
  private inFlightModels: Promise<AgyModelOption[]> | null = null;
  private cachedModels: { items: AgyModelOption[]; fetchedAt: number } | null = null;
  private cachedCommands: Array<{ name: string; description: string }> = [];
  private activeAuthLogin: {
    promise: Promise<{ ok: boolean; error?: string }>;
    cancel: () => void;
  } | null = null;
  private disposed = false;
  private readonly unwatchNetwork: () => void;

  constructor(opts: {
    getConfig: () => Readonly<AgyPluginConfig>;
    quota: AgyQuotaService;
    emit: (ev: AgyEvent) => void;
    onModelsUpdated?: (models: AgentModelOption[]) => void;
    resolveBinary?: () => string;
    inspectTranscript?: (sessionId: string) => TranscriptCheckpointInfo | null;
    isAppOnlySession?: (sessionId: string) => boolean;
    analyzeSession?: (
      sessionId: string,
      quotaSnapshot?: AccountQuotaSnapshot
    ) => SessionMetrics | null;
    persistSideEffects?: boolean;
    appVersion?: string;
    /** Idle ACP session reclamation timeout in ms (default 0; disabled unless explicitly configured). */
    idleTtlMs?: number;
    /** Safety timeout for automatic `/compact` requests in ms (default 90s). */
    autoCompactTimeoutMs?: number;
    recoveryDelayMs?: number;
  }) {
    this.getConfig = opts.getConfig;
    this.recoveryDelayMs = opts.recoveryDelayMs;
    this.quota = opts.quota;
    this.emit = opts.emit;
    this.onModelsUpdated = opts.onModelsUpdated;
    this.resolveBinary = opts.resolveBinary ?? resolveAgyBinary;
    this.inspectTranscript = opts.inspectTranscript ?? inspectTranscriptCompactionState;
    this.isAppOnlySession = opts.isAppOnlySession ?? (id => isAgyAppOnlySession(id) || appSummaryOnly(id));
    this.analyzeSession = opts.analyzeSession ?? analyzeSingleSession;
    this.persistSideEffects = opts.persistSideEffects ?? true;
    this.appVersion = opts.appVersion || '0.1.3';
    this.idleTtlMs =
      typeof opts.idleTtlMs === 'number' && Number.isFinite(opts.idleTtlMs) && opts.idleTtlMs >= 0
        ? opts.idleTtlMs
        : DEFAULT_AGY_IDLE_TTL_MS;
    this.autoCompactTimeoutMs =
      typeof opts.autoCompactTimeoutMs === 'number' &&
      Number.isFinite(opts.autoCompactTimeoutMs) &&
      opts.autoCompactTimeoutMs > 0
        ? opts.autoCompactTimeoutMs
        : DEFAULT_AUTO_COMPACT_TIMEOUT_MS;

    this.textCoalescer = new TextDeltaCoalescer({
      flushIntervalMs: 50,
      onFlush: (entry) => {
        this.emit({ type: 'text_delta', tabSessionId: entry.turnId, delta: entry.delta });
      },
    });
    this.thinkingCoalescer = new TextDeltaCoalescer({
      flushIntervalMs: 50,
      onFlush: (entry) => {
        this.emit({ type: 'thinking_delta', tabSessionId: entry.turnId, delta: entry.delta });
      },
    });

    const persistedModels = loadCachedAdapterModels('agent-agy');
    if (persistedModels && persistedModels.length > 0) {
      this.cachedModels = { items: persistedModels, fetchedAt: 0 };
    }
    this.unwatchNetwork = networkWatch.subscribe(() => this.releaseIdleSessionsOnNetworkChange());
  }

  private releaseIdleSessionsOnNetworkChange(): void {
    if (this.disposed) return;
    for (const binding of [...this.tabBindings.values()]) {
      if (
        binding.inTurn ||
        binding.inFlightPrompts > 0 ||
        binding.postSettleHoldTimer !== null ||
        binding.deferredDoneInfo !== null ||
        this.openingTabs.has(binding.tabSessionId) ||
        this.maintenancePending(binding) ||
        this.hasPendingPermissionForTab(binding.tabSessionId)
      ) {
        continue;
      }
      void this.closeSession(binding.tabSessionId, { keepWatcher: true, preserveSession: true });
    }
  }

  /** Pre-warm the default ACP daemon silently so the first prompt has near-zero startup lag */
  async warmup(): Promise<void> {
    if (this.disposed) return;
    await this.ensureDaemon(buildAgyDaemonKey(false)).catch(() => {
      // ignore if agy CLI is unavailable or not yet authenticated
    });
  }

  /** Returns whether the active daemon (or detected CLI version) supports `agy >= 1.5.4` steering. */
  supportsSteering(): boolean {
    const activeDaemon =
      this.daemons.get(buildAgyDaemonKey(false)) ??
      this.daemons.get(buildAgyDaemonKey(true)) ??
      Array.from(this.daemons.values()).find((d) => !d.closed && d.agentVersion !== null);
    if (activeDaemon && !activeDaemon.closed && activeDaemon.agentVersion !== null) {
      return activeDaemon.supportsPromptSteering;
    }
    const ver = this.detectVersion();
    if (!ver || ver === '미설치') return false;
    return supportsAgyPromptSteering(ver);
  }

  /** Returns the active provider turn ID for a tab session, if running. */
  getActiveTurnId(tabSessionId: string): string | null {
    const binding = this.tabBindings.get(tabSessionId);
    if (!binding || !binding.inTurn) return null;
    return binding.activeTurnId;
  }

  getActiveBindingCount(): number {
    return this.tabBindings.size;
  }

  private hasPendingPermissionForTab(tabSessionId: string): boolean {
    for (const pending of this.pendingQuestions.values()) {
      if (pending.tabSessionId === tabSessionId) return true;
    }
    for (const pending of this.pendingPermissions.values()) {
      if (pending.tabSessionId === tabSessionId) return true;
    }
    return false;
  }

  private clearBindingIdleTimer(binding: TabSessionBinding): void {
    if (binding.idleTimer) {
      clearTimeout(binding.idleTimer);
      binding.idleTimer = null;
    }
  }

  private saveEvictedBinding(binding: TabSessionBinding): void {
    if (!binding.sessionId) return;
    // Refresh recency without replacing a newer resume target selected by sendPrompt.
    const selected = this.evictedBindings.get(binding.tabSessionId);
    setBounded(this.evictedBindings, binding.tabSessionId, selected ?? {
      sessionId: binding.sessionId,
      cwd: binding.cwd,
    }, MAX_EVICTED_BINDING_CACHE);
  }

  private maintenancePending(binding: TabSessionBinding): boolean {
    const m = binding.maintenance;
    return !!m && (!!m.background || m.idle.scheduledAt !== null || m.limit.scheduledAt !== null ||
      m.recovery.state === 'waiting' || m.recovery.state === 'compacting');
  }

  private scheduleBindingIdleReap(binding: TabSessionBinding): void {
    this.clearBindingIdleTimer(binding);
    if (
      this.idleTtlMs <= 0 ||
      this.maintenancePending(binding) ||
      this.disposed ||
      binding.inTurn ||
      binding.inFlightPrompts > 0 ||
      binding.postSettleHoldTimer !== null ||
      binding.deferredDoneInfo !== null
    ) {
      return;
    }
    binding.idleTimer = setTimeout(() => {
      binding.idleTimer = null;
      if (this.disposed || this.tabBindings.get(binding.tabSessionId) !== binding) return;
      if (
        binding.inTurn ||
        binding.inFlightPrompts > 0 ||
        binding.postSettleHoldTimer !== null ||
        binding.deferredDoneInfo !== null
      ) {
        return;
      }
      if (this.openingTabs.has(binding.tabSessionId) || this.maintenancePending(binding) ||
          this.hasPendingPermissionForTab(binding.tabSessionId)) {
        this.scheduleBindingIdleReap(binding);
        return;
      }
      void this.closeSession(binding.tabSessionId, { keepWatcher: true, preserveSession: true });
    }, this.idleTtlMs);
    binding.idleTimer.unref?.();
  }

  private async sendBestEffortSessionClose(
    daemon: AcpDaemon | undefined,
    sessionId: string
  ): Promise<void> {
    if (!daemon || daemon.closed || !daemon.supportsSessionClose || !sessionId) return;
    const closing = this.sendRequest(daemon, 'session/close', { sessionId })
      .then(() => {}, () => {})
      .finally(() => this.closingSessions.delete(sessionId));
    this.closingSessions.set(sessionId, closing);
    await this.awaitSettlement(closing, 2500);
  }

  private async awaitSettlement(request: Promise<unknown>, ms = 15_000): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        request.then(() => true, () => true),
        new Promise<boolean>(resolve => {
          timer = setTimeout(() => resolve(false), ms);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private bumpTabCloseGen(tabSessionId: string): void {
    const next = (this.tabCloseGen.get(tabSessionId) ?? 0) + 1;
    this.tabCloseGen.delete(tabSessionId);
    this.tabCloseGen.set(tabSessionId, next);
    // An opening prompt still needs its generation to detect cancellation.
    for (const key of this.tabCloseGen.keys()) {
      if (this.tabCloseGen.size <= MAX_TAB_CLOSE_GEN) break;
      if (!this.openingTabs.has(key)) this.tabCloseGen.delete(key);
    }
  }

  async closeSession(
    tabSessionId: string,
    opts?: { keepWatcher?: boolean; preserveSession?: boolean; keepSandboxDaemon?: boolean }
  ): Promise<void> {
    if (!opts?.preserveSession) {
      this.bumpTabCloseGen(tabSessionId);
      this.evictedBindings.delete(tabSessionId);
    }
    this.killOneShot(tabSessionId);
    this.cancelPendingPermissionsForTab(tabSessionId);
    if (!opts?.keepWatcher) {
      this.unwatchSession(tabSessionId);
    }

    const binding = this.tabBindings.get(tabSessionId);
    if (!binding) return;

    this.clearBindingIdleTimer(binding);
    this.clearPostSettleHold(binding);
    this.flushDeltasForTab(tabSessionId);
    if (opts?.preserveSession) {
      this.saveEvictedBinding(binding);
    }
    this.disposeMaintenance(binding);

    this.tabBindings.delete(tabSessionId);
    if (this.sessionToTab.get(binding.sessionId) === tabSessionId) {
      this.sessionToTab.delete(binding.sessionId);
    }

    const daemon = this.daemons.get(binding.daemonKey);
    if (daemon && !daemon.closed) {
      if (binding.inTurn) {
        binding.cancelledByUser = true;
        this.clearPrompt(binding);
        binding.inTurn = false;
        binding.activeTurnId = null;
        binding.inFlightPrompts = 0;
        binding.deferredDoneInfo = null;
        binding.runningTools.clear();
        if (binding.cancelCompact) binding.cancelCompact();
        else if (!binding.isCompacting) this.sendNotification(daemon, 'session/cancel', { sessionId: binding.sessionId });
      }
      if (binding.activePromptPromise && !await this.awaitSettlement(binding.activePromptPromise)) {
        this.reserveUntilSettled(binding);
      }
      await this.sendBestEffortSessionClose(daemon, binding.sessionId);
    }

    if (daemon && this.daemons.get(binding.daemonKey) === daemon) {
      this.reapUnusedDaemon(binding.daemonKey, !opts?.keepSandboxDaemon);
    }
  }

  private reapUnusedDaemon(key: DaemonKey, closeSandbox = false): void {
    const daemon = this.daemons.get(key);
    if (!daemon || key === buildAgyDaemonKey(false)) return;
    clearTimeout(daemon.idleTimer);
    const inUse = () => [...this.openingDaemons.values()].includes(key) ||
      [...this.tabBindings.values()].some(binding => binding.daemonKey === key);
    if (inUse()) return;
    if (closeSandbox && parseAgyDaemonKey(key).sandbox) {
      this.shutdownDaemon(key);
      return;
    }
    daemon.idleTimer = setTimeout(() => {
      if (this.daemons.get(key) === daemon && !inUse()) {
        this.shutdownDaemon(key);
      }
    }, 5 * 60_000);
    daemon.idleTimer.unref?.();
  }

  /** Returns the OS PID associated with the tab session's active CLI process (for watchdog CPU monitoring). */
  getProcessPid(tabSessionId: string): number | null {
    const oneShot = this.oneShotRuns.get(tabSessionId);
    if (oneShot && !oneShot.proc.killed && typeof oneShot.proc.pid === 'number') {
      return oneShot.proc.pid;
    }
    const binding = this.tabBindings.get(tabSessionId);
    if (!binding) return null;
    const daemon = this.daemons.get(binding.daemonKey);
    if (daemon && !daemon.closed && typeof daemon.proc.pid === 'number') {
      return daemon.proc.pid;
    }
    return null;
  }

  private hasBusySession(key: DaemonKey): boolean {
    return [...this.tabBindings.values()].some(b => b.daemonKey === key &&
      (b.inTurn || b.isCompacting || b.maintenance?.background || this.compactRequests.has(b.sessionId)));
  }

  /** Bumping assetRevision marks active ACP daemons stale so idle ones reload new plugins/MCP */
  bumpAssetRevision(): void {
    this.assetRevision += 1;
    for (const daemon of this.daemons.values()) {
      daemon.stale = true;
      if (!this.hasBusySession(daemon.key)) {
        this.shutdownDaemon(daemon.key);
      }
    }
  }

  getCachedVersion(): string | null {
    return this.cachedVersion;
  }

  detectVersionAsync(): Promise<string> {
    if (this.cachedVersion !== null) return Promise.resolve(this.cachedVersion);
    if (this.inFlightVersion) return this.inFlightVersion;
    this.inFlightVersion = new Promise<string>((resolve) => {
      execFile(this.resolveBinary(), ['--version'], {
        encoding: 'utf8',
        timeout: 2000,
        env: buildAgySpawnEnv(),
      }, (err, stdout) => resolve(err ? '미설치' : stdout.trim()));
    }).catch(() => '미설치').then(version => {
      // ACP may have initialized while the probe was running.
      return this.cachedVersion ??= version;
    }).finally(() => { this.inFlightVersion = null; });
    return this.inFlightVersion;
  }

  detectVersion(): string {
    if (this.cachedVersion !== null) return this.cachedVersion;
    try {
      this.cachedVersion = execFileSync(this.resolveBinary(), ['--version'], {
        encoding: 'utf8',
        timeout: 2000,
        env: buildAgySpawnEnv(),
      }).trim();
    } catch {
      this.cachedVersion = '미설치';
    }
    return this.cachedVersion;
  }

  async listModels(force = false): Promise<AgyModelOption[]> {
    return withReadonlyOrchestratorModels(await this.listBackendModels(force));
  }

  private listBackendModels(force: boolean): Promise<AgyModelOption[]> {
    if (!force && this.inFlightModels) return this.inFlightModels;
    if (
      !force &&
      this.cachedModels &&
      this.cachedModels.fetchedAt > 0 &&
      Date.now() - this.cachedModels.fetchedAt < 300_000
    ) {
      return Promise.resolve(this.cachedModels.items);
    }
    const pending = new Promise<AgyModelOption[]>((resolve) => {
      execFile(
        this.resolveBinary(),
        ['models'],
        { cwd: os.homedir(), timeout: 12_000, maxBuffer: 256 * 1024, env: buildAgySpawnEnv() },
        (err, stdout) => {
          if (err || !stdout) {
            const fallback =
              this.cachedModels?.items || loadCachedAdapterModels('agent-agy') || FALLBACK_AGY_MODELS;
            resolve(fallback);
            return;
          }
          const parsed: AgyModelOption[] = [];
          const seen = new Set<string>();
          const clean = stdout.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').replace(/\r/g, '\n');
          for (const rawLine of clean.split('\n')) {
            const line = rawLine.trim();
            if (!line || line.includes('Fetching available models')) continue;
            const m = line.match(/^([a-z0-9][a-z0-9._-]+)(?:\t+|\s{2,})(.+)$/i);
            if (m) {
              const value = m[1].trim();
              const label = m[2].trim();
              if (!seen.has(value)) {
                seen.add(value);
                parsed.push({ value, label });
              }
            }
          }
          const items =
            parsed.length > 0
              ? parsed
              : this.cachedModels?.items || loadCachedAdapterModels('agent-agy') || FALLBACK_AGY_MODELS;
          if (parsed.length > 0) {
            this.recordDiscoveredModels(items);
          }
          resolve(items);
        }
      );
    }).finally(() => {
      if (this.inFlightModels === pending) this.inFlightModels = null;
    });
    this.inFlightModels = pending;
    return pending;
  }

  private recordDiscoveredModels(items: AgyModelOption[]): void {
    if (items.length === 0) return;
    this.cachedModels = { items, fetchedAt: Date.now() };
    if (this.persistSideEffects) {
      saveCachedAdapterModels('agent-agy', items);
    }
    this.onModelsUpdated?.(withReadonlyOrchestratorModels(items));
  }

  private emitMetricsIfChanged(tabSessionId: string, metrics: SessionMetrics | null): void {
    if (!metrics) return;
    const binding = this.tabBindings.get(tabSessionId);
    if (binding?.isCompacting || (binding && metrics.conversationId !== binding.sessionId)) return;
    if (
      binding?.compactedSinceLastTurn &&
      !metrics.recentTurns?.[0]?.compacted &&
      binding.lastObservedContextTokens > 0 &&
      metrics.currentContext > binding.lastObservedContextTokens * 1.25
    ) {
      // Disk transcript has not flushed the new CHECKPOINT yet; keep the freshly lowered HUD usage.
      return;
    }
    if (binding) binding.lastMetrics = metrics;
    metrics = this.decorateMetrics(metrics, binding);
    const sig = [
      metrics.autoCompactThreshold, metrics.isAutoCompactEnabled, metrics.precomputeCompactionEnabled,
      metrics.idleCompactionEnabled, metrics.compactRecoveryState, metrics.limitAutoResumeAt,
      metrics.conversationId,
      metrics.invocations,
      metrics.currentContext,
      metrics.sessionCumulative,
      metrics.lastTurnOutput,
      metrics.lastCallAt ?? 0,
      metrics.recentTurns?.[0]?.compacted ? '1' : '0',
      metrics.quotaUpdatedAt ?? '',
    ].join('|');
    if (this.lastMetricsSig.get(tabSessionId) === sig) return;
    this.lastMetricsSig.set(tabSessionId, sig);
    this.emit({ type: 'metrics', tabSessionId, metrics });
  }

  watchSession(tabSessionId: string, conversationId: string): SessionMetrics | null {
    this.unwatchSession(tabSessionId);
    const initial = analyzeSingleSession(conversationId, this.quota.getCachedSnapshot());
    const stop = watchSingleSession(
      conversationId,
      () => this.quota.getCachedSnapshot(),
      (metrics) => {
        this.emitMetricsIfChanged(tabSessionId, metrics);
      }
    );
    this.sessionWatchers.set(tabSessionId, stop);
    const binding = this.tabBindings.get(tabSessionId);
    if (binding && initial && binding.sessionId === conversationId) binding.lastMetrics = initial;
    return initial ? this.decorateMetrics(initial, binding) : null;
  }

  unwatchSession(tabSessionId: string): void {
    const prev = this.sessionWatchers.get(tabSessionId);
    if (prev) {
      prev();
      this.sessionWatchers.delete(tabSessionId);
    }
    this.lastMetricsSig.delete(tabSessionId);
  }

  cancelTurn(tabSessionId: string): void {
    this.flushDeltasForTab(tabSessionId);
    this.killOneShot(tabSessionId);
    this.cancelPendingPermissionsForTab(tabSessionId);

    const binding = this.tabBindings.get(tabSessionId);
    if (this.openingTabs.has(tabSessionId) && !binding?.inTurn) {
      this.bumpTabCloseGen(tabSessionId);
    }
    if (!binding) return;
    const maintenance = binding.maintenance;
    if (maintenance) {
      maintenance.inputGeneration++;
      maintenance.background?.controller.abort();
      maintenance.idle.cancel();
      maintenance.limit.cancel();
      maintenance.recovery.cancel();
    }
    if (!binding.inTurn) return;
    binding.cancelledByUser = true;
    binding.boundary.settle();

    const daemon = this.daemons.get(binding.daemonKey);
    if (binding.cancelCompact) binding.cancelCompact();
    else if (daemon && !daemon.closed && !binding.isCompacting) {
      this.sendNotification(daemon, 'session/cancel', { sessionId: binding.sessionId });
      const pending = binding.activePromptPromise;
      if (pending) {
        void this.awaitSettlement(pending).then(settled => {
          if (settled || !binding.inTurn || binding.activePromptPromise !== pending) return;
          this.reserveUntilSettled(binding);
          this.finalizeTurn(binding, {exitCode: 0});
        });
      }
    }

    // If the turn was only being held open for background tools after `end_turn`, finish immediately.
    if (binding.deferredDoneInfo !== null && binding.inFlightPrompts === 0) {
      this.clearPostSettleHold(binding);
      binding.runningTools.clear();
      binding.deferredDoneInfo = null;
      this.finalizeTurn(binding, {
        exitCode: 0,
      });
    }
  }

  submitAuthCode(tabSessionId: string, code: string): boolean {
    const oneShot = this.oneShotRuns.get(tabSessionId);
    if (oneShot && !oneShot.proc.killed && oneShot.proc.stdin?.writable) {
      oneShot.proc.stdin.write(code.trim() + '\n');
      return true;
    }
    return false;
  }

  private emitAuthRequired(tabSessionId: string): void {
    this.emit({
      type: 'auth_required',
      tabSessionId,
      title: 'agy CLI 로그인 필요',
      mode: 'acp',
      message:
        '로컬 agy CLI 로그인이 풀렸습니다. 아래 버튼을 누르면 브라우저에서 공식 agy CLI 로그인을 바로 완료할 수 있습니다.',
      methods: DEFAULT_ACP_AUTH_METHODS,
    });
  }

  /**
   * Triggers the official `agy acp` native loopback CLI sign-in (`authenticate` JSON-RPC).
   * Opens the user's browser, listens on `http://localhost:<port>/auth/callback`, persists credentials
   * directly into the local `agy` CLI store, and refreshes models + quota on completion.
   */
  async startCliLogin(methodId = 'oauth-personal'): Promise<{ ok: boolean; error?: string }> {
    if (this.activeAuthLogin) {
      return this.activeAuthLogin.promise;
    }

    const chosenMethod = methodId?.trim() || 'oauth-personal';
    let cancelled = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

    const cancel = () => {
      if (cancelled) return;
      cancelled = true;
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
      this.shutdownDaemon(buildAgyDaemonKey(false));
    };

    const promise = (async (): Promise<{ ok: boolean; error?: string }> => {
      try {
        const daemon = await this.ensureDaemon(buildAgyDaemonKey(false));
        if (cancelled) return { ok: false, error: '로그인이 취소되었습니다.' };

        await new Promise<void>((resolve, reject) => {
          timeoutHandle = setTimeout(() => {
            cancel();
            reject(new Error('로그인 대기 시간이 초과되었습니다 (3분). 다시 시도해 주세요.'));
          }, 180_000);

          this.sendRequest(daemon, 'authenticate', { methodId: antigravityAuthMethodId(chosenMethod, daemon.authMethods) })
            .then(() => {
              if (timeoutHandle) {
                clearTimeout(timeoutHandle);
                timeoutHandle = null;
              }
              resolve();
            })
            .catch((err) => {
              if (timeoutHandle) {
                clearTimeout(timeoutHandle);
                timeoutHandle = null;
              }
              reject(err);
            });
        });

        if (cancelled) return { ok: false, error: '로그인이 취소되었습니다.' };

        // Reset any secondary sandbox daemon so it picks up the fresh CLI credentials
        for (const key of this.daemons.keys()) {
          if (parseAgyDaemonKey(key).sandbox) this.shutdownDaemon(key);
        }
        this.cachedModels = null;
        void this.listModels(true);
        void this.quota.fetchLiveQuota(true);
        this.emit({ type: 'auth_cleared', tabSessionId: '' });
        return { ok: true };
      } catch (err) {
        if (cancelled) return { ok: false, error: '로그인이 취소되었습니다.' };
        const raw = err instanceof Error ? err.message : String(err);
        if (/cancel/i.test(raw)) {
          return { ok: false, error: '로그인이 취소되었습니다.' };
        }
        return { ok: false, error: raw || 'agy CLI 로그인에 실패했습니다.' };
      } finally {
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
        this.activeAuthLogin = null;
      }
    })();

    this.activeAuthLogin = { promise, cancel };
    return promise;
  }

  cancelCliLogin(): boolean {
    if (!this.activeAuthLogin) return false;
    this.activeAuthLogin.cancel();
    return true;
  }

  respondQuestion(tabSessionId: string, requestId: string, answers: Answers | null): boolean {
    const pending = this.pendingQuestions.get(requestId);
    if (!pending || pending.tabSessionId !== tabSessionId) return false;
    this.pendingQuestions.delete(requestId);
    if (!pending.daemon.closed) this.sendJsonRpcResponse(pending.daemon, pending.rpcId, pending.respond(answers));
    this.emit({ type: 'question_cleared', tabSessionId, requestId });
    return true;
  }

  cancelQuestion(requestId: string): boolean {
    const pending = this.pendingQuestions.get(requestId);
    return !!pending && this.respondQuestion(pending.tabSessionId, requestId, null);
  }

  private askQuestion(daemon: AcpDaemon, rpcId: string | number, binding: TabSessionBinding,
    questions: QuestionItem[], respond: (answers: Answers | null) => unknown) {
    const { tabSessionId } = binding;
    const requestId = crypto.randomUUID();
    this.pendingQuestions.set(requestId, { daemon, rpcId, tabSessionId, respond });
    this.flushDeltasForTab(tabSessionId);
    this.emit({ type: 'question_request', tabSessionId, request: { requestId, questions } });
  }

  respondPermission(tabSessionId: string, requestId: string, optionId: string | null): boolean {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending || pending.tabSessionId !== tabSessionId) return false;
    this.pendingPermissions.delete(requestId);

    let effectiveOptionId = pending.options.some(o => o.optionId === optionId) ? optionId : null;
    if (effectiveOptionId && pending.alwaysAllowBlocked) {
      const matched = pending.options.find((o) => o.optionId === effectiveOptionId);
      if (matched && isAlwaysAllowOption(matched)) {
        // Downgrade any blocked `Always allow` response to `allow_once` or cancel
        effectiveOptionId = selectAllowOnceOption(pending.options)?.optionId ?? null;
      }
    }

    if (!pending.daemon.closed) {
      const result = effectiveOptionId
        ? { outcome: { outcome: 'selected', optionId: effectiveOptionId } }
        : { outcome: { outcome: 'cancelled' } };
      this.sendJsonRpcResponse(pending.daemon, pending.rpcId, result);
    }
    this.emit({ type: 'permission_cleared', tabSessionId, requestId });
    return true;
  }

  private refusePrompt(tabSessionId: string, error: string): AgentSendPromptResult {
    this.emit({ type: 'notice', tabSessionId, level: 'warn', text: error });
    return { ok: false, error };
  }

  async sendPrompt(req: AgentSendPromptRequest): Promise<AgentSendPromptResult> {
    const tab = req.tabSessionId;
    if (this.disposed) return { ok: false, error: '세션이 종료되었습니다.' };
    const known = this.evictedBindings.get(tab) ?? this.tabBindings.get(tab);
    const target = req.externalSessionId || req.agyConversationId || known?.sessionId || null;
    // Keep the selected ID even if another tab already owns its in-flight resume.
    if (target && !this.openingTabs.has(tab) && !this.tabBindings.get(tab)?.inTurn &&
        target !== known?.sessionId && req.deliveryMode !== 'steer') {
      setBounded(this.evictedBindings, tab, {
        sessionId: target,
        cwd: req.cwd || known?.cwd || os.homedir(),
      }, MAX_EVICTED_BINDING_CACHE);
    }
    if (this.openingTabs.has(tab) || (target && [...this.openingTabs.values()].includes(target))) {
      return this.refusePrompt(tab, '이 대화의 이전 요청을 연결 중입니다. 잠시 후 다시 보내 주세요.');
    }
    this.openingTabs.set(tab, target);
    try {
      return await this.sendPromptForTab(req, target);
    } finally {
      this.openingTabs.delete(tab);
      const key = this.openingDaemons.get(tab);
      this.openingDaemons.delete(tab);
      if (key) this.reapUnusedDaemon(key);
    }
  }

  private async sendPromptForTab(
    req: AgentSendPromptRequest, resumeConvId: string | null
  ): Promise<AgentSendPromptResult> {
    const startCloseGen = this.tabCloseGen.get(req.tabSessionId) ?? 0;
    const ended = () => this.disposed || (this.tabCloseGen.get(req.tabSessionId) ?? 0) !== startCloseGen;
    const closed = { ok: false, error: '세션이 종료되었습니다.' };
    this.killOneShot(req.tabSessionId);

    const trimmed = preservePromptText(req.prompt);
    const hasAttachments = Array.isArray(req.images) && req.images.length > 0;
    if (!trimmed && !hasAttachments) return { ok: false, error: '빈 메시지입니다.' };

    // Block withheld built-in commands (e.g. `/logout`) before reaching ACP to protect shared CLI auth.
    const withheldCmd = matchWithheldAgyCommand(trimmed);
    if (withheldCmd) {
      return {
        ok: false,
        error: `/${withheldCmd} 명령은 공유 agy CLI 세션을 보호하기 위해 차단되어 있습니다.`,
      };
    }

    // Cancel before the first await: a human turn owns the next prompt, even when
    // the previous done event synchronously drained the UI queue.
    const prior = this.tabBindings.get(req.tabSessionId);
    const maintenance = prior?.maintenance;
    const superseded = maintenance?.background;
    const skipCompact = !!superseded || maintenance?.finishingForCompact || prior?.skipNextPreCompact;
    if (maintenance) {
      maintenance.inputGeneration++;
      superseded?.controller.abort();
      maintenance.idle.onUserInput();
      if (req.delegatedFrom) {
        maintenance.recovery.cancel();
        maintenance.limit.cancel();
      } else {
        maintenance.recovery.onUserInput();
        maintenance.limit.onUserInput();
      }
      if (superseded) {
        await superseded.task;
        if (ended() || this.tabBindings.get(req.tabSessionId) !== prior) return closed;
      }
    }

    const cfg = this.getConfig();
    const effectiveMode: ChatMode = req.mode || cfg.localPermission || 'auto';
    req = normalizeReadonlyOrchestratorPrompt(req, cfg.defaultModel);
    const profiles = listAgyAgentProfiles();
    const effectiveAgentProfile = resolvePromptProfile(
      req.agentProfile, cfg.defaultAgentProfile, Boolean(req.delegatedFrom), profiles
    );
    if (!effectiveAgentProfile) {
      return this.refusePrompt(
        req.tabSessionId,
        `선택한 AGY 에이전트 프로필(${req.agentProfile?.trim()})을 찾을 수 없습니다.`
      );
    }
    const readonlyCoordinator = effectiveAgentProfile === READONLY_ORCHESTRATOR_AGENT_PROFILE ||
      profiles.some(profile => profile.id === effectiveAgentProfile && profile.isCoordinator);
    const daemonKey: DaemonKey = buildAgyDaemonKey(effectiveMode === 'strict', effectiveAgentProfile);
    const known = this.evictedBindings.get(req.tabSessionId) ?? prior;
    const cwdExists = Boolean(req.cwd && fs.existsSync(req.cwd));
    const cwd = cwdExists || resumeConvId ? (req.cwd || known?.cwd || os.homedir()) : os.homedir();
    if (resumeConvId) {
      if (!fs.existsSync(cwd)) {
        return this.refusePrompt(req.tabSessionId, '기존 대화의 작업 폴더가 없어 전송을 중지했습니다. 폴더를 확인해 주세요.');
      }
    } else if (req.cwd && !cwdExists) {
      this.emit({
        type: 'notice',
        tabSessionId: req.tabSessionId,
        level: 'warn',
        text: `작업 폴더가 존재하지 않아 홈 폴더(${cwd})로 대체되었습니다: ${req.cwd}`,
      });
    }
    const addDirs = Array.isArray(req.addDirs)
      ? Array.from(new Set(req.addDirs.filter((d) => d && d !== cwd && fs.existsSync(d))))
      : [];
    const addDirsKey = addDirs.join('|');
    const desiredModel = resolveModelWithEffort(req.model, req.effort, cfg);
    if (resumeConvId) {
      if (!/^[a-zA-Z0-9_-]{1,240}$/.test(resumeConvId) ||
          (req.externalSessionId && req.agyConversationId && req.externalSessionId !== req.agyConversationId)) {
        return this.refusePrompt(req.tabSessionId, '대화 ID를 확인할 수 없어 전송하지 않았습니다. 기존 대화를 다시 열어 주세요.');
      }
      if (known && known.cwd !== cwd && !req.externalSessionId && !req.agyConversationId) {
        return this.refusePrompt(req.tabSessionId, '작업 폴더가 달라졌습니다. 기존 대화를 다시 열어 주세요.');
      }
      const owner = this.sessionToTab.get(resumeConvId);
      if (owner && owner !== req.tabSessionId) {
        return this.refusePrompt(req.tabSessionId, '이미 다른 탭에서 사용 중인 대화입니다. 해당 탭에서 이어가 주세요.');
      }
      if (!prior?.inTurn && this.compactRequests.has(resumeConvId)) {
        return this.refusePrompt(req.tabSessionId, '이전 압축의 종료를 아직 확인하지 못해 전송하지 않았습니다. 잠시 후 다시 보내 주세요.');
      }
      if (!prior || prior.sessionId !== resumeConvId) {
        if (this.isAppOnlySession(resumeConvId)) {
          return this.refusePrompt(req.tabSessionId, '이 대화는 Antigravity 데스크톱 앱 전용 세션이라 CLI에서 바로 이어갈 수 없습니다. 데스크톱 앱에서 이어가거나 새 대화로 맥락을 옮겨 시작해 주세요.');
        }
      }
      if (this.drainingPrompts.has(resumeConvId)) {
        return this.refusePrompt(req.tabSessionId, '이전 요청의 취소를 기다리는 중입니다.');
      }
      const closing = this.closingSessions.get(resumeConvId);
      if (closing && !await this.awaitSettlement(closing)) {
        return this.refusePrompt(req.tabSessionId, '이전 연결을 종료 중입니다. 잠시 후 같은 대화에 다시 보내 주세요.');
      }
      if (ended()) return closed;
    }

    if (CLI_ONLY_SLASH_RE.test(trimmed)) {
      if (prior?.inTurn) return this.refusePrompt(req.tabSessionId, '진행 중인 요청이 끝난 뒤 명령을 보내 주세요.');
      return this.sendOneShotCommand(resumeConvId ? { ...req, cwd, externalSessionId: resumeConvId } : req);
    }

    this.openingDaemons.set(req.tabSessionId, daemonKey);
    let daemon: AcpDaemon;
    try {
      // If daemon was marked stale by Layer 2 asset toggle and idle, respawn fresh
      const existingDaemon = this.daemons.get(daemonKey);
      if (existingDaemon?.stale && !this.hasBusySession(daemonKey)) this.shutdownDaemon(daemonKey);
      daemon = await this.ensureDaemon(daemonKey);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    const http = daemon.supportsHttpMcp ||
      (acceptsUnadvertisedHttpMcp && compareSemver(daemon.agentVersion, [1, 5, 22]) >= 0);
    const acpMcpServers = buildAcpMcpServers(req.mcpServers?.filter(s => !daemon.profileMcp.has(s.name)), http);
    const sessionMeta = antigravitySessionMeta(daemon.supportsSystemPromptAppend ? req.systemPromptAppend : undefined,
      [...daemon.profileMcp, ...acpMcpServers.map(s => String(s.name))], compareSemver(daemon.agentVersion, [1, 5, 26]) >= 0);
    const mcpConfigKey = hashKey(JSON.stringify(acpMcpServers));
    const systemPromptHash = hashKey(sessionMeta ? req.systemPromptAppend || '' : '');

    if (ended() || daemon.closed) return closed;
    let binding = this.tabBindings.get(req.tabSessionId);
    if (binding) {
      this.clearBindingIdleTimer(binding);
    }
    const canReuseBinding = Boolean(
      binding &&
        binding.daemonKey === daemonKey &&
        binding.readonlyCoordinator === readonlyCoordinator &&
        binding.sessionId &&
        binding.sessionId === resumeConvId &&
        binding.cwd === cwd &&
        binding.addDirsKey === addDirsKey &&
        binding.mcpConfigKey === mcpConfigKey &&
        binding.systemPromptHash === systemPromptHash
    );

    if (binding?.inTurn && (binding.isCompacting || isCompactSlashCommand(trimmed) ||
        (binding.cancelledByUser && req.deliveryMode))) {
      return { ok: false, steerRefused: 'not_steerable' };
    }
    // Explicit `steer` requires an active turn on a matching binding (never during compaction).
    if (req.deliveryMode === 'steer') {
      if (!binding || !binding.inTurn) {
        return { ok: false, steerRefused: 'not_steerable' };
      }
      if (!canReuseBinding) {
        return { ok: false, steerRefused: 'turn_conflict' };
      }
      if (req.expectedTurnId && req.expectedTurnId !== binding.activeTurnId) {
        return { ok: false, steerRefused: 'turn_conflict' };
      }
      if (!daemon.supportsPromptSteering) {
        return { ok: false, steerRefused: 'not_steerable' };
      }
      return this.steerActiveTurn(daemon, binding, effectiveMode, trimmed, req.images);
    }

    // Handle active turn when `binding.inTurn === true` (Workaround ②).
    if (binding && binding.inTurn) {
      if (req.deliveryMode === 'follow_up') {
        return { ok: false, steerRefused: 'not_steerable' };
      }
      if (req.deliveryMode === 'auto') {
        if (!canReuseBinding || !daemon.supportsPromptSteering) {
          return { ok: false, steerRefused: 'not_steerable' };
        }
        if (req.expectedTurnId && req.expectedTurnId !== binding.activeTurnId) {
          return { ok: false, steerRefused: 'turn_conflict' };
        }
        return this.steerActiveTurn(daemon, binding, effectiveMode, trimmed, req.images);
      }
      // Legacy caller (`deliveryMode === undefined`)
      if (!canReuseBinding) return { ok: false, steerRefused: 'turn_conflict' };
      if (!binding.cancelledByUser && daemon.supportsPromptSteering) {
        return this.steerActiveTurn(daemon, binding, effectiveMode, trimmed, req.images);
      }
    }

    if (!canReuseBinding || !binding) {
      if (binding) {
        await this.closeSession(req.tabSessionId, {
          preserveSession: true,
          keepWatcher: binding.sessionId === resumeConvId,
          keepSandboxDaemon: binding.daemonKey === daemonKey && parseAgyDaemonKey(daemonKey).sandbox,
        });
        if (ended() || daemon.closed) return closed;
        if (this.closingSessions.has(binding.sessionId)) {
          return this.refusePrompt(req.tabSessionId, '이전 연결을 종료 중입니다. 잠시 후 같은 대화에 다시 보내 주세요.');
        }
      }
      const options = {
        cwd,
        ...(addDirs.length > 0 ? { additionalDirectories: addDirs } : {}),
        mcpServers: acpMcpServers,
        ...(sessionMeta ? { _meta: sessionMeta } : {}),
      };
      let result: Record<string, unknown>;
      try {
        if (resumeConvId) {
          if (antigravitySessionBelongsToOtherWorkspace({sessionId: resumeConvId, cwd})) {
            return this.refusePrompt(req.tabSessionId, '다른 작업 폴더에 연결된 대화입니다. 원래 작업 폴더에서 다시 열어 주세요.');
          }
          const resume = () => this.sendRequest(daemon, 'session/resume', { sessionId: resumeConvId, ...options });
          try {
            result = await resume() as Record<string, unknown>;
          } catch (err) {
            if (!isTransientResumeError(err) || isAuthRequiredError(err) || isCompactRefusal(err)) throw err;
            await new Promise<void>(resolve => setTimeout(resolve, 120));
            if (ended() || daemon.closed) return closed;
            result = await resume() as Record<string, unknown>;
          }
          if (!result || typeof result !== 'object' || Array.isArray(result) || result.error ||
              result.success === false || result.ok === false ||
              (result.sessionId !== undefined && result.sessionId !== resumeConvId)) {
            return this.refusePrompt(req.tabSessionId, 'CLI에서 기존 대화 ID를 확인하지 못했습니다. 새 대화로 바꾸지 않고 전송을 중지했습니다.');
          }
        } else {
          result = await this.sendRequest(daemon, 'session/new', options) as Record<string, unknown>;
        }
      } catch (err) {
        if (ended()) return closed;
        if (isAuthRequiredError(err)) {
          this.emitAuthRequired(req.tabSessionId);
          return { ...this.refusePrompt(req.tabSessionId, 'agy CLI 로그인이 필요합니다.'), authRequired: true };
        }
        if (resumeConvId) {
          return this.refusePrompt(req.tabSessionId, '기존 대화를 재개하지 못했습니다. 원래 대화 ID를 유지하고 메시지는 보내지 않았습니다. 잠시 후 다시 시도해 주세요.');
        }
        return { ok: false, error: err instanceof Error ? err.message : 'ACP 세션 생성에 실패했습니다.' };
      }

      const sessionId = resumeConvId ?? result?.sessionId;
      if (typeof sessionId !== 'string' || !/^[a-zA-Z0-9_-]{1,240}$/.test(sessionId) ||
          this.sessionToTab.has(sessionId) || this.compactRequests.has(sessionId)) {
        return this.refusePrompt(req.tabSessionId, '사용 가능한 ACP 세션 ID를 확인하지 못해 전송을 중지했습니다.');
      }
      if (ended() || daemon.closed) {
        void this.sendBestEffortSessionClose(daemon, sessionId);
        return closed;
      }

      const resumedModels = this.extractAvailableModels(result);
      if (resumedModels?.length) this.recordDiscoveredModels(resumedModels);

      binding = {
        configOptions: Array.isArray(result.configOptions) ? result.configOptions : [],
        modes: result.modes as ModeState | undefined,
        boundary: createAntigravityPromptSteerBoundary(),
        plans: makeAntigravityUpdateStepsPlans(),
        stream: new ToolStream(),
        patches: new Map(),
        childCalls: new Set(),
        artifacts: new Map(),
        readonlyCoordinator,
        tabSessionId: req.tabSessionId,
        daemonKey,
        sessionId,
        cwd,
        addDirsKey,
        mcpConfigKey,
        systemPromptHash,
        model: '',
        mode: effectiveMode,
        acpMode: '',
        inTurn: false,
        activeTurnId: null,
        inFlightPrompts: 0,
        turnToken: 0,
        activePromptPromise: null,
        cancelledByUser: false,
        hasActiveWatcher: false,
        emittedToolIds: new Set<string>(),
        runningTools: new Map(),
        postSettleHoldTimer: null,
        idleTimer: null,
        deferredDoneInfo: null,
        turnTextTail: '',
        turnTextTruncated: false,
        isCompacting: false,
        suppressOutputForCompact: false,
        compactEmittedTextLen: 0,
        compactObservedUsed: 0,
        lastObservedContextTokens: 0,
        lastObservedContextWindow: 0,
        receivedUsageThisTurn: false,
        turnHadToolCalls: false,
        turnStartPlannerCount: 0,
        turnStartCheckpointCount: 0,
        compactedSinceLastTurn: false,
        consecutiveAutoCompactFailures: 0,
        autoCompactCircuitTripped: false,
        lastTurnWasSlashCommand: false,
        lastTurnWasCompactCommand: false,
        lastTurnWasDelegated: false,
      };

      for (const artifact of discoverArtifacts(sessionId)) {
        try { binding.artifacts.set(artifact, fs.statSync(artifact).mtimeMs); } catch { /* rotated */ }
      }
      this.maintenanceFor(binding);
      this.evictedBindings.delete(req.tabSessionId);
      this.tabBindings.set(req.tabSessionId, binding);
      this.sessionToTab.set(sessionId, req.tabSessionId);

      if (this.persistSideEffects) {
        const cleanTitle = stripInjectedSystemMessages(trimmed).replace(/\s+/g, ' ').slice(0, 40);
        registerOwnSession({
          conversationId: sessionId,
          title: cleanTitle || sessionId.slice(0, 8),
          cwd,
        });
      }

      this.emit({
        type: 'session_init',
        tabSessionId: req.tabSessionId,
        agyConversationId: sessionId,
      });
      this.ensureWatcher(binding);

      if (this.cachedCommands.length > 0) {
        this.emit({ type: 'commands_update', commands: this.cachedCommands });
      }
    }

    // Legacy fallback / already-cancelled turn settle wait (e.g. agy < 1.5.4 or cancelledByUser)
    if (binding.activePromptPromise) {
      if (!binding.cancelledByUser) {
        binding.cancelledByUser = true;
        this.sendNotification(daemon, 'session/cancel', { sessionId: binding.sessionId });
      }
      if (!await this.awaitSettlement(binding.activePromptPromise)) {
        return this.refusePrompt(req.tabSessionId, '이전 요청의 취소를 확인하지 못했습니다. 잠시 후 같은 대화에 다시 보내 주세요.');
      }
    }

    if (ended() || daemon.closed || this.tabBindings.get(req.tabSessionId) !== binding) return closed;
    this.clearBindingIdleTimer(binding);
    this.clearPostSettleHold(binding);
    this.evictedBindings.delete(req.tabSessionId);
    binding.skipNextPreCompact = false;

    const isSlashCmd = trimmed.startsWith('/');
    const isManualCompact = isCompactSlashCommand(trimmed);
    const isDelegated = Boolean(req.delegatedFrom);
    const myTurnToken = this.beginTurn(binding, effectiveMode, isSlashCmd, isManualCompact, isDelegated);
    const turnId = binding.activeTurnId!;

    // Live model switch with ZERO worker restart
    const effort = req.effort && req.effort !== 'default' ? req.effort : cfg.defaultEffort;
    if (desiredModel && (binding.model !== desiredModel ||
        (binding.requestedEffort !== effort && antigravityThinkingConfig(binding.configOptions)))) {
      try {
        await this.setModel(daemon, binding, desiredModel, effort);
        binding.requestedEffort = effort;
        binding.model = desiredModel;
      } catch {
        const error = `${isReadonlyOrchestratorModel(req.model) ? 'Neon ' : ''}모델을 설정하지 못했습니다: ${desiredModel}`;
        if (binding.turnToken === myTurnToken && binding.inTurn) {
          this.finalizeTurn(binding, { exitCode: 1, error });
        }
        return { ok: false, error };
      }
    }

    if (ended() || daemon.closed || this.tabBindings.get(req.tabSessionId) !== binding) return closed;
    const modeOption = binding.configOptions.find(o => o?.category === 'mode' && o.type === 'select');
    const modes = modeOption ? {availableModes: configChoices(modeOption).map(o => ({id:o.value}))} : binding.modes;
    const desiredAcpMode = antigravitySessionMode(readonlyCoordinator ? 'default' : mapChatModeToAcpMode(effectiveMode), modes);
    // Live mode switch with ZERO worker restart
    if (binding.acpMode !== desiredAcpMode) {
      try {
        if (modeOption) {
          await this.writeConfig(daemon, binding, modeOption.id, desiredAcpMode);
        } else {
          await this.sendRequest(daemon, 'session/set_mode', {
            sessionId: binding.sessionId,
            modeId: desiredAcpMode,
          });
        }
        binding.acpMode = desiredAcpMode;
      } catch {
        // Non-fatal
      }
    }

    if (ended() || daemon.closed || this.tabBindings.get(req.tabSessionId) !== binding) return closed;
    if (binding.cancelledByUser) {
      this.finalizeTurn(binding, { exitCode: 0 });
      return { ok: false, error: '메시지 전송을 취소했습니다.' };
    }
    // Sync persisted transcript compaction & context state (covers app restart / idle resume).
    this.hydrateBindingCompactionState(binding);

    this.emit({
      type: 'turn_state',
      tabSessionId: req.tabSessionId,
      phase: 'started',
      turnId,
    });

    if (ended() || daemon.closed || this.tabBindings.get(req.tabSessionId) !== binding) return closed;
    if (binding.cancelledByUser) {
      this.finalizeTurn(binding, { exitCode: 0 });
      return { ok: false, error: '메시지 전송을 취소했습니다.' };
    }
    const activeBinding = binding;
    if (isManualCompact) {
      if (trimmed !== '/compact' || hasAttachments) {
        this.emit({ type: 'notice', tabSessionId: req.tabSessionId, level: 'warn',
          text: '압축에는 추가 지시·첨부를 전달하지 않고 /compact만 실행합니다.' });
      }
      activeBinding.activePromptPromise = this.runManualCompactTurn(daemon, activeBinding, myTurnToken);
      return { ok: true, turnId };
    }

    this.emit(turnContextEvent(req.tabSessionId, 'agent-agy', sessionMeta ? req.systemPromptAppend : undefined, acpMcpServers, req.turnDirective));
    const contentBlocks = buildAntigravityPrompt(trimmed, req.images);
    const autoCfg = resolveAutoCompactConfig(cfg);
    const effectiveModel = activeBinding.model || desiredModel || cfg.defaultModel || '';
    const effectiveWindow =
      activeBinding.lastObservedContextWindow > 0
        ? activeBinding.lastObservedContextWindow
        : inferContextWindow(effectiveModel);
    const preDecision = shouldTriggerAutoCompact({
      phase: 'pre_turn',
      enabled: autoCfg.enabled,
      thresholdTokens: autoCfg.thresholdTokens,
      currentContextTokens: activeBinding.lastObservedContextTokens,
      contextWindow: effectiveWindow,
      model: effectiveModel,
      compactedSinceLastTurn: activeBinding.compactedSinceLastTurn,
      consecutiveFailures: activeBinding.consecutiveAutoCompactFailures,
      isSlashCommand: isSlashCmd,
      isSteer: false,
      isDelegatedWorker: isDelegated,
    });

    if (preDecision.trigger && !skipCompact) {
      const promptPromise = this.runPreTurnCompactThenPrompt(
        daemon,
        activeBinding,
        myTurnToken,
        contentBlocks,
        activeBinding.lastObservedContextTokens,
        autoCfg.thresholdTokens
      );
      activeBinding.activePromptPromise = promptPromise;
      return { ok: true, turnId };
    }

    if (!isSlashCmd) {
      activeBinding.compactedSinceLastTurn = false;
    }
    const promptPromise = this.dispatchSessionPrompt(daemon, activeBinding, myTurnToken, contentBlocks);
    activeBinding.activePromptPromise = promptPromise;
    return { ok: true, turnId };
  }

  private beginTurn(
    binding: TabSessionBinding,
    effectiveMode: ChatMode,
    isSlashCmd: boolean,
    isManualCompact: boolean,
    isDelegated: boolean
  ): number {
    const myTurnToken = binding.turnToken + 1;
    const turnId = `agy-turn-${Date.now().toString(36)}-${myTurnToken}`;
    binding.turnToken = myTurnToken;
    binding.activeTurnId = turnId;
    binding.mode = effectiveMode;
    binding.inTurn = true;
    binding.inFlightPrompts = 1;
    binding.cancelledByUser = false;
    binding.boundary = createAntigravityPromptSteerBoundary();
    binding.plans = makeAntigravityUpdateStepsPlans();
    binding.stream = new ToolStream();
    binding.childCalls.clear();
    binding.patches.clear();
    binding.emittedToolIds.clear();
    binding.runningTools.clear();
    binding.deferredDoneInfo = null;
    binding.turnTextTail = '';
    binding.turnTextTruncated = false;
    binding.isCompacting = false;
    binding.suppressOutputForCompact = false;
    binding.compactEmittedTextLen = 0;
    binding.compactObservedUsed = 0;
    binding.receivedUsageThisTurn = false;
    binding.turnHadToolCalls = false;
    binding.lastTurnWasSlashCommand = isSlashCmd;
    binding.lastTurnWasCompactCommand = isManualCompact;
    binding.lastTurnWasDelegated = isDelegated;

    return myTurnToken;
  }

  private canMaintain(b: TabSessionBinding): boolean {
    const daemon = this.daemons.get(b.daemonKey);
    return !this.disposed && !!daemon && !daemon.closed && !daemon.stale &&
      this.tabBindings.get(b.tabSessionId) === b && !b.inTurn && !b.isCompacting &&
      !this.openingTabs.has(b.tabSessionId) && !this.evictedBindings.has(b.tabSessionId) &&
      !this.compactRequests.has(b.sessionId) && !b.maintenance?.background && !this.hasPendingPermissionForTab(b.tabSessionId) &&
      !this.oneShotRuns.has(b.tabSessionId) && !b.cancelledByUser && !b.lastTurnWasDelegated &&
      !b.lastTurnWasSlashCommand && !b.inFlightPrompts && !b.deferredDoneInfo;
  }

  private maintenanceFor(b: TabSessionBinding): AgyMaintenance {
    if (b.maintenance) return b.maintenance;
    const refresh = () => {
      if (this.disposed || !b.maintenance || this.tabBindings.get(b.tabSessionId) !== b) return;
      this.refreshMaintenanceMetrics(b);
      this.scheduleBindingIdleReap(b);
    };
    b.maintenance = {
      inputGeneration: 0,
      idle: new IdleCompactionScheduler({
        canRun: () => this.canMaintain(b) && this.idleEligible(b),
        compact: async signal => { await this.backgroundCompact(b, 'idle', signal); },
        onScheduled: () => {
          if (b.maintenance && this.tabBindings.get(b.tabSessionId) === b) this.scheduleBindingIdleReap(b);
        },
      }),
      recovery: new ContextRecovery({
        delayMs: this.recoveryDelayMs,
        canRun: () => this.canMaintain(b) && this.getConfig().contextRecoveryEnabled !== false,
        compact: async signal => {
          const preTokens = b.lastObservedContextTokens;
          const success = await this.backgroundCompact(b, 'recovery', signal);
          return { success, preTokens, postTokens: b.lastObservedContextTokens };
        },
        resume: (message, signal) => this.resumeInPlace(b, message, signal),
        onState: refresh,
      }),
      limit: new LimitAutoResumeEngine({
        canRun: () => this.canMaintain(b) && this.getConfig().limitAutoResumeEnabled !== false &&
          !agyHasOutstandingQuota(b.model, this.quota.getCachedSnapshot()),
        resume: signal => this.resumeInPlace(b, 'Please continue from where you left off.', signal),
        onScheduled: refresh,
      }),
    };
    return b.maintenance;
  }

  private disposeMaintenance(b: TabSessionBinding): void {
    const m = b.maintenance;
    if (!m) return;
    b.maintenance = undefined;
    m.background?.controller.abort();
    m.idle.dispose();
    m.recovery.dispose();
    m.limit.dispose();
  }

  private idleEligible(b: TabSessionBinding): boolean {
    const cfg = this.getConfig();
    const auto = resolveAutoCompactConfig(cfg);
    return cfg.idleCompactionEnabled === true && auto.enabled && !b.compactedSinceLastTurn &&
      !b.autoCompactCircuitTripped && b.lastObservedContextTokens >= resolveAgyIdleSettings(cfg).minTokens &&
      isGeminiAutoCompactEligible(b.model || cfg.defaultModel, b.lastObservedContextWindow, auto.thresholdTokens);
  }

  onConfigChanged(): void {
    const cfg = this.getConfig();
    for (const b of this.tabBindings.values()) {
      const m = b.maintenance;
      if (!m) continue;
      if (cfg.contextRecoveryEnabled === false) m.recovery.cancel();
      if (cfg.limitAutoResumeEnabled === false) m.limit.cancel();
      if (!this.idleEligible(b)) m.idle.cancel();
      if (cfg.autoCompactEnabled === false && m.background?.kind === 'post_turn') m.background.controller.abort();
      this.refreshMaintenanceMetrics(b);
    }
  }

  cancelAutoResume(tabSessionId: string, at: number | undefined): void {
    const limit = this.tabBindings.get(tabSessionId)?.maintenance?.limit;
    if (limit && typeof at === 'number' && limit.scheduledAt === at) limit.cancel();
  }

  private scheduleRecovery(b: TabSessionBinding, outcome: {
    error?: string; errorClass?: AgentErrorClass; rpcData?: unknown;
  }): void {
    if (!this.canMaintain(b)) return;
    const m = this.maintenanceFor(b);
    const cfg = this.getConfig();
    if (outcome.errorClass === 'usage_limit' || outcome.errorClass === 'rate_limited') {
      if (cfg.limitAutoResumeEnabled === false) return;
      const rejection = agyLimitRejection(b.model, this.quota.getCachedSnapshot(), outcome.rpcData);
      if (rejection) m.limit.schedule(rejection);
    } else if (cfg.contextRecoveryEnabled !== false && outcome.errorClass === 'context_overflow') {
      m.recovery.handleError({ message: outcome.error, data: outcome.rpcData });
    }
  }

  // This is not a user turn: keep the same ACP session, model, permission mode and
  // attempt budgets, with no extra pre-turn compact, new-session fallback or request replay.
  private resumeInPlace(b: TabSessionBinding, message: string, signal: AbortSignal): void {
    if (signal.aborted || !this.canMaintain(b)) return;
    const daemon = this.daemons.get(b.daemonKey)!;
    this.clearBindingIdleTimer(b);
    b.maintenance?.idle.cancel();
    const token = this.beginTurn(b, b.mode, false, false, false);
    this.hydrateBindingCompactionState(b);
    b.compactedSinceLastTurn = false;
    this.emit({ type: 'turn_state', tabSessionId: b.tabSessionId, phase: 'started', turnId: b.activeTurnId! });
    if (signal.aborted || b.cancelledByUser) {
      this.finalizeTurn(b, { exitCode: 0 });
      return;
    }
    b.activePromptPromise = this.dispatchSessionPrompt(daemon, b, token, [{ type: 'text', text: message }]);
  }

  private backgroundCompact(
    b: TabSessionBinding,
    kind: BackgroundCompact['kind'],
    signal?: AbortSignal
  ): Promise<boolean> {
    if (signal?.aborted || !this.canMaintain(b)) return Promise.resolve(false);
    const m = this.maintenanceFor(b);
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, { once: true });
    this.clearBindingIdleTimer(b);
    const daemon = this.daemons.get(b.daemonKey)!;
    const turn = b.turnToken;
    const task = Promise.resolve().then(async () => {
      if (controller.signal.aborted || b.maintenance !== m || b.turnToken !== turn) return false;
      const auto = resolveAutoCompactConfig(this.getConfig());
      return this.runAutoCompact(daemon, b, turn, 'post_turn', b.lastObservedContextTokens,
        auto.thresholdTokens, controller.signal);
    }).catch(() => false).finally(() => {
      signal?.removeEventListener('abort', abort);
      if (m.background?.controller !== controller) return;
      m.background = undefined;
      if (b.maintenance === m && this.tabBindings.get(b.tabSessionId) === b && !b.inTurn) {
        this.refreshMaintenanceMetrics(b);
        this.scheduleBindingIdleReap(b);
      }
    });
    m.background = { kind, controller, task };
    this.refreshMaintenanceMetrics(b);
    return task;
  }

  private decorateMetrics(metrics: SessionMetrics, b?: TabSessionBinding): SessionMetrics {
    const cfg = this.getConfig();
    const auto = resolveAutoCompactConfig(cfg);
    const eligible = isGeminiAutoCompactEligible(b?.model || metrics.model || cfg.defaultModel,
      metrics.contextWindow, auto.thresholdTokens);
    const enabled = auto.enabled && eligible && !b?.autoCompactCircuitTripped;
    const m = b?.maintenance;
    return {
      ...metrics,
      autoCompactThreshold: eligible ? auto.thresholdTokens : undefined,
      isAutoCompactEnabled: enabled,
      precomputeCompactionEnabled: undefined,
      idleCompactionEnabled: enabled && cfg.idleCompactionEnabled === true,
      compactRecoveryState: m?.background?.kind === 'idle' ? 'idle_compacting' :
        m?.background?.kind === 'post_turn' ? 'post_turn_compacting' : m?.recovery.state ?? 'idle',
      limitAutoResumeAt: m?.limit.scheduledAt ?? null,
    };
  }

  private refreshMaintenanceMetrics(b: TabSessionBinding): void {
    if (this.disposed || this.tabBindings.get(b.tabSessionId) !== b) return;
    const quota = this.quota.getCachedSnapshot();
    const model = b.model || this.getConfig().defaultModel;
    const contextWindow = b.lastObservedContextWindow || inferContextWindow(model);
    const currentContext = b.lastObservedContextTokens;
    // A first-prompt rejection often precedes creation of the disk transcript.
    this.emitMetricsIfChanged(b.tabSessionId, {
      ...(b.lastMetrics ?? {
        invocations: 0, lastCacheRead: 0, lastInputTokens: 0, lastCacheHitPct: 0, lastCallAt: null,
        lastTurnTokens: 0, lastTurnCalls: 0, lastTurnOutput: 0, tokPerSec: null, sessionCumulative: 0,
        overallCacheHitPct: 0, toolDeltas: [], recentTurns: [],
      }),
      conversationId: b.sessionId, model, currentContext, contextWindow,
      usedPct: contextWindow ? currentContext * 100 / contextWindow : 0,
      quotaBuckets: quota.buckets,
      quotaUpdatedAt: quota.updatedAt,
    });
  }

  private hydrateBindingCompactionState(binding: TabSessionBinding): void {
    const disk = this.inspectTranscript(binding.sessionId);
    if (!disk) {
      binding.turnStartPlannerCount = 0;
      binding.turnStartCheckpointCount = 0;
      return;
    }
    binding.turnStartPlannerCount = disk.plannerCount;
    binding.turnStartCheckpointCount = disk.checkpointCount;
    if (!binding.model && disk.lastModel) {
      binding.model = disk.lastModel;
    }
    if (disk.compactedAfterLastPlanner) {
      binding.compactedSinceLastTurn = true;
      binding.lastObservedContextTokens = disk.estimatedPostCheckpointContext;
    } else if (disk.lastPlannerContext > 0) {
      if (binding.lastObservedContextTokens === 0 || !binding.compactedSinceLastTurn) {
        binding.lastObservedContextTokens = disk.lastPlannerContext;
      }
    }
  }

  private async waitForTranscriptCheckpoint(
    sessionId: string,
    beforeDisk: TranscriptCheckpointInfo | null,
    maxAttempts = 5,
    intervalMs = 150,
    signal?: AbortSignal
  ): Promise<TranscriptCheckpointInfo | null> {
    let afterDisk = this.inspectTranscript(sessionId);
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (afterDisk === null || hasNewCheckpoint(beforeDisk, afterDisk)) return afterDisk;
      if (signal?.aborted) return null;
      await new Promise<void>((resolve) => {
        const release = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', release);
          resolve();
        };
        const timer = setTimeout(release, intervalMs);
        signal?.addEventListener('abort', release, { once: true });
      });
      if (signal?.aborted) return null;
      afterDisk = this.inspectTranscript(sessionId);
    }
    return afterDisk;
  }

  private async requestCompact(
    daemon: AcpDaemon,
    binding: TabSessionBinding,
    background?: AbortSignal,
    timeoutMs = DEFAULT_AUTO_COMPACT_TIMEOUT_MS
  ): Promise<unknown> {
    const { sessionId } = binding;
    if (binding.cancelledByUser || background?.aborted ||
        this.tabBindings.get(binding.tabSessionId) !== binding) throw new Error('cancelled');
    if (this.compactRequests.has(sessionId)) throw new Error('이전 압축의 종료를 기다리고 있습니다.');

    // ACP updates have no prompt ID. Keep the session reserved until the original
    // RPC settles, even when the UI has already stopped waiting for cancellation.
    this.compactRequests.add(sessionId);
    const rpc = this.sendRequest(daemon, 'session/prompt', {
      sessionId, prompt: [{ type: 'text', text: '/compact' }],
    }).finally(() => this.compactRequests.delete(sessionId));

    let interrupted = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort!: () => void;
    const interrupt = new Promise<never>((_, reject) => {
      const stop = (reason: string) => {
        if (interrupted || !this.compactRequests.has(sessionId)) return;
        interrupted = true;
        this.sendNotification(daemon, 'session/cancel', { sessionId });
        reject(new Error(reason));
      };
      abort = () => stop('cancelled');
      binding.cancelCompact = abort;
      background?.addEventListener('abort', abort, { once: true });
      timer = setTimeout(() => stop(`압축 시간 초과 (${Math.round(timeoutMs / 1000)}초)`), timeoutMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([rpc, interrupt]);
    } finally {
      if (timer) clearTimeout(timer);
      background?.removeEventListener('abort', abort);
      if (interrupted && !daemon.closed && !await this.awaitSettlement(rpc)) {
        binding.skipNextPreCompact = true;
      }
      if (binding.cancelCompact === abort) binding.cancelCompact = undefined;
    }
  }

  private async runPreTurnCompactThenPrompt(
    daemon: AcpDaemon,
    activeBinding: TabSessionBinding,
    myTurnToken: number,
    contentBlocks: Array<Record<string, unknown>>,
    preTokens: number,
    thresholdTokens: number
  ): Promise<void> {
    try {
      const compacted = await this.runAutoCompact(
        daemon,
        activeBinding,
        myTurnToken,
        'pre_turn',
        preTokens,
        thresholdTokens
      );
      if (activeBinding.turnToken !== myTurnToken || !activeBinding.inTurn) return;
      if (activeBinding.cancelledByUser || daemon.closed) {
        this.finalizeTurn(activeBinding, { exitCode: 0 });
        return;
      }
      if (activeBinding.compactRefusal) {
        this.finalizeTurn(activeBinding, {
          exitCode: 1, errorClass: 'provider_error',
          error: '인증 또는 사용량 제한으로 압축이 거절되어 메시지는 전송하지 않았습니다.',
        });
        return;
      }
      if (this.compactRequests.has(activeBinding.sessionId)) {
        this.finalizeTurn(activeBinding, {
          exitCode: 1, errorClass: 'provider_error',
          error: '이전 압축의 취소를 확인하지 못해 메시지를 전송하지 않았습니다. 잠시 후 다시 보내 주세요.',
        });
        return;
      }
      if (!compacted) {
        this.emit({ type: 'turn_state', tabSessionId: activeBinding.tabSessionId, phase: 'retrying',
          turnId: activeBinding.activeTurnId || undefined });
      }
      this.emit({
        type: 'focus_update',
        tabSessionId: activeBinding.tabSessionId,
        focus: compacted ? '컨텍스트 압축 완료 — 메시지 처리 중…' : '메시지 처리 중…',
      });
      activeBinding.compactedSinceLastTurn = false;
      activeBinding.receivedUsageThisTurn = false;
      activeBinding.turnHadToolCalls = false;
      const afterPreDisk = this.inspectTranscript(activeBinding.sessionId);
      if (afterPreDisk) {
        activeBinding.turnStartPlannerCount = afterPreDisk.plannerCount;
        activeBinding.turnStartCheckpointCount = afterPreDisk.checkpointCount;
      }
      if (activeBinding.turnToken !== myTurnToken || !activeBinding.inTurn) return;
      if (activeBinding.cancelledByUser) {
        this.finalizeTurn(activeBinding, { exitCode: 0 });
        return;
      }
      await this.dispatchSessionPrompt(daemon, activeBinding, myTurnToken, contentBlocks);
    } catch {
      if (activeBinding.turnToken === myTurnToken && activeBinding.inTurn) {
        this.finalizeTurn(activeBinding, {
          exitCode: 1, errorClass: 'provider_error', error: '압축 상태를 확인하지 못해 전송을 중지했습니다.',
        });
      }
    } finally {
      if (activeBinding.turnToken === myTurnToken && activeBinding.inFlightPrompts === 0) {
        activeBinding.activePromptPromise = null;
      }
    }
  }

  private async runManualCompactTurn(
    daemon: AcpDaemon,
    activeBinding: TabSessionBinding,
    myTurnToken: number
  ): Promise<void> {
    const beforeDisk = this.inspectTranscript(activeBinding.sessionId);
    const preTokens = beforeDisk
      ? beforeDisk.compactedAfterLastPlanner
        ? beforeDisk.estimatedPostCheckpointContext
        : beforeDisk.lastPlannerContext > 0
          ? beforeDisk.lastPlannerContext
          : activeBinding.lastObservedContextTokens
      : activeBinding.lastObservedContextTokens;
    const effectiveModel = activeBinding.model || this.getConfig().defaultModel || '';
    const ctxWin =
      activeBinding.lastObservedContextWindow > 0
        ? activeBinding.lastObservedContextWindow
        : inferContextWindow(effectiveModel);

    activeBinding.isCompacting = true;
    activeBinding.suppressOutputForCompact = false;
    activeBinding.compactRefusal = false;
    activeBinding.compactEmittedTextLen = 0;
    activeBinding.compactObservedUsed = 0;

    this.emit({
      type: 'turn_state',
      tabSessionId: activeBinding.tabSessionId,
      phase: 'compacting',
      turnId: activeBinding.activeTurnId || undefined,
    });
    this.emit({
      type: 'focus_update',
      tabSessionId: activeBinding.tabSessionId,
      focus: '컨텍스트 압축 중…',
    });

    try {
      const res = await this.requestCompact(daemon, activeBinding);
      if (activeBinding.turnToken !== myTurnToken || !activeBinding.inTurn) return;
      activeBinding.inFlightPrompts = Math.max(0, activeBinding.inFlightPrompts - 1);
      this.flushDeltasForTab(activeBinding.tabSessionId);

      const rec = res && typeof res === 'object' ? (res as Record<string, unknown>) : {};
      const stopReason = typeof rec.stopReason === 'string' ? rec.stopReason : '';
      const isCancelled = activeBinding.cancelledByUser || stopReason === 'cancelled';

      if (isCancelled) {
        this.finalizeTurn(activeBinding, { exitCode: 0 });
        return;
      }

      const usage = rec.usage && typeof rec.usage === 'object' ? (rec.usage as Record<string, unknown>) : null;
      const outputTokens = Number(usage?.outputTokens || 0);
      const afterDisk = await this.waitForTranscriptCheckpoint(
        activeBinding.sessionId,
        beforeDisk
      );
      if (activeBinding.turnToken !== myTurnToken || !activeBinding.inTurn) return;

      if (activeBinding.cancelledByUser) {
        this.finalizeTurn(activeBinding, { exitCode: 0 });
        return;
      }
      const checkpointCreated = hasNewCheckpoint(beforeDisk, afterDisk);
      const usageDropped =
        activeBinding.compactObservedUsed > 0 &&
        preTokens > 0 &&
        activeBinding.compactObservedUsed < preTokens * 0.72;
      const silentCompactAck =
        afterDisk === null &&
        (stopReason === 'end_turn' || !stopReason) &&
        activeBinding.compactEmittedTextLen === 0 &&
        (outputTokens > 0 || usageDropped);

      const explicitPost = rec.postTokens ?? rec.post_tokens ?? usage?.postTokens;
      const measuredPost = typeof explicitPost === 'number' ? explicitPost : undefined;
      const acknowledged = rec.success !== false && rec.ok !== false && !rec.error &&
        !activeBinding.compactRefusal && !isCompactRefusal(rec) && (!stopReason || stopReason === 'end_turn');
      const success = acknowledged && (checkpointCreated || usageDropped || silentCompactAck ||
        (rec.success === true && measuredPost !== undefined));
      if (isEffectiveCompaction({ success, preTokens, postTokens: measuredPost })) {
        activeBinding.lastMetrics = undefined;
        this.emit({
          type: 'turn_state', tabSessionId: activeBinding.tabSessionId, phase: 'compacted',
          turnId: activeBinding.activeTurnId || undefined,
        });
        const maintenance = this.maintenanceFor(activeBinding);
        maintenance.idle.markCompacted(myTurnToken);
        const postTokens = measuredPost ?? (afterDisk?.compactedAfterLastPlanner
          ? afterDisk.estimatedPostCheckpointContext
          : usageDropped
            ? activeBinding.compactObservedUsed
            : estimatePostCheckpointContext(afterDisk?.firstPlannerContext ?? 0, outputTokens, preTokens));
        activeBinding.lastObservedContextTokens = postTokens;
        activeBinding.compactedSinceLastTurn = true;
        activeBinding.consecutiveAutoCompactFailures = 0;
        activeBinding.autoCompactCircuitTripped = false;

        this.emit({
          type: 'usage_delta',
          tabSessionId: activeBinding.tabSessionId,
          used: postTokens,
          size: ctxWin,
        });
        const summaryMsg =
          preTokens > 0
            ? `컨텍스트가 압축되었습니다 (${formatCompactTokensKo(preTokens)} → 약 ${formatCompactTokensKo(postTokens)} 토큰).`
            : '컨텍스트가 압축되었습니다.';
        if (activeBinding.compactEmittedTextLen === 0) {
          this.emit({
            type: 'text_delta',
            tabSessionId: activeBinding.tabSessionId,
            delta: summaryMsg,
          });
        }
        this.emit({
          type: 'notice',
          tabSessionId: activeBinding.tabSessionId,
          level: 'info',
          text: summaryMsg,
        });
      } else if (activeBinding.compactEmittedTextLen === 0) {
        this.emit({
          type: 'notice',
          tabSessionId: activeBinding.tabSessionId,
          level: 'warn',
          text: '컨텍스트 압축 체크포인트가 생성되지 않았습니다.',
        });
      }

      this.finalizeTurn(activeBinding, { exitCode: 0 });
    } catch (err) {
      if (activeBinding.turnToken !== myTurnToken || !activeBinding.inTurn) return;
      activeBinding.inFlightPrompts = Math.max(0, activeBinding.inFlightPrompts - 1);
      this.flushDeltasForTab(activeBinding.tabSessionId);
      const msg = err instanceof Error ? err.message : String(err);
      const isCancelled = activeBinding.cancelledByUser || /cancel/i.test(msg);
      if (isCancelled) {
        this.finalizeTurn(activeBinding, { exitCode: 0 });
        return;
      }

      const classified = classifyRpcError(msg);
      const needsAuth = classified.errorClass === 'auth_required';
      if (classified.sessionInvalidated) {
        this.invalidateBinding(activeBinding);
      }
      this.finalizeTurn(activeBinding, {
        exitCode: 1,
        error: needsAuth ? undefined : msg,
        errorClass: classified.errorClass,
        sessionInvalidated: classified.sessionInvalidated || undefined,
      });
      if (needsAuth) {
        this.emitAuthRequired(activeBinding.tabSessionId);
      }
    } finally {
      if (activeBinding.turnToken === myTurnToken && activeBinding.inFlightPrompts === 0) {
        activeBinding.activePromptPromise = null;
      }
    }
  }

  private async runAutoCompact(
    daemon: AcpDaemon,
    activeBinding: TabSessionBinding,
    myTurnToken: number,
    phase: 'pre_turn' | 'post_turn',
    preTokens: number,
    thresholdTokens: number,
    background?: AbortSignal
  ): Promise<boolean> {
    try {
      return await this.performAutoCompact(
        daemon, activeBinding, myTurnToken, phase, preTokens, thresholdTokens, background
      );
    } finally {
      if (activeBinding.turnToken === myTurnToken) {
        activeBinding.isCompacting = false;
        activeBinding.suppressOutputForCompact = false;
      }
    }
  }

  private async performAutoCompact(
    daemon: AcpDaemon,
    activeBinding: TabSessionBinding,
    myTurnToken: number,
    phase: 'pre_turn' | 'post_turn',
    preTokens: number,
    thresholdTokens: number,
    background?: AbortSignal
  ): Promise<boolean> {
    const stillOwned = () => activeBinding.turnToken === myTurnToken &&
      this.tabBindings.get(activeBinding.tabSessionId) === activeBinding &&
      (background ? !background.aborted && !activeBinding.inTurn : activeBinding.inTurn);
    if (!stillOwned() || activeBinding.cancelledByUser || daemon.closed) return false;
    const m = this.maintenanceFor(activeBinding);
    const beforeDisk = this.inspectTranscript(activeBinding.sessionId);
    const effectiveModel = activeBinding.model || this.getConfig().defaultModel || '';
    const ctxWin =
      activeBinding.lastObservedContextWindow > 0
        ? activeBinding.lastObservedContextWindow
        : inferContextWindow(effectiveModel);

    activeBinding.isCompacting = true;
    activeBinding.suppressOutputForCompact = true;
    activeBinding.compactRefusal = false;
    activeBinding.compactEmittedTextLen = 0;
    activeBinding.compactObservedUsed = 0;

    if (!background) {
      this.emit({
        type: 'turn_state',
        tabSessionId: activeBinding.tabSessionId,
        phase: 'compacting',
        turnId: activeBinding.activeTurnId || undefined,
      });
      this.emit({
        type: 'focus_update',
        tabSessionId: activeBinding.tabSessionId,
        focus:
          phase === 'pre_turn'
            ? `컨텍스트 자동 압축 중… (${formatCompactTokensKo(preTokens)} → 압축 후 메시지 전송)`
            : `컨텍스트 자동 압축 중… (${formatCompactTokensKo(preTokens)} ≥ ${formatCompactTokensKo(thresholdTokens)})`,
      });
    }

    let failureReason = '';
    let compactResult: unknown;
    try {
      compactResult = await this.requestCompact(daemon, activeBinding, background, this.autoCompactTimeoutMs);
    } catch (err) {
      failureReason = err instanceof Error ? err.message : String(err);
      activeBinding.compactRefusal ||= isCompactRefusal(err);
      if (stillOwned() && classifyRpcError(failureReason).sessionInvalidated) {
        this.invalidateBinding(activeBinding);
        if (background) {
          this.emit({ type: 'notice', tabSessionId: activeBinding.tabSessionId, level: 'warn',
            text: '압축 중 대화 연결이 끊겼습니다. 원래 대화 ID로 다시 연결해 주세요.' });
        } else {
          this.finalizeTurn(activeBinding, {
            exitCode: 1, errorClass: 'session_invalidated', sessionInvalidated: true,
            error: '압축 중 대화 연결이 끊겨 전송을 중지했습니다. 기존 대화에서 다시 시도해 주세요.',
          });
        }
        return false;
      }
    }
    if (!stillOwned()) {
      return false;
    }

    const rec =
      compactResult && typeof compactResult === 'object'
        ? (compactResult as Record<string, unknown>)
        : {};
    const stopReason = typeof rec.stopReason === 'string' ? rec.stopReason : '';
    const isCancelled = activeBinding.cancelledByUser || stopReason === 'cancelled';
    if (isCancelled) {
      return false;
    }

    activeBinding.compactRefusal ||= isCompactRefusal(rec);
    if (m.background?.kind === 'recovery' && activeBinding.compactRefusal) {
      m.recovery.cancel();
      this.emit({ type: 'notice', tabSessionId: activeBinding.tabSessionId, level: 'warn',
        text: '인증 또는 사용량 제한으로 자동 압축이 거절되어 복구를 중지했습니다.' });
      return false;
    }
    const usage = rec.usage && typeof rec.usage === 'object' ? (rec.usage as Record<string, unknown>) : null;
    const outputTokens = Number(usage?.outputTokens || 0);
    const afterDisk = failureReason
      ? this.inspectTranscript(activeBinding.sessionId)
      : await this.waitForTranscriptCheckpoint(activeBinding.sessionId, beforeDisk, 5, 150, background);
    if (!stillOwned() || activeBinding.cancelledByUser) {
      return false;
    }

    const checkpointCreated = hasNewCheckpoint(beforeDisk, afterDisk);
    const usageDropped =
      activeBinding.compactObservedUsed > 0 &&
      preTokens > 0 &&
      activeBinding.compactObservedUsed < preTokens * 0.72;
    const silentCompactAck =
      !failureReason &&
      afterDisk === null &&
      (stopReason === 'end_turn' || !stopReason) &&
      activeBinding.compactEmittedTextLen === 0 &&
      (outputTokens > 0 || usageDropped);

    const explicitPost = rec.postTokens ?? rec.post_tokens ?? usage?.postTokens;
    const observed = activeBinding.compactObservedUsed;
    // Classic AGY can report pre + summary as a cumulative usage_update.
    // Outside recovery only, ignore this exact, independently accounted total.
    const knownCumulative = m.background?.kind !== 'recovery' && observed === usage?.totalTokens &&
      outputTokens > 0 && observed === preTokens + outputTokens;
    const postTokens = typeof explicitPost === 'number' ? explicitPost
      : afterDisk?.compactedAfterLastPlanner ? afterDisk.estimatedPostCheckpointContext
      : observed > 0 && !knownCumulative ? observed
      : estimatePostCheckpointContext(afterDisk?.firstPlannerContext ?? 0, outputTokens, preTokens);
    const acknowledged = !failureReason && rec.success !== false && rec.ok !== false && !rec.error &&
      !activeBinding.compactRefusal &&
      (!stopReason || stopReason === 'end_turn') &&
      (checkpointCreated || usageDropped || silentCompactAck ||
        (rec.success === true && typeof explicitPost === 'number'));
    if (isEffectiveCompaction({ success: acknowledged, preTokens, postTokens })) {
      if (!background) {
        this.emit({
          type: 'turn_state', tabSessionId: activeBinding.tabSessionId, phase: 'compacted',
          turnId: activeBinding.activeTurnId || undefined,
        });
      }
      m.idle.markCompacted(myTurnToken);
      // Do not let the previous turn's cached high-water mark overwrite new usage.
      activeBinding.lastMetrics = undefined;
      activeBinding.lastObservedContextTokens = postTokens;
      activeBinding.compactedSinceLastTurn = true;
      activeBinding.consecutiveAutoCompactFailures = 0;
      activeBinding.autoCompactCircuitTripped = false;

      this.emit({
        type: 'usage_delta',
        tabSessionId: activeBinding.tabSessionId,
        used: postTokens,
        size: ctxWin,
      });
      const metrics = this.analyzeSession(activeBinding.sessionId, this.quota.getCachedSnapshot());
      this.emitMetricsIfChanged(activeBinding.tabSessionId, metrics);
      this.emit({
        type: 'notice',
        tabSessionId: activeBinding.tabSessionId,
        level: 'info',
        text: `컨텍스트가 자동 압축되었습니다 (${formatCompactTokensKo(preTokens)} → 약 ${formatCompactTokensKo(postTokens)} 토큰 · 기준 ${formatCompactTokensKo(thresholdTokens)}).`,
      });
      return true;
    }

    // Claude Code-style circuit breaker: trip after 3 consecutive failures/no-ops to avoid thrashing.
    activeBinding.consecutiveAutoCompactFailures += 1;
    const reasonText =
      failureReason ||
      (activeBinding.compactEmittedTextLen > 0
        ? '체크포인트 미생성'
        : '압축 결과 미확인');
    if (activeBinding.consecutiveAutoCompactFailures >= MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES) {
      activeBinding.autoCompactCircuitTripped = true;
      this.emit({
        type: 'notice',
        tabSessionId: activeBinding.tabSessionId,
        level: 'warn',
        text: `자동 컨텍스트 압축이 ${MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES}회 연속 실패해(${reasonText}) 이 세션의 자동 압축을 중지했습니다. 수동 /compact 또는 새 대화를 권장합니다.`,
      });
    } else {
      this.emit({
        type: 'notice',
        tabSessionId: activeBinding.tabSessionId,
        level: 'warn',
        text: `자동 컨텍스트 압축을 건너뛰었습니다 (${reasonText}). 다음 턴에 다시 시도합니다.`,
      });
    }
    return false;
  }

  private async maybeAutoCompactAndFinalize(
    daemon: AcpDaemon,
    activeBinding: TabSessionBinding,
    myTurnToken: number
  ): Promise<void> {
    if (activeBinding.turnToken !== myTurnToken || !activeBinding.inTurn) return;

    if (!activeBinding.cancelledByUser && !daemon.closed) {
      const m = this.maintenanceFor(activeBinding);
      const inputGeneration = m.inputGeneration;
      const disk = this.inspectTranscript(activeBinding.sessionId);
      if (disk?.compactedAfterLastPlanner) {
        // agy's native checkpoint already compacted this turn; sync state without double-compacting.
        m.idle.markCompacted(myTurnToken);
        activeBinding.compactedSinceLastTurn = true;
        activeBinding.lastObservedContextTokens = disk.estimatedPostCheckpointContext;
        activeBinding.consecutiveAutoCompactFailures = 0;
        activeBinding.autoCompactCircuitTripped = false;
      } else {
        // Prefer fresh on-disk PLANNER_RESPONSE (exact input+cache_read, excluding output tokens),
        // falling back to live single-call usage_update when disk has not caught up or is absent.
        const hasFreshDiskPlanner =
          disk !== null &&
          disk.plannerCount > activeBinding.turnStartPlannerCount &&
          disk.lastPlannerContext > 0;
        const currentCtx = hasFreshDiskPlanner
          ? disk.lastPlannerContext
          : activeBinding.receivedUsageThisTurn
            ? Math.max(activeBinding.lastObservedContextTokens, 0)
            : disk && disk.lastPlannerContext > 0
              ? disk.lastPlannerContext
              : activeBinding.lastObservedContextTokens;
        if (currentCtx > 0) {
          activeBinding.lastObservedContextTokens = currentCtx;
        }
        const cfg = this.getConfig();
        const autoCfg = resolveAutoCompactConfig(cfg);
        const effectiveModel = activeBinding.model || disk?.lastModel || cfg.defaultModel || '';
        const effectiveWindow =
          activeBinding.lastObservedContextWindow > 0
            ? activeBinding.lastObservedContextWindow
            : inferContextWindow(effectiveModel);
        const decision = shouldTriggerAutoCompact({
          phase: 'post_turn',
          enabled: autoCfg.enabled,
          thresholdTokens: autoCfg.thresholdTokens,
          currentContextTokens: currentCtx,
          contextWindow: effectiveWindow,
          model: effectiveModel,
          compactedSinceLastTurn: activeBinding.compactedSinceLastTurn,
          consecutiveFailures: activeBinding.consecutiveAutoCompactFailures,
          isSlashCommand: activeBinding.lastTurnWasSlashCommand || activeBinding.lastTurnWasCompactCommand,
          isSteer: false,
          isDelegatedWorker: activeBinding.lastTurnWasDelegated,
        });
        if (decision.trigger) {
          if (cfg.nonBlockingPostTurnCompact !== false) {
            m.finishingForCompact = true;
            this.finalizeTurn(activeBinding, { exitCode: 0 });
            m.finishingForCompact = false;
            if (m.inputGeneration === inputGeneration) void this.backgroundCompact(activeBinding, 'post_turn');
            return;
          }
          await this.runAutoCompact(
            daemon,
            activeBinding,
            myTurnToken,
            'post_turn',
            currentCtx,
            autoCfg.thresholdTokens
          );
        } else if (decision.reason === 'below_threshold') {
          this.finalizeTurn(activeBinding, { exitCode: 0 });
          if (m.inputGeneration !== inputGeneration || !this.canMaintain(activeBinding)) return;
          if (this.idleEligible(activeBinding)) {
            m.idle.schedule({ turnId: myTurnToken, tokens: currentCtx, ...resolveAgyIdleSettings(cfg) });
          }
          return;
        }
      }
    }

    if (activeBinding.turnToken === myTurnToken && activeBinding.inTurn) {
      this.finalizeTurn(activeBinding, { exitCode: 0 });
    }
  }

  private async steerActiveTurn(
    daemon: AcpDaemon,
    activeBinding: TabSessionBinding,
    effectiveMode: ChatMode,
    trimmed: string,
    images?: string[]
  ): Promise<AgentSendPromptResult> {
    const boundary = activeBinding.boundary;
    if (!await boundary.ready || activeBinding.boundary !== boundary || !activeBinding.inTurn ||
        activeBinding.cancelledByUser || activeBinding.isCompacting || daemon.closed) {
      return {ok:false, steerRefused:'not_steerable'};
    }
    this.clearBindingIdleTimer(activeBinding);
    this.clearPostSettleHold(activeBinding);
    activeBinding.deferredDoneInfo = null;
    activeBinding.mode = effectiveMode;

    const myTurnToken = activeBinding.turnToken;
    const contentBlocks = buildAntigravityPrompt(trimmed, images);
    activeBinding.inFlightPrompts += 1;

    const prevPromise = activeBinding.activePromptPromise;
    const steerPromise = this.dispatchSessionPrompt(daemon, activeBinding, myTurnToken, contentBlocks);
    activeBinding.activePromptPromise = prevPromise
      ? Promise.allSettled([prevPromise, steerPromise]).then(() => {})
      : steerPromise;

    return {
      ok: true,
      steered: true,
      turnId: activeBinding.activeTurnId || undefined,
    };
  }

  private finishNativeFailure(b: TabSessionBinding, failure?: TurnFailure) {
    if (!failure || b.cancelledByUser) return false;
    if (failure.broken) {
      this.invalidateBinding(b);
      this.evictedBindings.delete(b.tabSessionId);
    }
    this.finalizeTurn(b, {
      error: failure.error, exitCode: 1, errorClass: failure.errorClass,
      usageLimitResetAt: failure.resetAt, sessionInvalidated: failure.broken, broken: failure.broken,
    });
    if (failure.errorClass === 'auth_required') this.emit({
      type: 'auth_required', tabSessionId: b.tabSessionId, url: failure.validationUrl,
      message: 'Google 계정을 확인한 다음 다시 시도하세요.',
    });
    return true;
  }

  private reserveUntilSettled(b: TabSessionBinding) {
    if (!b.activePromptPromise) return;
    this.drainingPrompts.add(b.sessionId);
    const release = () => this.drainingPrompts.delete(b.sessionId);
    void b.activePromptPromise.then(release, release);
  }

  private clearPrompt(b: TabSessionBinding) {
    clearTimeout(b.stallTimer);
    b.boundary.settle();
    b.checkOutcome = undefined;
  }

  private armStallTimer(b: TabSessionBinding) {
    clearTimeout(b.stallTimer);
    b.stallTimer = setTimeout(() => {
      if (!b.inTurn || b.isCompacting || !b.inFlightPrompts) return;
      if (this.hasPendingPermissionForTab(b.tabSessionId)) return this.armStallTimer(b);
      const daemon = this.daemons.get(b.daemonKey);
      if (daemon) this.sendNotification(daemon, 'session/cancel', {sessionId:b.sessionId});
      this.reserveUntilSettled(b);
      if (!this.finishNativeFailure(b, b.checkOutcome?.())) {
        this.finalizeTurn(b, {exitCode: 1, errorClass:'watchdog_stalled', error:'Antigravity 응답 대기 시간 초과'});
      }
    }, ANTIGRAVITY_IDLE_TIMEOUT_MS);
    b.stallTimer.unref?.();
  }

  private dispatchSessionPrompt(
    daemon: AcpDaemon,
    activeBinding: TabSessionBinding,
    myTurnToken: number,
    contentBlocks: Array<Record<string, unknown>>
  ): Promise<void> {
    activeBinding.checkOutcome = watchAntigravityPromptOutcome(activeBinding.sessionId);
    this.armStallTimer(activeBinding);
    return this.sendRequest(daemon, 'session/prompt', {
      sessionId: activeBinding.sessionId,
      prompt: contentBlocks,
    })
      .then(async (res) => {
        if (activeBinding.turnToken !== myTurnToken || !activeBinding.inTurn) return;
        activeBinding.inFlightPrompts = Math.max(0, activeBinding.inFlightPrompts - 1);
        if (activeBinding.inFlightPrompts > 0) {
          // Another steered `session/prompt` in this same turn is still active.
          return;
        }

        this.flushDeltasForTab(activeBinding.tabSessionId);

        const rec = res && typeof res === 'object' ? (res as Record<string, unknown>) : {};
        const stopReason = typeof rec.stopReason === 'string' ? rec.stopReason : '';
        const isCancelled = activeBinding.cancelledByUser || stopReason === 'cancelled';
        clearTimeout(activeBinding.stallTimer);
        if (!isCancelled && (!stopReason || stopReason === 'end_turn' || stopReason === 'refusal')) {
          const failure = activeBinding.checkOutcome?.() ??
            (stopReason === 'refusal' ? classifyAntigravityFailure('QUOTA_EXHAUSTED') : undefined);
          if (this.finishNativeFailure(activeBinding, failure)) return;
        }

        // ACP `session/prompt` result `usage` is turn-cumulative across all planner calls in
        // the turn (not single-call context occupancy). Only use it as a last-resort fallback
        // when no per-call `usage_update` arrived AND no tool calls occurred during the turn.
        const resUsage =
          rec.usage && typeof rec.usage === 'object' ? (rec.usage as Record<string, unknown>) : null;
        if (resUsage && !activeBinding.receivedUsageThisTurn && !activeBinding.turnHadToolCalls) {
          const promptCtx = Number(resUsage.inputTokens || 0) + Number(resUsage.cachedReadTokens || 0);
          if (promptCtx > 0) {
            activeBinding.lastObservedContextTokens = promptCtx;
            activeBinding.receivedUsageThisTurn = true;
          }
        }

        if (!isCancelled && (stopReason === 'end_turn' || !stopReason)) {
          const failureNotice = detectAgyTurnFailureNotice(activeBinding.turnTextTail, {
            truncated: activeBinding.turnTextTruncated,
          });
          if (failureNotice) {
            if (failureNotice.sessionInvalidated) {
              this.invalidateBinding(activeBinding);
            }
            this.finalizeTurn(activeBinding, {
              exitCode: 1,
              error: failureNotice.errorClass === 'auth_required' ? undefined : failureNotice.message,
              errorClass: failureNotice.errorClass,
              sessionInvalidated: failureNotice.sessionInvalidated || undefined,
            });
            if (failureNotice.errorClass === 'auth_required') {
              this.emitAuthRequired(activeBinding.tabSessionId);
            }
            return;
          }

          // Workaround ⑥: hold turn open up to 30m while non-daemon/non-cron tools outlive `end_turn`.
          if (this.hasOutlivingRunningTools(activeBinding)) {
            this.startPostSettleHold(activeBinding, { stopReason });
            return;
          }

          await this.maybeAutoCompactAndFinalize(daemon, activeBinding, myTurnToken);
          return;
        }

        this.finalizeTurn(activeBinding, {
          exitCode: 0,
        });
      })
      .catch((err) => {
        if (activeBinding.turnToken !== myTurnToken || !activeBinding.inTurn) return;
        activeBinding.inFlightPrompts = Math.max(0, activeBinding.inFlightPrompts - 1);
        if (activeBinding.inFlightPrompts > 0) {
          return;
        }

        this.flushDeltasForTab(activeBinding.tabSessionId);

        const msg = err instanceof Error ? err.message : String(err);
        const isCancelled = activeBinding.cancelledByUser || /cancel/i.test(msg);
        if (isCancelled) {
          this.finalizeTurn(activeBinding, { exitCode: 0 });
          return;
        }

        if (this.finishNativeFailure(activeBinding, activeBinding.checkOutcome?.() ?? classifyAntigravityFailure(msg))) return;
        const classified = classifyRpcError(msg);
        const rpcError = err as { data?: unknown; code?: unknown } | null;
        const rpcData = rpcError?.data ?? { code: rpcError?.code };
        if (classified.errorClass === 'provider_error') {
          if (isContextOverflow(err)) classified.errorClass = 'context_overflow';
          else if (agyLimitRejection(activeBinding.model, { buckets: [], updatedAt: null }, rpcData)) {
            classified.errorClass = 'usage_limit';
          }
        }
        const needsAuth = classified.errorClass === 'auth_required';
        if (classified.sessionInvalidated) {
          this.invalidateBinding(activeBinding);
        }

        this.finalizeTurn(activeBinding, {
          exitCode: 1,
          error: needsAuth ? undefined : msg,
          errorClass: classified.errorClass,
          rpcData: classified.errorClass === 'context_overflow' ? err : rpcData,
          sessionInvalidated: classified.sessionInvalidated || undefined,
        });
        if (needsAuth) {
          this.emitAuthRequired(activeBinding.tabSessionId);
        }
      })
      .finally(() => {
        if (activeBinding.turnToken === myTurnToken && activeBinding.inFlightPrompts === 0) {
          activeBinding.activePromptPromise = null;
        }
      });
  }

  private hasOutlivingRunningTools(binding: TabSessionBinding): boolean {
    for (const tool of binding.runningTools.values()) {
      if (tool.outlivesTurn) return true;
    }
    return false;
  }

  private startPostSettleHold(binding: TabSessionBinding, info: DeferredDoneInfo): void {
    this.clearBindingIdleTimer(binding);
    this.clearPostSettleHold(binding);
    binding.deferredDoneInfo = info;
    const expectedToken = binding.turnToken;
    binding.postSettleHoldTimer = setTimeout(() => {
      binding.postSettleHoldTimer = null;
      if (binding.turnToken !== expectedToken || !binding.inTurn) return;
      if (this.finishNativeFailure(binding, binding.checkOutcome?.())) return;
      binding.deferredDoneInfo = null;
      binding.runningTools.clear();
      this.completeDeferredTurn(binding);
    }, POST_SETTLE_HOLD_MS);
    binding.postSettleHoldTimer.unref?.();
  }

  private clearPostSettleHold(binding: TabSessionBinding): void {
    if (binding.postSettleHoldTimer) {
      clearTimeout(binding.postSettleHoldTimer);
      binding.postSettleHoldTimer = null;
    }
  }

  private completeDeferredTurn(binding: TabSessionBinding): void {
    this.flushDeltasForTab(binding.tabSessionId);
    const failureNotice = detectAgyTurnFailureNotice(binding.turnTextTail, {
      truncated: binding.turnTextTruncated,
    });
    if (failureNotice) {
      if (failureNotice.sessionInvalidated) {
        this.invalidateBinding(binding);
      }
      this.finalizeTurn(binding, {
        exitCode: 1,
        error: failureNotice.errorClass === 'auth_required' ? undefined : failureNotice.message,
        errorClass: failureNotice.errorClass,
        sessionInvalidated: failureNotice.sessionInvalidated || undefined,
      });
      if (failureNotice.errorClass === 'auth_required') {
        this.emitAuthRequired(binding.tabSessionId);
      }
      return;
    }
    const daemon = this.daemons.get(binding.daemonKey);
    const myTurnToken = binding.turnToken;
    if (daemon && !daemon.closed && !binding.cancelledByUser) {
      const finishPromise = this.maybeAutoCompactAndFinalize(daemon, binding, myTurnToken).finally(() => {
        if (binding.turnToken === myTurnToken && binding.inFlightPrompts === 0) {
          binding.activePromptPromise = null;
        }
      });
      binding.activePromptPromise = finishPromise;
      return;
    }
    this.finalizeTurn(binding, { exitCode: 0 });
  }

  private invalidateBinding(binding: TabSessionBinding): void {
    this.disposeMaintenance(binding);
    this.clearBindingIdleTimer(binding);
    this.clearPostSettleHold(binding);
    this.saveEvictedBinding(binding);
    if (this.sessionToTab.get(binding.sessionId) === binding.tabSessionId) {
      this.sessionToTab.delete(binding.sessionId);
    }
    if (this.tabBindings.get(binding.tabSessionId) === binding) {
      this.tabBindings.delete(binding.tabSessionId);
      this.reapUnusedDaemon(binding.daemonKey);
    }
  }

  private finalizeTurn(
    binding: TabSessionBinding,
    outcome: {
      exitCode: number;
      error?: string;
      errorClass?: AgentErrorClass;
      usageLimitResetAt?: string | null;
      sessionInvalidated?: boolean;
      broken?: boolean;
      rpcData?: unknown;
    }
  ): void {
    this.clearPostSettleHold(binding);
    this.flushDeltasForTab(binding.tabSessionId);
    this.clearPrompt(binding);
    binding.inTurn = false;
    binding.activePromptPromise = null;
    binding.activeTurnId = null;
    binding.inFlightPrompts = 0;
    binding.deferredDoneInfo = null;
    binding.isCompacting = false;
    binding.suppressOutputForCompact = false;
    binding.compactEmittedTextLen = 0;
    binding.compactObservedUsed = 0;
    binding.receivedUsageThisTurn = false;
    binding.turnHadToolCalls = false;
    binding.runningTools.clear();
    binding.stream = new ToolStream();
    binding.patches.clear();
    this.cancelPendingPermissionsForTab(binding.tabSessionId);
    if (outcome.exitCode !== 0 && !outcome.sessionInvalidated) this.scheduleRecovery(binding, outcome);

    if (!outcome.sessionInvalidated && this.persistSideEffects) {
      registerOwnSession({ conversationId: binding.sessionId, cwd: binding.cwd });
      this.ensureWatcher(binding);
    }
    const metrics = this.analyzeSession(binding.sessionId, this.quota.getCachedSnapshot());
    if (metrics) this.emitMetricsIfChanged(binding.tabSessionId, metrics);
    else if (!outcome.sessionInvalidated) this.refreshMaintenanceMetrics(binding);

    this.emit({
      type: 'turn_state',
      tabSessionId: binding.tabSessionId,
      phase: 'idle',
    });

    if (!outcome.exitCode && !binding.cancelledByUser) {
      this.publishArtifacts(binding);
      const plan = /<proposed_plan>([\s\S]+?)<\/proposed_plan>/i.exec(binding.turnTextTail)?.[1].trim();
      if (plan) this.emit({type:'plan_proposed', tabSessionId:binding.tabSessionId, plan});
    }
    if (outcome.broken) {
      this.emit({type:'notice', tabSessionId:binding.tabSessionId, level:'warn', text:'저장된 대화를 복구할 수 없습니다. 새 대화를 시작해 주세요.'});
    } else if (outcome.sessionInvalidated) {
      this.emit({ type: 'notice', tabSessionId: binding.tabSessionId, level: 'warn',
        text: '대화 연결이 끊어졌습니다. 새 대화로 바꾸지 않고 기존 ID로 재개하도록 유지했습니다.' });
    }
    this.emit({
      type: 'done',
      tabSessionId: binding.tabSessionId,
      exitCode: outcome.exitCode,
      ...(outcome.broken ? {sessionInvalidated:true} : {}),
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
      ...(outcome.errorClass !== undefined ? { errorClass: outcome.errorClass } : {}),
      ...(outcome.usageLimitResetAt !== undefined
        ? { usageLimitResetAt: outcome.usageLimitResetAt }
        : {}),
    });

    if (!outcome.sessionInvalidated && !this.disposed && this.tabBindings.get(binding.tabSessionId) === binding) {
      this.scheduleBindingIdleReap(binding);
    }
  }

  private flushDeltasForTab(tabSessionId: string): void {
    this.thinkingCoalescer.flushTurn(tabSessionId);
    this.textCoalescer.flushTurn(tabSessionId);
  }

  dispose(): void {
    this.disposed = true;
    this.unwatchNetwork();
    this.cancelCliLogin();
    this.textCoalescer.dispose();
    this.thinkingCoalescer.dispose();
    for (const id of [...this.oneShotRuns.keys()]) {
      this.killOneShot(id);
    }
    for (const binding of this.tabBindings.values()) {
      this.clearPrompt(binding);
      this.disposeMaintenance(binding);
      this.clearBindingIdleTimer(binding);
      this.clearPostSettleHold(binding);
    }
    for (const key of [...this.daemons.keys()]) {
      this.shutdownDaemon(key);
    }
    for (const id of [...this.sessionWatchers.keys()]) {
      this.unwatchSession(id);
    }
    this.tabBindings.clear();
    this.sessionToTab.clear();
    this.evictedBindings.clear();
    this.tabCloseGen.clear();
    this.pendingQuestions.clear();
    this.pendingPermissions.clear();
  }

  // ---------------------------------------------------------------------------
  // Persistent ACP Daemon Lifecycle & JSON-RPC Transport
  // ---------------------------------------------------------------------------

  private async cleanupLineage(lineage: AgyProcessLineage | null): Promise<void> {
    if (!lineage) return;
    try {
      const signalled = await terminateLineage(lineage, 'SIGTERM');
      if (signalled.length === 0) return;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, EXIT_GRACE_MS);
        t.unref?.();
      });
      await terminateLineage(lineage, 'SIGKILL');
    } catch {
      // non-fatal teardown safeguard
    }
  }

  private async ensureDaemon(key: DaemonKey): Promise<AcpDaemon> {
    const existing = this.daemons.get(key);
    if (existing && !existing.closed && !existing.proc.killed) {
      await existing.initPromise;
      return existing;
    }

    const agyBin = this.resolveBinary();
    const allowedProfileIds = new Set(listAgyAgentProfiles().map((p) => p.id));
    const args = buildAgyAcpArgs(key, allowedProfileIds);
    const logFile = path.join(os.tmpdir(), 'agy-' + crypto.randomUUID() + '.log');
    args.push('--app-data-dir', 'antigravity-cli', '--log-file', logFile);

    const proc = spawn(agyBin, args, {
      cwd: os.homedir(),
      env: buildAgySpawnEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    });

    proc.stdin?.on('error', () => {
      // ignore EPIPE on shutdown
    });

    let resolveInit!: () => void;
    let rejectInit!: (err: Error) => void;
    const initPromise = new Promise<void>((res, rej) => {
      resolveInit = res;
      rejectInit = rej;
    });

    const lineage = typeof proc.pid === 'number' ? new AgyProcessLineage(proc.pid) : null;

    const daemon: AcpDaemon = {
      profileMcp: readAntigravityProfileMcpNames(),
      key,
      proc,
      assetRevision: this.assetRevision,
      lineBuf: '',
      stderrBuf: '',
      nextId: 1,
      pending: new Map(),
      initPromise,
      closed: false,
      stale: false,
      agentVersion: null,
      supportsPromptSteering: false,
      supportsSystemPromptAppend: false,
      supportsHttpMcp: false,
      supportsSessionClose: false,
      lineage,
      lineageTimer: null,
      exitGraceTimer: null,
    };

    this.daemons.set(key, daemon);

    if (lineage) {
      const sampleOnce = () => {
        if (daemon.closed) return;
        void readProcessTable()
          .then((table) => {
            if (!daemon.closed) lineage.observe(table);
          })
          .catch(() => {});
      };
      sampleOnce();
      daemon.lineageTimer = setInterval(sampleOnce, LINEAGE_SAMPLE_INTERVAL_MS);
      daemon.lineageTimer.unref?.();
    }

    proc.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
      daemon.lineBuf += chunk;
      let nl = daemon.lineBuf.indexOf('\n');
      while (nl !== -1) {
        const line = stripAntigravityAuthStdout(daemon.lineBuf.slice(0, nl).trim());
        daemon.lineBuf = daemon.lineBuf.slice(nl + 1);
        if (line && line.startsWith('{')) {
          try {
            const msg = JSON.parse(line) as Record<string, unknown>;
            this.handleAcpMessage(daemon, msg);
          } catch {
            // ignore non-JSON log line
          }
        }
        nl = daemon.lineBuf.indexOf('\n');
      }
    });

    proc.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      daemon.stderrBuf = copyBoundedText((daemon.stderrBuf + chunk).slice(-8192), 8192);
      const urlMatch = chunk.match(/https:\/\/accounts\.google\.com\/o\/oauth2\/(?:v2\/)?auth[^\s]+/);
      if (urlMatch) {
        for (const binding of this.tabBindings.values()) {
          if (binding.daemonKey === key && binding.inTurn) {
            this.emit({
              type: 'auth_required',
              tabSessionId: binding.tabSessionId,
              url: urlMatch[0],
              message: 'agy CLI Google 로그인이 필요합니다. 브라우저에서 인증 후 코드를 붙여넣으세요.',
            });
          }
        }
      }
    });

    const formatExitReason = (code: number | null, signal: NodeJS.Signals | null): string => {
      if (diskFullBeforeExit(code, logFile)) return '디스크 공간이 부족해 Antigravity 대화를 저장하지 못했습니다.';
      const tail = daemon.stderrBuf
        .trim()
        .split('\n')
        .filter(l => l.trim() && !l.trim().startsWith('warning:') && !/\/o\/oauth2\//.test(l))
        .slice(-3)
        .join('\n');
      if (tail) return tail;
      if (signal) return `agy acp 종료됨 (signal ${signal})`;
      return `agy acp 종료됨 (code ${code ?? 0})`;
    };

    const handleClose = (reason: string) => {
      if (daemon.closed) return;
      daemon.closed = true;
      if (daemon.lineageTimer) {
        clearInterval(daemon.lineageTimer);
        daemon.lineageTimer = null;
      }
      if (daemon.exitGraceTimer) {
        clearTimeout(daemon.exitGraceTimer);
        daemon.exitGraceTimer = null;
      }
      const ownsBindings = this.daemons.get(key) === daemon;
      clearTimeout(daemon.idleTimer);
      if (ownsBindings) this.daemons.delete(key);

      void this.cleanupLineage(daemon.lineage);

      const err = new Error(reason);
      rejectInit(err);
      for (const p of daemon.pending.values()) {
        p.reject(err);
      }
      daemon.pending.clear();

      if (ownsBindings) this.releaseDaemonBindings(key, reason);
    };

    proc.on('error', (err) => {
      handleClose(err instanceof Error ? err.message : String(err));
    });
    // Workaround ⑦: detect process exit even if reparented grandchildren keep stdio FDs open.
    proc.on('exit', (code, signal) => {
      if (daemon.closed || daemon.exitGraceTimer) return;
      daemon.exitGraceTimer = setTimeout(() => {
        daemon.exitGraceTimer = null;
        handleClose(formatExitReason(code, signal));
      }, EXIT_GRACE_MS);
      daemon.exitGraceTimer.unref?.();
    });
    proc.on('close', (code, signal) => {
      handleClose(formatExitReason(code, signal));
      void fs.promises.unlink(logFile).catch(() => {});
    });

    // Workaround ①: lock `fs.writeTextFile: false` so AGY keeps native diff edits.
    void this.sendRequest(daemon, 'initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        elicitation: { form: {} },
      },
      clientInfo: { name: 'agy-desk', version: this.appVersion || '0.1.3' },
    })
      .then(async (initRes) => {
        const methods = (initRes as {authMethods?: {id: string}[]})?.authMethods;
        if (Array.isArray(methods)) daemon.authMethods = methods;
        const caps = parseInitializeCapabilities(initRes);
        daemon.agentVersion = caps.agentVersion;
        if (caps.agentVersion && (!this.cachedVersion || this.cachedVersion === '미설치')) {
          this.cachedVersion = caps.agentVersion;
        }
        daemon.supportsPromptSteering = caps.supportsPromptSteering;
        daemon.supportsSystemPromptAppend = caps.supportsSystemPromptAppend;
        daemon.supportsHttpMcp = caps.supportsHttpMcp;
        daemon.supportsSessionClose = caps.supportsSessionClose;
        await waitForAntigravityProfileMcpServers(daemon.profileMcp, logFile);
        resolveInit();
      })
      .catch((err) => {
        const e = err instanceof Error ? err : new Error(String(err));
        rejectInit(e);
        if (this.daemons.get(key) === daemon) this.shutdownDaemon(key);
      });

    await initPromise;
    return daemon;
  }

  private shutdownDaemon(key: DaemonKey): void {
    const daemon = this.daemons.get(key);
    if (!daemon) return;
    this.daemons.delete(key);
    clearTimeout(daemon.idleTimer);
    daemon.closed = true;
    if (daemon.lineageTimer) {
      clearInterval(daemon.lineageTimer);
      daemon.lineageTimer = null;
    }
    if (daemon.exitGraceTimer) {
      clearTimeout(daemon.exitGraceTimer);
      daemon.exitGraceTimer = null;
    }
    try {
      if (!daemon.proc.killed) daemon.proc.kill('SIGTERM');
    } catch {
      // ignore
    }
    void this.cleanupLineage(daemon.lineage);
    const reason = 'agy ACP 연결이 종료되었습니다.';
    for (const pending of daemon.pending.values()) pending.reject(new Error(reason));
    daemon.pending.clear();
    this.releaseDaemonBindings(key, reason);
  }

  private releaseDaemonBindings(key: DaemonKey, reason: string): void {
    for (const [tabId, binding] of [...this.tabBindings.entries()]) {
      if (binding.daemonKey !== key) continue;
      const interrupted = binding.inTurn;
      this.clearPrompt(binding);
      binding.inTurn = false;
      binding.activeTurnId = null;
      binding.inFlightPrompts = 0;
      binding.isCompacting = false;
      binding.suppressOutputForCompact = false;
      this.invalidateBinding(binding);
      if (this.disposed) continue;
      this.flushDeltasForTab(tabId);
      this.cancelPendingPermissionsForTab(tabId);
      if (interrupted) {
        this.emit({ type: 'turn_state', tabSessionId: tabId, phase: 'idle' });
        this.emit({
          type: 'done', tabSessionId: tabId, exitCode: 1,
          error: binding.cancelledByUser ? undefined : reason,
          errorClass: binding.cancelledByUser ? undefined : 'provider_error',
        });
      }
    }
  }

  private sendRequest(
    daemon: AcpDaemon,
    method: string,
    params: Record<string, unknown>
  ): Promise<unknown> {
    if (daemon.closed || !daemon.proc.stdin?.writable) {
      return Promise.reject(new Error('agy acp 프로세스가 연결되어 있지 않습니다.'));
    }
    const id = daemon.nextId++;
    return new Promise((resolve, reject) => {
      daemon.pending.set(id, { resolve, reject });
      const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
      try {
        daemon.proc.stdin!.write(payload);
      } catch (err) {
        daemon.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private sendNotification(
    daemon: AcpDaemon,
    method: string,
    params: Record<string, unknown>
  ): void {
    if (daemon.closed || !daemon.proc.stdin?.writable) return;
    try {
      daemon.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
    } catch {
      // ignore
    }
  }

  private sendJsonRpcResponse(daemon: AcpDaemon, id: number | string, result: unknown): void {
    if (daemon.closed || !daemon.proc.stdin?.writable) return;
    try {
      daemon.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
    } catch {
      // ignore
    }
  }

  private sendJsonRpcError(
    daemon: AcpDaemon,
    id: number | string,
    code: number,
    message: string
  ): void {
    if (daemon.closed || !daemon.proc.stdin?.writable) return;
    try {
      daemon.proc.stdin.write(
        JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n'
      );
    } catch {
      // ignore
    }
  }

  private handleAcpMessage(daemon: AcpDaemon, msg: Record<string, unknown>): void {
    if (daemon.closed || this.daemons.get(daemon.key) !== daemon) return;
    const hasId = msg.id !== undefined && msg.id !== null;
    const method = typeof msg.method === 'string' ? msg.method : '';

    // 1. JSON-RPC Response to our request
    if (hasId && !method) {
      const idNum = Number(msg.id);
      const pending = daemon.pending.get(idNum);
      if (!pending) return;
      daemon.pending.delete(idNum);
      if (msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as Record<string, unknown>;
        const errMsg =
          typeof errObj.message === 'string' ? errObj.message : JSON.stringify(errObj);
        const error = Object.assign(new Error(errMsg), { data: errObj.data, code: errObj.code });
        pending.reject(error);
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // 2. Server -> Client Request (e.g., `session/request_permission`)
    if (hasId && method) {
      if (method === 'elicitation/create') {
        const params = (msg.params || {}) as Record<string, unknown>;
        const id = msg.id as number | string;
        const candidates = [...this.tabBindings.values()].filter(b => b.daemonKey === daemon.key && b.inTurn &&
          !b.cancelledByUser && !b.isCompacting && (!params.sessionId || b.sessionId === params.sessionId));
        const form = extractAntigravityElicitationForm(params);
        if (!form || candidates.length !== 1 || this.hasPendingPermissionForTab(candidates[0].tabSessionId)) {
          this.sendJsonRpcResponse(daemon, id, { action: 'cancel' });
        } else {
          candidates[0].boundary.activity();
          this.askQuestion(daemon, id, candidates[0], form.questions,
            answers => answers ? form.respond(answers) : { action: 'cancel' });
        }
        return;
      }
      if (method === 'session/request_permission') {
        this.handlePermissionRequest(
          daemon,
          msg.id as number | string,
          (msg.params || {}) as Record<string, unknown>
        );
        return;
      }
      this.sendJsonRpcError(daemon, msg.id as number | string, -32601, `Unsupported method: ${method}`);
      return;
    }

    // 3. Server Notification (`session/update`)
    if (method === 'session/update') {
      const params = (msg.params || {}) as Record<string, unknown>;
      const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
      const update =
        params.update && typeof params.update === 'object'
          ? (params.update as Record<string, unknown>)
          : null;
      const binding = this.tabBindings.get(this.sessionToTab.get(sessionId) ?? '');
      if (binding && (binding.daemonKey !== daemon.key || (!binding.isCompacting && this.compactRequests.has(sessionId)))) return;
      if (update) {
        this.handleSessionUpdate(sessionId, update);
      }
    }
  }

  private handlePermissionRequest(
    daemon: AcpDaemon,
    rpcId: number | string,
    params: Record<string, unknown>
  ): void {
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
    const tabSessionId = this.sessionToTab.get(sessionId);
    const binding = tabSessionId ? this.tabBindings.get(tabSessionId) : undefined;

    if (!binding || binding.daemonKey !== daemon.key || binding.isCompacting || this.compactRequests.has(sessionId)) {
      this.sendJsonRpcResponse(daemon, rpcId, { outcome: { outcome: 'cancelled' } });
      return;
    }
    if (binding.cancelledByUser || !binding.inTurn) {
      this.sendJsonRpcResponse(daemon, rpcId, { outcome: { outcome: 'cancelled' } });
      return;
    }
    binding.boundary.activity();
    const options = antigravityApprovalOptions(params.options);
    const tc =
      params.toolCall && typeof params.toolCall === 'object'
        ? (params.toolCall as Record<string, unknown>)
        : {};
    const toolCallId = String(tc.toolCallId || tc.id || params.toolCallId || '');
    const toolName = String(tc.name || tc.title || 'tool');
    const title = String(tc.title || toolName);
    const rawInputObj = tc.rawInput ?? tc.args;
    const argsSummary = summarizeToolArgs(toolName, title, rawInputObj);

    const adminPolicy = loadAdminPolicy();
    const alwaysAllowBlocked = isAlwaysAllowBlockedByPolicy(adminPolicy, toolName, argsSummary);
    const visibleOptions = binding.readonlyCoordinator
      ? options.filter(o => !isAlwaysAllowOption(o) && (o.kind === 'allow_once' || o.kind === 'reject_once'))
      : filterBlockedPermissionOptions(options, alwaysAllowBlocked);

    // Workaround ③: `allow_once` only, `interaction_*` always asks user, internal MCP auto-allowed,
    // and admin-blocked Always allow rules never auto-approve or appear in prompts.
    const decision = decideAgyPermission({
      readonlyCoordinator: binding.readonlyCoordinator,
      mode: binding ? binding.mode : null,
      toolCall: tc,
      options: visibleOptions,
      toolCallId,
      adminPolicy,
      argsSummary,
    });

    const request = { toolCall: { toolCallId, title }, options };
    if (isAntigravityUserInputRequest(request)) {
      const question = extractAntigravityUserInputQuestion(request);
      const cancel = { outcome: { outcome: 'cancelled' } };
      if (!question || decision.action === 'cancel' || this.hasPendingPermissionForTab(binding.tabSessionId)) {
        this.sendJsonRpcResponse(daemon, rpcId, cancel);
      } else this.askQuestion(daemon, rpcId, binding, [question],
        answers => answers && makeAntigravityUserInputResponse(request, answers) || cancel);
      return;
    }
    const input = rawInputObj as Record<string, unknown> | undefined;
    const command = input?.CommandLine ?? input?.command_line ?? input?.commandLine ?? input?.command;
    const subject = params.subject as {command?: unknown} | undefined;
    const allowed = this.getConfig().allowedCommands;
    if (!binding.readonlyCoordinator && !alwaysAllowBlocked && (binding.mode === 'auto' || binding.mode === 'accept-edits') &&
        (subject === undefined || subject?.command === command) &&
        (tc.kind === 'execute' || toolName === 'run_command') && Array.isArray(allowed) &&
        typeof command === 'string' && command.trim() && allowed.includes(command)) {
      const once = selectAllowOnceOption(visibleOptions);
      if (once) {
        this.sendJsonRpcResponse(daemon, rpcId, { outcome: { outcome: 'selected', optionId: once.optionId } });
        return;
      }
    }

    if (decision.action === 'auto_approve' && decision.optionId) {
      this.sendJsonRpcResponse(daemon, rpcId, {
        outcome: { outcome: 'selected', optionId: decision.optionId },
      });
      return;
    }

    if (decision.action === 'cancel' || !binding) {
      this.sendJsonRpcResponse(daemon, rpcId, { outcome: { outcome: 'cancelled' } });
      return;
    }

    this.flushDeltasForTab(binding.tabSessionId);

    let rawInput: string | undefined;
    if (rawInputObj && typeof rawInputObj === 'object') {
      try {
        rawInput = safeTruncateUtf16(JSON.stringify(rawInputObj, null, 2), 1200);
      } catch {
        rawInput = undefined;
      }
    }

    const requestId = `perm-${rpcId}-${Date.now().toString(36)}`;
    this.pendingPermissions.set(requestId, {
      requestId,
      rpcId,
      daemon,
      tabSessionId: binding.tabSessionId,
      sessionId,
      options: binding.readonlyCoordinator ? visibleOptions : options,
      alwaysAllowBlocked,
    });

    this.emit({
      type: 'permission_request',
      tabSessionId: binding.tabSessionId,
      request: {
        requestId,
        toolName,
        title,
        argsSummary,
        rawInput,
        options: visibleOptions,
      },
    });
  }

  private publishArtifacts(b: TabSessionBinding) {
    for (const file of discoverArtifacts(b.sessionId)) {
      let mtime: number | undefined;
      try { mtime = fs.statSync(file).mtimeMs; } catch { continue; }
      if (!mtime || b.artifacts.get(file) === mtime) continue;
      b.artifacts.set(file, mtime);
      this.emit({type:'notice', tabSessionId:b.tabSessionId, level:'info', text:file});
      if (path.basename(file) === 'implementation_plan.md') {
        try {
          if (fs.statSync(file).size > 256 * 1024) continue;
          const plan = fs.readFileSync(file, 'utf8').trim();
          if (plan) this.emit({type:'plan_proposed', tabSessionId:b.tabSessionId, plan});
        } catch { /* Artifact rotated. */ }
      }
    }
  }

  private handleSessionUpdate(sessionId: string, update: Record<string, unknown>): void {
    const updateType = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '';

    // Available slash commands & active skills apply globally to all chat panes
    if (updateType === 'available_commands_update') {
      const rawCmds = Array.isArray(update.availableCommands) ? update.availableCommands : [];
      const parsed = rawCmds
        .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
        .map((c) => ({
          name: String(c.name || '').trim(),
          description: String(c.description || '').trim(),
        }))
        .filter((c) => Boolean(c.name));
      const filtered = filterAgyAvailableCommands(parsed);
      if (filtered.length > 0) {
        this.cachedCommands = filtered;
        this.emit({ type: 'commands_update', commands: filtered });
      }
      return;
    }

    const tabSessionId = this.sessionToTab.get(sessionId);
    if (!tabSessionId) return;
    const binding = this.tabBindings.get(tabSessionId);
    if (!binding) return;

    if (isAntigravityForwardedChildToolUpdate({sessionId, update})) return;
    if (updateType === 'config_option_update' && Array.isArray(update.configOptions)) {
      binding.configOptions = update.configOptions;
      // An unsolicited change must not hide a different saved choice on the next turn.
      if (!binding.inTurn) {
        binding.model = '';
        binding.acpMode = '';
      }
      const models = this.extractAvailableModels(update);
      if (models) this.recordDiscoveredModels(models);
      return;
    }
    if (binding.inTurn && !binding.isCompacting && !binding.cancelledByUser && binding.checkOutcome) {
      this.armStallTimer(binding);
      if (/^(agent_message_chunk|agent_thought_chunk|tool_call|tool_call_update|plan|usage_update)$/.test(updateType)) {
        binding.boundary.activity();
      }
    }
    if (updateType === 'session_info_update') {
      const title = typeof update.title === 'string' ? update.title.trim() : '';
      if (title) {
        if (this.persistSideEffects) {
          registerOwnSession({ conversationId: sessionId, title, cwd: binding.cwd, explicitTitle: true });
        }
        this.emit({ type: 'session_title', tabSessionId, title });
      }
      return;
    }

    if (updateType === 'usage_update') {
      const used = Number(update.used || 0);
      const size = Number(update.size || 0);
      if (size > 0) {
        binding.lastObservedContextWindow = size;
      }
      if (binding.isCompacting) {
        if (used > 0) {
          binding.compactObservedUsed = used;
        }
        return;
      }
      if (used > 0) {
        binding.lastObservedContextTokens = used;
        binding.receivedUsageThisTurn = true;
      }
      if (used > 0 || size > 0) {
        this.emit({ type: 'usage_delta', tabSessionId, used, size });
      }
      return;
    }

    if (binding.isCompacting && updateType === 'agent_message_chunk') {
      const text = (update.content as { text?: unknown } | undefined)?.text;
      if (typeof text === 'string') {
        binding.compactEmittedTextLen += text.length;
        if (isCompactRefusal(text)) binding.compactRefusal = true;
      }
      if (binding.suppressOutputForCompact) return;
    }
    if (binding.cancelledByUser || !binding.inTurn) return;

    if (binding.suppressOutputForCompact) return;
    const mapped = binding.plans({sessionId, update});
    if (!mapped) return;
    if (mapped.update.sessionUpdate === 'plan') {
      const entries = mapped.update.entries;
      const steps = Array.isArray(entries) && parseStepsPayload({ steps: entries.map(e => ({
        title:e?.content, status:e?.status === 'completed' ? 'done' : e?.status,
      })) });
      this.flushDeltasForTab(tabSessionId);
      if (steps) this.emit({type:'steps_update', tabSessionId, steps});
      const plan = typeof update.markdown === 'string' ? update.markdown :
        steps && steps.every(s => s.status === 'pending') ? steps.map(s => '- ' + s.title).join('\n') : '';
      if (plan) this.emit({type:'plan_proposed', tabSessionId, plan});
      return;
    }
    if (updateType === 'tool_call_content_chunk' || updateType === 'terminal_output_chunk') {
      const chunk = binding.stream.append(update);
      if (chunk) this.emit({type:'tool_delta', tabSessionId, ...chunk});
      return;
    }

    if (updateType === 'agent_thought_chunk') {
      const content =
        update.content && typeof update.content === 'object'
          ? (update.content as Record<string, unknown>)
          : null;
      const text = typeof content?.text === 'string' ? content.text : '';
      if (text) {
        this.thinkingCoalescer.append(tabSessionId, 'thinking', text);
      }
      return;
    }

    if (updateType === 'agent_message_chunk') {
      const content =
        update.content && typeof update.content === 'object'
          ? (update.content as Record<string, unknown>)
          : null;
      const text = typeof content?.text === 'string' ? content.text : '';
      if (text) {
        const combined = binding.turnTextTail + text;
        if (combined.length > TURN_TEXT_TAIL_MAX_CHARS) {
          binding.turnTextTail = copyBoundedText(combined.slice(-TURN_TEXT_TAIL_MAX_CHARS).replace(/^[\uDC00-\uDFFF]/, ''));
          binding.turnTextTruncated = true;
        } else {
          binding.turnTextTail = combined;
        }
        this.textCoalescer.append(tabSessionId, 'text', text);
        return;
      }
      if (content?.type === 'image') {
        const uri = typeof content.uri === 'string' ? content.uri.trim() : '';
        const data = typeof content.data === 'string' ? content.data.trim() : '';
        const mimeType = typeof content.mimeType === 'string' ? content.mimeType.trim() : '';
        if (uri) {
          this.textCoalescer.append(tabSessionId, 'text', `\n\n![image](${uri})\n\n`);
        } else if (data && /^image\/(png|jpeg|jpg|webp|gif|avif|bmp)$/i.test(mimeType)) {
          this.textCoalescer.append(
            tabSessionId,
            'text',
            `\n\n![image](data:${mimeType};base64,${data})\n\n`
          );
        }
      }
      return;
    }

    if (updateType === 'tool_call' || updateType === 'tool_call_update') {
      binding.turnHadToolCalls = true;
      const toolId = String(update.toolCallId || `tool-${Date.now()}`);
      binding.stream.bind(toolId, update.content);
      update = normalizeAntigravityToolCall(update);
      const toolName = String(update.name || binding.runningTools.get(toolId)?.name || 'tool');
      const title = typeof update.title === 'string' ? update.title : undefined;
      const kind = typeof update.kind === 'string' ? update.kind : undefined;
      const status = typeof update.status === 'string' ? update.status : '';
      const rawArgs = update.args ?? update.rawInput;
      // Special native Antigravity meta-tools: live focus & step checklist!
      if (toolName === 'update_focus') {
        const focusText =
          rawArgs && typeof rawArgs === 'object'
            ? String((rawArgs as Record<string, unknown>).focus || '').trim()
            : '';
        if (focusText) {
          this.flushDeltasForTab(tabSessionId);
          this.emit({ type: 'focus_update', tabSessionId, focus: focusText });
        }
        return;
      }

      if (status === 'pending' && (kind === 'edit' || toolName.endsWith('replace_file_content'))) {
        const args = rawArgs as Record<string, unknown> | undefined;
        const file = args?.TargetFile ?? args?.target_file ?? args?.file_path ?? args?.AbsolutePath ?? args?.Path ??
          (Array.isArray(update.content) && update.content.find(c => c?.type === 'diff')?.path);
        if (typeof file === 'string' && file && !binding.patches.has(toolId)) {
          const patch = antigravityEditPatch({path:path.resolve(binding.cwd,file), rawInput:rawArgs,
            locations:update.locations, readPreEditFile:readAntigravityPreEditFile});
          if (typeof patch === 'string') binding.patches.set(toolId, patch);
        }
      }
      if (!binding.childCalls.has(toolId)) {
        const launches = antigravitySubagentLaunches(rawArgs);
        if (launches) {
          binding.childCalls.add(toolId);
          const {title} = describeAntigravitySubagentLaunches(launches);
          this.emit({type:'focus_update', tabSessionId, focus:copyBoundedText(title,512)});
        }
      }

      const isTerminalToolUpdate =
        status === 'completed' || status === 'failed' || (!status && update.rawOutput != null);

      if (!binding.emittedToolIds.has(toolId)) {
        this.flushDeltasForTab(tabSessionId);
        binding.emittedToolIds.add(toolId);
        if (!isTerminalToolUpdate) {
          binding.runningTools.set(toolId, {
            name: toolName,
            outlivesTurn: antigravityToolOutlivesPrompt(update),
          });
        }
        this.emit({
          type: 'tool_use',
          tabSessionId,
          tool: {
            id: toolId,
            name: toolName,
            title,
            kind,
            argsSummary: summarizeToolArgs(toolName, title, rawArgs),
            status: 'running',
            startedAt: Date.now(),
          },
        });
      } else if (!isTerminalToolUpdate && binding.runningTools.has(toolId) && rawArgs !== undefined) {
        const existingTool = binding.runningTools.get(toolId)!;
        binding.runningTools.set(toolId, {
          name: toolName !== 'tool' ? toolName : existingTool.name,
          outlivesTurn: update.kind ? antigravityToolOutlivesPrompt(update) : existingTool.outlivesTurn,
        });
      }

      if (isTerminalToolUpdate) {
        binding.runningTools.delete(toolId);
        this.flushDeltasForTab(tabSessionId);
        const stream = binding.stream.finish(toolId);
        const patch = binding.patches.get(toolId);
        binding.patches.delete(toolId);
        const output = typeof update.aggregatedOutput === 'string' && update.aggregatedOutput ? update.aggregatedOutput :
          stream || formatToolOutput(update.rawOutput, update.content);
        const outStr = patch && status !== 'failed' ? [output, patch].filter(Boolean).join('\n') : output;
        if (binding.childCalls.delete(toolId)) {
          for (const child of readAntigravityChildrenAtWork(sessionId, toolId)) {
            this.emit({type:'notice', tabSessionId, level:'info',
              text:[child.role, child.sessionId, child.status === 3 ? '단계 완료' : ''].filter(Boolean).join(' · ')});
          }
        }
        this.emit({
          type: 'tool_result',
          tabSessionId,
          toolId,
          output: outStr,
          isError: status === 'failed',
        });

        this.ensureWatcher(binding);
        const metrics = this.analyzeSession(sessionId, this.quota.getCachedSnapshot());
        this.emitMetricsIfChanged(tabSessionId, metrics);

        // Release post-settle hold as soon as all outliving tools settle.
        if (
          binding.deferredDoneInfo !== null &&
          binding.inFlightPrompts === 0 &&
          !this.hasOutlivingRunningTools(binding)
        ) {
          this.clearPostSettleHold(binding);
          binding.deferredDoneInfo = null;
          this.completeDeferredTurn(binding);
        }
      }
    }
  }

  private async writeConfig(daemon: AcpDaemon, b: TabSessionBinding, configId: string, value: string) {
    const prior = b.configOptions;
    const response = await this.sendRequest(daemon, 'session/set_config_option', {
      sessionId: b.sessionId, configId, value,
    }) as {configOptions?: ConfigOption[]};
    // A newer config_option_update wins over the response to our own write.
    if (prior === b.configOptions && Array.isArray(response?.configOptions)) b.configOptions = response.configOptions;
  }

  private async setModel(daemon: AcpDaemon, b: TabSessionBinding, desired: string, effort: string) {
    const sessionId = b.sessionId;
    const choices = antigravityModelOptions(b.configOptions);
    const family = choices.find(o => desired.startsWith(o.value + '-') && /^(low|medium|high|xhigh|max)$/.test(desired.slice(o.value.length + 1)));
    const model = choices.some(o => o.value === desired) ? desired : family?.value ?? desired;
    if (choices.length) {
      try { await this.writeConfig(daemon, b, 'model', model); }
      catch (err) {
        if ((err as {code?:number})?.code !== -32601 && !/unsupported|method not found|-32601/i.test(String(err))) throw err;
        await this.sendRequest(daemon, 'session/set_model', {sessionId, modelId: desired});
        return;
      }
    } else {
      await this.sendRequest(daemon, 'session/set_model', {sessionId, modelId: desired});
    }
    const thought = antigravityThinkingConfig(b.configOptions);
    const level = desired !== model ? desired.slice(model.length + 1) :
      /-(low|medium|high|xhigh|max)$/.exec(desired)?.[1] ?? effort;
    const choice = configChoices(thought).find(o => o.value.toLowerCase() === level?.toLowerCase());
    if (thought && choice && thought.currentValue !== choice.value) await this.writeConfig(daemon, b, thought.id, choice.value);
  }

  private extractAvailableModels(res: Record<string, unknown>): AgyModelOption[] | null {
    if (Array.isArray(res.configOptions)) {
      const models = antigravityModelOptions(res.configOptions).map(o => ({value:o.value, label:o.name || o.value}));
      if (models.length) return models;
    }
    const modelsObj =
      res?.models && typeof res.models === 'object'
        ? (res.models as Record<string, unknown>)
        : null;
    const raw = Array.isArray(modelsObj?.availableModels) ? modelsObj!.availableModels : null;
    if (!raw || raw.length === 0) return null;
    const out: AgyModelOption[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const value = typeof rec.modelId === 'string' ? rec.modelId.trim() : '';
      const label = typeof rec.name === 'string' ? rec.name.trim() : value;
      if (value && !seen.has(value)) {
        seen.add(value);
        out.push({ value, label });
      }
    }
    return out.length > 0 ? out : null;
  }

  private cancelPendingPermissionsForTab(tabSessionId: string): void {
    for (const [id, pending] of this.pendingQuestions) {
      if (pending.tabSessionId === tabSessionId) this.cancelQuestion(id);
    }
    let clearedAny = false;
    for (const [reqId, pending] of [...this.pendingPermissions.entries()]) {
      if (pending.tabSessionId !== tabSessionId) continue;
      this.pendingPermissions.delete(reqId);
      clearedAny = true;
      if (!pending.daemon.closed) {
        this.sendJsonRpcResponse(pending.daemon, pending.rpcId, {
          outcome: { outcome: 'cancelled' },
        });
      }
    }
    if (clearedAny) {
      this.emit({ type: 'permission_cleared', tabSessionId });
    }
  }

  private ensureWatcher(binding: TabSessionBinding): void {
    if (binding.hasActiveWatcher) return;
    if (resolveTranscriptPath(binding.sessionId)) {
      const initial = this.watchSession(binding.tabSessionId, binding.sessionId);
      binding.hasActiveWatcher = true;
      if (initial) {
        this.emit({ type: 'metrics', tabSessionId: binding.tabSessionId, metrics: initial });
      }
    }
  }

  // ---------------------------------------------------------------------------
  // One-Shot Fallback (CLI-only meta commands: /usage, /help, /changelog)
  // with `#76` guards: argv `-p <prompt>` (shell: false), 300s SIGKILL timeout,
  // and exit-0 empty output failure promotion.
  // ---------------------------------------------------------------------------

  private killOneShot(tabSessionId: string): void {
    const run = this.oneShotRuns.get(tabSessionId);
    if (!run) return;
    this.oneShotRuns.delete(tabSessionId);
    if (run.timeoutTimer) {
      clearTimeout(run.timeoutTimer);
      run.timeoutTimer = null;
    }
    if (run.exitGraceTimer) {
      clearTimeout(run.exitGraceTimer);
      run.exitGraceTimer = null;
    }
    if (!run.proc.killed) {
      try {
        run.proc.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    void this.cleanupLineage(run.lineage);
  }

  private sendOneShotCommand(req: AgentSendPromptRequest): AgentSendPromptResult {
    this.killOneShot(req.tabSessionId);
    const agyBin = this.resolveBinary();
    const cwdExists = Boolean(req.cwd && fs.existsSync(req.cwd));
    const cwd = cwdExists ? req.cwd : os.homedir();
    if (req.cwd && !cwdExists) {
      this.emit({
        type: 'notice',
        tabSessionId: req.tabSessionId,
        level: 'warn',
        text: `작업 폴더가 존재하지 않아 홈 폴더(${cwd})로 대체되었습니다: ${req.cwd}`,
      });
    }
    const requestedConvId = req.externalSessionId || req.agyConversationId || null;
    const args = ['--output-format', 'stream-json'];
    if (requestedConvId) {
      args.push('--conversation', requestedConvId);
    }
    args.push('-p', req.prompt.trim());

    let child: ChildProcess;
    try {
      child = spawn(agyBin, args, {
        cwd,
        env: buildAgySpawnEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
      });
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    const lineage = typeof child.pid === 'number' ? new AgyProcessLineage(child.pid) : null;
    if (lineage) {
      void readProcessTable()
        .then((table) => lineage.observe(table))
        .catch(() => {});
    }

    const run: OneShotRun = {
      proc: child,
      lineage,
      timeoutTimer: null,
      exitGraceTimer: null,
    };
    this.oneShotRuns.set(req.tabSessionId, run);

    const turnId = `agy-oneshot-${Date.now().toString(36)}`;
    this.emit({ type: 'turn_state', tabSessionId: req.tabSessionId, phase: 'started', turnId });

    let lineBuf = '';
    let stderrBuf = '';
    let emittedAnyText = false;
    let resultError: string | null = null;
    let timedOut = false;
    let finished = false;

    const handleLine = (line: string) => {
      if (!line.startsWith('{')) return;
      try {
        const obj = JSON.parse(line) as Record<string, unknown>;
        const stepObj =
          obj.step_update && typeof obj.step_update === 'object'
            ? (obj.step_update as Record<string, unknown>)
            : undefined;
        const resultObj =
          obj.result && typeof obj.result === 'object'
            ? (obj.result as Record<string, unknown>)
            : undefined;
        if (
          obj.event === 'step_update' &&
          typeof stepObj?.text_delta === 'string' &&
          stepObj.text_delta
        ) {
          emittedAnyText = true;
          this.textCoalescer.append(req.tabSessionId, 'text', stepObj.text_delta);
        } else if (obj.event === 'result' && resultObj) {
          if (typeof resultObj.status === 'string' && resultObj.status !== 'SUCCESS') {
            resultError =
              (typeof resultObj.error === 'string' && resultObj.error) ||
              `agy exited with status ${resultObj.status}`;
          }
          if (!emittedAnyText && typeof resultObj.response === 'string' && resultObj.response) {
            emittedAnyText = true;
            this.textCoalescer.append(req.tabSessionId, 'text', resultObj.response);
          }
        } else if (!obj.event && typeof obj.response === 'string' && obj.response && !emittedAnyText) {
          emittedAnyText = true;
          this.textCoalescer.append(req.tabSessionId, 'text', obj.response);
        }
      } catch {
        // ignore non-JSON line
      }
    };

    const finish = (code: number, spawnErr?: string) => {
      if (finished) return;
      finished = true;
      if (run.timeoutTimer) {
        clearTimeout(run.timeoutTimer);
        run.timeoutTimer = null;
      }
      if (run.exitGraceTimer) {
        clearTimeout(run.exitGraceTimer);
        run.exitGraceTimer = null;
      }
      if (this.oneShotRuns.get(req.tabSessionId) !== run) return;
      if (lineBuf.trim()) handleLine(lineBuf.trim());
      this.flushDeltasForTab(req.tabSessionId);
      this.oneShotRuns.delete(req.tabSessionId);
      void this.cleanupLineage(run.lineage);

      let finalExitCode = code;
      let errText: string | undefined =
        spawnErr ||
        resultError ||
        (code !== 0
          ? stderrBuf
              .trim()
              .split('\n')
              .filter((l) => l.trim() && !l.trim().startsWith('warning:'))
              .slice(-4)
              .join('\n') || `agy exited with code ${code}`
          : undefined);

      // `#76` empty exit-0 guard: never mask a silent empty headless exit as success.
      if (!errText && finalExitCode === 0 && !emittedAnyText && !timedOut) {
        finalExitCode = 1;
        errText = 'agy -p가 출력 없이 종료되었습니다 (exit 0 empty output guard)';
      }

      const errorClass: AgentErrorClass | undefined = timedOut
        ? 'watchdog_stalled'
        : errText
          ? classifyRpcError(errText).errorClass
          : undefined;

      this.emit({ type: 'turn_state', tabSessionId: req.tabSessionId, phase: 'idle' });
      this.emit({
        type: 'done',
        tabSessionId: req.tabSessionId,
        exitCode: finalExitCode,
        ...(errText ? { error: errText } : {}),
        ...(errorClass ? { errorClass } : {}),
      });
    };

    // `#76` 300s hard SIGKILL timeout (agy's `--print-timeout` is non-functional on non-TTY hangs).
    run.timeoutTimer = setTimeout(() => {
      if (finished) return;
      timedOut = true;
      try {
        if (!child.killed) child.kill('SIGKILL');
      } catch {
        // ignore
      }
      if (run.lineage) {
        void terminateLineage(run.lineage, 'SIGKILL').catch(() => {});
      }
      finish(1, 'agy -p 실행 시간 초과 (300s)');
    }, ONE_SHOT_TIMEOUT_MS);
    run.timeoutTimer.unref?.();

    child.stdout?.on('data', (buf: Buffer) => {
      lineBuf += buf.toString('utf8');
      let nl = lineBuf.indexOf('\n');
      while (nl !== -1) {
        const line = lineBuf.slice(0, nl).trim();
        lineBuf = lineBuf.slice(nl + 1);
        if (line) handleLine(line);
        nl = lineBuf.indexOf('\n');
      }
    });

    child.stderr?.on('data', (buf: Buffer) => {
      stderrBuf += buf.toString('utf8');
    });

    child.on('error', (err) => finish(1, err instanceof Error ? err.message : String(err)));
    child.on('exit', (code) => {
      if (finished || run.exitGraceTimer) return;
      run.exitGraceTimer = setTimeout(() => {
        run.exitGraceTimer = null;
        finish(code ?? 0);
      }, EXIT_GRACE_MS);
      run.exitGraceTimer.unref?.();
    });
    child.on('close', (code) => finish(code ?? 0));
    return { ok: true, turnId };
  }
}

export function resolvePromptProfile(
  requested: string | undefined,
  configured: string | undefined,
  delegated: boolean,
  profiles: readonly { id: string; isCoordinator?: boolean }[]
): string | null {
  const explicit = typeof requested === 'string' ? requested.trim() : '';
  const id = normalizeAgentProfileId(explicit || configured);
  const installed = profiles.find(p => p.id === id);
  if (explicit) {
    if (delegated && (id === 'coordinator' || installed?.isCoordinator)) return 'default';
    if (explicit.toLowerCase() === 'default') return 'default';
    return id !== 'default' && installed ? id : delegated ? 'default' : null;
  }
  if (delegated && (id === 'coordinator' || installed?.isCoordinator)) {
    return profiles.some(p => p.id === 'lean' && !p.isCoordinator) ? 'lean' : 'default';
  }
  return installed ? id : 'default';
}
