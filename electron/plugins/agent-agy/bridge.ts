import { ChildProcess, execFile, execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentErrorClass,
  AgyEvent,
  ChatMode,
  ChatStepItem,
  PermissionOption,
  SessionMetrics,
} from '../../../src/shared/types';
import {
  preservePromptText,
  safeTruncateUtf16,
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
import { ORCHESTRATOR_MCP_SERVER_NAME } from '../../../src/plugins/agent-orchestrator/types';
import { TextDeltaCoalescer } from '../agent-core/textDeltaCoalescer';
import { loadCachedAdapterModels, saveCachedAdapterModels } from '../shared/modelCache';
import { AgyProcessLineage, readProcessTable, terminateLineage } from './processLineage';
import { AgyQuotaService, buildAgySpawnEnv, resolveAgyBinary } from './quota';
import {
  analyzeSingleSession,
  registerOwnSession,
  resolveTranscriptPath,
  watchSingleSession,
} from './transcript';

const CLI_ONLY_SLASH_RE = /^\/(usage|help|changelog)\b/i;
const AUTH_REQUIRED_RE = /authentication required|not logged in|please sign in|unauthenticated/i;

export const AGY_PROMPT_STEERING_MIN_VERSION = [1, 5, 4] as const;
export const POST_SETTLE_HOLD_MS = 30 * 60_000;
export const ONE_SHOT_TIMEOUT_MS = 300_000;
const TURN_TEXT_TAIL_MAX_CHARS = 4096;
const EXIT_GRACE_MS = 250;
const LINEAGE_SAMPLE_INTERVAL_MS = 10_000;

export const WITHHELD_AGY_COMMANDS = new Set<string>(['logout']);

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

  return {
    agentVersion,
    supportsPromptSteering: supportsAgyPromptSteering(agentVersion),
    supportsSystemPromptAppend: sysPrompt?.append === true,
    supportsHttpMcp: mcpCaps?.http === true,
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

export function decideAgyPermission(params: {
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
  } else if (/context.*(?:length|window|overflow|limit)|too many tokens/i.test(matchedMessage)) {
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
  if (REBUILD_FAILED_RE.test(msg) || /Session not found:/i.test(msg)) {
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
  if (/context.*(?:length|window|overflow|limit)|too many tokens/i.test(msg)) {
    return { errorClass: 'context_overflow', sessionInvalidated: false };
  }
  return { errorClass: 'provider_error', sessionInvalidated: false };
}

function isAuthRequiredError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err || '');
  return AUTH_REQUIRED_RE.test(msg);
}

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

const MAX_INLINE_IMAGE_BYTES = 15 * 1024 * 1024;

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
  if (typeof rawOutput === 'string') return rawOutput.slice(0, 1200);
  if (rawOutput && typeof rawOutput === 'object') {
    const r = rawOutput as Record<string, unknown>;
    if (typeof r.output === 'string') return r.output.slice(0, 1200);
    if (typeof r.content === 'string') return r.content.slice(0, 1200);
    if (typeof r.stdout === 'string') return r.stdout.slice(0, 1200);
    if (typeof r.error === 'string') return r.error.slice(0, 1200);
    try {
      return JSON.stringify(rawOutput, null, 2).slice(0, 1200);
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
    return parts.join('\n').slice(0, 1200);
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

function resolveModelWithEffort(
  reqModel: string,
  reqEffort: string,
  cfg: Readonly<AgyPluginConfig>
): string {
  const effectiveModel = reqModel && reqModel !== 'default' ? reqModel : cfg.defaultModel || '';
  if (!effectiveModel || effectiveModel === 'default') return '';

  const modelHasEmbeddedTier = /-(low|medium|high|xhigh|max)$/i.test(effectiveModel);
  const effectiveEffort =
    reqEffort && reqEffort !== 'default'
      ? reqEffort
      : modelHasEmbeddedTier
        ? 'default'
        : cfg.defaultEffort || 'default';

  if (effectiveEffort && effectiveEffort !== 'default') {
    const base = effectiveModel.replace(/-(low|medium|high|xhigh|max)$/i, '');
    return `${base}-${effectiveEffort}`;
  }
  return effectiveModel;
}

function mapChatModeToAcpMode(mode: ChatMode): string {
  switch (mode) {
    case 'turbo':
      return 'auto';
    case 'auto':
      return 'auto';
    case 'accept-edits':
      return 'accept-edits';
    case 'plan':
      return 'plan';
    case 'strict':
      return 'default';
    default:
      return 'auto';
  }
}

type DaemonKey = 'default' | 'sandbox';

interface PendingRpc {
  resolve: (res: unknown) => void;
  reject: (err: Error) => void;
}

interface AcpDaemon {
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
  lineage: AgyProcessLineage | null;
  lineageTimer: ReturnType<typeof setInterval> | null;
  exitGraceTimer: ReturnType<typeof setTimeout> | null;
}

interface DeferredDoneInfo {
  stopReason: string;
}

interface TabSessionBinding {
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
  deferredDoneInfo: DeferredDoneInfo | null;
  turnTextTail: string;
  turnTextTruncated: boolean;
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
  private daemons = new Map<DaemonKey, AcpDaemon>();
  private tabBindings = new Map<string, TabSessionBinding>();
  private sessionToTab = new Map<string, string>();
  private pendingPermissions = new Map<string, PendingPermission>();
  private oneShotRuns = new Map<string, OneShotRun>();
  private sessionWatchers = new Map<string, () => void>();
  private lastMetricsSig = new Map<string, string>();
  private readonly getConfig: () => Readonly<AgyPluginConfig>;
  private readonly quota: AgyQuotaService;
  private readonly emit: (ev: AgyEvent) => void;
  private readonly onModelsUpdated?: (models: AgentModelOption[]) => void;
  private readonly resolveBinary: () => string;
  private readonly persistSideEffects: boolean;
  private readonly appVersion: string;
  private readonly textCoalescer: TextDeltaCoalescer;
  private readonly thinkingCoalescer: TextDeltaCoalescer;
  private assetRevision = 0;
  private cachedVersion: string | null = null;
  private cachedModels: { items: AgyModelOption[]; fetchedAt: number } | null = null;
  private cachedCommands: Array<{ name: string; description: string }> = [];
  private activeAuthLogin: {
    promise: Promise<{ ok: boolean; error?: string }>;
    cancel: () => void;
  } | null = null;
  private disposed = false;

  constructor(opts: {
    getConfig: () => Readonly<AgyPluginConfig>;
    quota: AgyQuotaService;
    emit: (ev: AgyEvent) => void;
    onModelsUpdated?: (models: AgentModelOption[]) => void;
    resolveBinary?: () => string;
    persistSideEffects?: boolean;
    appVersion?: string;
  }) {
    this.getConfig = opts.getConfig;
    this.quota = opts.quota;
    this.emit = opts.emit;
    this.onModelsUpdated = opts.onModelsUpdated;
    this.resolveBinary = opts.resolveBinary ?? resolveAgyBinary;
    this.persistSideEffects = opts.persistSideEffects ?? true;
    this.appVersion = opts.appVersion || '0.1.3';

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
  }

  /** Pre-warm the default ACP daemon silently so the first prompt has near-zero startup lag */
  warmup(): void {
    if (this.disposed) return;
    void this.ensureDaemon('default').catch(() => {
      // ignore if agy CLI is unavailable or not yet authenticated
    });
  }

  /** Returns whether the active daemon (or detected CLI version) supports `agy >= 1.5.4` steering. */
  supportsSteering(): boolean {
    const activeDaemon = this.daemons.get('default') ?? this.daemons.get('sandbox');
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

  /** Bumping assetRevision marks active ACP daemons stale so idle ones reload new plugins/MCP */
  bumpAssetRevision(): void {
    this.assetRevision += 1;
    for (const daemon of this.daemons.values()) {
      daemon.stale = true;
      const hasBusyTab = Array.from(this.tabBindings.values()).some(
        (b) => b.daemonKey === daemon.key && b.inTurn
      );
      if (!hasBusyTab) {
        this.shutdownDaemon(daemon.key);
      }
    }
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

  listModels(force = false): Promise<AgyModelOption[]> {
    if (
      !force &&
      this.cachedModels &&
      this.cachedModels.fetchedAt > 0 &&
      Date.now() - this.cachedModels.fetchedAt < 300_000
    ) {
      return Promise.resolve(this.cachedModels.items);
    }
    return new Promise((resolve) => {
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
    });
  }

  private recordDiscoveredModels(items: AgyModelOption[]): void {
    if (items.length === 0) return;
    this.cachedModels = { items, fetchedAt: Date.now() };
    if (this.persistSideEffects) {
      saveCachedAdapterModels('agent-agy', items);
    }
    this.onModelsUpdated?.(items);
  }

  private emitMetricsIfChanged(tabSessionId: string, metrics: SessionMetrics | null): void {
    if (!metrics) return;
    const sig = [
      metrics.conversationId,
      metrics.invocations,
      metrics.currentContext,
      metrics.sessionCumulative,
      metrics.lastTurnOutput,
      metrics.lastCallAt ?? 0,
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
    return initial;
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
    if (!binding || !binding.inTurn) return;
    binding.cancelledByUser = true;

    const daemon = this.daemons.get(binding.daemonKey);
    if (daemon && !daemon.closed) {
      this.sendNotification(daemon, 'session/cancel', { sessionId: binding.sessionId });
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
      this.shutdownDaemon('default');
    };

    const promise = (async (): Promise<{ ok: boolean; error?: string }> => {
      try {
        const daemon = await this.ensureDaemon('default');
        if (cancelled) return { ok: false, error: '로그인이 취소되었습니다.' };

        await new Promise<void>((resolve, reject) => {
          timeoutHandle = setTimeout(() => {
            cancel();
            reject(new Error('로그인 대기 시간이 초과되었습니다 (3분). 다시 시도해 주세요.'));
          }, 180_000);

          this.sendRequest(daemon, 'authenticate', { methodId: chosenMethod })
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
        this.shutdownDaemon('sandbox');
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

  respondPermission(tabSessionId: string, requestId: string, optionId: string | null): boolean {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending || pending.tabSessionId !== tabSessionId) return false;
    this.pendingPermissions.delete(requestId);

    let effectiveOptionId = optionId;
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

  async sendPrompt(req: AgentSendPromptRequest): Promise<AgentSendPromptResult> {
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

    // CLI-only meta commands (`/usage`, `/help`, `/changelog`)
    if (CLI_ONLY_SLASH_RE.test(trimmed)) {
      return this.sendOneShotCommand(req);
    }

    const cfg = this.getConfig();
    const effectiveMode: ChatMode = req.mode || cfg.localPermission || 'auto';
    const daemonKey: DaemonKey = effectiveMode === 'strict' ? 'sandbox' : 'default';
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
    const addDirs = Array.isArray(req.addDirs)
      ? Array.from(new Set(req.addDirs.filter((d) => d && d !== cwd && fs.existsSync(d))))
      : [];
    const addDirsKey = addDirs.join('|');
    const desiredModel = resolveModelWithEffort(req.model, req.effort, cfg);
    const desiredAcpMode = mapChatModeToAcpMode(effectiveMode);
    const requestedConvId = req.externalSessionId || req.agyConversationId || null;

    let daemon: AcpDaemon;
    try {
      // If daemon was marked stale by Layer 2 asset toggle and idle, respawn fresh
      const existingDaemon = this.daemons.get(daemonKey);
      if (existingDaemon?.stale) {
        const hasBusyTab = Array.from(this.tabBindings.values()).some(
          (b) => b.daemonKey === daemonKey && b.inTurn
        );
        if (!hasBusyTab) this.shutdownDaemon(daemonKey);
      }
      daemon = await this.ensureDaemon(daemonKey);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    const acpMcpServers = buildAcpMcpServers(req.mcpServers, daemon.supportsHttpMcp);
    const sessionMeta = buildAcpSessionMeta(req.systemPromptAppend, daemon.supportsSystemPromptAppend);
    const mcpConfigKey = hashKey(JSON.stringify(acpMcpServers));
    const systemPromptHash = hashKey(sessionMeta ? req.systemPromptAppend || '' : '');

    let binding = this.tabBindings.get(req.tabSessionId);
    const canReuseBinding = Boolean(
      binding &&
        binding.daemonKey === daemonKey &&
        binding.sessionId &&
        (!requestedConvId || binding.sessionId === requestedConvId) &&
        binding.cwd === cwd &&
        binding.addDirsKey === addDirsKey &&
        binding.mcpConfigKey === mcpConfigKey &&
        binding.systemPromptHash === systemPromptHash
    );

    // Explicit `steer` requires an active turn on a matching binding.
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
      if (canReuseBinding && !binding.cancelledByUser && daemon.supportsPromptSteering) {
        return this.steerActiveTurn(daemon, binding, effectiveMode, trimmed, req.images);
      }
    }

    if (!canReuseBinding || !binding) {
      if (binding) {
        this.clearPostSettleHold(binding);
        this.sessionToTab.delete(binding.sessionId);
      }

      let sessionId: string | null = null;
      let resumedModels: AgyModelOption[] | null = null;

      if (requestedConvId) {
        try {
          const res = (await this.sendRequest(daemon, 'session/resume', {
            sessionId: requestedConvId,
            cwd,
            ...(addDirs.length > 0 ? { additionalDirectories: addDirs } : {}),
            mcpServers: acpMcpServers,
            ...(sessionMeta ? { _meta: sessionMeta } : {}),
          })) as Record<string, unknown>;
          sessionId =
            (typeof res?.sessionId === 'string' && res.sessionId) || requestedConvId;
          resumedModels = this.extractAvailableModels(res);
        } catch (err) {
          if (isAuthRequiredError(err)) {
            this.emitAuthRequired(req.tabSessionId);
            return {
              ok: false,
              authRequired: true,
              error: 'agy CLI 로그인이 필요합니다.',
            };
          }
          // Fall back to starting a fresh session if conversation cannot be resumed
          sessionId = null;
        }
      }

      if (!sessionId) {
        try {
          const res = (await this.sendRequest(daemon, 'session/new', {
            cwd,
            ...(addDirs.length > 0 ? { additionalDirectories: addDirs } : {}),
            mcpServers: acpMcpServers,
            ...(sessionMeta ? { _meta: sessionMeta } : {}),
          })) as Record<string, unknown>;
          sessionId = typeof res?.sessionId === 'string' ? res.sessionId : '';
          resumedModels = this.extractAvailableModels(res);
        } catch (err) {
          if (isAuthRequiredError(err)) {
            this.emitAuthRequired(req.tabSessionId);
            return {
              ok: false,
              authRequired: true,
              error: 'agy CLI 로그인이 필요합니다.',
            };
          }
          const rawMsg = err instanceof Error ? err.message : 'ACP 세션 생성에 실패했습니다.';
          return {
            ok: false,
            error: rawMsg,
          };
        }
      }

      if (!sessionId) {
        return { ok: false, error: 'ACP 세션 ID를 받지 못했습니다.' };
      }

      if (resumedModels && resumedModels.length > 0) {
        this.recordDiscoveredModels(resumedModels);
      }

      binding = {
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
        deferredDoneInfo: null,
        turnTextTail: '',
        turnTextTruncated: false,
      };

      this.tabBindings.set(req.tabSessionId, binding);
      this.sessionToTab.set(sessionId, req.tabSessionId);

      if (this.persistSideEffects) {
        registerOwnSession({
          conversationId: sessionId,
          title: trimmed.replace(/\s+/g, ' ').slice(0, 40),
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
      await Promise.race([
        binding.activePromptPromise,
        new Promise<void>((resolve) => setTimeout(resolve, 1500)),
      ]);
    }

    this.clearPostSettleHold(binding);

    const myTurnToken = binding.turnToken + 1;
    const turnId = `agy-turn-${Date.now().toString(36)}-${myTurnToken}`;
    binding.turnToken = myTurnToken;
    binding.activeTurnId = turnId;
    binding.mode = effectiveMode;
    binding.inTurn = true;
    binding.inFlightPrompts = 1;
    binding.cancelledByUser = false;
    binding.emittedToolIds.clear();
    binding.runningTools.clear();
    binding.deferredDoneInfo = null;
    binding.turnTextTail = '';
    binding.turnTextTruncated = false;

    // Live model switch with ZERO worker restart
    if (desiredModel && binding.model !== desiredModel) {
      try {
        await this.sendRequest(daemon, 'session/set_model', {
          sessionId: binding.sessionId,
          modelId: desiredModel,
        });
        binding.model = desiredModel;
      } catch {
        // Non-fatal: continue with server default if model alias unsupported
      }
    }

    // Live mode switch with ZERO worker restart
    if (binding.acpMode !== desiredAcpMode) {
      try {
        await this.sendRequest(daemon, 'session/set_mode', {
          sessionId: binding.sessionId,
          modeId: desiredAcpMode,
        });
        binding.acpMode = desiredAcpMode;
      } catch {
        // Non-fatal
      }
    }

    this.emit({
      type: 'turn_state',
      tabSessionId: req.tabSessionId,
      phase: 'started',
      turnId,
    });

    const contentBlocks = this.buildPromptBlocks(trimmed, req.images);
    const activeBinding = binding;
    const promptPromise = this.dispatchSessionPrompt(daemon, activeBinding, myTurnToken, contentBlocks);
    activeBinding.activePromptPromise = promptPromise;
    return { ok: true, turnId };
  }

  private steerActiveTurn(
    daemon: AcpDaemon,
    activeBinding: TabSessionBinding,
    effectiveMode: ChatMode,
    trimmed: string,
    images?: string[]
  ): AgentSendPromptResult {
    this.clearPostSettleHold(activeBinding);
    activeBinding.deferredDoneInfo = null;
    activeBinding.mode = effectiveMode;

    const myTurnToken = activeBinding.turnToken;
    const contentBlocks = this.buildPromptBlocks(trimmed, images);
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

  private dispatchSessionPrompt(
    daemon: AcpDaemon,
    activeBinding: TabSessionBinding,
    myTurnToken: number,
    contentBlocks: Array<Record<string, unknown>>
  ): Promise<void> {
    return this.sendRequest(daemon, 'session/prompt', {
      sessionId: activeBinding.sessionId,
      prompt: contentBlocks,
    })
      .then((res) => {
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
    this.clearPostSettleHold(binding);
    binding.deferredDoneInfo = info;
    const expectedToken = binding.turnToken;
    binding.postSettleHoldTimer = setTimeout(() => {
      binding.postSettleHoldTimer = null;
      if (binding.turnToken !== expectedToken || !binding.inTurn) return;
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
    this.finalizeTurn(binding, { exitCode: 0 });
  }

  private invalidateBinding(binding: TabSessionBinding): void {
    this.clearPostSettleHold(binding);
    if (this.sessionToTab.get(binding.sessionId) === binding.tabSessionId) {
      this.sessionToTab.delete(binding.sessionId);
    }
    if (this.tabBindings.get(binding.tabSessionId) === binding) {
      this.tabBindings.delete(binding.tabSessionId);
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
    }
  ): void {
    this.clearPostSettleHold(binding);
    this.flushDeltasForTab(binding.tabSessionId);
    binding.inTurn = false;
    binding.activeTurnId = null;
    binding.inFlightPrompts = 0;
    binding.deferredDoneInfo = null;
    binding.runningTools.clear();
    this.cancelPendingPermissionsForTab(binding.tabSessionId);

    if (!outcome.sessionInvalidated && this.persistSideEffects) {
      registerOwnSession({ conversationId: binding.sessionId, cwd: binding.cwd });
      this.ensureWatcher(binding);
    }
    const metrics = analyzeSingleSession(binding.sessionId, this.quota.getCachedSnapshot());
    this.emitMetricsIfChanged(binding.tabSessionId, metrics);

    this.emit({
      type: 'turn_state',
      tabSessionId: binding.tabSessionId,
      phase: 'idle',
    });

    this.emit({
      type: 'done',
      tabSessionId: binding.tabSessionId,
      exitCode: outcome.exitCode,
      ...(outcome.error !== undefined ? { error: outcome.error } : {}),
      ...(outcome.errorClass !== undefined ? { errorClass: outcome.errorClass } : {}),
      ...(outcome.usageLimitResetAt !== undefined
        ? { usageLimitResetAt: outcome.usageLimitResetAt }
        : {}),
      ...(outcome.sessionInvalidated ? { sessionInvalidated: true } : {}),
    });
  }

  private flushDeltasForTab(tabSessionId: string): void {
    this.thinkingCoalescer.flushTurn(tabSessionId);
    this.textCoalescer.flushTurn(tabSessionId);
  }

  dispose(): void {
    this.disposed = true;
    this.cancelCliLogin();
    this.textCoalescer.dispose();
    this.thinkingCoalescer.dispose();
    for (const id of [...this.oneShotRuns.keys()]) {
      this.killOneShot(id);
    }
    for (const binding of this.tabBindings.values()) {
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
    const args = ['acp', '--stdio'];
    if (key === 'sandbox') {
      args.push('--sandbox');
    }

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

    proc.stdout?.on('data', (buf: Buffer) => {
      daemon.lineBuf += buf.toString('utf8');
      let nl = daemon.lineBuf.indexOf('\n');
      while (nl !== -1) {
        const line = daemon.lineBuf.slice(0, nl).trim();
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

    proc.stderr?.on('data', (buf: Buffer) => {
      const chunk = buf.toString('utf8');
      daemon.stderrBuf = (daemon.stderrBuf + chunk).slice(-8192);
      const urlMatch = chunk.match(/https:\/\/accounts\.google\.com\/o\/oauth2\/auth[^\s]+/);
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
      const tail = daemon.stderrBuf
        .trim()
        .split('\n')
        .filter((l) => l.trim() && !l.trim().startsWith('warning:'))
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
      if (this.daemons.get(key) === daemon) {
        this.daemons.delete(key);
      }

      void this.cleanupLineage(daemon.lineage);

      const err = new Error(reason);
      rejectInit(err);
      for (const p of daemon.pending.values()) {
        p.reject(err);
      }
      daemon.pending.clear();

      // Clear bindings associated with this dead daemon
      for (const [tabId, binding] of [...this.tabBindings.entries()]) {
        if (binding.daemonKey !== key) continue;
        this.clearPostSettleHold(binding);
        this.flushDeltasForTab(tabId);
        this.cancelPendingPermissionsForTab(tabId);
        if (binding.inTurn) {
          binding.inTurn = false;
          binding.activeTurnId = null;
          binding.inFlightPrompts = 0;
          this.emit({ type: 'turn_state', tabSessionId: tabId, phase: 'idle' });
          this.emit({
            type: 'done',
            tabSessionId: tabId,
            exitCode: 1,
            error: binding.cancelledByUser ? undefined : reason,
            errorClass: binding.cancelledByUser ? undefined : 'provider_error',
          });
        }
        this.sessionToTab.delete(binding.sessionId);
        this.tabBindings.delete(tabId);
      }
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
    });

    // Workaround ①: lock `fs.writeTextFile: false` so AGY keeps native diff edits.
    void this.sendRequest(daemon, 'initialize', {
      protocolVersion: 1,
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      },
      clientInfo: { name: 'agy-desk', version: this.appVersion || '0.1.3' },
    })
      .then((initRes) => {
        const caps = parseInitializeCapabilities(initRes);
        daemon.agentVersion = caps.agentVersion;
        daemon.supportsPromptSteering = caps.supportsPromptSteering;
        daemon.supportsSystemPromptAppend = caps.supportsSystemPromptAppend;
        daemon.supportsHttpMcp = caps.supportsHttpMcp;
        resolveInit();
      })
      .catch((err) => {
        const e = err instanceof Error ? err : new Error(String(err));
        rejectInit(e);
        this.shutdownDaemon(key);
      });

    await initPromise;
    return daemon;
  }

  private shutdownDaemon(key: DaemonKey): void {
    const daemon = this.daemons.get(key);
    if (!daemon) return;
    this.daemons.delete(key);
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
    for (const [tabId, binding] of [...this.tabBindings.entries()]) {
      if (binding.daemonKey !== key) continue;
      this.clearPostSettleHold(binding);
      this.sessionToTab.delete(binding.sessionId);
      this.tabBindings.delete(tabId);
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
        pending.reject(new Error(errMsg));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // 2. Server -> Client Request (e.g., `session/request_permission`)
    if (hasId && method) {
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

    const rawOptions = Array.isArray(params.options) ? params.options : [];
    const options: PermissionOption[] = rawOptions
      .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === 'object'))
      .map((o) => ({
        optionId: String(o.optionId || ''),
        name: String(o.name || o.optionId || '허용'),
        kind: typeof o.kind === 'string' ? o.kind : undefined,
      }))
      .filter((o) => Boolean(o.optionId));

    const tc =
      params.toolCall && typeof params.toolCall === 'object'
        ? (params.toolCall as Record<string, unknown>)
        : {};
    const toolCallId = String(tc.toolCallId || tc.id || params.toolCallId || '');
    const toolName = String(tc.name || 'tool');
    const title = String(tc.title || toolName);
    const rawInputObj = tc.rawInput ?? tc.args;
    const argsSummary = summarizeToolArgs(toolName, title, rawInputObj);

    const adminPolicy = loadAdminPolicy();
    const alwaysAllowBlocked = isAlwaysAllowBlockedByPolicy(adminPolicy, toolName, argsSummary);
    const visibleOptions = filterBlockedPermissionOptions(options, alwaysAllowBlocked);

    // Workaround ③: `allow_once` only, `interaction_*` always asks user, internal MCP auto-allowed,
    // and admin-blocked Always allow rules never auto-approve or appear in prompts.
    const decision = decideAgyPermission({
      mode: binding ? binding.mode : null,
      toolCall: tc,
      options: visibleOptions,
      toolCallId,
      adminPolicy,
      argsSummary,
    });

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
      options,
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

    if (updateType === 'session_info_update') {
      const title = typeof update.title === 'string' ? update.title.trim() : '';
      if (title) {
        if (this.persistSideEffects) {
          registerOwnSession({ conversationId: sessionId, title, cwd: binding.cwd });
        }
        this.emit({ type: 'session_title', tabSessionId, title });
      }
      return;
    }

    if (updateType === 'usage_update') {
      const used = Number(update.used || 0);
      const size = Number(update.size || 0);
      if (used > 0 || size > 0) {
        this.emit({ type: 'usage_delta', tabSessionId, used, size });
      }
      return;
    }

    if (binding.cancelledByUser || !binding.inTurn) return;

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
          binding.turnTextTail = combined.slice(-TURN_TEXT_TAIL_MAX_CHARS);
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
      const toolId = String(update.toolCallId || `tool-${Date.now()}`);
      const toolName = String(update.name || 'tool');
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

      if (toolName === 'update_steps') {
        const steps = parseStepsPayload(rawArgs);
        if (steps) {
          this.flushDeltasForTab(tabSessionId);
          this.emit({ type: 'steps_update', tabSessionId, steps });
        }
        return;
      }

      const isTerminalToolUpdate =
        status === 'completed' || status === 'failed' || update.rawOutput !== undefined;

      if (!binding.emittedToolIds.has(toolId)) {
        this.flushDeltasForTab(tabSessionId);
        binding.emittedToolIds.add(toolId);
        if (!isTerminalToolUpdate) {
          binding.runningTools.set(toolId, {
            name: toolName,
            outlivesTurn: keepsTurnOpen(toolName, rawArgs),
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
          outlivesTurn: keepsTurnOpen(toolName !== 'tool' ? toolName : existingTool.name, rawArgs),
        });
      }

      if (isTerminalToolUpdate) {
        binding.runningTools.delete(toolId);
        this.flushDeltasForTab(tabSessionId);
        const outStr = formatToolOutput(update.rawOutput, update.content);
        this.emit({
          type: 'tool_result',
          tabSessionId,
          toolId,
          output: outStr,
          isError: status === 'failed',
        });

        this.ensureWatcher(binding);
        const metrics = analyzeSingleSession(sessionId, this.quota.getCachedSnapshot());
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

  private extractAvailableModels(res: Record<string, unknown>): AgyModelOption[] | null {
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

  private buildPromptBlocks(
    prompt: string,
    attachments?: string[]
  ): Array<Record<string, unknown>> {
    const blocks: Array<Record<string, unknown>> = [];
    const nonImageRefs: string[] = [];

    for (const filePath of attachments || []) {
      if (!filePath) continue;
      const ext = path.extname(filePath).toLowerCase();
      const mimeType = IMAGE_MIME_BY_EXT[ext];
      if (mimeType) {
        try {
          const stat = fs.statSync(filePath);
          if (stat.isFile() && stat.size > 0 && stat.size <= MAX_INLINE_IMAGE_BYTES) {
            const b64 = fs.readFileSync(filePath).toString('base64');
            blocks.push({ type: 'image', mimeType, data: b64 });
            continue;
          }
        } catch {
          // fall back to path reference
        }
      }
      nonImageRefs.push(`[첨부 파일: ${filePath}]`);
    }

    const finalText =
      nonImageRefs.length > 0
        ? prompt
          ? `${nonImageRefs.join('\n')}\n\n${prompt}`
          : nonImageRefs.join('\n')
        : prompt;
    if (finalText || blocks.length === 0) {
      blocks.push({ type: 'text', text: finalText || '첨부된 이미지를 확인해 주세요.' });
    }
    return blocks;
  }

  private cancelPendingPermissionsForTab(tabSessionId: string): void {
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
