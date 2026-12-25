import { networkWatch } from '../agent-core/networkWatch';
import { turnContextEvent } from '../agent-core/turnContext';
import { type ChildProcess, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentErrorClass,
  AgentEvent,
  ChatMode,
  ChatStepItem,
  PermissionPrompt,
  QuestionItem,
  SessionMetrics,
  ToolCallItem,
  ToolDeltaSummary,
  TurnHistoryItem,
} from '../../../src/shared/types';
import {
  type AgentModelOption,
  type AgentSendPromptRequest,
  type AgentSendPromptResult,
  type McpServerInjection,
  safeTruncateUtf16,
  stripAnsi,
} from '../../../src/shared/agentProtocol';
import { FALLBACK_CLAUDE_MODELS, type ClaudePluginConfig } from '../../../src/plugins/agent-claude/types';
import { ORCHESTRATOR_MCP_SERVER_NAME } from '../../../src/plugins/agent-orchestrator/types';
import { ContextRecovery, isContextOverflow, type CompactResult } from '../agent-core/contextRecovery';
import { LimitAutoResumeEngine } from '../agent-core/limitAutoResume';
import { ClaudeCompactSettings, claudeCompactSettings } from './compaction';
import { TextDeltaCoalescer } from '../agent-core/textDeltaCoalescer';
import { loadCachedAdapterModels, saveCachedAdapterModels } from '../shared/modelCache';
import { isAlwaysAllowBlockedByPolicy, loadAdminPolicy } from '../shared/adminPolicy';
import {
  bypassApprovesAsk,
  isPoisonedPreviousMessageIdError,
  type ClaudeCanUseToolOptions,
} from './bypassApproval';
import {
  buildClaudeSpawnEnv,
  detectClaudeCliVersion,
  hasManagedMcpJson,
  loadClaudeAgentSdk,
  resolveClaudeBinary,
  supportsInitializeMcpDelivery,
  suppressClaudeShadowedWarning,
} from './env';
import { normalizeClaudeSdkModels } from './models';
import type { ClaudeQuotaService } from './quota';

function hashConfigPart(input: string): string {
  return input ? crypto.createHash('sha256').update(input).digest('hex').slice(0, 16) : '';
}

export function buildClaudeMcpServersConfig(
  servers?: readonly McpServerInjection[]
): Record<string, unknown> | undefined {
  if (!servers || servers.length === 0) return undefined;
  const mapped: Record<string, unknown> = {};
  for (const srv of servers) {
    if (!srv || !srv.name) continue;
    if (srv.http) {
      mapped[srv.name] = {
        type: 'http',
        url: srv.http.url,
        ...(srv.http.headers ? { headers: { ...srv.http.headers } } : {}),
      };
    } else if (srv.stdio) {
      mapped[srv.name] = {
        command: srv.stdio.command,
        args: [...srv.stdio.args],
        ...(srv.stdio.env ? { env: { ...srv.stdio.env } } : {}),
      };
    }
  }
  return Object.keys(mapped).length > 0 ? mapped : undefined;
}

const ADAPTER_ID = 'agent-claude';
export const DEFAULT_CLAUDE_IDLE_TTL_MS = 0;
const MAX_EVICTED_SESSION_CACHE = 64;
const CLAUDE_MISSING_SESSION = /No conversation found with session ID|resume_target_not_found|worktree_resume_refused|session_held_by_background/i;
const CLAUDE_KEEP_SESSION = 'Claude가 이전 대화를 열지 못했습니다. 기존 세션 ID를 유지했습니다. 같은 계정과 작업 폴더에서 다시 시도해 주세요.';
const CLAUDE_AUTH_RE = /not logged in|please run.*login|authentication|unauthenticated|unauthorized|invalid api key|oauth.*expired|login required/i;
const CLAUDE_AUTH_METHODS = [
  { id: 'claudeai', label: 'Claude 계정으로 CLI 로그인', description: '브라우저에서 Anthropic 구독 계정 로그인' },
  { id: 'console', label: 'Anthropic Console 로그인', description: 'API 사용량 과금 계정' },
];

// Dangerous rm safety patterns blocked automatically in bypass mode (ported from t3code ClaudeAdapterV2)
const DANGEROUS_RM_PATTERNS = [
  /^Dangerous rm(?:dir)?\b/i,
  /\bdangerous removal\b/i,
  /This shell -c script runs rm and could not be checked/i,
  /A permission rule denies a command in this shell -c script/i,
];

function mapChatModeToClaudePermissionMode(mode: ChatMode): string {
  switch (mode) {
    case 'turbo':
      return 'bypassPermissions';
    case 'auto':
      return 'auto';
    case 'accept-edits':
      return 'acceptEdits';
    case 'plan':
      return 'plan';
    case 'strict':
    default:
      return 'default';
  }
}

function inferToolKind(name: string): string {
  const n = name.toLowerCase();
  if (n === 'bash' || n.includes('shell') || n.includes('command')) return 'execute';
  if (n === 'read' || n === 'glob' || n.includes('view')) return 'read';
  if (n === 'edit' || n === 'multiedit' || n === 'write' || n === 'notebookedit') return 'edit';
  if (n === 'grep' || n === 'websearch' || n === 'webfetch' || n.includes('search')) return 'search';
  return 'other';
}

function summarizeToolInput(name: string, input: unknown): string {
  if (!input || typeof input !== 'object') return name;
  const o = input as Record<string, unknown>;
  const cand =
    o.command ??
    o.file_path ??
    o.path ??
    o.pattern ??
    o.query ??
    o.url ??
    o.description ??
    o.prompt ??
    '';
  const s = String(cand).replace(/\s+/g, ' ').trim();
  if (!s) return name;
  if (s.includes('/') && !s.includes(' ')) return path.basename(s);
  return safeTruncateUtf16(s, 72);
}

function formatStructuredToolResult(toolUseResult: unknown, content: unknown): string {
  if (toolUseResult && typeof toolUseResult === 'object') {
    const r = toolUseResult as Record<string, unknown>;
    if (typeof r.stdout === 'string' || typeof r.stderr === 'string') {
      const out = [r.stdout, r.stderr].filter((x) => typeof x === 'string' && x.trim()).join('\n');
      if (out) return out;
    }
    if (Array.isArray(r.structuredPatch) && r.structuredPatch.length > 0) {
      const lines: string[] = [];
      for (const hunk of r.structuredPatch as Array<Record<string, unknown>>) {
        if (typeof hunk.oldStart === 'number' && typeof hunk.newStart === 'number') {
          lines.push(`@@ -${hunk.oldStart},${hunk.oldLines ?? 0} +${hunk.newStart},${hunk.newLines ?? 0} @@`);
        }
        if (Array.isArray(hunk.lines)) {
          for (const l of hunk.lines) lines.push(String(l));
        }
      }
      if (lines.length > 0) return lines.join('\n');
    }
  }
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => (c && typeof c === 'object' && typeof (c as Record<string, unknown>).text === 'string' ? (c as Record<string, unknown>).text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function inferContextWindow(model: string, reported?: Map<string, number>): number {
  if (reported && reported.has(model)) return reported.get(model)!;
  const m = model.toLowerCase();
  if (
    m.includes('[1m]') ||
    m.includes('1m') ||
    m.includes('fable') ||
    m.includes('opus-5') ||
    m.includes('sonnet-5') ||
    m.includes('opus-4-8') ||
    m.includes('opus-4-7') ||
    m.includes('opus-4-6') ||
    m.includes('sonnet-4-6')
  ) {
    return 1_000_000;
  }
  return 200_000;
}

/** Async push queue feeding `AsyncIterable<SDKUserMessage>` for persistent multi-turn Claude sessions. */
class AsyncMessageQueue<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private waiters: Array<(res: IteratorResult<T>) => void> = [];
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: item, done: false });
    } else {
      this.items.push(item);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.items.length = 0;
    while (this.waiters.length > 0) {
      const w = this.waiters.shift()!;
      w({ value: undefined as unknown as T, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.items.length > 0) {
          return Promise.resolve({ value: this.items.shift()!, done: false });
        }
        if (this.closed) {
          return Promise.resolve({ value: undefined as unknown as T, done: true });
        }
        return new Promise<IteratorResult<T>>((resolve) => {
          this.waiters.push(resolve);
        });
      },
    };
  }
}

interface PendingPermission {
  tabSessionId: string;
  resolve: (optionId: string | null) => void;
}

interface PendingQuestion {
  tabSessionId: string;
  resolve: (answers: Record<string, string | string[]> | null) => void;
}

interface EvictedClaudeSessionState {
  sessionId: string;
  cwd: string;
  invocations: number;
  sessionCumulative: number;
  totalInputForCache: number;
  totalCacheRead: number;
  lastMeasuredContext: number;
  reportedContextWindows: Map<string, number>;
  toolDeltaMap: Map<string, { count: number; deltaTokens: number }>;
  recentTurns: TurnHistoryItem[];
}

interface ClaudeWorkerSession {
  process?: ChildProcess;
  readonly gen: number;
  readonly tabSessionId: string;
  readonly cwd: string;
  readonly baseConfigKey: string;
  readonly configKey: string;
  sessionId: string;
  hasCommittedTurn: boolean;
  chatMode: ChatMode;
  openedPermissionMode: string;
  currentPermissionMode: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  queryRuntime: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  inputQueue: AsyncMessageQueue<any>;
  abortController: AbortController;
  inTurn: boolean;
  activeTurnUuid: string | null;
  isCompacting: boolean;
  compactSettings: ClaudeCompactSettings;
  recovery: ContextRecovery;
  limitResume: LimitAutoResumeEngine;
  latestMetrics?: SessionMetrics;
  compactAttempt?: {
    uuid: string;
    status?: 'success' | 'failed';
    boundary?: Pick<CompactResult, 'preTokens' | 'postTokens'>;
    settle: (result: CompactResult) => void;
  };
  cancelled: boolean;
  manualCompact: boolean;
  requestedReset: boolean;
  automatic: boolean;
  profile: string;
  overflowReported: boolean;
  recoveryError?: string;
  compactedTokens?: number;
  compactNotified?: boolean;
  conflictingLimit?: boolean;
  delegated?: boolean;
  rejectedUntil: number | null;
  unstartedMessageUuids: Set<string>;
  awaitingQueuedSteerResult: boolean;
  needsSteerSeparator: boolean;
  currentTurnId: string;
  emittedAnyAssistantText: boolean;
  streamedTextCounts: Map<string, number>;
  streamedThinkingCounts: Map<string, number>;
  assistantTextCounts: Map<string, number>;
  assistantThinkingCounts: Map<string, number>;
  emittedTextByMsg: Map<string, Set<string>>;
  emittedThinkingByMsg: Map<string, Set<string>>;
  emittedToolIds: Set<string>;
  blockIndexToItemId: Map<
    number,
    { kind: 'text' | 'thinking'; itemId: string; msgId: string; counted: boolean; buf: string }
  >;
  currentMessageId: string;
  noticeTexts: Set<string>;
  streamUsage: {
    inputTokens: number;
    cacheCreationTokens: number;
    cacheReadTokens: number;
    outputTokens: number;
    requestedAt: number;
  } | null;
  reportedContextWindows: Map<string, number>;
  model: string;
  effort: string;
  invocations: number;
  sessionCumulative: number;
  totalInputForCache: number;
  totalCacheRead: number;
  lastMeasuredContext: number;
  pendingToolNames: string[];
  toolDeltaMap: Map<string, { count: number; deltaTokens: number }>;
  recentTurns: TurnHistoryItem[];
  turnStartedAt: number;
  backgroundTasks: Set<string>;
  activeBashTails: Map<string, { timer: ReturnType<typeof setInterval>; offset: number; toolId: string }>;
  idleTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
}

/**
 * Clean Pure-TS L2 harness bridge for Claude Code via `@anthropic-ai/claude-agent-sdk`.
 * Ported directly from t3code `ClaudeAdapterV2` + `ClaudeTurnTokenUsage` + `ClaudeTaskOutputTail`
 * with ZERO Effect-TS and ZERO T3 telemetry/cloud calls.
 */
export class ClaudePluginBridge {
  private readonly getConfig: () => Readonly<ClaudePluginConfig>;
  private readonly quota: ClaudeQuotaService;
  private readonly emit: (ev: AgentEvent) => void;
  private readonly onModelsUpdated?: (models: AgentModelOption[]) => void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private readonly sdkLoader: () => Promise<any>;
  private readonly idleTtlMs: number;
  private readonly workers = new Map<string, ClaudeWorkerSession>();
  private readonly evictedSessions = new Map<string, EvictedClaudeSessionState>();
  private readonly resumeTargets = new Map<string, { sessionId: string; cwd: string; profile: string }>();
  private readonly dispatching = new Map<string, symbol>();
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  private readonly pendingQuestions = new Map<string, PendingQuestion>();
  private readonly textCoalescer: TextDeltaCoalescer;
  private readonly thinkingCoalescer: TextDeltaCoalescer;
  private nextGen = 1;
  private readonly recoveryDelayMs?: number;
  private cachedModels: { items: AgentModelOption[]; fetchedAt: number; source: 'live' | 'disk' } | null = null;
  private inflightModelsProbe: Promise<AgentModelOption[]> | null = null;
  private activeLoginProc: ChildProcess | null = null;
  private activeLoginPromise: Promise<{ ok: boolean; error?: string }> | null = null;

  constructor(opts: {
    getConfig: () => Readonly<ClaudePluginConfig>;
    quota: ClaudeQuotaService;
    emit: (ev: AgentEvent) => void;
    onModelsUpdated?: (models: AgentModelOption[]) => void;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    sdkLoader?: () => Promise<any>;
    /** Idle worker reclamation timeout in ms (default 0; disabled unless explicitly configured). */
    idleTtlMs?: number;
    recoveryDelayMs?: number;
  }) {
    this.getConfig = opts.getConfig;
    this.quota = opts.quota;
    this.emit = opts.emit;
    this.onModelsUpdated = opts.onModelsUpdated;
    this.sdkLoader = opts.sdkLoader ?? loadClaudeAgentSdk;
    this.recoveryDelayMs = opts.recoveryDelayMs;
    this.idleTtlMs =
      typeof opts.idleTtlMs === 'number' && Number.isFinite(opts.idleTtlMs) && opts.idleTtlMs >= 0
        ? opts.idleTtlMs
        : DEFAULT_CLAUDE_IDLE_TTL_MS;

    const persistedModels = loadCachedAdapterModels(ADAPTER_ID);
    if (persistedModels && persistedModels.length > 0) {
      this.cachedModels = { items: persistedModels, fetchedAt: 0, source: 'disk' };
    }

    this.textCoalescer = new TextDeltaCoalescer({
      flushIntervalMs: 50,
      onFlush: ({ turnId, delta }) => {
        const tabSessionId = turnId.split('::')[0];
        if (tabSessionId && delta) {
          this.emit({ type: 'text_delta', adapterId: ADAPTER_ID, tabSessionId, delta });
        }
      },
    });
    this.thinkingCoalescer = new TextDeltaCoalescer({
      flushIntervalMs: 50,
      onFlush: ({ turnId, delta }) => {
        const tabSessionId = turnId.split('::')[0];
        if (tabSessionId && delta) {
          this.emit({ type: 'thinking_delta', adapterId: ADAPTER_ID, tabSessionId, delta });
        }
      },
    });
  }

