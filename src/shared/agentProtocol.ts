import type { ChatProfile } from './chatProfiles';
import type {
  AccountQuotaSnapshot,
  AgentEvent,
  ChatMessage,
  ChatMode,
  OrchestrationMode,
  SessionMetrics,
  SessionSummary,
} from './types';
import type { RuntimeAssetsProjection } from '../kernel/shared/types';
import type { PiHarnessMode } from './piHarness';

/**
 * Clean, zero-telemetry multi-agent L2 harness contract shared by:
 * - `agent-agy` (Antigravity CLI / ACP)
 * - `agent-claude` (Claude Code via `@anthropic-ai/claude-agent-sdk`)
 * - `agent-codex` (Codex CLI via `codex app-server --stdio` JSONL)
 *
 * Notice: No external telemetry, analytics, PostHog, Axiom, Clerk, or cloud relay hooks exist.
 */

export type AgentAdapterId = 'agent-agy' | 'agent-claude' | 'agent-codex' | 'agent-pi' | (string & {});

export interface AgentCapabilities {
  readonly quota: boolean;
  readonly runtimeAssets: boolean;
  readonly sessionHistory: boolean;
  readonly interactiveApproval: boolean;
  readonly userQuestions: boolean;
  readonly steering: boolean;
}

export interface AgentModelOption {
  readonly value: string;
  readonly label: string;
  readonly resolvedModel?: string;
  readonly description?: string;
  readonly isDefault?: boolean;
  readonly isLegacy?: boolean;
  readonly requiresUpgrade?: boolean;
  readonly requiredPlan?: string;
  readonly badge?: { readonly label: string; readonly tone: 'new' | 'warn' | 'muted' };
  readonly supportedEfforts?: readonly string[];
  readonly defaultEffort?: string;
}

export type AgentDeliveryMode = 'auto' | 'steer' | 'follow_up';

export type AgentTargetRuntimeState = 'idle' | 'mid_turn' | 'waiting_question' | 'compacting' | 'offline';

export type AgentSteerRefusalReason = 'not_steerable' | 'turn_conflict';

export interface McpHttpTransportConfig {
  readonly type: 'http';
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export interface McpStdioTransportConfig {
  readonly type: 'stdio';
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

/**
 * Runtime MCP server descriptor injected into a session by `agent-orchestrator` or callers.
 * Carries both HTTP and stdio fallback transports so each L2 adapter picks the officially
 * supported transport (e.g., `agy acp` 1.5.20 lacks `mcpCapabilities.http` and uses `stdio`,
 * whereas Claude SDK / Codex use `http` or `stdio`).
 */
export interface McpServerInjection {
  readonly name: string;
  readonly http?: McpHttpTransportConfig;
  readonly stdio?: McpStdioTransportConfig;
  /** Codex MCP tool timeout in seconds (serialized as TOML float `600.0`). */
  readonly toolTimeoutSec?: number;
  /** Codex MCP `omit_tools_from` list (e.g. `['deferred']`). */
  readonly omitToolsFrom?: readonly string[];
  /** Marks agy-desk's own loopback orchestrator server for auto-approval in `auto`/`accept-edits`. */
  readonly internalOrchestrator?: boolean;
}

export interface AgentDelegationMetadata {
  readonly taskId: string;
  readonly parentSessionId: string;
  readonly parentAdapterId: AgentAdapterId;
  readonly parentMode: ChatMode;
  readonly role?: string;
  readonly depth: number;
  readonly maxDepth: number;
  readonly isUnattended: boolean;
  readonly priority?: 'person' | 'work' | 'recovery';
}

export interface AgentSendPromptRequest {
  codexProfileId?: string;
  profileId?: string;
  tabSessionId: string;
  /** External provider session / thread ID (`agyConversationId` kept as alias for backward compat) */
  agyConversationId: string | null;
  externalSessionId?: string | null;
  prompt: string;
  cwd: string;
  addDirs?: string[];
  model: string;
  effort: string;
  mode: ChatMode;
  /** Pi task instructions for a new turn. Steering keeps the current turn's instructions. */
  piHarness?: PiHarnessMode;
  /** Per-session multi-model orchestration mode override (`solo` | `efficiency` | `performance`). */
  orchestrationMode?: OrchestrationMode;
  /** Per-session Moonshot boost override. */
  moonshotBoost?: boolean;
  /** Optional AGY agent profile (`'default'` | `'lean'` | `'coordinator'` | ...). */
  agentProfile?: string;
  images?: string[];
  /** 15-cell delivery matrix mode (`auto` | `steer` | `follow_up`). */
  deliveryMode?: AgentDeliveryMode;
  /** Turn ID precondition for safe mid-turn steering (`turn/steer`, Claude `priority: "next"`, `agy >= 1.5.4`). */
  expectedTurnId?: string | null;
  /** Optional runtime MCP servers injected for this session (e.g., orchestrator loopback MCP). */
  mcpServers?: readonly McpServerInjection[];
  /** Optional system prompt extension appended via official provider mechanism. */
  systemPromptAppend?: string;
  /** Local directive appended to this turn by the host. */
  turnDirective?: string;
  /** Present when dispatched by `agent-orchestrator` on behalf of a parent session. */
  delegatedFrom?: AgentDelegationMetadata;
}

export interface AgentSendPromptResult {
  ok: boolean;
  error?: string;
  authRequired?: boolean;
  /** True when accepted as a mid-turn steer into an active turn without starting a new turn. */
  steered?: boolean;
  /** Present when steering could not be applied and the caller should gracefully queue instead. */
  steerRefused?: AgentSteerRefusalReason;
  /** Active provider turn ID if immediately known. */
  turnId?: string;
}

export interface AgentLoadedSession {
  messages: ChatMessage[];
  metrics: SessionMetrics | null;
}

export interface AgentRuntimeInfo {
  appVersion: string;
  cliVersion: string;
  /** @deprecated Backward-compat alias populated by `agent-agy` alongside `cliVersion`. */
  agyCliVersion?: string;
  hostname: string;
  email: string | null;
  planTier: string | null;
  homePath?: string | null;
}

export interface AgentAdapterHostService {
  listProfiles?(): readonly ChatProfile[] | Promise<readonly ChatProfile[]>;
  readonly id: AgentAdapterId;
  readonly displayName: string;
  readonly capabilities: AgentCapabilities;
  sendPrompt(req: AgentSendPromptRequest): Promise<AgentSendPromptResult> | AgentSendPromptResult;
  cancelTurn(tabSessionId: string): Promise<void> | void;
  submitAuthCode?(tabSessionId: string, code: string): boolean;
  startCliLogin?(methodId?: string): Promise<{ ok: boolean; error?: string }>;
  cancelCliLogin?(): boolean;
  respondPermission(tabSessionId: string, requestId: string, optionId: string | null): boolean;
  respondQuestion?(tabSessionId: string, requestId: string, answers: Record<string, string | string[]> | null): boolean;
  watchSession?(tabSessionId: string, conversationId: string): SessionMetrics | null;
  unwatchSession?(tabSessionId: string): void;
  /** Reclaims live backend worker/thread/ACP resources for an unused or closed tab session. */
  closeSession?(tabSessionId: string): Promise<void> | void;
  listSessions(limit?: number): Promise<SessionSummary[]> | SessionSummary[];
  loadSession(conversationId: string): Promise<AgentLoadedSession> | AgentLoadedSession;
  getQuota(force?: boolean): Promise<AccountQuotaSnapshot>;
  listModels(force?: boolean): Promise<AgentModelOption[]>;
  getRuntimeInfo(): Promise<AgentRuntimeInfo> | AgentRuntimeInfo;
  scanRuntimeAssets?(cwd?: string): Promise<RuntimeAssetsProjection>;
  /** Returns the current active provider turn ID for a tab session, if running. */
  getActiveTurnId?(tabSessionId: string): string | null;
  /** Returns the OS PID associated with the session's active CLI process (for silent-build CPU monitoring). */
  getProcessPid?(tabSessionId: string): number | null;
}

export interface ClientAgentAdapterDescriptor {
  readonly id: AgentAdapterId;
  readonly shortLabel: string;
  readonly displayName: string;
  readonly accentColor: string;
  readonly rpcPrefix: string;
  readonly busEventTopic: string;
  readonly busQuotaTopic: string;
  readonly capabilities: AgentCapabilities;
  readonly fallbackModels: readonly AgentModelOption[];
}

export type AgentRpcMethod =
  | 'sessions.list'
  | 'sessions.load'
  | 'sessions.watch'
  | 'sessions.unwatch'
  | 'sessions.close'
  | 'prompt.send'
  | 'prompt.cancel'
  | 'auth.submitCode'
  | 'auth.login'
  | 'auth.cancel'
  | 'permission.respond'
  | 'question.respond'
  | 'quota.get'
  | 'models.list'
  | 'runtime.info'
  | 'assets.read'
  | 'assets.scan'
  | 'assets.toggle';

/** Resolves the standardized namespaced RPC method for any agent adapter plugin. */
export function agentRpc(adapterId: string, method: AgentRpcMethod): string {
  return `${adapterId}:${method}`;
}

/** Shared cross-adapter Event Bus channels (in addition to adapter-specific legacy channels). */
export const AGENT_BUS = {
  EVENT: 'agent:event',
  QUOTA_UPDATED: 'agent:quota.updated',
  MODELS_UPDATED: 'agent:models.updated',
  ASSETS_UPDATED: 'agent:assets.updated',
} as const;

export interface AgentQuotaBusPayload {
  readonly adapterId: string;
  readonly snapshot: AccountQuotaSnapshot;
}

export interface AgentModelsBusPayload {
  readonly adapterId: string;
  readonly models: AgentModelOption[];
}

export type AgentBusEventPayload = AgentEvent;

const GRAPHEME_SEGMENTER: Intl.Segmenter | null =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;

/**
 * Trims only outer whitespace while strictly preserving Unicode format/joiner characters
 * (ZWJ U+200D, ZWNJ U+200C, variation selectors U+FE0E/U+FE0F, combining marks, and bidi controls)
 * required by compound emoji, Persian, Urdu, Hindi, and Malayalam prompts.
 */
export function preservePromptText(input: string): string {
  if (!input) return '';
  return input.replace(/^[ \t\r\n\f\v]+|[ \t\r\n\f\v]+$/g, '');
}

/**
 * Truncates text without splitting a UTF-16 surrogate pair, ZWJ emoji sequence,
 * or Indic/Persian/Malayalam grapheme cluster (ZWNJ/ZWJ/virama/combining marks).
 * Prevents broken JSON / Codex `turn/start` hang and corrupted multilingual text.
 */
export function safeTruncateUtf16(input: string, maxChars: number, suffix = '…'): string {
  if (!input || input.length <= maxChars) return input;
  const limit = Math.max(0, maxChars);
  if (limit === 0) return suffix;

  if (GRAPHEME_SEGMENTER) {
    let end = 0;
    for (const seg of GRAPHEME_SEGMENTER.segment(input)) {
      const segEnd = seg.index + seg.segment.length;
      if (segEnd > limit) break;
      end = segEnd;
    }
    if (end > 0) {
      return input.slice(0, end) + suffix;
    }
  }

  let end = limit;
  if (end > 0) {
    const lastCode = input.charCodeAt(end - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      end -= 1;
    }
  }
  // Avoid cutting right after a ZWJ/ZWNJ joiner or before a trailing variation selector/combining mark
  while (end > 0 && (input.charCodeAt(end - 1) === 0x200d || input.charCodeAt(end - 1) === 0x200c)) {
    end -= 1;
  }
  return input.slice(0, end) + suffix;
}

/** Strips ANSI/VT escape sequences from CLI stderr or permission reason text. */
export function stripAnsi(input: string): string {
  return input.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*\x07/g, '');
}

const SYSTEM_MESSAGE_BLOCK_RE = /<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi;
export function recordedDirective(input: string) {
  return input.match(SYSTEM_MESSAGE_BLOCK_RE)?.join('\n\n');
}
const TRAILING_UNCLOSED_SYSTEM_MESSAGE_RE = /\s*<SYSTEM_MESSAGE>[\s\S]*$/i;

/**
 * Strips injected `<SYSTEM_MESSAGE>...</SYSTEM_MESSAGE>` blocks (and any truncated trailing
 * `<SYSTEM_MESSAGE>` tail in short session previews) so internal mode directives never appear
 * in reloaded chat history or sidebar session titles.
 */
export function stripInjectedSystemMessages(input: string): string {
  if (!input) return '';
  return input
    .replace(SYSTEM_MESSAGE_BLOCK_RE, '')
    .replace(TRAILING_UNCLOSED_SYSTEM_MESSAGE_RE, '')
    .trim();
}

/**
 * Appends a one-shot `<SYSTEM_MESSAGE>` orchestrator mode directive to a user prompt.
 * Placing it at the end preserves user prompt prefixes for session title/preview extractors
 * and maximizes recency adherence in long conversations. Skips slash commands.
 */
export function applyOrchestratorTurnDirective(
  prompt: string,
  directive: string | null | undefined
): string {
  const cleanDirective = typeof directive === 'string' ? directive.trim() : '';
  if (!cleanDirective) return prompt;
  const trimmedPrompt = prompt.trim();
  if (!trimmedPrompt || trimmedPrompt.startsWith('/')) return prompt;
  if (prompt.includes('<SYSTEM_MESSAGE>\n[agy-desk Multi-Model Orchestrator')) return prompt;
  return `${prompt}\n\n<SYSTEM_MESSAGE>\n${cleanDirective}\n</SYSTEM_MESSAGE>`;
}

export function localTurnPrompt(input: string, directive?: string) {
  const prompt = applyOrchestratorTurnDirective(input, directive);
  return { prompt, turnDirective: prompt.slice(input.length).trim() };
}