  detectVersion(): string {
    // Resolve the same current executable as openWorker, including a changed
    // custom path or an in-place SDK upgrade.
    return detectClaudeCliVersion(this.getConfig().cliPath);
  }

  applyConfig(next: Readonly<ClaudePluginConfig>): void {
    for (const worker of this.workers.values()) {
      if (next.limitAutoResumeEnabled === false) {
        worker.rejectedUntil = null;
        worker.limitResume.cancel();
      }
      if (next.contextRecoveryEnabled === false || next.autoCompactEnabled === false) {
        if (worker.compactAttempt) {
          void this.cancelTurn(worker.tabSessionId);
          continue;
        }
        worker.recovery.cancel();
      }
      void worker.compactSettings.apply(worker.queryRuntime, next);
      if (!worker.inTurn) this.scheduleWorkerIdleReap(worker);
    }
  }

  cancelAutoResume(tabSessionId: string, at?: number): boolean {
    const worker = this.workers.get(tabSessionId);
    if (!worker || typeof at !== 'number' || worker.limitResume.scheduledAt !== at) return false;
    worker.rejectedUntil = null;
    worker.conflictingLimit = true; // Ignore a duplicate event from the just-cancelled turn.
    worker.limitResume.cancel();
    return true;
  }

  private publishMetrics(w: ClaudeWorkerSession): void {
    if (w.closed || this.workers.get(w.tabSessionId) !== w) return;
    // A first-turn rejection can precede any usage frame. Never lose its
    // scheduled-at or cancellation event just because usage is unavailable.
    const ctx = inferContextWindow(w.model, w.reportedContextWindows);
    const q = this.quota.getCachedSnapshot();
    const metrics: SessionMetrics = {
      conversationId: w.sessionId, model: w.model || 'claude', invocations: w.invocations,
      currentContext: w.lastMeasuredContext, contextWindow: ctx,
      usedPct: ctx > 0 ? 100 * w.lastMeasuredContext / ctx : 0,
      lastCacheRead: 0, lastInputTokens: 0, lastCacheHitPct: 0, lastCallAt: null,
      lastTurnTokens: 0, lastTurnCalls: 0, lastTurnOutput: 0, tokPerSec: null,
      sessionCumulative: w.sessionCumulative, overallCacheHitPct: 0, toolDeltas: [], recentTurns: w.recentTurns,
      ...w.latestMetrics,
      quotaBuckets: q.buckets, quotaUpdatedAt: q.updatedAt,
      ...w.compactSettings.metrics,
      compactRecoveryState: !w.inTurn && w.isCompacting ? 'idle_compacting' : w.recovery.state,
      limitAutoResumeAt: w.limitResume.scheduledAt,
    };
    this.emit({ type: 'metrics', adapterId: ADAPTER_ID, tabSessionId: w.tabSessionId, metrics });
  }

  private canAutomate(w: ClaudeWorkerSession): boolean {
    return this.workers.get(w.tabSessionId) === w && !w.closed && !w.cancelled &&
      w.profile === (this.getConfig().configDir || '') && !this.dispatching.has(w.tabSessionId) &&
      !w.inTurn && !w.isCompacting && !w.unstartedMessageUuids.size && !this.hasPendingInteraction(w.tabSessionId);
  }

  private pauseRecoveryTurn(w: ClaudeWorkerSession): void {
    // No done while recovering: the orchestrator would settle the job twice.
    w.inTurn = false;
    w.activeTurnUuid = null;
    w.manualCompact = false;
    w.isCompacting = false;
    w.unstartedMessageUuids.clear();
    this.scheduleWorkerIdleReap(w);
  }

  private recoverContext(w: ClaudeWorkerSession, signal: AbortSignal): Promise<CompactResult> {
    if (signal.aborted || !this.canAutomate(w)) return Promise.resolve({ success: false });
    return new Promise((resolve) => {
      const uuid = crypto.randomUUID();
      const cancel = () => settle({ success: false });
      // Never retry on top of a hanging CLI command. Retire this stream and
      // let a later human prompt reopen the persisted session safely.
      const timeout = setTimeout(() => {
        if (w.compactAttempt?.uuid !== uuid || this.workers.get(w.tabSessionId) !== w) return;
        w.recovery.cancel();
        this.finishTurn(w, 1, 'Claude 압축 응답 시간 초과', { errorClass: 'context_overflow' });
        this.closeWorker(w.tabSessionId, { preserveSession: true });
      }, 180_000);
      timeout.unref?.();
      const settle = (result: CompactResult) => {
        clearTimeout(timeout);
        signal.removeEventListener('abort', cancel);
        resolve(result);
      };
      signal.addEventListener('abort', cancel, { once: true });
      w.compactAttempt = { uuid, settle };
      this.enqueueTurn(w, '/compact', uuid);
    });
  }

  private noteRateLimit(w: ClaudeWorkerSession, info: Record<string, unknown>): void {
    if (!w.inTurn || w.delegated || w.cancelled) return;
    if (w.compactAttempt || this.getConfig().limitAutoResumeEnabled === false) {
      // A denied /compact is not a no-op compaction. Do not use the second
      // recovery attempt to retry a rejected request or send a continuation.
      if (info.status === 'rejected') w.conflictingLimit = true;
      return;
    }
    // The official SDK publishes epoch seconds; don't infer a reset from prose.
    if (info.status === 'rejected' && info.rateLimitType === 'five_hour' &&
        typeof info.resetsAt === 'number' && Number.isFinite(info.resetsAt) &&
        !info.isUsingOverage && !info.overageInUse && !info.limitScope && !info.errorCode && !w.conflictingLimit) {
      w.rejectedUntil = info.resetsAt * 1000;
      w.limitResume.schedule({ status: 'rejected', rateLimitType: 'five_hour', resetMs: w.rejectedUntil });
    } else if (info.status === 'rejected' || info.rateLimitType === 'five_hour') {
      if (info.status === 'rejected') w.conflictingLimit = true;
      w.rejectedUntil = null;
      w.limitResume.cancel();
    }
  }

  private emitAuthRequired(tabSessionId: string): void {
    this.emit({
      type: 'auth_required',
      adapterId: ADAPTER_ID,
      tabSessionId,
      title: 'Claude Code CLI 로그인 필요',
      mode: 'acp',
      message:
        '로컬 Claude Code CLI 로그인이 필요합니다. 아래 버튼을 누르면 브라우저에서 공식 `claude auth login`을 완료할 수 있습니다.',
      methods: CLAUDE_AUTH_METHODS,
    });
  }

  async startCliLogin(methodId = 'claudeai'): Promise<{ ok: boolean; error?: string }> {
    if (this.activeLoginPromise) return this.activeLoginPromise;

    const cfg = this.getConfig();
    const bin = resolveClaudeBinary(cfg.cliPath);
    const args = ['auth', 'login', ...(methodId === 'console' ? ['--console'] : ['--claudeai'])];

    this.activeLoginPromise = new Promise<{ ok: boolean; error?: string }>((resolve) => {
      let settled = false;
      let errBuf = '';
      const finish = (res: { ok: boolean; error?: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.activeLoginProc = null;
        this.activeLoginPromise = null;
        resolve(res);
      };

      let proc: ChildProcess;
      try {
        proc = spawn(bin, args, {
          cwd: os.homedir(),
          env: buildClaudeSpawnEnv({ configDir: cfg.configDir }),
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        finish({
          ok: false,
          error:
            err instanceof Error && /ENOENT/i.test(err.message)
              ? 'Claude Code CLI(`claude`)가 설치되어 있지 않습니다. `npm install -g @anthropic-ai/claude-code`로 설치해 주세요.'
              : err instanceof Error
                ? err.message
                : 'claude auth login 실행에 실패했습니다.',
        });
        return;
      }

      this.activeLoginProc = proc;
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGTERM');
        } catch {
          // ignore
        }
        finish({ ok: false, error: '로그인 대기 시간이 초과되었습니다 (3분). 다시 시도해 주세요.' });
      }, 180_000);

      proc.stderr?.on('data', (chunk: Buffer) => {
        errBuf = (errBuf + chunk.toString('utf8')).slice(-2048);
      });
      proc.on('error', (err) => {
        const msg = /ENOENT/i.test(err.message)
          ? 'Claude Code CLI(`claude`)가 설치되어 있지 않습니다. `npm install -g @anthropic-ai/claude-code`로 설치해 주세요.'
          : err.message;
        finish({ ok: false, error: msg });
      });
      proc.on('close', (code) => {
        if (code === 0) {
          this.cachedModels = null;
          for (const sid of [...this.workers.keys()]) this.closeWorker(sid, { preserveSession: true });
          void this.quota.fetchLiveQuota(true);
          this.emit({ type: 'auth_cleared', adapterId: ADAPTER_ID, tabSessionId: '' });
          finish({ ok: true });
        } else {
          const cleanErr = stripAnsi(errBuf).trim().split('\n').slice(-2).join(' ');
          finish({ ok: false, error: cleanErr || `Claude CLI 로그인이 완료되지 않았습니다 (code ${code ?? 1}).` });
        }
      });
    });

    return this.activeLoginPromise;
  }

  cancelCliLogin(): boolean {
    if (!this.activeLoginProc) return false;
    try {
      this.activeLoginProc.kill('SIGTERM');
    } catch {
      // ignore
    }
    return true;
  }

  applyDiscoveredModels(models: AgentModelOption[]): void {
    if (!Array.isArray(models) || models.length === 0) return;
    this.cachedModels = { items: models, fetchedAt: Date.now(), source: 'live' };
    saveCachedAdapterModels(ADAPTER_ID, models);
    try {
      this.onModelsUpdated?.(models);
    } catch {
      // isolate listener error
    }
  }

  async listModels(force = false): Promise<AgentModelOption[]> {
    if (
      !force &&
      this.cachedModels?.source === 'live' &&
      Date.now() - this.cachedModels.fetchedAt < 300_000
    ) {
      return this.cachedModels.items;
    }

    if (!force) {
      // 1. Reuse already-running quota SDK probe if in flight (zero extra CLI spawn)
      const inflightQuotaModels = this.quota.getInflightModelsPromise();
      if (inflightQuotaModels) {
        try {
          const discovered = await inflightQuotaModels;
          if (discovered.length > 0) {
            this.applyDiscoveredModels(discovered);
            return discovered;
          }
        } catch {
          // fall through
        }
      }

      // 2. Reuse any active live worker session via `supportedModels()` (instant, zero spawn)
      for (const w of this.workers.values()) {
        if (w.closed || typeof w.queryRuntime?.supportedModels !== 'function') continue;
        try {
          const raw = await Promise.race([
            w.queryRuntime.supportedModels(),
            new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 4000)),
          ]);
          const normalized = normalizeClaudeSdkModels(raw);
          if (normalized.length > 0) {
            this.applyDiscoveredModels(normalized);
            return normalized;
          }
        } catch {
          // try next worker or probe
        }
      }
    }

    // 3. Dedicated zero-API-call SDK init probe (deduplicated)
    if (!this.inflightModelsProbe) {
      this.inflightModelsProbe = this.runSdkModelsProbe().finally(() => {
        this.inflightModelsProbe = null;
      });
    }

    const probed = await this.inflightModelsProbe;
    if (probed.length > 0) {
      this.applyDiscoveredModels(probed);
      return probed;
    }

    return this.cachedModels?.items || FALLBACK_CLAUDE_MODELS;
  }

  private async runSdkModelsProbe(): Promise<AgentModelOption[]> {
    suppressClaudeShadowedWarning();
    const cfg = this.getConfig();
    const abortController = new AbortController();
    const timeout = setTimeout(() => abortController.abort(), 18_000);

    async function* idlePrompt() {
      await new Promise<void>((resolve) => {
        if (abortController.signal.aborted) {
          resolve();
          return;
        }
        abortController.signal.addEventListener('abort', () => resolve(), { once: true });
      });
    }

    const strictMcp = !hasManagedMcpJson();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let q: any = null;
    try {
      const sdk = await this.sdkLoader();
      q = sdk.query({
        prompt: idlePrompt(),
        options: {
          cwd: os.homedir(),
          pathToClaudeCodeExecutable: resolveClaudeBinary(cfg.cliPath),
          env: buildClaudeSpawnEnv({ configDir: cfg.configDir, isProbe: true }),
          persistSession: false,
          settingSources: ['user', 'project', 'local'],
          settings: { disableAllHooks: true },
          allowedTools: [],
          mcpServers: {},
          ...(strictMcp ? { strictMcpConfig: true } : {}),
          abortController,
        },
      });

      const init = (await q.initializationResult()) as { models?: unknown } | undefined;
      let rawModels = init?.models;
      if (!Array.isArray(rawModels) || rawModels.length === 0) {
        rawModels = await q.supportedModels?.().catch(() => []);
      }
      return normalizeClaudeSdkModels(rawModels);
    } catch {
      return [];
    } finally {
      clearTimeout(timeout);
      abortController.abort();
      try {
        q?.close?.();
      } catch {
        // ignore close errors
      }
    }
  }

  respondPermission(_tabSessionId: string, requestId: string, optionId: string | null): boolean {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) return false;
    this.pendingPermissions.delete(requestId);
    pending.resolve(optionId);
    return true;
  }

  respondQuestion(_tabSessionId: string, requestId: string, answers: Record<string, string | string[]> | null): boolean {
    const pending = this.pendingQuestions.get(requestId);
    if (!pending) return false;
    this.pendingQuestions.delete(requestId);
    pending.resolve(answers);
    return true;
  }

  getProcessPid(tabSessionId: string): number | null {
    const child = this.workers.get(tabSessionId)?.process;
    return child && !child.killed && child.exitCode === null && child.signalCode === null ? child.pid ?? null : null;
  }

  getActiveTurnId(tabSessionId: string): string | null {
    const w = this.workers.get(tabSessionId);
    if (!w || w.closed || !w.inTurn) return null;
    return w.activeTurnUuid;
  }

  getActiveWorkerCount(): number {
    return this.workers.size;
  }

  private hasPendingInteraction(tabSessionId: string): boolean {
    for (const p of this.pendingPermissions.values()) {
      if (p.tabSessionId === tabSessionId) return true;
    }
    for (const q of this.pendingQuestions.values()) {
      if (q.tabSessionId === tabSessionId) return true;
    }
    return false;
  }

  private clearPendingInteractionsForTab(tabSessionId: string): void {
    for (const [reqId, pending] of [...this.pendingPermissions.entries()]) {
      if (pending.tabSessionId !== tabSessionId) continue;
      this.pendingPermissions.delete(reqId);
      pending.resolve(null);
      this.emit({ type: 'permission_cleared', adapterId: ADAPTER_ID, tabSessionId, requestId: reqId });
    }
    for (const [reqId, pending] of [...this.pendingQuestions.entries()]) {
      if (pending.tabSessionId !== tabSessionId) continue;
      this.pendingQuestions.delete(reqId);
      pending.resolve(null);
      this.emit({ type: 'question_cleared', adapterId: ADAPTER_ID, tabSessionId, requestId: reqId });
    }
  }

  private clearWorkerIdleTimer(worker: ClaudeWorkerSession): void {
    if (worker.idleTimer) {
      clearTimeout(worker.idleTimer);
      worker.idleTimer = null;
    }
  }

  private saveEvictedSession(worker: ClaudeWorkerSession): void {
    if (!worker.sessionId || !worker.hasCommittedTurn) return;
    this.evictedSessions.delete(worker.tabSessionId);
    this.evictedSessions.set(worker.tabSessionId, {
      sessionId: worker.sessionId,
      cwd: worker.cwd,
      invocations: worker.invocations,
      sessionCumulative: worker.sessionCumulative,
      totalInputForCache: worker.totalInputForCache,
      totalCacheRead: worker.totalCacheRead,
      lastMeasuredContext: worker.lastMeasuredContext,
      reportedContextWindows: new Map(worker.reportedContextWindows),
      toolDeltaMap: new Map(
        Array.from(worker.toolDeltaMap.entries()).map(([k, v]) => [k, { count: v.count, deltaTokens: v.deltaTokens }])
      ),
      recentTurns: [...worker.recentTurns],
    });
    while (this.evictedSessions.size > MAX_EVICTED_SESSION_CACHE) {
      const oldestKey = this.evictedSessions.keys().next().value;
      if (!oldestKey) break;
      this.evictedSessions.delete(oldestKey);
    }
  }

  private hasPendingBackgroundWork(w: ClaudeWorkerSession) {
    return w.closed || w.inTurn || w.backgroundTasks.size > 0 || w.unstartedMessageUuids.size > 0 ||
      this.dispatching.has(w.tabSessionId) || this.hasPendingInteraction(w.tabSessionId) || w.isCompacting ||
      !!w.compactAttempt || w.limitResume.scheduledAt !== null ||
      w.recovery.state === 'waiting' || w.recovery.state === 'compacting';
  }

  private readonly stopNetworkWatch = networkWatch.subscribe(() => {
    for (const w of this.workers.values()) {
      if (!this.hasPendingBackgroundWork(w)) this.closeWorker(w.tabSessionId, { preserveSession: true });
    }
  });

  private scheduleWorkerIdleReap(worker: ClaudeWorkerSession): void {
    this.clearWorkerIdleTimer(worker);
    if (this.idleTtlMs <= 0 || worker.closed || worker.inTurn) return;
    worker.idleTimer = setTimeout(() => {
      worker.idleTimer = null;
      if (worker.closed || worker.inTurn || this.workers.get(worker.tabSessionId) !== worker) {
        return;
      }
      if (this.hasPendingBackgroundWork(worker)) {
        this.scheduleWorkerIdleReap(worker);
        return;
      }
      this.closeWorker(worker.tabSessionId, { preserveSession: true });
    }, this.idleTtlMs);
    worker.idleTimer.unref?.();
  }

  private async withdrawUnstartedMessages(worker: ClaudeWorkerSession): Promise<void> {
    const uuids = [...worker.unstartedMessageUuids];
    worker.unstartedMessageUuids.clear();
    if (uuids.length === 0) return;
    const cancelFn = worker.queryRuntime?.cancelAsyncMessage;
    if (typeof cancelFn !== 'function') return;
    for (const uuid of uuids) {
      let timer: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          cancelFn.call(worker.queryRuntime, uuid),
          new Promise((r) => {
            timer = setTimeout(r, 2000);
          }),
        ]);
      } catch {
        // ignore individual withdrawal errors
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
  }

  async cancelTurn(tabSessionId: string): Promise<void> {
    const w = this.workers.get(tabSessionId);
    const starting = this.dispatching.delete(tabSessionId);
    if (!w || w.closed) return;
    if (starting && !w.inTurn && !w.isCompacting) {
      this.closeWorker(tabSessionId, { preserveSession: true });
      return;
    }
    const cancellingTurn = w.currentTurnId;
    w.cancelled = true;
    w.rejectedUntil = null;
    w.recovery.cancel();
    w.limitResume.cancel();
    if (!w.inTurn && !w.isCompacting) return;
    if (w.compactAttempt || w.isCompacting || w.manualCompact) {
      this.finishTurn(w, 1, '컨텍스트 압축이 취소되었습니다. 기존 세션을 유지합니다.');
      this.closeWorker(tabSessionId, { preserveSession: true });
      return;
    }
    this.clearWorkerBashTails(w);
    this.textCoalescer.flushTurn(w.currentTurnId);
    this.thinkingCoalescer.flushTurn(w.currentTurnId);
    const hadAwaitingSteer = w.awaitingQueuedSteerResult;
    await this.withdrawUnstartedMessages(w);
    if (w.closed || w.currentTurnId !== cancellingTurn || !w.inTurn) return;
    if (hadAwaitingSteer && w.inTurn && w.awaitingQueuedSteerResult && w.unstartedMessageUuids.size === 0) {
      w.awaitingQueuedSteerResult = false;
      this.finishTurn(w, 0);
      return;
    }
    let interruptTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      await Promise.race([
        w.queryRuntime?.interrupt?.(),
        new Promise((_, reject) => {
          interruptTimer = setTimeout(() => reject(new Error('Claude interrupt timeout')), 4000);
        }),
      ]);
    } catch {
      if (!w.closed && w.currentTurnId === cancellingTurn && w.inTurn) {
        this.finishTurn(w, 1, 'Claude 중단 요청이 실패해 기존 세션을 보존했습니다.');
        this.closeWorker(tabSessionId, { preserveSession: true });
      }
    } finally {
      if (interruptTimer) clearTimeout(interruptTimer);
      if (!w.closed && w.currentTurnId === cancellingTurn) await this.withdrawUnstartedMessages(w);
    }
  }

  async sendPrompt(req: AgentSendPromptRequest): Promise<AgentSendPromptResult> {
    networkWatch.check();
    const tab = req.tabSessionId;
    if (this.dispatching.has(tab)) {
      if (req.deliveryMode === 'steer' && this.workers.get(tab)?.inTurn) return { ok: false, steerRefused: 'not_steerable' };
      return { ok: false, error: 'Claude에서 이전 요청을 전송 중입니다. 잠시 후 다시 보내 주세요.' };
    }
    const ticket = Symbol();
    this.dispatching.set(tab, ticket);
    try {
      return await this.dispatchPrompt(req, ticket);
    } finally {
      if (this.dispatching.get(tab) === ticket) this.dispatching.delete(tab);
    }
  }

  private async dispatchPrompt(req: AgentSendPromptRequest, ticket: symbol): Promise<AgentSendPromptResult> {
    suppressClaudeShadowedWarning();
    const cfg = this.getConfig();
    const cwdExists = Boolean(req.cwd && fs.existsSync(req.cwd));
    const cwd = cwdExists ? req.cwd : os.homedir();
    const effectiveModel =
      req.model && req.model !== 'default'
        ? req.model
        : cfg.defaultModel && cfg.defaultModel !== 'default'
          ? cfg.defaultModel
          : '';
    const knownModels = this.cachedModels?.items || FALLBACK_CLAUDE_MODELS;
    const matchedModel = knownModels.find(
      (m) => m.value === effectiveModel || (effectiveModel && m.resolvedModel === effectiveModel)
    );
    const modelSupportsEffort = !matchedModel || Boolean(matchedModel.supportedEfforts?.length);
    const rawEffort =
      req.effort && req.effort !== 'default'
        ? req.effort
        : cfg.defaultEffort && cfg.defaultEffort !== 'default'
          ? cfg.defaultEffort
          : '';
    const effectiveEffort = modelSupportsEffort ? rawEffort : '';
    const effectiveMode: ChatMode = req.mode || cfg.localPermission || 'auto';
    const permMode = mapChatModeToClaudePermissionMode(effectiveMode);
    const remembered = this.resumeTargets.get(req.tabSessionId);
    const explicitId = req.externalSessionId?.trim() || req.agyConversationId?.trim();
    const profile = cfg.configDir || '';
    if (remembered && remembered.profile !== profile && (!explicitId || explicitId === remembered.sessionId)) {
      return { ok: false, error: 'Claude 프로필이 바뀌었습니다. 기존 계정에서 다시 열어 주세요.' };
    }
    const current = this.workers.get(req.tabSessionId);
    if (!cwdExists && req.cwd && explicitId && !current?.inTurn && !current?.isCompacting &&
        req.deliveryMode !== 'steer' && remembered?.sessionId !== explicitId) {
      this.resumeTargets.set(req.tabSessionId, { sessionId: explicitId, cwd: req.cwd, profile });
    }
    if ((!explicitId && remembered && remembered.cwd !== cwd) || (req.cwd && !cwdExists && (remembered || explicitId))) {
      return { ok: false, error: 'Claude 세션의 작업 폴더를 확인할 수 없습니다. 원래 폴더에서 다시 시도해 주세요.' };
    }
    if (req.cwd && !cwdExists) {
      this.emit({ type: 'notice', tabSessionId: req.tabSessionId, level: 'warn',
        text: `작업 폴더가 존재하지 않아 홈 폴더(${cwd})로 대체되었습니다: ${req.cwd}` });
    }
    const requestedSessionId = explicitId || remembered?.sessionId || null;
    if (requestedSessionId && !current?.inTurn && !current?.isCompacting && req.deliveryMode !== 'steer') {
      if (!remembered || remembered.sessionId !== requestedSessionId) {
        this.resumeTargets.set(req.tabSessionId, { sessionId: requestedSessionId, cwd, profile });
      }
      for (const [tab, target] of this.resumeTargets) {
        if (tab === req.tabSessionId) continue;
        if (this.workers.get(tab)?.sessionId === requestedSessionId ||
            (this.dispatching.has(tab) && target.sessionId === requestedSessionId)) {
          return { ok: false, error: '이미 다른 탭에서 사용 중인 Claude 세션입니다.' };
        }
      }
    }
    const mcpConfigKey =
      req.mcpServers && req.mcpServers.length > 0 ? hashConfigPart(JSON.stringify(req.mcpServers)) : '';
    const systemPromptHash = req.systemPromptAppend?.trim() ? hashConfigPart(req.systemPromptAppend) : '';

    // Base config key (for safe mid-turn steering) and full config key (including MCP/systemPrompt)
    const baseConfigKey = JSON.stringify({
      cwd,
      addDirs: req.addDirs || [],
      permMode,
      configDir: cfg.configDir || '',
      cliPath: cfg.cliPath || '',
    });
    const configKey = JSON.stringify({
      cwd,
      addDirs: req.addDirs || [],
      permMode,
      configDir: cfg.configDir || '',
      cliPath: cfg.cliPath || '',
      mcpConfigKey,
      systemPromptHash,
    });

    let worker = current;
    const replacingRecovery = Boolean(worker?.recoveryError);
    if (req.deliveryMode === 'steer' && req.expectedTurnId && req.expectedTurnId !== worker?.activeTurnUuid) {
      return { ok: false, steerRefused: 'turn_conflict' };
    }
    if (worker && !worker.closed) {
      if (worker.inTurn && (worker.cwd !== cwd || (requestedSessionId && worker.sessionId !== requestedSessionId))) {
        return { ok: false, steerRefused: 'turn_conflict' };
      }
      if (worker.isCompacting || worker.compactAttempt || worker.manualCompact || (worker.cancelled && worker.inTurn)) {
        return worker.inTurn || req.deliveryMode === 'steer'
          ? { ok: false, steerRefused: 'not_steerable' }
          : { ok: false, error: 'Claude가 유휴 압축 중입니다. 압축이 끝나면 다시 보내 주세요.' };
      }
      worker.rejectedUntil = null;
      worker.recoveryError = undefined;
      worker.limitResume.onUserInput();
      worker.recovery.onUserInput();
    }
    const sessionMatches =
      !requestedSessionId || !worker || worker.sessionId === requestedSessionId;
    // A live effortLevel: null does not restore the CLI user's default.
    const clearingEffort = Boolean(worker?.effort && worker.effort !== 'default') &&
      (!effectiveEffort || effectiveEffort === 'default');
    const canReuse =
      worker &&
      !clearingEffort &&
      !worker.closed &&
      worker.configKey === configKey &&
      sessionMatches;

    // Mid-turn steering (`priority: "next"`) without interrupting active tools/subagents
    if (worker && !worker.closed && worker.inTurn && sessionMatches) {
      if (req.deliveryMode === 'follow_up') {
        return { ok: false, steerRefused: 'not_steerable' };
      }
      if (
        req.deliveryMode === 'steer' ||
        (req.deliveryMode === 'auto' && (canReuse || worker.baseConfigKey === baseConfigKey))
      ) {
        if (req.prompt.trim().startsWith('/')) {
          return { ok: false, steerRefused: 'not_steerable' };
        }
        if (req.expectedTurnId && req.expectedTurnId !== worker.activeTurnUuid) {
          return { ok: false, steerRefused: 'turn_conflict' };
        }
        const steerUuid = crypto.randomUUID();
        const content = this.formatPrompt(req);
        worker.unstartedMessageUuids.add(steerUuid);
        try {
          worker.inputQueue.push({
            type: 'user',
            uuid: steerUuid,
            session_id: worker.sessionId,
            parent_tool_use_id: null,
            priority: 'next',
            message: {
              role: 'user',
              content,
            },
          });
        } catch (err) {
          worker.unstartedMessageUuids.delete(steerUuid);
          throw err;
        }
        return {
          ok: true,
          steered: true,
          turnId: worker.activeTurnUuid || undefined,
        };
      }
    }

    if (worker?.inTurn) return { ok: false, steerRefused: 'not_steerable' };
    // Explicit steer requested when no active turn is running: refuse without starting a fresh turn
    if (req.deliveryMode === 'steer' && !replacingRecovery) {
      return {
        ok: false,
        steerRefused: req.expectedTurnId ? 'turn_conflict' : 'not_steerable',
      };
    }

    let prevWorkerSessionId: string | null = null;
    if (canReuse && worker) {
      this.clearWorkerIdleTimer(worker);
      // Live model/effort/plan-mode recovery without respawning process!
      try {
        if (worker.currentPermissionMode === 'plan' && worker.openedPermissionMode !== 'plan') {
          await worker.queryRuntime?.setPermissionMode?.(worker.openedPermissionMode).catch(async () => {
            await worker!.queryRuntime?.setPermissionMode?.('default').catch(() => {});
          });
          worker.currentPermissionMode = worker.openedPermissionMode;
        }
        if (effectiveModel !== worker.model) {
          await worker.queryRuntime
            ?.setModel?.(!effectiveModel || effectiveModel === 'default' ? undefined : effectiveModel)
            .catch(() => {});
          worker.model = effectiveModel;
        }
        if (effectiveEffort !== worker.effort) {
          await worker.queryRuntime
            ?.applyFlagSettings?.({
              effortLevel: !effectiveEffort || effectiveEffort === 'default' ? null : effectiveEffort,
            })
            .catch(() => {});
          worker.effort = effectiveEffort;
        }
      } catch {
        if (worker.closed || this.workers.get(req.tabSessionId) !== worker) {
          return { ok: false, error: 'Claude 세션이 전환되었습니다.' };
        }
        // On live mutation failure, reopen the same conversation only.
        const canCarry = !worker.closed && worker.cwd === cwd && Boolean(worker.sessionId);
        if (canCarry) {
          prevWorkerSessionId = worker.sessionId;
        }
        this.closeWorker(req.tabSessionId, { preserveSession: canCarry });
        worker = undefined;
      }
    } else if (worker) {
      const canCarry = !worker.closed && worker.cwd === cwd && Boolean(worker.sessionId);
      if (canCarry) {
        prevWorkerSessionId = worker.sessionId;
      }
      this.closeWorker(req.tabSessionId, { preserveSession: canCarry });
      worker = undefined;
    }

    if (!worker) {
      const evicted = this.evictedSessions.get(req.tabSessionId) ?? null;
      const resumeSessionId =
        requestedSessionId ||
        prevWorkerSessionId ||
        (evicted && evicted.cwd === cwd ? evicted.sessionId : null);
      const carryoverMetrics =
        evicted && resumeSessionId && evicted.sessionId === resumeSessionId ? evicted : null;
      if (resumeSessionId) this.resumeTargets.set(req.tabSessionId, { sessionId: resumeSessionId, cwd, profile });
      const opened = await this.openWorker({
        ticket,
        tabSessionId: req.tabSessionId,
        cwd,
        addDirs: req.addDirs || [],
        model: effectiveModel,
        effort: effectiveEffort,
        chatMode: effectiveMode,
        permMode,
        resumeSessionId,
        baseConfigKey,
        configKey,
        mcpServers: req.mcpServers,
        systemPromptAppend: req.systemPromptAppend,
        carryoverMetrics,
      });
      if (!opened.ok) {
        if (resumeSessionId && CLAUDE_MISSING_SESSION.test(opened.error)) {
          this.emit({ type: 'notice', adapterId: ADAPTER_ID, tabSessionId: req.tabSessionId, level: 'warn', text: CLAUDE_KEEP_SESSION });
          return { ok: false, error: CLAUDE_KEEP_SESSION };
        }
        if (CLAUDE_AUTH_RE.test(opened.error)) {
          this.emitAuthRequired(req.tabSessionId);
          return { ok: false, authRequired: true, error: 'Claude Code CLI 로그인이 필요합니다.' };
        }
        const friendly = /ENOENT|spawn .*claude/i.test(opened.error)
          ? 'Claude Code CLI(`claude`)가 설치되어 있지 않습니다. 터미널에서 `npm install -g @anthropic-ai/claude-code` 후 `claude auth login`을 실행해 주세요.'
          : opened.error;
        return { ok: false, error: friendly };
      }
      worker = opened.worker;
    }

    if (worker.closed || this.workers.get(req.tabSessionId) !== worker || this.dispatching.get(req.tabSessionId) !== ticket) {
      return { ok: false, error: 'Claude 세션이 종료되었거나 요청이 취소되었습니다.' };
    }
    if (worker.profile !== (this.getConfig().configDir || '')) {
      this.closeWorker(req.tabSessionId, { preserveSession: true });
      return { ok: false, error: 'Claude 프로필이 변경되어 전송을 중단했습니다.' };
    }
    if (worker.isCompacting || worker.inTurn) {
      return { ok: false, error: 'Claude가 이전 작업을 처리 중입니다. 잠시 후 다시 보내 주세요.' };
    }
    this.evictedSessions.delete(req.tabSessionId);
    this.resumeTargets.set(req.tabSessionId, { sessionId: worker.sessionId, cwd, profile });
    worker.delegated = Boolean(req.delegatedFrom);
    this.emit(turnContextEvent(req.tabSessionId, 'agent-claude', req.systemPromptAppend, req.mcpServers, req.turnDirective));
    return this.enqueueTurn(worker, this.formatPrompt(req), crypto.randomUUID(), false);
  }

  // Internal turns use the same persistent SDK session, model and permissions,
  // but never pass through the human-input reset of either retry budget.
  private enqueueTurn(
    worker: ClaudeWorkerSession, prompt: string | Array<Record<string, unknown>>, turnUuid = crypto.randomUUID(), automatic = true
  ): AgentSendPromptResult {
    // Prepare turn state (always fresh UUID per turn to avoid CLI dedup-skipping)
    this.clearWorkerIdleTimer(worker);
    worker.cancelled = false;
    const contentBlocks = typeof prompt === 'string' ? [{ type: 'text', text: prompt }] : prompt;
    const finalText = String(contentBlocks.at(-1)?.text ?? '');
    worker.manualCompact = /^\/compact(?:\s|$)/.test(finalText.trim());
    worker.requestedReset = !automatic && /^\/(?:clear|reset|new)(?:\s|$)/.test(finalText.trim());
    worker.automatic = automatic;
    worker.overflowReported = false;
    worker.rejectedUntil = null;
    worker.compactedTokens = undefined;
    worker.compactNotified = false;
    worker.conflictingLimit = false;
    worker.streamUsage = null;
    worker.inTurn = true;
    worker.activeTurnUuid = turnUuid;
    worker.isCompacting = false;
    worker.awaitingQueuedSteerResult = false;
    worker.needsSteerSeparator = false;
    worker.unstartedMessageUuids.add(turnUuid);
    worker.turnStartedAt = Date.now();
    worker.pendingToolNames = [];
    worker.currentTurnId = `${worker.tabSessionId}::${turnUuid}`;
    worker.emittedAnyAssistantText = false;
    worker.streamedTextCounts.clear();
    worker.streamedThinkingCounts.clear();
    worker.assistantTextCounts.clear();
    worker.assistantThinkingCounts.clear();
    worker.emittedTextByMsg.clear();
    worker.emittedThinkingByMsg.clear();
    worker.emittedToolIds.clear();
    worker.blockIndexToItemId.clear();
    worker.noticeTexts.clear();

    this.emit({
      type: 'turn_state',
      adapterId: ADAPTER_ID,
      tabSessionId: worker.tabSessionId,
      phase: 'started',
      turnId: turnUuid,
    });

    // Construct SDKUserMessage content blocks (skill slash commands at start of final text block)
    worker.inputQueue.push({
      type: 'user',
      uuid: turnUuid,
      ...(automatic ? { origin: { kind: 'auto-continuation' } } : {}),
      session_id: worker.sessionId,
      parent_tool_use_id: null,
      message: {
        role: 'user',
        content: contentBlocks,
      },
    });

    return { ok: true, turnId: turnUuid };
  }

  private formatPrompt(req: AgentSendPromptRequest): Array<Record<string, unknown>> {
    const blocks: Array<Record<string, unknown>> = [];
    const refs: string[] = [];
    for (const file of req.images ?? []) {
      const ext = path.extname(file).slice(1).toLowerCase();
      if (path.isAbsolute(file) && ['png', 'jpg', 'jpeg', 'webp', 'gif'].includes(ext)) {
        try {
          const stat = fs.statSync(file);
          if (stat.isFile() && stat.size > 0 && stat.size <= 15 * 1024 * 1024) {
            blocks.push({ type: 'image', source: {
              type: 'base64', media_type: 'image/' + (ext === 'jpg' ? 'jpeg' : ext),
              data: fs.readFileSync(file, 'base64'),
            } });
            continue;
          }
        } catch {
          // Preserve the path when the file is unavailable.
        }
      }
      refs.push('[첨부 파일: ' + file + ']');
    }
    blocks.push({ type: 'text', text: refs.length ? refs.join('\n') + '\n\n' + req.prompt : req.prompt });
    return blocks;
  }

  private async openWorker(opts: {
    ticket: symbol;
    tabSessionId: string;
    cwd: string;
    addDirs: string[];
    model: string;
    effort: string;
    chatMode: ChatMode;
    permMode: string;
    resumeSessionId: string | null;
    baseConfigKey: string;
    configKey: string;
    mcpServers?: readonly McpServerInjection[];
    systemPromptAppend?: string;
    carryoverMetrics?: EvictedClaudeSessionState | null;
  }): Promise<{ ok: true; worker: ClaudeWorkerSession } | { ok: false; error: string }> {
    const cfg = this.getConfig();
    const gen = this.nextGen++;
    const sessionId = opts.resumeSessionId || crypto.randomUUID();
    const isResume = Boolean(opts.resumeSessionId);
    const inputQueue = new AsyncMessageQueue<Record<string, unknown>>();
    const abortController = new AbortController();
    const carry = opts.carryoverMetrics ?? null;

    const worker: ClaudeWorkerSession = {
      gen,
      tabSessionId: opts.tabSessionId,
      cwd: opts.cwd,
      baseConfigKey: opts.baseConfigKey,
      configKey: opts.configKey,
      sessionId,
      hasCommittedTurn: isResume,
      chatMode: opts.chatMode,
      openedPermissionMode: opts.permMode,
      currentPermissionMode: opts.permMode,
      queryRuntime: null,
      inputQueue,
      abortController,
      inTurn: false,
      activeTurnUuid: null,
      isCompacting: false,
      cancelled: false,
      manualCompact: false,
      requestedReset: false,
      automatic: false,
      profile: cfg.configDir || '',
      overflowReported: false,
      rejectedUntil: null,
      compactSettings: new ClaudeCompactSettings(cfg, () => this.publishMetrics(worker)),
      recovery: new ContextRecovery({
        delayMs: this.recoveryDelayMs,
        canRun: () => this.canAutomate(worker) && worker.limitResume.scheduledAt === null &&
          this.getConfig().contextRecoveryEnabled !== false && this.getConfig().autoCompactEnabled !== false &&
          worker.compactSettings.metrics.isAutoCompactEnabled !== false,
        compact: (signal) => this.recoverContext(worker, signal),
        resume: (message, signal) => {
          if (!signal.aborted && this.canAutomate(worker)) {
            worker.recoveryError = undefined;
            this.enqueueTurn(worker, message);
          }
        },
        onState: (state) => {
          if (state === 'compacted') this.emitCompacted(worker);
          this.publishMetrics(worker);
          if ((state === 'spent' || state === 'stopped') && worker.recoveryError && !worker.closed && !worker.inTurn) {
            this.finishTurn(worker, 1, worker.recoveryError, { errorClass: 'context_overflow' });
          }
        },
      }),
      limitResume: new LimitAutoResumeEngine({
        canRun: () => this.canAutomate(worker) && worker.rejectedUntil !== null &&
          this.getConfig().limitAutoResumeEnabled !== false,
        resume: (signal) => {
          if (!signal.aborted && this.canAutomate(worker)) {
            this.enqueueTurn(worker, 'The five-hour usage limit has reset. Please continue from where you left off.');
          }
        },
        onScheduled: () => this.publishMetrics(worker),
      }),
      unstartedMessageUuids: new Set(),
      awaitingQueuedSteerResult: false,
      needsSteerSeparator: false,
      currentTurnId: `${opts.tabSessionId}::init`,
      emittedAnyAssistantText: false,
      streamedTextCounts: new Map(),
      streamedThinkingCounts: new Map(),
      assistantTextCounts: new Map(),
      assistantThinkingCounts: new Map(),
      emittedTextByMsg: new Map(),
      emittedThinkingByMsg: new Map(),
      emittedToolIds: new Set(),
      blockIndexToItemId: new Map(),
      currentMessageId: '',
      noticeTexts: new Set(),
      streamUsage: null,
      reportedContextWindows: carry ? new Map(carry.reportedContextWindows) : new Map(),
      model: opts.model,
      effort: opts.effort,
      invocations: carry?.invocations ?? 0,
      sessionCumulative: carry?.sessionCumulative ?? 0,
      totalInputForCache: carry?.totalInputForCache ?? 0,
      totalCacheRead: carry?.totalCacheRead ?? 0,
      lastMeasuredContext: carry?.lastMeasuredContext ?? 0,
      pendingToolNames: [],
      toolDeltaMap: carry
        ? new Map(
            Array.from(carry.toolDeltaMap.entries()).map(([k, v]) => [
              k,
              { count: v.count, deltaTokens: v.deltaTokens },
            ])
          )
        : new Map(),
      recentTurns: carry ? [...carry.recentTurns] : [],
      turnStartedAt: 0,
      backgroundTasks: new Set(),
      activeBashTails: new Map(),
      idleTimer: null,
      closed: false,
    };

    try {
      const sdk = await this.sdkLoader();
      if (this.dispatching.get(opts.tabSessionId) !== opts.ticket) return { ok: false, error: '세션 시작이 취소되었습니다.' };
      const stderrLines: string[] = [];

      const validAddDirs = [
        opts.cwd,
        ...opts.addDirs.filter((d) => d && fs.existsSync(d)),
      ];

      const mappedMcpServers = buildClaudeMcpServersConfig(opts.mcpServers);
      const claudeBinary = resolveClaudeBinary(cfg.cliPath);
      const mcpServersDelivery: 'initialize' | 'argv' =
        mappedMcpServers && supportsInitializeMcpDelivery(claudeBinary) ? 'initialize' : 'argv';
      const systemPrompt = opts.systemPromptAppend?.trim()
        ? { type: 'preset', preset: 'claude_code', append: opts.systemPromptAppend }
        : { type: 'preset', preset: 'claude_code' };

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const queryOptions: Record<string, any> = {
        cwd: opts.cwd,
        additionalDirectories: validAddDirs,
        pathToClaudeCodeExecutable: claudeBinary,
        spawnClaudeCodeProcess: ({ command, args, cwd, env, signal }: import('@anthropic-ai/claude-agent-sdk').SpawnOptions) => {
          const child = spawn(command, args, { cwd, env, signal, stdio: 'pipe' });
          worker.process = child;
          return child;
        },
        env: buildClaudeSpawnEnv({ configDir: cfg.configDir, isResume }),
        includePartialMessages: true,
        thinking: { type: 'adaptive', display: 'summarized' },
        systemPrompt,
        tools: { type: 'preset', preset: 'claude_code' },
        permissionMode: opts.permMode,
        ...(opts.permMode === 'bypassPermissions' ? { allowDangerouslySkipPermissions: true } : {}),
        ...(isResume ? { resume: sessionId } : { sessionId }),
        ...(opts.model && opts.model !== 'default' ? { model: opts.model } : {}),
        ...(opts.effort && opts.effort !== 'default' ? { effort: opts.effort } : {}),
        ...(mappedMcpServers ? { mcpServers: mappedMcpServers, mcpServersDelivery } : {}),
        settings: { showThinkingSummaries: true, ...claudeCompactSettings(cfg) },
        abortController,
        stderr: (chunk: string) => {
          stderrLines.push(chunk);
          if (stderrLines.length > 40) stderrLines.shift();
        },
        canUseTool: async (
          toolName: string,
          toolInput: Record<string, unknown>,
          callbackOptions: ClaudeCanUseToolOptions & {
            signal: AbortSignal;
            toolUseID: string;
          }
        ) => this.handleCanUseTool(worker, toolName, toolInput, callbackOptions),
      };

      const q = sdk.query({ prompt: inputQueue, options: queryOptions });
      worker.queryRuntime = q;
      this.workers.set(opts.tabSessionId, worker);

      // Consume stream in background loop (never call raw generator.return())
      void this.consumeWorkerStream(worker, q, stderrLines);

      // Wait for initializationResult (up to 30s) and harvest live models list
      let initTimer: ReturnType<typeof setTimeout> | null = null;
      const init = (await Promise.race([
        q.initializationResult?.(),
        new Promise((_, reject) => {
          initTimer = setTimeout(() => reject(new Error('Claude Code 초기화 시간 초과(30s)')), 30_000);
        }),
      ]).finally(() => {
        if (initTimer) clearTimeout(initTimer);
      })) as { models?: unknown } | undefined;
      if (init?.models) {
        const discovered = normalizeClaudeSdkModels(init.models);
        if (discovered.length > 0) {
          this.applyDiscoveredModels(discovered);
        }
      }

      if (worker.closed || this.workers.get(opts.tabSessionId) !== worker) {
        inputQueue.close();
        abortController.abort();
        try {
          q?.close?.();
        } catch {
          // ignore
        }
        return { ok: false, error: '세션이 초기화 중 종료되었습니다.' };
      }

      void worker.compactSettings.apply(q, this.getConfig());
      return { ok: true, worker };
    } catch (err) {
      worker.closed = true;
      worker.recovery.dispose();
      worker.limitResume.dispose();
      this.clearWorkerIdleTimer(worker);
      inputQueue.close();
      abortController.abort();
      try {
        worker.queryRuntime?.close?.();
      } catch {
        // ignore
      }
      if (this.workers.get(opts.tabSessionId) === worker) {
        this.workers.delete(opts.tabSessionId);
      }
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async handleCanUseTool(
    worker: ClaudeWorkerSession,
    toolName: string,
    toolInput: Record<string, unknown>,
    callbackOptions: ClaudeCanUseToolOptions & {
      signal: AbortSignal;
      toolUseID: string;
    }
  ): Promise<Record<string, unknown>> {
    const toolUseID = callbackOptions.toolUseID;
    if (worker.closed || !worker.inTurn) {
      return { behavior: 'deny', message: '세션이 종료되었거나 활성 턴이 없습니다.', toolUseID };
    }

    // 1. ExitPlanMode -> capture proposed plan & always deny so user can review first (t3code pattern)
    if (toolName === 'ExitPlanMode') {
      const planText = typeof toolInput.plan === 'string' ? toolInput.plan : '';
      if (planText.trim()) {
        this.emit({
          type: 'plan_proposed',
          adapterId: ADAPTER_ID,
          tabSessionId: worker.tabSessionId,
          plan: planText,
        });
      }
      worker.currentPermissionMode = 'plan';
      return {
        behavior: 'deny',
        message:
          'The client captured your proposed plan. Stop here and wait for the user feedback or implementation request in a later turn.',
        toolUseID,
      };
    }

    // 2. AskUserQuestion -> interactive multi-choice question card
    if (toolName === 'AskUserQuestion') {
      const rawQuestions = Array.isArray(toolInput.questions)
        ? (toolInput.questions as Array<Record<string, unknown>>)
        : [];
      const questions: QuestionItem[] = rawQuestions.map((q, idx) => ({
        id: String(q.question || `q-${idx}`),
        header: String(q.header || `질문 ${idx + 1}`),
        question: String(q.question || ''),
        multiSelect: Boolean(q.multiSelect),
        options: Array.isArray(q.options)
          ? (q.options as Array<Record<string, unknown>>).map((o) => ({
              label: String(o.label || ''),
              description: typeof o.description === 'string' ? o.description : undefined,
            }))
          : undefined,
      }));

      const requestId = `claude-q-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`;
      const answers = await this.awaitWithAbort<Record<string, string | string[]>>(
        (resolve) => {
          this.pendingQuestions.set(requestId, { tabSessionId: worker.tabSessionId, resolve });
        },
        () => {
          this.pendingQuestions.delete(requestId);
          this.emit({ type: 'question_cleared', adapterId: ADAPTER_ID, tabSessionId: worker.tabSessionId, requestId });
        },
        callbackOptions.signal,
        () => {
          this.emit({
            type: 'question_request',
            adapterId: ADAPTER_ID,
            tabSessionId: worker.tabSessionId,
            request: { requestId, questions },
          });
        }
      );

      this.emit({ type: 'question_cleared', adapterId: ADAPTER_ID, tabSessionId: worker.tabSessionId, requestId });
      if (!answers) {
        return { behavior: 'deny', message: '사용자가 질문을 취소했습니다.', toolUseID };
      }
      const flatAnswers: Record<string, string> = {};
      for (const [k, v] of Object.entries(answers)) {
        flatAnswers[k] = Array.isArray(v) ? v.join(', ') : String(v ?? '');
      }
      return {
        behavior: 'allow',
        updatedInput: { questions: toolInput.questions, answers: flatAnswers },
        toolUseID,
      };
    }

    // 3. Dangerous rm auto-block in bypassPermissions mode (t3code safety guard)
    const cleanReason = callbackOptions.decisionReason ? stripAnsi(callbackOptions.decisionReason) : '';
    if (
      toolName === 'Bash' &&
      worker.currentPermissionMode === 'bypassPermissions' &&
      callbackOptions.matchedAskRule === undefined &&
      DANGEROUS_RM_PATTERNS.some((re) => re.test(cleanReason))
    ) {
      this.emit({
        type: 'notice',
        adapterId: ADAPTER_ID,
        tabSessionId: worker.tabSessionId,
        level: 'warn',
        text: `위험한 삭제 명령이 자동 차단되었습니다: ${summarizeToolInput(toolName, toolInput)}`,
      });
      return {
        behavior: 'deny',
        message: 'Dangerous removal blocked by host safety guard.',
        toolUseID,
      };
    }

    // 3.2. Internal agy-desk-orchestrator MCP auto-allow in non-strict modes (including plan mode).
    // Monotonic permission caps (child mode <= caller mode) are strictly enforced server-side.
    if (
      toolName.startsWith(`mcp__${ORCHESTRATOR_MCP_SERVER_NAME}__`) &&
      worker.chatMode !== 'strict' &&
      callbackOptions.matchedAskRule === undefined
    ) {
      return {
        behavior: 'allow',
        updatedInput: toolInput,
        toolUseID,
      };
    }

    const primaryLabel =
      (typeof toolInput.command === 'string' && toolInput.command.trim()) ||
      callbackOptions.title ||
      callbackOptions.description ||
      cleanReason ||
      summarizeToolInput(toolName, toolInput);

    const adminPolicy = loadAdminPolicy();
    const alwaysAllowBlocked =
      Boolean(callbackOptions.suppressAlwaysAllowRule) ||
      isAlwaysAllowBlockedByPolicy(adminPolicy, toolName, primaryLabel);

    // 3.5. bypassApprovesAsk (paseo): in bypassPermissions, auto-approve only Claude's own checks
    // while preserving user/org `permissions.ask` rules, `requiresUserInteraction`, and admin-blocked rules.
    if (
      worker.currentPermissionMode === 'bypassPermissions' &&
      bypassApprovesAsk(toolName, callbackOptions, adminPolicy, primaryLabel)
    ) {
      return {
        behavior: 'allow',
        updatedInput: toolInput,
        toolUseID,
      };
    }

    // 4. Interactive permission prompt card (reuses agy-desk PermissionPrompt UI)
    const requestId = `claude-perm-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`;

    const options: PermissionPrompt['options'] = [
      { optionId: 'accept', name: '허용', kind: 'allow_once' },
      ...(alwaysAllowBlocked
        ? []
        : [{ optionId: 'acceptForSession', name: '이 세션에서 항상 허용', kind: 'allow_always' }]),
      { optionId: 'decline', name: '거절', kind: 'reject_once' },
      { optionId: 'cancel', name: '거절 후 중단', kind: 'reject_always' },
    ];

    let rawInput: string | undefined;
    try {
      rawInput = safeTruncateUtf16(JSON.stringify(toolInput, null, 2), 1200);
    } catch {
      rawInput = undefined;
    }

    const chosen = await this.awaitWithAbort<string | null>(
      (resolve) => {
        this.pendingPermissions.set(requestId, { tabSessionId: worker.tabSessionId, resolve });
      },
      () => {
        this.pendingPermissions.delete(requestId);
        this.emit({ type: 'permission_cleared', adapterId: ADAPTER_ID, tabSessionId: worker.tabSessionId, requestId });
      },
      callbackOptions.signal,
      () => {
        this.emit({
          type: 'permission_request',
          adapterId: ADAPTER_ID,
          tabSessionId: worker.tabSessionId,
          request: {
            requestId,
            toolName,
            title: callbackOptions.title || toolName,
            argsSummary: safeTruncateUtf16(primaryLabel, 180),
            rawInput,
            options,
          },
        });
      }
    );

    this.emit({ type: 'permission_cleared', adapterId: ADAPTER_ID, tabSessionId: worker.tabSessionId, requestId });

    if (chosen === 'accept') {
      return {
        behavior: 'allow',
        updatedInput: toolInput,
        toolUseID,
        decisionClassification: 'user_temporary',
      };
    }

    if (chosen === 'acceptForSession') {
      if (alwaysAllowBlocked) {
        return {
          behavior: 'allow',
          updatedInput: toolInput,
          toolUseID,
          decisionClassification: 'user_temporary',
        };
      }
      const updatedPermissions =
        Array.isArray(callbackOptions.suggestions) && callbackOptions.suggestions.length > 0
          ? callbackOptions.suggestions.map((s) => ({ ...s, destination: 'session' }))
          : [{ type: 'addRules', rules: [{ toolName }], behavior: 'allow', destination: 'session' }];
      return {
        behavior: 'allow',
        updatedInput: toolInput,
        toolUseID,
        decisionClassification: 'user_permanent',
        updatedPermissions,
      };
    }

    return {
      behavior: 'deny',
      message: chosen === 'cancel' ? '사용자가 도구 실행을 중단했습니다.' : '사용자가 도구 실행을 거절했습니다.',
      toolUseID,
      decisionClassification: 'user_reject',
      ...(chosen === 'cancel' || chosen === null ? { interrupt: true } : {}),
    };
  }

  private awaitWithAbort<T>(
    register: (resolve: (val: T | null) => void) => void,
    cleanup: () => void,
    signal: AbortSignal,
    afterRegister?: () => void
  ): Promise<T | null> {
    if (signal.aborted) return Promise.resolve(null);
    return new Promise<T | null>((resolve) => {
      let settled = false;
      const done = (val: T | null) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      };
      const onAbort = () => {
        cleanup();
        done(null);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      register((val) => done(val));
      if (!settled) {
        try {
          afterRegister?.();
        } catch (err) {
          if (!settled) {
            cleanup();
            done(null);
          }
          throw err;
        }
      }
    });
  }

  private rejectSession(worker: ClaudeWorkerSession, text: string, poisoned = false): void {
    if (worker.closed || this.workers.get(worker.tabSessionId) !== worker) return;
    const invalidate = poisoned && worker.inTurn && !worker.cancelled && !worker.delegated &&
      !worker.automatic && !worker.manualCompact && !worker.isCompacting && !worker.recoveryError;
    const reason = invalidate
      ? 'Claude가 이전 메시지 ID(previous_message_id) 손상을 확인했습니다. 이 요청은 재전송하지 않았습니다. 다음 입력은 이전 내역 없는 새 대화에서 시작합니다.'
      : text;
    this.emit({ type: 'notice', adapterId: ADAPTER_ID, tabSessionId: worker.tabSessionId, level: 'warn', text: reason });
    this.finishTurn(worker, 1, reason, invalidate
      ? { errorClass: 'session_invalidated', sessionInvalidated: true }
      : { errorClass: 'provider_error' });
    this.closeWorker(worker.tabSessionId, { preserveSession: !invalidate });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async consumeWorkerStream(worker: ClaudeWorkerSession, q: any, stderrLines: string[]): Promise<void> {
    try {
      for await (const msg of q) {
        if (worker.closed || this.workers.get(worker.tabSessionId) !== worker) break;
        this.handleSdkMessage(worker, msg as Record<string, unknown>);
      }
    } catch (err) {
      if (!worker.closed && this.workers.get(worker.tabSessionId) === worker) {
        const rawErr = err instanceof Error ? err.message : String(err);
        const combined = rawErr + '\n' + stderrLines.join('').trim();
        if (CLAUDE_MISSING_SESSION.test(combined)) {
          this.rejectSession(worker, CLAUDE_KEEP_SESSION);
        } else if (CLAUDE_AUTH_RE.test(combined)) {
          this.finishTurn(worker, 1, undefined, { errorClass: 'auth_required' });
          this.emitAuthRequired(worker.tabSessionId);
        } else if (isPoisonedPreviousMessageIdError([rawErr])) {
          this.rejectSession(worker, CLAUDE_KEEP_SESSION, true);
        } else {
          this.finishTurn(worker, 1, rawErr || 'Claude Code 프로세스가 종료되었습니다.');
        }
      }
    } finally {
      if (!worker.closed && this.workers.get(worker.tabSessionId) === worker) {
        this.finishTurn(worker, 1, 'Claude 응답이 끝나기 전에 연결이 끊어졌습니다. 기존 세션 ID를 유지합니다.');
        this.closeWorker(worker.tabSessionId, { preserveSession: true });
      }
    }
  }

  private handleSdkMessage(worker: ClaudeWorkerSession, msg: Record<string, unknown>): void {
    const type = String(msg.type || '');
    const isSubagent = msg.parent_tool_use_id != null;
    if (isSubagent && (type === 'system' && ['init', 'status', 'compact_boundary', 'session_writes_lost'].includes(String(msg.subtype)) ||
        type === 'command_lifecycle' || type === 'conversation_reset')) return;
    if (type === 'conversation_reset' && (!worker.inTurn || !worker.requestedReset ||
        (msg.trigger && msg.trigger !== 'clear') || (msg.user_message_uuid && msg.user_message_uuid !== worker.activeTurnUuid))) {
      this.rejectSession(worker, 'Claude가 다른 대화로 초기화를 요청해 전송을 중단했습니다. 기존 대화 ID를 유지합니다.');
      return;
    }
    if (!isSubagent && typeof msg.session_id === 'string' && msg.session_id && msg.session_id !== worker.sessionId) {
      if ((type === 'system' && msg.subtype === 'init') || (type === 'result' && msg.startup_failure_reason)) {
        this.rejectSession(worker, 'Claude가 다른 세션 ID를 반환해 전송을 중단했습니다. 기존 대화 ID를 유지합니다.');
      }
      return;
    }

    if (type === 'command_lifecycle') {
      const state = String(msg.state || '');
      const cmdUuid = typeof msg.command_uuid === 'string' ? msg.command_uuid : '';
      if (cmdUuid && state && state !== 'queued') {
        const wasUnstarted = worker.unstartedMessageUuids.delete(cmdUuid);
        if (wasUnstarted && worker.awaitingQueuedSteerResult) {
          if (state === 'started') {
            worker.activeTurnUuid = cmdUuid;
            worker.awaitingQueuedSteerResult = false;
          } else if (worker.unstartedMessageUuids.size === 0) {
            // Queued steer was cancelled/dropped before starting after Turn 1 result already held finishTurn.
            worker.awaitingQueuedSteerResult = false;
            this.finishTurn(worker, 0);
          }
        }
      }
      return;
    }

    if (type === 'system') {
      this.handleSystemMessage(worker, msg);
      return;
    }

    if (type === 'rate_limit_event') {
      const info = msg.rate_limit_info;
      if (info && typeof info === 'object') {
        this.quota.applyStreamRateLimitEvent(info as Record<string, unknown>);
        if (!isSubagent && (!msg.session_id || msg.session_id === worker.sessionId)) {
          this.noteRateLimit(worker, info as Record<string, unknown>);
        }
      }
      return;
    }

    if (type === 'conversation_reset') {
      worker.streamUsage = null;
      this.emit({
        type: 'usage_delta',
        adapterId: ADAPTER_ID,
        tabSessionId: worker.tabSessionId,
        used: 0,
        size: inferContextWindow(worker.model, worker.reportedContextWindows),
      });
      return;
    }

    if (type === 'stream_event' && !isSubagent) {
      this.handleStreamEvent(worker, msg.event as Record<string, unknown> | undefined);
      return;
    }

    if (type === 'assistant') {
      this.handleAssistantMessage(worker, msg, isSubagent);
      return;
    }

    if (type === 'user') {
      this.handleUserMessage(worker, msg);
      return;
    }

    if (type === 'result' && !isSubagent) {
      this.handleResultMessage(worker, msg);
    }
  }

  private emitCompacted(worker: ClaudeWorkerSession): void {
    if (worker.compactNotified) return;
    worker.compactNotified = true;
    this.emit({
      type: 'turn_state', adapterId: ADAPTER_ID, tabSessionId: worker.tabSessionId,
      phase: 'compacted', turnId: worker.activeTurnUuid || undefined,
    });
  }

  private handleSystemMessage(worker: ClaudeWorkerSession, msg: Record<string, unknown>): void {
    const subtype = String(msg.subtype || '');
    if (subtype === 'session_writes_lost' && Array.isArray(msg.lost) && msg.lost.includes('transcript') &&
        Array.isArray(msg.transcript_session_ids) && msg.transcript_session_ids.includes(worker.sessionId)) {
      this.rejectSession(worker, 'Claude가 대화 일부를 저장하지 못했습니다. 디스크 여유 공간과 저장된 내역을 먼저 확인해 주세요.');
      return;
    }
    if (subtype === 'init') {
      worker.hasCommittedTurn = true;
      if (typeof msg.permissionMode === 'string') {
        worker.currentPermissionMode = msg.permissionMode;
      }
      const model = typeof msg.model === 'string' && msg.model ? msg.model : undefined;
      if (model) worker.model = model;
      this.emit({
        type: 'session_init',
        adapterId: ADAPTER_ID,
        tabSessionId: worker.tabSessionId,
        agyConversationId: worker.sessionId,
        model,
      });
      return;
    }

    if (subtype === 'status') {
      const status = msg.status;
      if (typeof msg.permissionMode === 'string') {
        worker.currentPermissionMode = msg.permissionMode;
      }
      const attempt = worker.compactAttempt;
      if (msg.compact_result === 'failed' || (typeof msg.compact_error === 'string' && msg.compact_error)) {
        if (attempt) attempt.status = 'failed';
        worker.isCompacting = false;
        this.publishMetrics(worker);
        this.emit({ type: 'notice', adapterId: ADAPTER_ID, tabSessionId: worker.tabSessionId,
          level: 'warn', text: 'Claude 컨텍스트 압축에 실패했습니다.' });
        return;
      }
      if (msg.compact_result === 'success' && attempt && attempt.status !== 'failed') attempt.status = 'success';
      if (status === 'compacting') {
        worker.isCompacting = true;
        worker.compactNotified = false;
        this.publishMetrics(worker);
        if (!worker.inTurn) return;
        this.emit({
          type: 'turn_state',
          adapterId: ADAPTER_ID,
          tabSessionId: worker.tabSessionId,
          phase: 'compacting',
          turnId: worker.activeTurnUuid || undefined,
        });
        this.emit({
          type: 'focus_update',
          adapterId: ADAPTER_ID,
          tabSessionId: worker.tabSessionId,
          focus: '컨텍스트 자동 압축 중…',
        });
      } else if (msg.compact_result === 'success' ||
          (worker.isCompacting && (status === null || status === 'idle' || status === 'ready'))) {
        worker.isCompacting = false;
        this.publishMetrics(worker);
        // A bare status:null ends progress, but does NOT prove success.
        if (msg.compact_result === 'success' && !attempt) this.emitCompacted(worker);
      }
      return;
    }

    if (subtype === 'compact_boundary') {
      const meta = msg.compact_metadata as Record<string, unknown> | undefined;
      const preTokens = typeof meta?.pre_tokens === 'number' ? meta.pre_tokens : undefined;
      const postTokens = typeof meta?.post_tokens === 'number' ? meta.post_tokens : undefined;
      worker.isCompacting = false;
      worker.streamUsage = null;
      if (worker.compactAttempt) {
        if (meta?.trigger === 'manual') worker.compactAttempt.boundary = { preTokens, postTokens };
      } else {
        this.emitCompacted(worker);
      }
      if (postTokens !== undefined && Number.isFinite(postTokens) && postTokens >= 0) {
        worker.compactedTokens = worker.lastMeasuredContext = postTokens;
        const size = inferContextWindow(worker.model, worker.reportedContextWindows);
        if (worker.latestMetrics) {
          worker.latestMetrics = { ...worker.latestMetrics, currentContext: postTokens,
            usedPct: size > 0 ? 100 * postTokens / size : 0 };
        }
        this.emit({ type: 'usage_delta', adapterId: ADAPTER_ID, tabSessionId: worker.tabSessionId, used: postTokens, size });
      }
      this.publishMetrics(worker);
      void worker.compactSettings.refresh(worker.queryRuntime);
      return;
    }

    if (subtype === 'task_started' || subtype === 'task_progress') {
      if (msg.task_id) worker.backgroundTasks.add(String(msg.task_id));
      if (subtype === 'task_progress') return;
      const taskType = String(msg.task_type || '');
      const taskId = String(msg.task_id || '');
      const toolUseId = typeof msg.tool_use_id === 'string' ? msg.tool_use_id : '';
      const desc = typeof msg.description === 'string' ? msg.description : '';
      if (taskType === 'local_bash' && msg.is_backgrounded !== true && taskId && toolUseId) {
        this.startBashOutputTail(worker, taskId, toolUseId);
      } else if (desc) {
        this.emit({
          type: 'focus_update',
          adapterId: ADAPTER_ID,
          tabSessionId: worker.tabSessionId,
          focus: `서브에이전트 작업 중: ${safeTruncateUtf16(desc, 48)}`,
        });
      }
      return;
    }

    if (subtype === 'task_notification') {
      const taskId = String(msg.task_id || '');
      worker.backgroundTasks.delete(taskId);
      const tail = worker.activeBashTails.get(taskId);
      if (tail) {
        clearInterval(tail.timer);
        worker.activeBashTails.delete(taskId);
      }
      return;
    }

    if (subtype === 'api_retry') {
      const attempt = Number(msg.attempt || 1);
      const max = Number(msg.max_retries || 3);
      this.emit({
        type: 'turn_state',
        adapterId: ADAPTER_ID,
        tabSessionId: worker.tabSessionId,
        phase: 'retrying',
        turnId: worker.activeTurnUuid || undefined,
      });
      this.emit({
        type: 'focus_update',
        adapterId: ADAPTER_ID,
        tabSessionId: worker.tabSessionId,
        focus: `API 일시 오류 재시도 중 (${attempt}/${max})…`,
      });
      return;
    }

    if (subtype === 'session_title_changed' && typeof msg.title === 'string' && msg.title.trim()) {
      this.emit({
        type: 'session_title',
        adapterId: ADAPTER_ID,
        tabSessionId: worker.tabSessionId,
        title: msg.title.trim(),
      });
      return;
    }

    if (subtype === 'informational' || subtype === 'model_refusal_fallback') {
      const content = typeof msg.content === 'string' ? msg.content.trim() : '';
      if (content) worker.noticeTexts.add(content);
      const level = String(msg.level || 'info');
      if (content && level !== 'info' && !(level === 'notice' && content.startsWith('Stop says: ') && msg.prevent_continuation !== true)) {
        this.emit({
          type: 'notice',
          adapterId: ADAPTER_ID,
          tabSessionId: worker.tabSessionId,
          level: level === 'error' ? 'error' : 'warn',
          text: content,
        });
      }
    }
  }

  /**
   * Ported from t3code `ClaudeTaskOutputTail.ts`: macOS Claude CLI writes live Bash output
   * under `/tmp/claude-<uid>/<project>/<sessionId>/tasks/<taskId>.output` (ignoring launchd TMPDIR).
   */
  private startBashOutputTail(worker: ClaudeWorkerSession, taskId: string, toolId: string): void {
    const uid = typeof process.getuid === 'function' ? process.getuid() : 501;
    const baseTmp = process.env.CLAUDE_CODE_TMPDIR || (process.platform === 'darwin' ? '/tmp' : os.tmpdir());
    const projSlug = worker.cwd.replace(/[^a-zA-Z0-9]/g, '-');
    const outPath = path.join(baseTmp, `claude-${uid}`, projSlug, worker.sessionId, 'tasks', `${taskId}.output`);

    const entry = {
      offset: 0,
      toolId,
      timer: setInterval(() => {
        try {
          if (!fs.existsSync(outPath)) return;
          const st = fs.statSync(outPath);
          if (st.size <= entry.offset) return;
          const toRead = Math.min(st.size - entry.offset, 32_768);
          const buf = Buffer.alloc(toRead);
          const fd = fs.openSync(outPath, 'r');
          fs.readSync(fd, buf, 0, toRead, entry.offset);
          fs.closeSync(fd);
          entry.offset += toRead;
          const chunk = buf.toString('utf8');
          if (chunk) {
            this.emit({
              type: 'tool_delta',
              adapterId: ADAPTER_ID,
              tabSessionId: worker.tabSessionId,
              toolId: entry.toolId,
              delta: chunk,
            });
          }
        } catch {
          // ignore transient file read errors
        }
      }, 250),
    };
    worker.activeBashTails.set(taskId, entry);
  }

  private clearWorkerBashTails(worker: ClaudeWorkerSession): void {
    for (const tail of worker.activeBashTails.values()) {
      clearInterval(tail.timer);
    }
    worker.activeBashTails.clear();
  }

  private emitTurnTextChunk(
    worker: ClaudeWorkerSession,
    itemId: string,
    text: string,
    mode: 'append' | 'complete'
  ): void {
    let payload = text;
    if (worker.needsSteerSeparator) {
      worker.needsSteerSeparator = false;
      payload = `\n\n${payload}`;
    }
    worker.emittedAnyAssistantText = true;
    if (mode === 'append') {
      this.textCoalescer.append(worker.currentTurnId, itemId, payload);
    } else {
      this.textCoalescer.complete(worker.currentTurnId, itemId, payload);
    }
  }

  private handleStreamEvent(worker: ClaudeWorkerSession, ev?: Record<string, unknown>): void {
    if (!ev) return;
    const evType = String(ev.type || '');

    if (evType === 'message_start') {
      const m = ev.message as Record<string, unknown> | undefined;
      worker.currentMessageId = String(m?.id || `msg-${Date.now()}`);
      if (worker.awaitingQueuedSteerResult && worker.unstartedMessageUuids.size > 0) {
        const nextSteerUuid = worker.unstartedMessageUuids.values().next().value;
        if (nextSteerUuid) {
          worker.unstartedMessageUuids.delete(nextSteerUuid);
          worker.activeTurnUuid = nextSteerUuid;
        }
        worker.awaitingQueuedSteerResult = false;
      } else if (worker.activeTurnUuid) {
        worker.unstartedMessageUuids.delete(worker.activeTurnUuid);
      }
      if (typeof ev.uuid === 'string' && ev.uuid) {
        worker.unstartedMessageUuids.delete(ev.uuid);
      }
      if (typeof m?.uuid === 'string' && m.uuid) {
        worker.unstartedMessageUuids.delete(m.uuid);
      }
      worker.blockIndexToItemId.clear();
      const u = m?.usage as Record<string, unknown> | undefined;
      if (u) {
        const inp = Number(u.input_tokens || 0);
        const cw = Number(u.cache_creation_input_tokens || 0);
        const cr = Number(u.cache_read_input_tokens || 0);
        const out = Number(u.output_tokens || 0);
        const newCtx = inp + cw + cr;
        if (worker.pendingToolNames.length > 0) {
          const delta = worker.lastMeasuredContext > 0 ? Math.max(0, newCtx - worker.lastMeasuredContext) : 0;
          const perTool = Math.round(delta / worker.pendingToolNames.length);
          for (const tName of worker.pendingToolNames) {
            const cur = worker.toolDeltaMap.get(tName) || { count: 0, deltaTokens: 0 };
            cur.count += 1;
            cur.deltaTokens += perTool;
            worker.toolDeltaMap.set(tName, cur);
          }
          worker.pendingToolNames = [];
        }
        if (newCtx > 0) worker.lastMeasuredContext = newCtx;
        worker.streamUsage = {
          inputTokens: inp,
          cacheCreationTokens: cw,
          cacheReadTokens: cr,
          outputTokens: out,
          requestedAt: Date.now(),
        };
        this.emitContextUsage(worker);
      }
      return;
    }

    if (evType === 'message_delta') {
      const u = ev.usage as Record<string, unknown> | undefined;
      if (u && worker.streamUsage) {
        if (typeof u.input_tokens === 'number') worker.streamUsage.inputTokens = u.input_tokens;
        if (typeof u.cache_creation_input_tokens === 'number') {
          worker.streamUsage.cacheCreationTokens = u.cache_creation_input_tokens;
        }
        if (typeof u.cache_read_input_tokens === 'number') {
          worker.streamUsage.cacheReadTokens = u.cache_read_input_tokens;
        }
        if (typeof u.output_tokens === 'number') worker.streamUsage.outputTokens = u.output_tokens;
        this.emitContextUsage(worker);
      }
      return;
    }

    if (evType === 'content_block_start') {
      const idx = typeof ev.index === 'number' ? ev.index : -1;
      const block = ev.content_block as Record<string, unknown> | undefined;
      if (!block || idx < 0) return;
      const bType = String(block.type || '');
      const msgId = worker.currentMessageId;
      if (bType === 'text') {
        const itemId = `${msgId}:text:${idx}`;
        const initialText = typeof block.text === 'string' ? block.text : '';
        const entry = { kind: 'text' as const, itemId, msgId, counted: false, buf: initialText };
        worker.blockIndexToItemId.set(idx, entry);
        if (initialText) {
          entry.counted = true;
          worker.streamedTextCounts.set(msgId, (worker.streamedTextCounts.get(msgId) ?? 0) + 1);
          this.emitTurnTextChunk(worker, itemId, initialText, 'append');
        }
      } else if (bType === 'thinking') {
        const itemId = `${msgId}:thinking:${idx}`;
        const initialThinking = typeof block.thinking === 'string' ? block.thinking : '';
        const entry = { kind: 'thinking' as const, itemId, msgId, counted: false, buf: initialThinking };
        worker.blockIndexToItemId.set(idx, entry);
        if (initialThinking) {
          entry.counted = true;
          worker.streamedThinkingCounts.set(msgId, (worker.streamedThinkingCounts.get(msgId) ?? 0) + 1);
          this.thinkingCoalescer.append(worker.currentTurnId, itemId, initialThinking);
        }
      }
      return;
    }

    if (evType === 'content_block_delta') {
      const idx = typeof ev.index === 'number' ? ev.index : -1;
      const delta = ev.delta as Record<string, unknown> | undefined;
      const mapped = worker.blockIndexToItemId.get(idx);
      if (!delta || !mapped) return;
      if (delta.type === 'text_delta' && typeof delta.text === 'string' && delta.text) {
        if (!mapped.counted) {
          mapped.counted = true;
          worker.streamedTextCounts.set(mapped.msgId, (worker.streamedTextCounts.get(mapped.msgId) ?? 0) + 1);
        }
        mapped.buf += delta.text;
        this.emitTurnTextChunk(worker, mapped.itemId, delta.text, 'append');
      } else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string' && delta.thinking) {
        if (!mapped.counted) {
          mapped.counted = true;
          worker.streamedThinkingCounts.set(mapped.msgId, (worker.streamedThinkingCounts.get(mapped.msgId) ?? 0) + 1);
        }
        mapped.buf += delta.thinking;
        this.thinkingCoalescer.append(worker.currentTurnId, mapped.itemId, delta.thinking);
      }
      return;
    }

    if (evType === 'content_block_stop') {
      const idx = typeof ev.index === 'number' ? ev.index : -1;
      const mapped = worker.blockIndexToItemId.get(idx);
      if (!mapped) return;
      worker.blockIndexToItemId.delete(idx);
      if (mapped.kind === 'text') {
        if (mapped.buf) {
          let set = worker.emittedTextByMsg.get(mapped.msgId);
          if (!set) {
            set = new Set();
            worker.emittedTextByMsg.set(mapped.msgId, set);
          }
          set.add(mapped.buf);
        }
        this.textCoalescer.complete(worker.currentTurnId, mapped.itemId);
      } else {
        if (mapped.buf) {
          let set = worker.emittedThinkingByMsg.get(mapped.msgId);
          if (!set) {
            set = new Set();
            worker.emittedThinkingByMsg.set(mapped.msgId, set);
          }
          set.add(mapped.buf);
        }
        this.thinkingCoalescer.complete(worker.currentTurnId, mapped.itemId);
      }
    }
  }

  private handleAssistantMessage(worker: ClaudeWorkerSession, msg: Record<string, unknown>, isSubagent: boolean): void {
    const inner = msg.message as Record<string, unknown> | undefined;
    if (!inner) return;
    const model = typeof inner.model === 'string' ? inner.model : '';
    // Skip `<synthetic>` CLI placeholder messages for model/usage tracking
    if (model && model !== '<synthetic>' && !isSubagent) {
      worker.model = model;
    }

    const msgId = String(inner.id || worker.currentMessageId || '');
    const content = Array.isArray(inner.content) ? (inner.content as Array<Record<string, unknown>>) : [];

    if (!isSubagent && msg.error && worker.inTurn) {
      if (content.some((part) => part.type === 'text' && isContextOverflow(part.text))) worker.overflowReported = true;
      if (msg.rate_limit_info && typeof msg.rate_limit_info === 'object') {
        this.noteRateLimit(worker, msg.rate_limit_info as Record<string, unknown>);
      }
    }
    content.forEach((b, idx) => {
      const bType = String(b.type || '');
      if (bType === 'text' && !isSubagent && typeof b.text === 'string' && b.text) {
        const ordinal = worker.assistantTextCounts.get(msgId) ?? 0;
        worker.assistantTextCounts.set(msgId, ordinal + 1);
        const streamedCount = worker.streamedTextCounts.get(msgId) ?? 0;
        let emittedSet = worker.emittedTextByMsg.get(msgId);
        if (ordinal >= streamedCount && !emittedSet?.has(b.text)) {
          if (!emittedSet) {
            emittedSet = new Set();
            worker.emittedTextByMsg.set(msgId, emittedSet);
          }
          emittedSet.add(b.text);
          this.emitTurnTextChunk(worker, `${msgId}:text:assistant:${ordinal}`, b.text, 'complete');
        }
      } else if (bType === 'thinking' && !isSubagent && typeof b.thinking === 'string' && b.thinking) {
        const ordinal = worker.assistantThinkingCounts.get(msgId) ?? 0;
        worker.assistantThinkingCounts.set(msgId, ordinal + 1);
        const streamedCount = worker.streamedThinkingCounts.get(msgId) ?? 0;
        let emittedSet = worker.emittedThinkingByMsg.get(msgId);
        if (ordinal >= streamedCount && !emittedSet?.has(b.thinking)) {
          if (!emittedSet) {
            emittedSet = new Set();
            worker.emittedThinkingByMsg.set(msgId, emittedSet);
          }
          emittedSet.add(b.thinking);
          this.thinkingCoalescer.complete(worker.currentTurnId, `${msgId}:thinking:assistant:${ordinal}`, b.thinking);
        }
      } else if (bType === 'tool_use') {
        const toolId = String(b.id || `tc-${Date.now()}-${idx}`);
        const name = String(b.name || 'tool');
        const input = b.input;

        // TodoWrite -> steps_update checklist
        if (name === 'TodoWrite' && !isSubagent && input && typeof input === 'object') {
          const todos = (input as Record<string, unknown>).todos;
          if (Array.isArray(todos)) {
            const steps: ChatStepItem[] = todos.map((t) => {
              const obj = t as Record<string, unknown>;
              const st = String(obj.status || 'pending');
              return {
                title: String(obj.content || obj.title || ''),
                status: st === 'completed' ? 'done' : st === 'in_progress' ? 'in_progress' : 'pending',
              };
            });
            this.emit({
              type: 'steps_update',
              adapterId: ADAPTER_ID,
              tabSessionId: worker.tabSessionId,
              steps,
            });
          }
          return;
        }

        if (!worker.emittedToolIds.has(toolId)) {
          worker.emittedToolIds.add(toolId);
          worker.pendingToolNames.push(isSubagent ? `sub:${name}` : name);
          this.textCoalescer.flushTurn(worker.currentTurnId);
          this.thinkingCoalescer.flushTurn(worker.currentTurnId);
          const item: ToolCallItem = {
            id: toolId,
            name: isSubagent ? `sub:${name}` : name,
            kind: inferToolKind(name),
            argsSummary: summarizeToolInput(name, input),
            status: 'running',
            startedAt: Date.now(),
          };
          this.emit({
            type: 'tool_use',
            adapterId: ADAPTER_ID,
            tabSessionId: worker.tabSessionId,
            tool: item,
          });
        }
      }
    });
  }

  private handleUserMessage(worker: ClaudeWorkerSession, msg: Record<string, unknown>): void {
    if (typeof msg.uuid === 'string' && msg.uuid) {
      const wasUnstarted = worker.unstartedMessageUuids.delete(msg.uuid);
      if (wasUnstarted && worker.awaitingQueuedSteerResult) {
        worker.activeTurnUuid = msg.uuid;
        worker.awaitingQueuedSteerResult = false;
      }
    }
    const inner = msg.message as Record<string, unknown> | undefined;
    const content = Array.isArray(inner?.content) ? (inner.content as Array<Record<string, unknown>>) : [];
    const results = content.filter((b) => b.type === 'tool_result' && typeof b.tool_use_id === 'string');

    for (const r of results) {
      const toolId = String(r.tool_use_id);
      const output = formatStructuredToolResult(results.length === 1 ? msg.tool_use_result : undefined, r.content);
      this.emit({
        type: 'tool_result',
        adapterId: ADAPTER_ID,
        tabSessionId: worker.tabSessionId,
        toolId,
        output: safeTruncateUtf16(output, 1200),
        isError: r.is_error === true,
      });
    }
  }

  private handleResultMessage(worker: ClaudeWorkerSession, msg: Record<string, unknown>): void {
    // Ignore background task-notification lifecycle empty results (t3code gotcha)
    const origin = msg.origin as Record<string, unknown> | undefined;
    if (origin?.kind === 'task-notification' && Number(msg.num_turns || 0) === 0 && msg.is_error !== true) {
      return;
    }

    if (!worker.inTurn) return;
    const attempt = worker.compactAttempt;
    const ids = Array.isArray(msg.user_message_uuids) && msg.user_message_uuids.length ? msg.user_message_uuids :
      typeof msg.user_message_uuid === 'string' ? [msg.user_message_uuid] : [];
    if (attempt) {
      if ((ids.length && !ids.includes(attempt.uuid)) || worker.activeTurnUuid !== attempt.uuid ||
          (origin?.kind && origin.kind !== 'auto-continuation' && !ids.length)) return;
    } else if (ids.length && !ids.some(id =>
      (!worker.awaitingQueuedSteerResult && id === worker.activeTurnUuid) || worker.unstartedMessageUuids.has(id))) {
      return;
    }
    // Mark the completing turn's UUID as started/completed so only still-unstarted `priority:"next"` steers remain.
    if (worker.awaitingQueuedSteerResult) {
      const nextSteerUuid = worker.unstartedMessageUuids.values().next().value;
      if (nextSteerUuid) {
        worker.unstartedMessageUuids.delete(nextSteerUuid);
        worker.activeTurnUuid = nextSteerUuid;
      }
      worker.awaitingQueuedSteerResult = false;
    } else if (worker.activeTurnUuid) {
      worker.unstartedMessageUuids.delete(worker.activeTurnUuid);
    }

    for (const id of ids) worker.unstartedMessageUuids.delete(id);
    worker.hasCommittedTurn = true;
    this.textCoalescer.flushTurn(worker.currentTurnId);
    this.thinkingCoalescer.flushTurn(worker.currentTurnId);
    this.clearWorkerBashTails(worker);

    // Harvest dynamic context windows from result.modelUsage
    const modelUsage = msg.modelUsage as Record<string, Record<string, unknown>> | undefined;
    if (modelUsage && typeof modelUsage === 'object') {
      for (const [mName, mData] of Object.entries(modelUsage)) {
        if (typeof mData?.contextWindow === 'number' && mData.contextWindow > 0) {
          worker.reportedContextWindows.set(mName, mData.contextWindow);
        }
      }
    }

    const usage = msg.usage as Record<string, unknown> | undefined;
    if (usage) {
      const inp = Number(usage.input_tokens || 0);
      const cw = Number(usage.cache_creation_input_tokens || 0);
      const cr = Number(usage.cache_read_input_tokens || 0);
      const out = Number(usage.output_tokens || 0);
      worker.invocations += Number(msg.num_turns || 1);
      worker.sessionCumulative += inp + cw + out;
      worker.totalInputForCache += inp + cw;
      worker.totalCacheRead += cr;
      const prevCtx = worker.lastMeasuredContext;
      const latestCtx = worker.streamUsage
        ? worker.streamUsage.inputTokens +
          worker.streamUsage.cacheCreationTokens +
          worker.streamUsage.cacheReadTokens +
          worker.streamUsage.outputTokens
        : worker.compactedTokens ?? (inp + cw + cr + out);
      if (worker.pendingToolNames.length > 0) {
        const delta = prevCtx > 0 ? Math.max(0, latestCtx - prevCtx) : 0;
        const perTool = Math.round(delta / worker.pendingToolNames.length);
        for (const tName of worker.pendingToolNames) {
          const cur = worker.toolDeltaMap.get(tName) || { count: 0, deltaTokens: 0 };
          cur.count += 1;
          cur.deltaTokens += perTool;
          worker.toolDeltaMap.set(tName, cur);
        }
        worker.pendingToolNames = [];
      }
      if (latestCtx > 0) worker.lastMeasuredContext = latestCtx;

      const ctxWin = inferContextWindow(worker.model, worker.reportedContextWindows);
      const denom = inp + cw + cr;
      const hitPct = denom > 0 ? Number(((cr / denom) * 100).toFixed(1)) : 0;
      const overallDenom = worker.totalInputForCache + worker.totalCacheRead;
      const elapsedSec = worker.turnStartedAt > 0 ? (Date.now() - worker.turnStartedAt) / 1000 : 0;
      const tokPerSec = out > 0 && elapsedSec >= 0.2 ? Number((out / elapsedSec).toFixed(1)) : null;

      const compacted = worker.compactedTokens !== undefined || (prevCtx > 20_000 && latestCtx > 0 && latestCtx < prevCtx * 0.65);
      const cacheMiss = worker.invocations > 1 && latestCtx > 5000 && hitPct < 20;
      worker.recentTurns = [
        {
          invocation: worker.invocations,
          contextAtCall: latestCtx,
          cacheHitPct: hitPct,
          outputTokens: out,
          tokPerSec,
          compacted,
          cacheMiss,
        },
        ...worker.recentTurns,
      ].slice(0, 20);

      const totalToolDelta = Array.from(worker.toolDeltaMap.values()).reduce((sum, x) => sum + x.deltaTokens, 0);
      const toolDeltas: ToolDeltaSummary[] = Array.from(worker.toolDeltaMap.entries())
        .map(([name, v]) => ({
          name,
          count: v.count,
          deltaTokens: v.deltaTokens,
          sharePct: totalToolDelta > 0 ? Math.round((v.deltaTokens / totalToolDelta) * 100) : 0,
        }))
        .sort((a, b) => b.deltaTokens - a.deltaTokens || b.count - a.count);

      const qSnap = this.quota.getCachedSnapshot();
      const metrics: SessionMetrics = {
        conversationId: worker.sessionId,
        model: worker.model || 'claude',
        invocations: worker.invocations,
        currentContext: latestCtx,
        contextWindow: ctxWin,
        usedPct: ctxWin > 0 ? Number(((latestCtx / ctxWin) * 100).toFixed(1)) : 0,
        lastCacheRead: cr,
        lastInputTokens: inp + cw,
        lastCacheHitPct: hitPct,
        lastCallAt: Date.now(),
        lastTurnTokens: inp + cw + out,
        lastTurnCalls: Number(msg.num_turns || 1),
        lastTurnOutput: out,
        tokPerSec,
        sessionCumulative: worker.sessionCumulative,
        overallCacheHitPct: overallDenom > 0 ? Number(((worker.totalCacheRead / overallDenom) * 100).toFixed(1)) : 0,
        toolDeltas,
        recentTurns: worker.recentTurns,
        quotaBuckets: qSnap.buckets,
        quotaUpdatedAt: qSnap.updatedAt,
      };
      worker.latestMetrics = metrics;
      this.publishMetrics(worker);
    }

    void worker.compactSettings.refresh(worker.queryRuntime);
    const terminalOverflow = msg.terminal_reason === 'prompt_too_long';
    const isError = msg.is_error === true || terminalOverflow || Boolean(msg.startup_failure_reason) ||
      (worker.rejectedUntil !== null && (msg.terminal_reason === 'blocking_limit' || msg.terminal_reason === 'five_hour_line_reached')) ||
      (typeof msg.subtype === 'string' && msg.subtype !== 'success');
    const resultText = typeof msg.result === 'string' ? msg.result.trim() : '';
    const rawErrors = Array.isArray(msg.errors) ? (msg.errors as unknown[]).map(String) : [];
    const errors = rawErrors.filter((e) => !e.startsWith('[ede_diagnostic]'));

    if (isError && CLAUDE_MISSING_SESSION.test([msg.startup_failure_reason, resultText, ...rawErrors].join('\n'))) {
      this.rejectSession(worker, CLAUDE_KEEP_SESSION);
      return;
    }
    if (isError && isPoisonedPreviousMessageIdError(rawErrors)) {
      this.rejectSession(worker, CLAUDE_KEEP_SESSION, true);
      return;
    }
    if (attempt) {
      worker.compactAttempt = undefined;
      if (worker.conflictingLimit || msg.api_error_status === 429 || msg.api_error_status === 401 ||
          msg.api_error_status === 403 || msg.terminal_reason === 'blocking_limit' ||
          msg.terminal_reason === 'five_hour_line_reached' || (isError && CLAUDE_AUTH_RE.test(errors.join(' ') || resultText))) {
        worker.recovery.cancel();
        this.finishTurn(worker, 1, errors[0] || resultText || 'Claude 사용량 또는 인증 제한으로 압축 복구를 중단했습니다.');
        return;
      }
      const success = !isError && !worker.cancelled && attempt.status === 'success' && !!attempt.boundary;
      if (worker.cancelled || worker.recovery.state === 'stopped') {
        this.finishTurn(worker, 1, worker.recoveryError || '컨텍스트 복구가 취소되었습니다.');
      } else {
        this.pauseRecoveryTurn(worker);
      }
      attempt.settle({ success, ...attempt.boundary });
      return;
    }
    if (!isError && !worker.emittedAnyAssistantText && resultText && !worker.noticeTexts.has(resultText)) {
      let delta = resultText;
      if (worker.needsSteerSeparator) {
        worker.needsSteerSeparator = false;
        delta = `\n\n${delta}`;
      }
      worker.emittedAnyAssistantText = true;
      this.emit({ type: 'text_delta', adapterId: ADAPTER_ID, tabSessionId: worker.tabSessionId, delta });
    }

    const errText = isError
      ? errors.join('\n') || resultText || `Claude 종료 (${String(msg.subtype || msg.terminal_reason || 'error')})`
      : undefined;

    if (isError) {
      const queuedHumanInput = worker.unstartedMessageUuids.size > 0;
      if (queuedHumanInput) {
        void this.withdrawUnstartedMessages(worker);
      }
      const overflow = terminalOverflow || worker.overflowReported || isContextOverflow(errText) || isContextOverflow(resultText);
      const limitFailure = !msg.terminal_reason || msg.terminal_reason === 'blocking_limit' ||
        msg.terminal_reason === 'five_hour_line_reached' || msg.api_error_status === 429;
      if (limitFailure && worker.rejectedUntil !== null && !worker.conflictingLimit && !overflow &&
          !queuedHumanInput && !worker.cancelled && !CLAUDE_AUTH_RE.test(errText || '') &&
          worker.limitResume.scheduledAt !== null) {
        this.finishTurn(worker, 1, errText, {
          errorClass: 'usage_limit', usageLimitResetAt: new Date(worker.rejectedUntil).toISOString(),
        });
        return;
      }
      worker.limitResume.cancel();
      if (overflow && !worker.delegated && !worker.cancelled && !worker.manualCompact && worker.inTurn &&
          !queuedHumanInput && !worker.conflictingLimit && !worker.rejectedUntil &&
          this.getConfig().contextRecoveryEnabled !== false && this.getConfig().autoCompactEnabled !== false &&
          worker.compactSettings.metrics.isAutoCompactEnabled !== false) {
        worker.recoveryError = errText || 'Claude 컨텍스트 한도를 초과했습니다.';
        if (worker.recovery.handleError('prompt too long')) {
          this.pauseRecoveryTurn(worker);
          return;
        }
      }
      this.finishTurn(worker, 1, errText, overflow ? { errorClass: 'context_overflow' } : undefined);
      return;
    }

    worker.limitResume.cancel();
    worker.rejectedUntil = null;
    // Hold `turn_state: idle` and `done` when a mid-turn `priority: "next"` steer is still queued
    // so the steered follow-up turn streams before a single final `done` is emitted.
    if (worker.unstartedMessageUuids.size > 0) {
      worker.awaitingQueuedSteerResult = true;
      worker.needsSteerSeparator = worker.needsSteerSeparator || worker.emittedAnyAssistantText;
      worker.emittedAnyAssistantText = false;
      worker.streamedTextCounts.clear();
      worker.streamedThinkingCounts.clear();
      worker.assistantTextCounts.clear();
      worker.assistantThinkingCounts.clear();
      worker.emittedTextByMsg.clear();
      worker.emittedThinkingByMsg.clear();
      worker.emittedToolIds.clear();
      worker.blockIndexToItemId.clear();
      worker.noticeTexts.clear();
      worker.turnStartedAt = Date.now();
      return;
    }

    this.finishTurn(worker, 0);
  }

  private emitContextUsage(worker: ClaudeWorkerSession): void {
    const u = worker.streamUsage;
    if (!u) return;
    const totalInput = u.inputTokens + u.cacheCreationTokens + u.cacheReadTokens;
    if (totalInput <= 0) return;
    const used = totalInput + u.outputTokens;
    const size = inferContextWindow(worker.model, worker.reportedContextWindows);
    this.emit({ type: 'usage_delta', adapterId: ADAPTER_ID, tabSessionId: worker.tabSessionId, used, size });
  }

  private finishTurn(
    worker: ClaudeWorkerSession,
    exitCode: number,
    error?: string,
    extra?: { errorClass?: AgentErrorClass; usageLimitResetAt?: string | null; sessionInvalidated?: boolean }
  ): void {
    if (!worker.inTurn && !worker.recoveryError) return;
    worker.recoveryError = undefined;
    worker.inTurn = false;
    worker.activeTurnUuid = null;
    worker.manualCompact = false;
    worker.isCompacting = false;
    worker.awaitingQueuedSteerResult = false;
    worker.needsSteerSeparator = false;
    worker.unstartedMessageUuids.clear();
    this.emit({
      type: 'turn_state',
      adapterId: ADAPTER_ID,
      tabSessionId: worker.tabSessionId,
      phase: 'idle',
    });
    this.emit({
      type: 'done',
      adapterId: ADAPTER_ID,
      tabSessionId: worker.tabSessionId,
      exitCode,
      error,
      ...(extra?.errorClass ? { errorClass: extra.errorClass } : {}),
      ...(extra?.usageLimitResetAt !== undefined ? { usageLimitResetAt: extra.usageLimitResetAt } : {}),
      ...(extra?.sessionInvalidated ? { sessionInvalidated: true } : {}),
    });

    if (extra?.sessionInvalidated) {
      this.evictedSessions.delete(worker.tabSessionId);
    } else if (!worker.closed && this.workers.get(worker.tabSessionId) === worker) {
      this.scheduleWorkerIdleReap(worker);
    }
  }

  closeSession(tabSessionId: string): void {
    this.dispatching.delete(tabSessionId);
    this.closeWorker(tabSessionId, { preserveSession: false });
  }

  closeWorker(tabSessionId: string, opts?: { preserveSession?: boolean }): void {
    const w = this.workers.get(tabSessionId);
    if (!opts?.preserveSession) {
      this.resumeTargets.delete(tabSessionId);
      this.evictedSessions.delete(tabSessionId);
    }
    this.clearPendingInteractionsForTab(tabSessionId);
    if (!w) return;
    if (opts?.preserveSession) {
      this.saveEvictedSession(w);
    }
    this.clearWorkerIdleTimer(w);
    w.closed = true;
    w.recoveryError = undefined;
    w.recovery.dispose();
    w.limitResume.dispose();
    w.inTurn = false;
    w.activeTurnUuid = null;
    this.workers.delete(tabSessionId);
    this.clearWorkerBashTails(w);
    this.textCoalescer.flushTurn(w.currentTurnId);
    this.thinkingCoalescer.flushTurn(w.currentTurnId);
    w.inputQueue.close();
    w.abortController.abort();
    try {
      w.queryRuntime?.close?.();
    } catch {
      // ignore
    }
  }

  dispose(): void {
    this.stopNetworkWatch();
    this.cancelCliLogin();
    for (const sid of [...this.workers.keys()]) {
      this.closeWorker(sid);
    }
    this.evictedSessions.clear();
    this.resumeTargets.clear();
    this.dispatching.clear();
    for (const p of this.pendingPermissions.values()) p.resolve(null);
    this.pendingPermissions.clear();
    for (const q of this.pendingQuestions.values()) q.resolve(null);
    this.pendingQuestions.clear();
    this.textCoalescer.dispose();
    this.thinkingCoalescer.dispose();
  }
}
