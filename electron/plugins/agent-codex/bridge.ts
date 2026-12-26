// CodexAdapter and ProviderSessionManager ports: t3code MIT, © 2026 T3 Tools Inc.; see steerReceipts.ts.
import { networkWatch } from '../agent-core/networkWatch';
import { CodexSteerReceipts, codexSkillMentionText, mentionsCodexSkill, SKILL_MENTION_PATTERN, truncateOnCodePoints } from './steerReceipts';
import { buildFileChangeArtifacts, codexFileChangePatch, type RawFileChange } from './fileChangePatch';
import { describeMcpElicitation, toMcpElicitationResponse } from './mcpElicitation';
import { forkCodexThread, revertCodexThread } from './threadRevert';
import { threadPrompt } from './localPrompt';
import { turnContextEvent } from '../agent-core/turnContext';
import { type ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureJagyaDirs } from '../shared/jagyaPaths.mjs';
import type {
  AgentErrorClass,
  AgentEvent,
  ChatBlock,
  ChatMessage,
  ChatMode,
  ChatStepItem,
  PermissionPrompt,
  QuestionItem,
  SessionMetrics,
  SessionSummary,
  ToolCallItem,
  ToolDeltaSummary,
  TurnHistoryItem,
} from '../../../src/shared/types';
import {
  type AgentModelOption,
  type AgentSendPromptRequest,
  type AgentSendPromptResult,
  type AgentSteerRefusalReason,
  type McpServerInjection,
  safeTruncateUtf16,
  recordedDirective,
  stripInjectedSystemMessages,
} from '../../../src/shared/agentProtocol';
import { FALLBACK_CODEX_MODELS, type CodexPluginConfig } from '../../../src/plugins/agent-codex/types';
import { ORCHESTRATOR_MCP_SERVER_NAME } from '../../../src/plugins/agent-orchestrator/types';
import { ContextRecovery, isContextOverflow, type CompactResult } from '../agent-core/contextRecovery';
import { IdleCompactionScheduler } from '../agent-core/idleCompaction';
import { LimitAutoResumeEngine } from '../agent-core/limitAutoResume';
import { CodexCompactAttempt } from './compactAttempt';
import { TextDeltaCoalescer } from '../agent-core/textDeltaCoalescer';
import { isAlwaysAllowBlockedByPolicy, loadAdminPolicy } from '../shared/adminPolicy';
import type { CodexQuotaService } from './quota';
import {
  buildCodexSpawnEnv,
  CodexAppServerClient,
  CodexRpcError,
  detectCodexCliVersion,
  resolveCodexBinary,
  resolveCodexHome,
} from './rpcClient';
import { CodexUsageLimitTracker, invalidatesCodexResume } from './usageLimitTracker';

function isCodexOverflow(error?: Record<string, unknown>): boolean {
  return error?.codexErrorInfo === 'contextWindowExceeded' || isContextOverflow(error?.codexErrorInfo) || isContextOverflow(error);
}

// Convert only explicit provider retry directives. Unknown formats fail closed (NaN).
function providerRetryAt(error?: Record<string, unknown>, prior?: number): number | undefined {
  if (!error) return prior;
  const headers = error.headers as Record<string, unknown> | undefined;
  const raw = error.retryAfter ?? error.retry_after ?? headers?.['retry-after'] ?? headers?.['Retry-After'];
  const now = Date.now();
  let floor = prior;
  if (error.retryAfterMs != null) {
    const ms = Number(error.retryAfterMs);
    floor = Number.isFinite(ms) && ms >= 0 ? Math.max(floor ?? 0, now + Math.ceil(ms)) : NaN;
  }
  if (raw != null) {
    const text = String(raw).trim();
    const parsed = /^\d+(?:\.\d+)?$/.test(text) ? now + Math.ceil(Number(text) * 1000) :
      text.includes('GMT') ? Date.parse(text) : NaN;
    floor = Math.max(floor ?? 0, parsed);
  }
  return floor === undefined && /retry[- ]after/i.test(String(error.message ?? '')) ? NaN : floor;
}

const ADAPTER_ID = 'agent-codex';
export const DEFAULT_CODEX_IDLE_TTL_MS = 0;
export const VIEWED_CODEX_IDLE_TTL_MS = 0;
type CodexPrompt = AgentSendPromptRequest & { serviceTier?: string };
type CatalogModel = AgentModelOption & { serviceTiers?: unknown[]; defaultServiceTier?: string };
type Usage = Partial<TokenBaseline> & { last?: Partial<TokenBaseline>; total?: Partial<TokenBaseline>; modelContextWindow?: number };
const MAX_EVICTED_THREAD_CACHE = 64;
const CODEX_AUTH_RE = /authentication required|not logged in|please log in|sign in|unauthorized|missing.*token|auth.*expired/i;
const CODEX_AUTH_METHODS = [
  { id: 'codex-login', label: 'ChatGPT · OpenAI 계정으로 Codex CLI 로그인', description: '브라우저에서 공식 `codex login` 완료' },
];

const CODEX_THREAD_CONFIG: Record<string, unknown> = {
  'tools.update_plan.enabled': true,
  mcp_optional_startup_grace_ms: 10_000,
  'features.concurrent_reasoning_summaries': true,
};

/**
 * Builds the `config` object passed to Codex `thread/start` and `thread/resume`,
 * merging per-session `mcp_servers.<name>` overrides with `tool_timeout_sec: 600.0`
 * and `omit_tools_from: ["deferred"]` (ported from t3code CodexAdapterV2 + CAO codex.py).
 */
export function buildCodexThreadConfig(
  mcpServers?: readonly McpServerInjection[]
): Record<string, unknown> {
  const config: Record<string, unknown> = { ...CODEX_THREAD_CONFIG };
  if (!mcpServers || mcpServers.length === 0) return config;

  for (const srv of mcpServers) {
    if (!srv || !srv.name) continue;
    const toolTimeoutSec =
      typeof srv.toolTimeoutSec === 'number' && Number.isFinite(srv.toolTimeoutSec)
        ? srv.toolTimeoutSec
        : 600.0;
    const omitToolsFrom = srv.omitToolsFrom ? [...srv.omitToolsFrom] : ['deferred'];

    if (srv.http) {
      config[`mcp_servers.${srv.name}`] = {
        url: srv.http.url,
        ...(srv.http.headers ? { http_headers: { ...srv.http.headers } } : {}),
        tool_timeout_sec: toolTimeoutSec,
        omit_tools_from: omitToolsFrom,
      };
    } else if (srv.stdio) {
      config[`mcp_servers.${srv.name}`] = {
        command: srv.stdio.command,
        args: [...srv.stdio.args],
        ...(srv.stdio.env ? { env: { ...srv.stdio.env } } : {}),
        tool_timeout_sec: toolTimeoutSec,
        omit_tools_from: omitToolsFrom,
      };
    }
  }
  return config;
}

/**
 * Recognizes Codex `mcpServer/elicitation/request` payloads targeting agy-desk's own
 * internal orchestrator MCP server so `plan` mode can delegate cleanly.
 */
export function isInternalOrchestratorElicitation(
  params: Record<string, unknown>,
  serverName: string = ORCHESTRATOR_MCP_SERVER_NAME
): boolean {
  const candidates = [
    params.serverName,
    params.mcpServer,
    params.server,
    params.server_name,
    params.mcp_server,
  ];
  for (const cand of candidates) {
    if (typeof cand === 'string' && cand.trim() === serverName) {
      return true;
    }
  }
  for (const nested of [params.server, params.mcpServer]) {
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      const name = (nested as Record<string, unknown>).name;
      if (typeof name === 'string' && name.trim() === serverName) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Classifies Codex `-32600` `turn/steer` RPC refusals into typed `AgentSteerRefusalReason`
 * (ported from `agent-orchestrator/codexappserver/steer.go:152-193`) so callers safely
 * downgrade to queue instead of tearing down the active session.
 */
export function classifyCodexSteerRefusal(err: unknown): AgentSteerRefusalReason | null {
  if (!(err instanceof CodexRpcError) || err.code !== -32600) {
    return null;
  }
  if (err.data && typeof err.data === 'object') {
    const data = err.data as Record<string, unknown>;
    const info = data.codexErrorInfo as Record<string, unknown> | undefined;
    if (info && typeof info === 'object' && info.activeTurnNotSteerable) {
      return 'not_steerable';
    }
  }
  const msg = err.message.toLowerCase();
  if (msg.includes('cannot steer') || msg.includes('not steerable') || msg.includes('compact turn')) {
    return 'not_steerable';
  }
  if (
    msg.includes('no active turn to steer') ||
    msg.includes('no active turn') ||
    msg.includes('expectedturnid') ||
    msg.includes('turn mismatch')
  ) {
    return 'turn_conflict';
  }
  return null;
}

export interface CodexRpcClientFactoryOpts {
  cliPath?: string;
  codexHome?: string;
  onNotification: (method: string, params: Record<string, unknown>) => void;
  onServerRequest: (
    method: string,
    params: Record<string, unknown>,
    requestId: string | number,
    signal: AbortSignal
  ) => Promise<unknown>;
  onUnexpectedClose?: (reason: string) => void;
}

interface CodexPolicyMapping {
  approvalPolicy: unknown;
  approvalsReviewer: string;
  sandbox: string;
  sandboxPolicy: Record<string, unknown>;
}

/**
 * Ported from t3code `CodexAdapterV2.ts:851-899`:
 * NEVER uses `approvalPolicy: "never"` in full-access because Codex silently auto-denies
 * MCP elicitations before reaching the client; uses granular policy instead.
 */
function mapChatModeToCodexPolicies(mode: ChatMode, cwd: string, addDirs?: string[]): CodexPolicyMapping {
  const writableRoots = [cwd, ...(addDirs || []).filter((d) => d && fs.existsSync(d))];
  switch (mode) {
    case 'turbo':
      return {
        approvalPolicy: {
          granular: {
            mcp_elicitations: true,
            request_permissions: false,
            rules: false,
            sandbox_approval: false,
            skill_approval: false,
          },
        },
        approvalsReviewer: 'user',
        sandbox: 'danger-full-access',
        sandboxPolicy: { type: 'dangerFullAccess' },
      };
    case 'auto':
      return {
        approvalPolicy: 'on-request',
        approvalsReviewer: 'auto_review',
        sandbox: 'workspace-write',
        sandboxPolicy: { type: 'workspaceWrite', writableRoots },
      };
    case 'accept-edits':
      return {
        approvalPolicy: 'on-request',
        approvalsReviewer: 'user',
        sandbox: 'workspace-write',
        sandboxPolicy: { type: 'workspaceWrite', writableRoots },
      };
    case 'plan':
    case 'strict':
    default:
      return {
        approvalPolicy: 'untrusted',
        approvalsReviewer: 'user',
        sandbox: 'read-only',
        sandboxPolicy: { type: 'readOnly' },
      };
  }
}

interface TokenBaseline {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
}

interface CodexAutomaticTurns {
  children: Map<string, { active: boolean; turnId?: string }>;
  commands: Map<string, { threadId: string; processId?: string }>;
  reasoning: Map<string, string>;
  idleSince?: number;
  idle: IdleCompactionScheduler;
  recovery: ContextRecovery;
  limit: LimitAutoResumeEngine;
  compact?: CodexCompactAttempt;
  params?: Record<string, unknown>;
  metrics?: SessionMetrics;
  unsupported?: boolean;
  disposed?: boolean;
  retryAtMs?: number;
  overflow?: boolean;
  retiredTurns: Set<string>;
  writerUnconfirmed?: boolean;
  limitResetMs?: number;
}

interface ActiveThreadState {
  auto: CodexAutomaticTurns;
  tabSessionId: string;
  threadId: string;
  cwd: string;
  mode: ChatMode;
  model: string;
  mcpConfigKey: string;
  activeTurnId: string | null;
  pendingTurnStart: boolean;
  turnStarted: boolean;
  isCompacting: boolean;
  interrupting: boolean;
  interruptedTurnId?: string;
  startTicket?: symbol;
  usageLimitTracker: CodexUsageLimitTracker;
  emittedFinalTexts: Set<string>;
  activeToolIds: Set<string>;
  fileChangeCache: Map<string, RawFileChange[]>; // itemId -> changes (needed by requestApproval!)
  sessionAllowance: Set<string>;
  latestErrorText: string | null;
  tokenBaseline: TokenBaseline | null;
  invocations: number;
  sessionCumulative: number;
  totalInputForCache: number;
  totalCacheRead: number;
  contextWindow: number;
  lastContextUsed: number;
  pendingToolNames: string[];
  toolDeltaMap: Map<string, { count: number; deltaTokens: number }>;
  recentTurns: TurnHistoryItem[];
  turnStartedAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

interface EvictedCodexThreadState {
  threadId: string;
  cwd: string;
  model: string;
  tokenBaseline: TokenBaseline | null;
  invocations: number;
  sessionCumulative: number;
  totalInputForCache: number;
  totalCacheRead: number;
  contextWindow: number;
  lastContextUsed: number;
  toolDeltaMap: Map<string, { count: number; deltaTokens: number }>;
  recentTurns: TurnHistoryItem[];
}

interface PendingPermission {
  tabSessionId: string;
  resolve: (optionId: string | null) => void;
}

interface PendingQuestion {
  tabSessionId: string;
  resolve: (answers: Record<string, string | string[]> | null) => void;
}

/**
 * Clean Pure-TS L2 harness bridge for OpenAI Codex (`codex app-server --stdio`).
 * Ported from t3code `CodexAdapterV2` + `CodexTurnTokenUsage` + `CodexMcpElicitation`
 * with ZERO Effect-TS and ZERO T3 telemetry/cloud calls.
 */
export class CodexPluginBridge {
  private readonly profileValid: () => boolean;
  private readonly getConfig: () => Readonly<CodexPluginConfig>;
  private readonly emit: (ev: AgentEvent) => void;
  private readonly createClient?: (opts: CodexRpcClientFactoryOpts) => CodexAppServerClient;
  private readonly idleTtlMs: number;
  private readonly idleCompactionDelayMs?: number;
  private readonly recoveryDelayMs?: number;
  private nativeCompactThreshold?: number;
  private quota: CodexQuotaService | null = null;

  private client: CodexAppServerClient | null = null;
  private clientConfigKey = '';
  private cachedSummarySetting: string | null = null;
  private cachedDefaultModel: string | null = null;
  private cachedVersion: string | null = null;
  private readonly modelWindows = new Map<string, number>();

  private contextWindowFor(model: string): number {
    if (model === 'default') {
      model = this.cachedDefaultModel || this.cachedModels?.items.find(item => item.isDefault)?.value || model;
    }
    if (!this.modelWindows.has(model)) this.readModelsCacheFallback();
    return this.modelWindows.get(model) ?? (model === 'gpt-6.3-astra' ? 272_000 : 400_000);
  }

  private cachedModels: { items: CatalogModel[]; fetchedAt: number; spawn?: number } | null = null;
  private activeLoginProc: ChildProcess | null = null;
  private activeLoginPromise: Promise<{ ok: boolean; error?: string }> | null = null;

  private readonly tabToThread = new Map<string, ActiveThreadState>();
  private readonly pendingChildTurns = new Map<string, string>();
  private readonly childThreadToParentTab = new Map<string, string>();
  private readonly viewedTabIds = new Set<string>();
  private readonly receipts = new CodexSteerReceipts();
  private readonly skillNames = new Map<string, Set<string>>();
  private readonly threadToTab = new Map<string, string>();
  private readonly evictedThreads = new Map<string, EvictedCodexThreadState>();
  private readonly resumeTargets = new Map<string, { threadId: string; cwd: string; profile: string }>();
  private readonly dispatching = new Map<string, symbol>();
  private readonly resuming = new Set<string>();
  private readonly closedThreadWaiters = new Map<string, Array<() => void>>();
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  private readonly pendingQuestions = new Map<string, PendingQuestion>();
  private readonly textCoalescer: TextDeltaCoalescer;
  private readonly thinkingCoalescer: TextDeltaCoalescer;

  constructor(opts: {
    getConfig: () => Readonly<CodexPluginConfig>;
    profileValid?: () => boolean;
    emit: (ev: AgentEvent) => void;
    createClient?: (factoryOpts: CodexRpcClientFactoryOpts) => CodexAppServerClient;
    /** Idle thread reclamation timeout in ms (default 2m unviewed / 8m viewed; 0 disables idle reaping). */
    idleTtlMs?: number;
    /** Test-only timer overrides. Never affect a provider's quota reset time. */
    idleCompactionDelayMs?: number;
    recoveryDelayMs?: number;
  }) {
    this.getConfig = opts.getConfig;
    this.profileValid = opts.profileValid ?? (() => true);
    this.emit = opts.emit;
    this.createClient = opts.createClient;
    this.idleCompactionDelayMs = opts.idleCompactionDelayMs;
    this.recoveryDelayMs = opts.recoveryDelayMs;
    this.idleTtlMs =
      typeof opts.idleTtlMs === 'number' && Number.isFinite(opts.idleTtlMs) && opts.idleTtlMs >= 0
        ? opts.idleTtlMs
        : DEFAULT_CODEX_IDLE_TTL_MS;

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

  attachQuotaService(quota: CodexQuotaService): void {
    this.quota = quota;
  }

  private emitAuthRequired(tabSessionId: string): void {
    this.emit({
      type: 'auth_required',
      adapterId: ADAPTER_ID,
      tabSessionId,
      title: 'Codex CLI 로그인 필요',
      mode: 'acp',
      message:
        '로컬 Codex CLI 로그인이 필요합니다. 아래 버튼을 누르면 브라우저에서 공식 `codex login`을 바로 완료할 수 있습니다.',
      methods: CODEX_AUTH_METHODS,
    });
  }

  async startCliLogin(): Promise<{ ok: boolean; error?: string }> {
    if (this.activeLoginPromise) return this.activeLoginPromise;

    const cfg = this.getConfig();
    const bin = resolveCodexBinary(cfg.cliPath);

    this.activeLoginPromise = new Promise<{ ok: boolean; error?: string }>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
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
        proc = spawn(bin, ['login'], {
          cwd: os.homedir(),
          env: buildCodexSpawnEnv({ codexHome: cfg.codexHome }),
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (err) {
        finish({
          ok: false,
          error:
            err instanceof Error && /ENOENT/i.test(err.message)
              ? 'Codex CLI(`codex`)가 설치되어 있지 않습니다. `npm install -g @openai/codex` 또는 ChatGPT 앱 설치 후 다시 시도해 주세요.'
              : err instanceof Error
                ? err.message
                : 'codex login 실행에 실패했습니다.',
        });
        return;
      }

      this.activeLoginProc = proc;
      timer = setTimeout(() => {
        try {
          proc.kill('SIGTERM');
        } catch {
          // ignore
        }
        finish({ ok: false, error: '로그인 대기 시간이 초과되었습니다 (3분). 다시 시도해 주세요.' });
      }, 180_000);

      proc.stderr?.resume();
      proc.stdout?.resume();
      proc.on('error', (err) => {
        const msg = /ENOENT/i.test(err.message)
          ? 'Codex CLI(`codex`)가 설치되어 있지 않습니다. `npm install -g @openai/codex` 또는 ChatGPT 앱 설치 후 다시 시도해 주세요.'
          : err.message;
        finish({ ok: false, error: msg });
      });
      proc.on('close', (code) => {
        if (code === 0) {
          this.cachedVersion = null;
          this.cachedModels = null;
          this.client?.dispose();
          this.client = null;
          void this.quota?.fetchLiveQuota(true);
          this.emit({ type: 'auth_cleared', adapterId: ADAPTER_ID, tabSessionId: '' });
          finish({ ok: true });
        } else {
          finish({ ok: false, error: code === null ? '로그인을 취소했습니다.' : `Codex CLI 로그인이 완료되지 않았습니다 (code ${code ?? 1}).` });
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

  private clientReaders = 0;

  retainClient(): () => void {
    this.clientReaders++;
    return () => {
      this.clientReaders--;
      this.releaseIdleClientIfUnused();
    };
  }

  getClient(): CodexAppServerClient {
    const cfg = this.getConfig();
    const key = `${cfg.cliPath || ''}\0${cfg.codexHome || ''}`;
    if (this.client && this.clientConfigKey === key) {
      return this.client;
    }
    if (this.client) {
      for (const state of this.tabToThread.values()) {
        this.disposeAutomation(state);
        this.clearThreadIdleTimer(state);
        this.clearPendingInteractionsForTab(state.tabSessionId);
        if (state.activeTurnId || state.pendingTurnStart) {
          this.emit({ type: 'done', adapterId: ADAPTER_ID, tabSessionId: state.tabSessionId,
            exitCode: 1, error: 'Codex 프로필이 변경되어 현재 요청을 중단했습니다. 원래 프로필에서 이어가세요.' });
        }
      }
      this.tabToThread.clear();
      this.threadToTab.clear();
      this.evictedThreads.clear();
      const previousClient = this.client;
      this.client = null;
      previousClient.dispose();
    }
    this.pendingChildTurns.clear();
    this.skillNames.clear();
    if (this.clientConfigKey !== key) this.cachedModels = null;
    this.nativeCompactThreshold = undefined;
    if (this.clientConfigKey !== key) this.modelWindows.clear();
    this.clientConfigKey = key;
    this.cachedSummarySetting = null;
    this.cachedDefaultModel = null;
    let client: CodexAppServerClient;
    const clientOpts: CodexRpcClientFactoryOpts = {
      cliPath: cfg.cliPath || undefined,
      codexHome: cfg.codexHome || undefined,
      onNotification: (method, params) => {
        if (this.client === client) this.handleNotification(method, params);
      },
      onServerRequest: (method, params, reqId, signal) => this.client === client
        ? this.handleServerRequest(method, params, reqId, signal)
        : Promise.reject(new Error('Codex 세션이 종료되었습니다.')),
      onUnexpectedClose: (reason) => {
        if (this.client !== client) return;
        for (const state of [...this.tabToThread.values()]) {
          this.clearThreadIdleTimer(state);
          this.disposeAutomation(state);
          this.clearPendingInteractionsForTab(state.tabSessionId);
          this.saveEvictedThread(state);
          if (state.activeTurnId || state.pendingTurnStart) {
            state.activeTurnId = null;
            state.pendingTurnStart = false;
            state.turnStarted = false;
            state.isCompacting = false;
            this.emit({
              type: 'turn_state',
              adapterId: ADAPTER_ID,
              tabSessionId: state.tabSessionId,
              phase: 'idle',
            });
            this.emit({
              type: 'done',
              adapterId: ADAPTER_ID,
              tabSessionId: state.tabSessionId,
              exitCode: 1,
              error: reason,
            });
          }
        }
        this.tabToThread.clear();
        this.threadToTab.clear();
      },
    };
    client = this.createClient ? this.createClient(clientOpts) : new CodexAppServerClient(clientOpts);
    this.client = client;
    return client;
  }

  detectVersion(): string {
    if (this.cachedVersion !== null) return this.cachedVersion;
    const cfg = this.getConfig();
    this.cachedVersion = detectCodexCliVersion(cfg.cliPath, cfg.codexHome);
    return this.cachedVersion;
  }

  async listModels(force = false): Promise<CatalogModel[]> {
    if (!force && this.cachedModels && (!this.client?.spawnedAtMs || this.client.spawnedAtMs === this.cachedModels.spawn) && Date.now() - this.cachedModels.fetchedAt < 300_000) {
      return this.cachedModels.items;
    }
    try {
      const client = this.getClient();
      await client.ensureStarted();
      const spawn = client.spawnedAtMs;
      const cache = path.join(resolveCodexHome(this.getConfig().codexHome), 'models_cache.json');
      while (spawn && Date.now() - spawn < 3_000) {
        try {
          const data = JSON.parse(await fs.promises.readFile(cache, 'utf8'));
          if (Date.parse(data.fetched_at) >= spawn) break;
        } catch { /* Refresh may not have created the file yet. */ }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      const collected: CatalogModel[] = [];
      const seen = new Set<string>();
      let cursor: string | undefined;

      for (let page = 0; page < 4; page++) {
        const resp = (await client.request(
          'model/list',
          cursor ? { cursor } : {},
          10_000
        )) as {
          data?: Array<{
            id?: string;
            slug?: string;
            model?: string;
            contextWindow?: number;
            context_window?: number;
            displayName?: string;
            name?: string;
            description?: string;
            hidden?: boolean;
            isDefault?: boolean;
            serviceTiers?: unknown[];
            additionalSpeedTiers?: string[];
            defaultServiceTier?: string;
            supportedReasoningEfforts?: Array<string | { effort?: string; reasoningEffort?: string }>;
            defaultReasoningEffort?: string;
          }>;
          nextCursor?: string | null;
        };

        for (const m of resp?.data || []) {
          if (m.hidden === true) continue;
          const val = String(m.slug || m.id || m.model || '').trim();
          if (!val || val === 'default' || seen.has(val)) continue;
          seen.add(val);
          const window = m.contextWindow ?? m.context_window;
          if (window && Number.isSafeInteger(window) && window > 0) this.modelWindows.set(val, window);
          const efforts = Array.isArray(m.supportedReasoningEfforts)
            ? m.supportedReasoningEfforts
                .map((e) => (typeof e === 'string' ? e : String(e?.reasoningEffort || e?.effort || '')))
                .map((e) => e.trim().toLowerCase())
                .filter((e) => Boolean(e) && e !== 'default')
            : undefined;
          const displayLabel = String(m.displayName || m.name || val);
          collected.push({
            value: val,
            label: displayLabel,
            description: m.description || undefined,
            ...(m.isDefault ? { isDefault: true } : {}),
            supportedEfforts: efforts && efforts.length > 0 ? efforts : undefined,
            serviceTiers: m.serviceTiers?.length ? m.serviceTiers : m.additionalSpeedTiers,
            defaultServiceTier: m.defaultServiceTier,
            defaultEffort: m.defaultReasoningEffort || undefined,
          });
        }
        if (!resp?.nextCursor) break;
        cursor = resp.nextCursor;
      }

      if (collected.length > 0) {
        this.cachedModels = { items: collected, spawn, fetchedAt: Date.now() };
        return collected;
      }
    } catch {
      // Fallback to local models_cache.json
      const fromCache = this.readModelsCacheFallback();
      if (fromCache.length > 0) {
        this.cachedModels = { items: fromCache, fetchedAt: Date.now() };
        return fromCache;
      }
    }
    return FALLBACK_CODEX_MODELS;
  }

  private readModelsCacheFallback(): CatalogModel[] {
    const out: CatalogModel[] = [];
    try {
      const cachePath = path.join(resolveCodexHome(this.getConfig().codexHome), 'models_cache.json');
      if (!fs.existsSync(cachePath)) return out;
      const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as {
        models?: Array<{
          slug?: string;
          context_window?: number;
          display_name?: string;
          visibility?: string;
          priority?: number;
          default_reasoning_level?: string;
          service_tiers?: unknown[];
          additional_speed_tiers?: string[];
          default_service_tier?: string;
          supported_reasoning_levels?: Array<string | { effort?: string; reasoningEffort?: string }>;
        }>;
      };
      const rawModels = [...(parsed?.models || [])].sort(
        (a, b) => (a.priority ?? 999) - (b.priority ?? 999)
      );
      const seen = new Set<string>();
      for (const m of rawModels) {
        if (m.visibility === 'hide') continue;
        const slug = String(m.slug || '').trim();
        if (!slug || slug === 'default' || seen.has(slug)) continue;
        seen.add(slug);
        const window = m.context_window;
        if (window && Number.isSafeInteger(window) && window > 0 && !this.modelWindows.has(slug)) {
          this.modelWindows.set(slug, window);
        }
        const efforts = Array.isArray(m.supported_reasoning_levels)
          ? m.supported_reasoning_levels
              .map((e) => (typeof e === 'string' ? e : String(e?.reasoningEffort || e?.effort || '')))
              .map((e) => e.trim().toLowerCase())
              .filter((e) => Boolean(e) && e !== 'default')
          : undefined;
        out.push({
          value: slug,
          label: String(m.display_name || slug),
          ...(out.length === 0 ? { isDefault: true } : {}),
          supportedEfforts: efforts && efforts.length > 0 ? efforts : undefined,
          serviceTiers: m.service_tiers?.length ? m.service_tiers : m.additional_speed_tiers,
          defaultServiceTier: m.default_service_tier,
          defaultEffort: m.default_reasoning_level || undefined,
        });
      }
    } catch {
      // ignore
    }
    return out;
  }

  async listSessions(limit = 30): Promise<SessionSummary[]> {
    try {
      const client = this.getClient();
      await client.ensureStarted();
      const resp = (await client.request(
        'thread/list',
        { limit: Math.min(limit, 60), sortKey: 'updated_at', sortDirection: 'desc' },
        10_000
      )) as {
        data?: Array<{
          id?: string;
          name?: string | null;
          preview?: string | null;
          cwd?: string | null;
          updatedAt?: number | string | null;
          model?: string | null;
        }>;
      };
      const items: SessionSummary[] = [];
      for (const t of resp?.data || []) {
        if (!t.id) continue;
        const rawUpdated = t.updatedAt;
        const ts =
          typeof rawUpdated === 'number'
            ? rawUpdated > 1e12
              ? rawUpdated
              : rawUpdated * 1000
            : typeof rawUpdated === 'string'
              ? Date.parse(rawUpdated)
              : Date.now();
        const cwd = t.cwd || '';
        const rawTitle = stripInjectedSystemMessages(t.name || t.preview || '').replace(/\s+/g, ' ').trim();
        const title = rawTitle || t.id.slice(0, 8);
        items.push({
          adapterId: ADAPTER_ID,
          conversationId: t.id,
          source: 'cli',
          title: safeTruncateUtf16(title, 48),
          projectId: cwd || 'codex',
          projectLabel: cwd ? path.basename(cwd).normalize('NFC') : 'Codex',
          cwd: cwd || undefined,
          updatedAt: Number.isNaN(ts) ? Date.now() : ts,
          currentContext: 0,
          model: t.model || 'codex',
        });
      }
      return items;
    } catch {
      return [];
    }
  }

  async loadSession(threadId: string): Promise<{ messages: ChatMessage[]; metrics: SessionMetrics | null }> {
    try {
      const client = this.getClient();
      await client.ensureStarted();
      const resp = (await client.request(
        'thread/read',
        { threadId, includeTurns: true },
        15_000
      )) as {
        tokenUsage?: Usage;
        thread?: {
          id?: string;
          model?: string;
          path?: string;
          tokenUsage?: Usage;
          turns?: Array<{
            id?: string;
            tokenUsage?: Usage;
            startedAt?: number;
            items?: Array<Record<string, unknown>>;
          }>;
        };
      };
      const messages: ChatMessage[] = [];
      let directive: string | undefined;
      for (const turn of resp?.thread?.turns || []) {
        directive = undefined;
        const ts = typeof turn.startedAt === 'number' ? (turn.startedAt > 1e12 ? turn.startedAt : turn.startedAt * 1000) : Date.now();
        const blocks: ChatBlock[] = [];
        const tools: ToolCallItem[] = [];
        let assistantText = '';
        let thinkingText = '';

        for (const item of turn.items || []) {
          const iType = String(item.type || '');
          if (iType === 'userMessage') {
            const content = Array.isArray(item.content) ? (item.content as Array<Record<string, unknown>>) : [];
            const rawText = content
              .map((c) => (typeof c.text === 'string' ? c.text : ''))
              .filter(Boolean)
              .join('\n');
            directive = recordedDirective(rawText);
            const txt = stripInjectedSystemMessages(rawText);
            const images = content.flatMap(c => {
              const source = c.type === 'localImage' ? c.path : c.type === 'image' ? c.url ?? c.fileId : undefined;
              return typeof source === 'string' && source ? [source] : [];
            });
            if (txt || images.length) {
              messages.push({
                ...(images.length ? { images } : {}),
                id: String(item.id || `u-${messages.length}`),
                role: 'user',
                text: txt,
                createdAt: ts,
              });
            }
          } else if (iType === 'agentMessage' && typeof item.text === 'string' && item.text) {
            assistantText = assistantText ? `${assistantText}\n\n${item.text}` : item.text;
            blocks.push({ id: String(item.id || `tx-${blocks.length}`), type: 'text', text: item.text });
          } else if (iType === 'reasoning') {
            const sum = Array.isArray(item.summary) ? item.summary.join('\n\n') : '';
            const cont = Array.isArray(item.content) ? item.content.join('\n\n') : '';
            const txt = (sum || cont).trim();
            if (txt) {
              thinkingText += txt;
              blocks.push({ id: String(item.id || `th-${blocks.length}`), type: 'thinking', text: txt, startedAt: ts, endedAt: ts });
            }
          } else if (iType === 'commandExecution' || iType === 'fileChange' || iType === 'mcpToolCall' || iType === 'webSearch' || iType === 'imageView' || iType === 'imageGeneration' || iType === 'collabAgentToolCall' || iType === 'subAgentActivity') {
            const tc = this.buildToolCallItem(item, 'done');
            tools.push(tc);
            blocks.push({ id: `tb-${tc.id}`, type: 'tool', tool: tc });
          }
        }

        if (blocks.length > 0) {
          messages.push({
            id: String(turn.id || `a-${messages.length}`),
            role: 'assistant',
            text: assistantText,
            thinking: thinkingText || undefined,
            tools: tools.length > 0 ? tools : undefined,
            blocks,
            createdAt: ts,
            endedAt: ts,
          });
        }
      }
      const last = messages.at(-1);
      if (last?.role === 'assistant') {
        const systemPrompt = await threadPrompt(resolveCodexHome(this.getConfig().codexHome), threadId, resp.thread?.path);
        if (systemPrompt || directive) last.turnContext = { fromTranscript: true, systemPrompt, directive, append: '', servers: [] };
      }
      const turns = resp.thread?.turns ?? [];
      const usage = resp.tokenUsage ?? resp.thread?.tokenUsage ?? [...turns].reverse().find(t => t.tokenUsage)?.tokenUsage;
      const model = resp.thread?.model || this.cachedDefaultModel || 'default';
      let metrics = this.getStateByThread(threadId)?.auto.metrics ?? null;
      if (usage) {
        const total = usage.total ?? usage;
        const call = usage.last ?? total;
        const input = call.inputTokens ?? 0;
        const cached = call.cachedInputTokens ?? 0;
        const output = call.outputTokens ?? 0;
        const used = call.totalTokens ?? input + output;
        const win = usage.modelContextWindow || this.contextWindowFor(model);
        metrics = {
          conversationId: threadId, model, invocations: turns.length,
          currentContext: used, contextWindow: win, usedPct: 100 * used / win,
          lastCacheRead: cached, lastInputTokens: Math.max(0, input - cached),
          lastCacheHitPct: input ? 100 * cached / input : 0, lastCallAt: last?.createdAt ?? null,
          lastTurnTokens: Math.max(0, used - cached), lastTurnCalls: 1, lastTurnOutput: output, tokPerSec: null,
          sessionCumulative: total.totalTokens ?? (total.inputTokens ?? 0) + (total.outputTokens ?? 0),
          overallCacheHitPct: total.inputTokens ? 100 * (total.cachedInputTokens ?? 0) / total.inputTokens : 0,
          toolDeltas: [], recentTurns: [], quotaBuckets: [], quotaUpdatedAt: null,
        };
      }
      return { messages: messages.slice(-80), metrics };
    } catch {
      return { messages: [], metrics: null };
    }
  }

  respondPermission(tabSessionId: string, requestId: string, optionId: string | null): boolean {
    const p = this.pendingPermissions.get(requestId);
    if (p?.tabSessionId !== tabSessionId) return false;
    this.pendingPermissions.delete(requestId);
    p.resolve(optionId);
    return true;
  }

  respondQuestion(tabSessionId: string, requestId: string, answers: Record<string, string | string[]> | null): boolean {
    const q = this.pendingQuestions.get(requestId);
    if (q?.tabSessionId !== tabSessionId) return false;
    this.pendingQuestions.delete(requestId);
    q.resolve(answers);
    return true;
  }

  getActiveTurnId(tabSessionId: string): string | null {
    const state = this.tabToThread.get(tabSessionId);
    if (!state || !state.turnStarted || !state.activeTurnId) return null;
    return state.activeTurnId;
  }

  busyForLogin(): boolean {
    return this.dispatching.size > 0 || this.resuming.size > 0 ||
      this.pendingPermissions.size > 0 || this.pendingQuestions.size > 0 ||
      [...this.tabToThread.values()].some(s => s.activeTurnId || s.pendingTurnStart || s.isCompacting);
  }

  getActiveThreadCount(): number {
    return this.tabToThread.size;
  }

  private makeThread(base: Omit<ActiveThreadState, 'auto'>): ActiveThreadState {
    const state: ActiveThreadState = {
      ...base,
      auto: {
        children: new Map(), commands: new Map(), reasoning: new Map(),
        retiredTurns: new Set(),
        idle: new IdleCompactionScheduler({
          delayMs: this.idleCompactionDelayMs,
          canRun: () => this.canAutomate(state) && this.idleEnabled(state),
          compact: async signal => { await this.startCompact(state, signal, true); },
        }),
        recovery: new ContextRecovery({
          delayMs: this.recoveryDelayMs,
          canRun: () => this.canAutomate(state) && !state.auto.unsupported && this.getConfig().contextRecoveryEnabled !== false,
          compact: signal => this.startCompact(state, signal, false),
          resume: (message, signal) => this.continueTurn(state, message, signal),
          onState: () => this.publishAutomation(state),
        }),
        limit: new LimitAutoResumeEngine({
          canRun: () => this.canAutomate(state) && this.getConfig().limitAutoResumeEnabled !== false,
          resume: signal => this.continueTurn(state, 'Please continue from where you left off.', signal),
          onScheduled: () => this.publishAutomation(state),
        }),
      },
    };
    return state;
  }

  private canAutomate(state: ActiveThreadState): boolean {
    const cfg = this.getConfig();
    return !this.resuming.has(state.threadId) && this.tabToThread.get(state.tabSessionId) === state && this.threadToTab.get(state.threadId) === state.tabSessionId &&
      !!state.auto.params && !!this.client?.isAlive &&
      this.clientConfigKey === `${cfg.cliPath || ''}\0${cfg.codexHome || ''}` &&
      !state.auto.disposed && !state.auto.writerUnconfirmed && !state.auto.compact && !state.interrupting && !state.activeTurnId &&
      !state.pendingTurnStart && !state.turnStarted && !state.isCompacting && !this.hasPendingInteraction(state.tabSessionId) && this.profileValid();
  }

  private idleEnabled(state: ActiveThreadState): boolean {
    return this.getConfig().idleCompactionEnabled !== false && !state.auto.unsupported;
  }

  private publishAutomation(state: ActiveThreadState, current?: SessionMetrics): void {
    const auto = state.auto;
    if (auto.disposed || this.tabToThread.get(state.tabSessionId) !== state) return;
    // A fresh thread can hit the five-hour cap before its first token-usage update.
    const metrics: SessionMetrics = current ?? auto.metrics ?? {
      conversationId: state.threadId, model: state.model, invocations: state.invocations,
      currentContext: state.lastContextUsed, contextWindow: state.contextWindow,
      usedPct: state.contextWindow > 0 ? 100 * state.lastContextUsed / state.contextWindow : 0,
      lastCacheRead: 0, lastInputTokens: 0, lastCacheHitPct: 0, lastCallAt: null,
      lastTurnTokens: 0, lastTurnCalls: 0, lastTurnOutput: 0, tokPerSec: null,
      sessionCumulative: state.sessionCumulative, overallCacheHitPct: 0, toolDeltas: [],
      recentTurns: state.recentTurns, quotaBuckets: [], quotaUpdatedAt: null,
    };
    const threshold = this.nativeCompactThreshold;
    auto.metrics = {
      ...metrics,
      ...(threshold && threshold <= state.contextWindow
        ? { autoCompactThreshold: threshold, isAutoCompactEnabled: true } : {}),
      idleCompactionEnabled: this.idleEnabled(state),
      compactRecoveryState: auto.compact?.idle ? 'idle_compacting' : auto.recovery.state,
      limitAutoResumeAt: auto.limit.scheduledAt,
    };
    this.emit({ type: 'metrics', adapterId: ADAPTER_ID, tabSessionId: state.tabSessionId, metrics: auto.metrics });
  }

  private retireTurn(state: ActiveThreadState, id?: string | null): void {
    if (!id) return;
    const recent = state.auto.retiredTurns;
    recent.add(id);
    if (recent.size > 32) recent.delete(recent.values().next().value!);
  }

  private blockUnconfirmedWriter(state: ActiveThreadState): void {
    if (state.auto.disposed || state.auto.writerUnconfirmed) return;
    state.auto.writerUnconfirmed = true;
    state.auto.recovery.cancel();
    state.auto.idle.cancel();
    state.auto.limit.cancel();
    this.emit({ type: 'notice', tabSessionId: state.tabSessionId, adapterId: ADAPTER_ID, level: 'warn',
      text: 'Codex의 이전 요청 종료를 확인하지 못했습니다. 중복 전송을 막았습니다. 기존 대화를 다시 열어 주세요.' });
  }

  private async startCompact(state: ActiveThreadState, signal: AbortSignal, idle: boolean): Promise<CompactResult> {
    if (!this.client || signal.aborted || !this.canAutomate(state)) return { success: false };
    const auto = state.auto;
    const attempt = new CodexCompactAttempt(
      this.client, state.threadId, state.lastContextUsed, signal,
      unsupported => {
        if (unsupported) auto.unsupported = true;
        if (!idle) auto.recovery.cancel();
      }, idle,
    );
    auto.compact = attempt;
    attempt.start();
    this.publishAutomation(state);
    try {
      return await attempt.result;
    } finally {
      if (auto.compact === attempt) {
        this.retireTurn(state, attempt.id);
        if (attempt.unconfirmedWriter) this.blockUnconfirmedWriter(state);
        auto.compact = undefined;
      }
      if (!auto.disposed) {
        this.publishAutomation(state);
        this.scheduleThreadIdleReap(state);
      }
    }
  }

  private async continueTurn(state: ActiveThreadState, message: string, signal: AbortSignal): Promise<void> {
    // Reuse only the successful writer's policy/model/cwd. Do not cache or resend the
    // user's images or prompt, change profiles or create a new thread to bypass a limit.
    if (signal.aborted || !this.canAutomate(state) || !this.client) return;
    this.clearThreadIdleTimer(state);
    const params = { ...state.auto.params, input: [{ type: 'text', text: truncateOnCodePoints(message, message.length) }] };
    try {
      await this.startTurn(state, this.client, params);
    } catch (error) {
      if (!state.auto.disposed && !state.activeTurnId) {
        state.pendingTurnStart = false;
        this.scheduleThreadIdleReap(state);
        this.emit({ type: 'notice', tabSessionId: state.tabSessionId, level: 'warn',
          text: 'Codex 자동 계속을 시작하지 못했습니다. 직접 확인해 주세요.' });
      }
      throw error;
    }
  }

  private warnUndelivered(state: ActiveThreadState, threadId: string) {
    const dropped = this.receipts.drain(threadId);
    if (dropped.length) this.emit({ type: 'notice', adapterId: ADAPTER_ID, tabSessionId: state.tabSessionId,
      level: 'warn', text: '추가 메시지 ' + dropped.length + '건의 전달을 확인하지 못했습니다. 다시 보내 주세요.' });
  }

  private disposeAutomation(state: ActiveThreadState): void {
    const auto = state.auto;
    this.warnUndelivered(state, state.threadId);
    for (const id of auto.children.keys()) {
      this.warnUndelivered(state, id);
      this.childThreadToParentTab.delete(id);
    }
    auto.disposed = true;
    auto.idle.dispose();
    auto.recovery.dispose();
    auto.limit.dispose();
    auto.compact?.dispose();
  }

  cancelAutoResume(tabSessionId: string, at?: number): void {
    const state = this.tabToThread.get(tabSessionId);
    if (state && typeof at === 'number' && state.auto.limit.scheduledAt === at) state.auto.limit.cancel();
  }

  onConfigChanged(): void {
    const cfg = this.getConfig();
    const changedProfile = this.clientConfigKey !== `${cfg.cliPath || ''}\0${cfg.codexHome || ''}`;
    for (const state of this.tabToThread.values()) {
      const auto = state.auto;
      if (changedProfile || !this.idleEnabled(state) ||
          state.lastContextUsed < Math.max(100_000, cfg.idleCompactionMinTokens ?? 200_000)) auto.idle.cancel();
      if (changedProfile || cfg.contextRecoveryEnabled === false) auto.recovery.cancel();
      if (changedProfile || cfg.limitAutoResumeEnabled === false) auto.limit.cancel();
      if (changedProfile) auto.params = undefined;
      this.publishAutomation(state);
    }
  }

  private onTerminalTurn(state: ActiveThreadState, turnId: string | null, status: string,
                         errorClass: AgentErrorClass | undefined, resetMs: number | null): void {
    if (!turnId || !this.canAutomate(state)) return;
    const cfg = this.getConfig();
    const auto = state.auto;
    if (errorClass === 'usage_limit' && resetMs && cfg.limitAutoResumeEnabled !== false) {
      auto.limitResetMs = resetMs;
      auto.limit.schedule({ status: 'rejected', rateLimitType: 'five_hour', resetMs, retryAtMs: auto.retryAtMs });
    } else if (errorClass === 'context_overflow' && !auto.unsupported && cfg.contextRecoveryEnabled !== false) {
      auto.recovery.handleError('context_length_exceeded');
    } else if (status === 'completed' && !errorClass && this.idleEnabled(state)) {
      auto.idle.schedule({
        turnId, tokens: Math.min(state.lastContextUsed, state.contextWindow),
        minTokens: cfg.idleCompactionMinTokens,
      });
    }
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

  private clearThreadIdleTimer(state: ActiveThreadState): void {
    if (state.idleTimer) {
      clearTimeout(state.idleTimer);
      state.idleTimer = null;
    }
  }

  private saveEvictedThread(state: ActiveThreadState): void {
    if (!state.threadId) return;
    this.evictedThreads.delete(state.tabSessionId);
    this.evictedThreads.set(state.tabSessionId, {
      threadId: state.threadId,
      cwd: state.cwd,
      model: state.model,
      tokenBaseline: state.tokenBaseline ? { ...state.tokenBaseline } : null,
      invocations: state.invocations,
      sessionCumulative: state.sessionCumulative,
      totalInputForCache: state.totalInputForCache,
      totalCacheRead: state.totalCacheRead,
      contextWindow: state.contextWindow,
      lastContextUsed: state.lastContextUsed,
      toolDeltaMap: new Map(
        Array.from(state.toolDeltaMap.entries()).map(([k, v]) => [k, { count: v.count, deltaTokens: v.deltaTokens }])
      ),
      recentTurns: [...state.recentTurns],
    });
    while (this.evictedThreads.size > MAX_EVICTED_THREAD_CACHE) {
      const oldestKey = this.evictedThreads.keys().next().value;
      if (!oldestKey) break;
      this.evictedThreads.delete(oldestKey);
    }
  }

  private hasPendingBackgroundWork(state: ActiveThreadState): boolean {
    const { recovery, limit, compact, children, commands, writerUnconfirmed } = state.auto;
    return !!(state.activeTurnId || state.pendingTurnStart || state.turnStarted || state.isCompacting ||
      state.interrupting || writerUnconfirmed || compact || commands.size || [...children.values()].some(c => c.active) ||
      this.dispatching.has(state.tabSessionId) || this.resuming.has(state.threadId) ||
      this.hasPendingInteraction(state.tabSessionId) || limit.scheduledAt != null ||
      recovery.state === 'waiting' || recovery.state === 'compacting');
  }

  private releaseIdle(state: ActiveThreadState) {
    if (this.hasPendingBackgroundWork(state)) return false;
    void this.closeSession(state.tabSessionId, { preserveSession: true }).then(() => this.releaseIdleClientIfUnused());
    return true;
  }

  private readonly stopNetworkWatch = networkWatch.subscribe(() => {
    if (!this.tabToThread.size) return;
    for (const state of this.tabToThread.values()) this.releaseIdle(state);
    // On a send-time check, do not reuse the stale process while unsubscribe is in flight.
    this.releaseIdleClientIfUnused();
  });

  setTabViewed(tab: string, viewed: boolean) {
    if (viewed) this.viewedTabIds.add(tab);
    else this.viewedTabIds.delete(tab);
    const state = this.tabToThread.get(tab);
    if (state?.idleTimer) this.scheduleThreadIdleReap(state);
  }

  private scheduleThreadIdleReap(state: ActiveThreadState): void {
    this.clearThreadIdleTimer(state);
    if (this.idleTtlMs <= 0 || state.activeTurnId || state.pendingTurnStart || state.turnStarted) return;
    const ttl = VIEWED_CODEX_IDLE_TTL_MS > 0 && this.idleTtlMs === DEFAULT_CODEX_IDLE_TTL_MS && this.viewedTabIds.has(state.tabSessionId)
      ? VIEWED_CODEX_IDLE_TTL_MS : this.idleTtlMs;
    state.auto.idleSince ??= Date.now();
    state.idleTimer = setTimeout(() => {
      state.idleTimer = null;
      if (this.tabToThread.get(state.tabSessionId) !== state) return;
      if (!this.releaseIdle(state)) {
        state.auto.idleSince = undefined;
        this.scheduleThreadIdleReap(state);
      }
    }, Math.max(1, state.auto.idleSince + ttl - Date.now()));
    state.idleTimer.unref?.();
  }

  async closeSession(tabSessionId: string, opts?: { preserveSession?: boolean }): Promise<void> {
    if (!opts?.preserveSession) {
      this.viewedTabIds.delete(tabSessionId);
      this.dispatching.delete(tabSessionId);
      this.resumeTargets.delete(tabSessionId);
      this.evictedThreads.delete(tabSessionId);
    }
    this.clearPendingInteractionsForTab(tabSessionId);

    const state = this.tabToThread.get(tabSessionId);
    if (!state) return;

    this.clearThreadIdleTimer(state);
    this.disposeAutomation(state);
    if (opts?.preserveSession) {
      this.saveEvictedThread(state);
    }
    this.tabToThread.delete(tabSessionId);
    if (this.threadToTab.get(state.threadId) === tabSessionId) {
      this.threadToTab.delete(state.threadId);
    }
    const activeTurnId = state.activeTurnId;
    if (activeTurnId) {
      const turnKey = `${tabSessionId}::${activeTurnId}`;
      this.textCoalescer.flushTurn(turnKey);
      this.thinkingCoalescer.flushTurn(turnKey);
    }
    state.activeTurnId = null;
    state.pendingTurnStart = false;
    state.turnStarted = false;
    state.isCompacting = false;
    state.activeToolIds.clear();
    state.fileChangeCache.clear();

    const client = this.client;
    if (!client || !client.isAlive) return;
    if (activeTurnId && state.interruptedTurnId !== activeTurnId) {
      try {
        await client.request('turn/interrupt', { threadId: state.threadId, turnId: activeTurnId }, 2_500);
      } catch {
        // Best-effort interrupt before unsubscribe
      }
    }
    if (this.client !== client || this.threadToTab.has(state.threadId) || this.resuming.has(state.threadId)) return;
    try {
      await client.request('thread/unsubscribe', { threadId: state.threadId }, 5_000);
    } catch {
      // Best-effort unload (thread may already be unloaded or server closed)
    }
  }

  async cancelTurn(tabSessionId: string): Promise<void> {
    this.dispatching.delete(tabSessionId);
    const state = this.tabToThread.get(tabSessionId);
    if (!state) return;
    state.auto.idle.cancel();
    state.auto.recovery.cancel();
    state.auto.limit.cancel();
    if (!state.activeTurnId) {
      if (state.pendingTurnStart) state.interrupting = true;
      return;
    }
    state.interrupting = true;
    if (state.interruptedTurnId === state.activeTurnId) return;
    state.interruptedTurnId = state.activeTurnId;
    const turnKey = `${tabSessionId}::${state.activeTurnId}`;
    this.textCoalescer.flushTurn(turnKey);
    this.thinkingCoalescer.flushTurn(turnKey);
    try {
      const client = this.client;
      if (client?.isAlive) {
        await client.request('turn/interrupt', { threadId: state.threadId, turnId: state.activeTurnId }, 10_000);
      }
    } catch {
      // ignore interrupt errors
    }
  }

  async forkThread(threadId: string, lastTurnId?: string) {
    const client = this.getClient();
    await client.ensureStarted();
    return forkCodexThread(client, threadId, lastTurnId);
  }

  async revertThread(threadId: string, boundary: string | number) {
    const state = this.getStateByThread(threadId);
    if (this.resuming.has(threadId) || (state && (state.threadId !== threadId || state.activeTurnId ||
        state.pendingTurnStart || state.auto.compact || state.auto.writerUnconfirmed || this.dispatching.has(state.tabSessionId)))) {
      throw new Error('Cannot revert an active Codex thread');
    }
    this.resuming.add(threadId);
    try {
      const client = this.getClient();
      await client.ensureStarted();
      if (state && (state.auto.disposed || state.activeTurnId || state.auto.compact)) throw new Error('Codex thread changed during revert');
      const children = state ? [...state.auto.children].map(([id, child]) => ({
        threadId: id, turnId: child.turnId, active: child.active,
        processIds: [...state.auto.commands.values()].flatMap(c => c.threadId === id && c.processId ? [c.processId] : []),
      })) : [];
      if (state) {
        state.auto.idle.cancel();
        state.auto.limit.cancel();
        state.auto.recovery.cancel();
        this.clearPendingInteractionsForTab(state.tabSessionId);
      }
      const result = await revertCodexThread(client, threadId, boundary, children, () => {
        for (const [tab, evicted] of this.evictedThreads) {
          if (evicted.threadId === threadId) this.evictedThreads.delete(tab);
        }
        if (!state) return;
        state.tokenBaseline = null;
        state.auto.metrics = undefined;
        state.invocations = state.sessionCumulative = state.totalInputForCache = state.totalCacheRead = state.lastContextUsed = 0;
        state.toolDeltaMap.clear();
        state.recentTurns = [];
        for (const id of state.auto.children.keys()) this.childThreadToParentTab.delete(id);
        state.auto.children.clear();
        for (const [id, cmd] of state.auto.commands) if (cmd.threadId !== threadId) state.auto.commands.delete(id);
      });
      return result;
    } finally {
      this.resuming.delete(threadId);
    }
  }

  async sendPrompt(req: CodexPrompt): Promise<AgentSendPromptResult> {
    networkWatch.check();
    this.setTabViewed(req.tabSessionId, true);
    const tab = req.tabSessionId;
    if (this.dispatching.has(tab)) return { ok: false, error: 'Codex에서 이전 요청을 전송 중입니다.' };
    const ticket = Symbol();
    this.dispatching.set(tab, ticket);
    try {
      return await this.dispatchPrompt(req, ticket);
    } finally {
      if (this.dispatching.get(tab) === ticket) this.dispatching.delete(tab);
    }
  }

  private async dispatchPrompt(req: CodexPrompt, ticket: symbol): Promise<AgentSendPromptResult> {
    const cfg = this.getConfig();
    const profile = `${cfg.cliPath || ''}\0${cfg.codexHome || ''}`;
    const remembered = this.resumeTargets.get(req.tabSessionId);
    const explicitId = req.externalSessionId?.trim() || req.agyConversationId?.trim();
    const requestedThreadId = explicitId || remembered?.threadId;
    if (remembered && remembered.threadId === requestedThreadId && remembered.profile !== profile) {
      return { ok: false, error: 'Codex 프로필이 바뀌었습니다. 기존 계정에서 대화를 다시 열어 주세요.' };
    }
    const current = () => this.dispatching.get(req.tabSessionId) === ticket && this.profileValid();
    // Cancel before the first await: the reset deadline may already be queued.
    const previous = this.tabToThread.get(req.tabSessionId);
    if (previous && this.resuming.has(previous.threadId)) return { ok: false, steerRefused: 'turn_conflict' };
    if (previous) {
      const auto = previous.auto;
      if (previous.interrupting || auto.writerUnconfirmed) {
        return { ok: false, error: '이전 Codex 요청이 종료된 것을 확인한 후 다시 시도해 주세요.' };
      }
      if (requestedThreadId && requestedThreadId !== previous.threadId &&
          (previous.activeTurnId || previous.pendingTurnStart || auto.compact)) {
        return auto.compact && req.deliveryMode !== 'steer'
          ? { ok: false, error: '이전 Codex 압축이 끝난 뒤 대화를 변경해 주세요.' }
          : { ok: false, steerRefused: 'turn_conflict' };
      }
      auto.idle.onUserInput();
      auto.recovery.onUserInput();
      auto.limit.onUserInput();
      if (auto.compact) {
        // Never steer a compaction or submit text to a writer still terminating.
        if (!(await auto.compact.waitForStop())) {
          return { ok: false, error: 'Codex 압축 종료를 기다리고 있습니다. 잠시 후 다시 보내 주세요.' };
        }
        if (auto.disposed || !current()) return { ok: false, error: '세션이 종료되었습니다.' };
      }
    }
    const cwdExists = Boolean(req.cwd && fs.existsSync(req.cwd));
    const cwd = cwdExists ? req.cwd : ensureJagyaDirs().scratchDir;
    if (!cwdExists && req.cwd && explicitId && !previous?.activeTurnId && !previous?.pendingTurnStart &&
        req.deliveryMode !== 'steer' && remembered?.threadId !== explicitId) {
      this.resumeTargets.set(req.tabSessionId, { threadId: explicitId, cwd: req.cwd, profile });
    }
    if ((!explicitId && remembered && remembered.cwd !== cwd) || (requestedThreadId && req.cwd && !cwdExists)) {
      return { ok: false, error: 'Codex 세션의 원래 작업 폴더를 확인할 수 없습니다.' };
    }
    if (previous && (previous.activeTurnId || previous.pendingTurnStart) && previous.cwd !== cwd) {
      return { ok: false, error: '현재 Codex 턴과 작업 폴더가 다릅니다.' };
    }
    if (requestedThreadId && req.deliveryMode !== 'steer') {
      this.resumeTargets.set(req.tabSessionId, { threadId: requestedThreadId, cwd, profile });
    }
    if (req.cwd && !cwdExists) {
      this.emit({
        type: 'notice',
        tabSessionId: req.tabSessionId,
        level: 'warn',
        text: `작업 폴더가 존재하지 않아 임시 작업공간(scratch)을 사용합니다: ${req.cwd}`,
      });
    }
    const effectiveModel = req.model && req.model !== 'default' ? req.model : cfg.defaultModel || 'default';
    const tier = typeof req.serviceTier === 'string' ? req.serviceTier.trim().toLowerCase() : undefined;
    const serviceTier = tier === 'standard' ? 'default' : tier;
    const effectiveEffort = req.effort || cfg.defaultEffort || 'default';
    const effectiveMode: ChatMode = req.mode || cfg.localPermission || 'auto';
    const policies = mapChatModeToCodexPolicies(effectiveMode, cwd, req.addDirs);

    try {
      const client = this.getClient();
      await client.ensureStarted();
      if (!current() || this.client !== client) return { ok: false, error: '세션이 종료되었습니다.' };

      // Read reasoning summary & default model once (never hardcode "detailed" — Bedrock rejects it)
      if (this.cachedSummarySetting === null) {
        try {
          const conf = (await client.request('config/read', { includeLayers: false }, 10_000)) as {
            config?: { model_reasoning_summary?: string; model?: string; model_auto_compact_token_limit?: number; modelAutoCompactTokenLimit?: number };
          };
          if (this.client !== client) return { ok: false, error: 'Codex 프로필이 변경되었습니다.' };
          this.cachedSummarySetting = conf?.config?.model_reasoning_summary || 'auto';
          const limit = conf?.config?.model_auto_compact_token_limit ?? conf?.config?.modelAutoCompactTokenLimit;
          if (typeof limit === 'number' && Number.isFinite(limit) && limit > 0) this.nativeCompactThreshold = limit;
          if (conf?.config?.model) {
            this.cachedDefaultModel = conf.config.model;
          }
        } catch {
          if (this.client === client) this.cachedSummarySetting = 'auto';
        }
      }

      if (!current() || this.client !== client || this.clientConfigKey !== profile) {
        return { ok: false, error: 'Codex 요청이 취소되었습니다.' };
      }
      let state = this.tabToThread.get(req.tabSessionId);
      if (state?.interrupting || state?.auto.compact || state?.auto.writerUnconfirmed) {
        return { ok: false, error: '이전 Codex 요청이 끝난 뒤 다시 시도해 주세요.' };
      }
      // Steer active turn with strict `turnStarted` + `expectedTurnId` preconditions
      if (state && (state.activeTurnId || state.pendingTurnStart) && !state.interrupting) {
        if (req.deliveryMode === 'follow_up') {
          return { ok: false, steerRefused: 'not_steerable' };
        }
        if (!state.turnStarted || !state.activeTurnId || state.isCompacting) {
          return { ok: false, steerRefused: 'not_steerable' };
        }
        if (req.expectedTurnId && req.expectedTurnId !== state.activeTurnId) {
          return { ok: false, steerRefused: 'turn_conflict' };
        }
        const expectedTurnId = req.expectedTurnId || state.activeTurnId;
        if (req.prompt.search(SKILL_MENTION_PATTERN) !== -1) {
          let names = this.skillNames.get(cwd);
          if (!names) {
            try {
              const response = await client.request<{ data: { skills: { name: string; enabled: boolean }[] }[] }>(
                'skills/list', { cwds: [cwd] }, 5000);
              names = new Set(response.data.flatMap(entry => entry.skills.filter(s => s.enabled).map(s => s.name)));
              if (this.skillNames.size >= 16) this.skillNames.delete(this.skillNames.keys().next().value!);
              this.skillNames.set(cwd, names);
            } catch { /* Treat unknown mentions as ordinary text. */ }
          }
          if (names && mentionsCodexSkill(req.prompt, names)) {
            // The shared UI queues any truthy steerRefused; its legacy type only lists two reasons.
            return { ok: false, steerRefused: 'skill_requires_turn_start' as AgentSteerRefusalReason };
          }
        }
        const stillActive = () => current() && state?.activeTurnId === expectedTurnId && !state.interrupting && !state.auto.disposed;
        if (!stillActive()) return { ok: false, steerRefused: 'turn_conflict' };
        if (serviceTier) {
          await client.request('thread/settings/update', { threadId: state.threadId, serviceTier });
          if (!stillActive()) return { ok: false, steerRefused: 'turn_conflict' };
        }
        const input = this.buildUserInput(req);
        const clientUserMessageId = this.receipts.begin(state.threadId);
        try {
          const steerRes = (await client.request(
            'turn/steer',
            { threadId: state.threadId, expectedTurnId, input, clientUserMessageId },
            30_000
          )) as { turnId?: string } | undefined;
          return { ok: true, steered: true, turnId: steerRes?.turnId || expectedTurnId };
        } catch (steerErr) {
          this.receipts.remove(state.threadId, clientUserMessageId);
          const refusal = classifyCodexSteerRefusal(steerErr);
          if (refusal) {
            return { ok: false, steerRefused: refusal };
          }
          throw steerErr;
        }
      }

      // Explicit steer requested with no active turn: refuse safely without starting a fresh turn
      if (req.deliveryMode === 'steer') {
        return {
          ok: false,
          steerRefused: req.expectedTurnId ? 'turn_conflict' : 'not_steerable',
        };
      }

      const mcpConfigKey = JSON.stringify({
        effectiveEffort, writableRoots: policies.sandboxPolicy.writableRoots,
        mcpServers: req.mcpServers || [],
        systemPromptAppend: req.systemPromptAppend || '',
      });

      // Start or resume thread (also re-resume if MCP servers or developerInstructions changed while idle)
      if (
        !state ||
        (requestedThreadId && state.threadId !== requestedThreadId) ||
        state.mcpConfigKey !== mcpConfigKey
      ) {
        const shouldClearDeveloperInstructions =
          Boolean(state && state.mcpConfigKey !== mcpConfigKey) && !req.systemPromptAppend?.trim();
        const version = client.serverInfo?.userAgent?.match(/(\d+)\.(\d+)\.\d+/);
        const supportsThreshold = !version || Number(version[1]) > 0 || Number(version[2]) >= 163;
        const writableRoots = policies.sandboxPolicy.writableRoots;
        const threadParams: Record<string, unknown> = {
          cwd,
          ...(writableRoots ? { writableRoots } : {}),
          config: {
            ...buildCodexThreadConfig(req.mcpServers),
            ...(effectiveEffort !== 'default' ? { model_reasoning_effort: effectiveEffort } : {}),
            ...(writableRoots ? { 'sandbox_workspace_write.writable_roots': writableRoots } : {}),
            ...(supportsThreshold ? {
              'features.async_compaction': { enabled: true, model_async_compact_threshold_percent: 85 },
              suppress_unstable_features_warning: true,
            } : {}),
          },
          approvalPolicy: policies.approvalPolicy,
          approvalsReviewer: policies.approvalsReviewer,
          sandbox: policies.sandbox,
          ...(effectiveModel && effectiveModel !== 'default' ? { model: effectiveModel } : {}),
          ...(req.systemPromptAppend?.trim()
            ? { developerInstructions: truncateOnCodePoints(req.systemPromptAppend, req.systemPromptAppend.length) }
            : shouldClearDeveloperInstructions
              ? { developerInstructions: '' }
              : {}),
        };

        const evicted = !state ? (this.evictedThreads.get(req.tabSessionId) ?? null) : null;
        const resumeTargetId =
          requestedThreadId ||
          (state ? state.threadId : evicted && evicted.cwd === cwd ? evicted.threadId : null);
        const carryover =
          evicted && resumeTargetId && evicted.threadId === resumeTargetId ? evicted : null;
        let threadId: string;
        let resolvedModel = effectiveModel;
        if (resumeTargetId) {
          const owner = this.threadToTab.get(resumeTargetId);
          if ((owner && owner !== req.tabSessionId) || this.resuming.has(resumeTargetId)) {
            return { ok: false, error: '다른 탭에서 이미 이 Codex 대화를 사용 중입니다.' };
          }
          this.resuming.add(resumeTargetId);
          try {
            const resumed = await this.resumeThreadWithRecovery(client, resumeTargetId, threadParams, current);
            threadId = resumed.threadId;
            if (resumed.model && effectiveModel === 'default') resolvedModel = resumed.model;
          } finally {
            this.resuming.delete(resumeTargetId);
          }
        } else {
          const started = (await client.request('thread/start', threadParams, 60_000)) as {
            thread?: { id?: string };
            model?: string;
          };
          if (!started?.thread?.id) {
            throw new Error('codex thread/start 응답에 thread.id가 없습니다.');
          }
          threadId = started.thread.id;
          if (started.model && effectiveModel === 'default') resolvedModel = started.model;
        }

        // Guard against closeSession() racing with thread/start or thread/resume.
        if (!current() || client !== this.client) {
          if (!this.threadToTab.has(threadId)) void client.request('thread/unsubscribe', { threadId }, 5_000).catch(() => {});
          return { ok: false, error: '세션이 종료되었습니다.' };
        }
        const owner = this.threadToTab.get(threadId);
        if (owner && owner !== req.tabSessionId) return { ok: false, error: '이미 다른 탭에서 사용 중인 Codex 세션입니다.' };
        this.evictedThreads.delete(req.tabSessionId);
        this.resumeTargets.set(req.tabSessionId, { threadId, cwd, profile });
        state = this.tabToThread.get(req.tabSessionId);
        if (state && state.threadId === threadId) {
          state.cwd = cwd;
          state.mcpConfigKey = mcpConfigKey;
          if (state.mode !== effectiveMode) {
            state.sessionAllowance.clear();
            state.mode = effectiveMode;
          }
          if (resolvedModel !== 'default') state.model = resolvedModel;
        } else {
          // Switching to a different thread on the same tab: unload the old thread cleanly.
          if (state && state.threadId !== threadId) {
            const oldThreadId = state.threadId;
            this.clearThreadIdleTimer(state);
            this.disposeAutomation(state);
            if (this.threadToTab.get(oldThreadId) === req.tabSessionId) {
              this.threadToTab.delete(oldThreadId);
            }
            void client.request('thread/unsubscribe', { threadId: oldThreadId }, 5_000).catch(() => {});
          }
          state = this.makeThread({
            tabSessionId: req.tabSessionId,
            threadId,
            cwd,
            mode: effectiveMode,
            model: resolvedModel,
            mcpConfigKey,
            activeTurnId: null,
            pendingTurnStart: false,
            turnStarted: false,
            isCompacting: false,
            interrupting: false,
            usageLimitTracker: new CodexUsageLimitTracker(),
            emittedFinalTexts: new Set(),
            activeToolIds: new Set(),
            fileChangeCache: new Map(),
            sessionAllowance: new Set(),
            latestErrorText: null,
            tokenBaseline: carryover?.tokenBaseline ? { ...carryover.tokenBaseline } : null,
            invocations: carryover?.invocations ?? 0,
            sessionCumulative: carryover?.sessionCumulative ?? 0,
            totalInputForCache: carryover?.totalInputForCache ?? 0,
            totalCacheRead: carryover?.totalCacheRead ?? 0,
            contextWindow: carryover && carryover.model === resolvedModel
              ? carryover.contextWindow : this.contextWindowFor(resolvedModel),
            lastContextUsed: carryover?.lastContextUsed ?? 0,
            pendingToolNames: [],
            toolDeltaMap: carryover
              ? new Map(
                  Array.from(carryover.toolDeltaMap.entries()).map(([k, v]) => [
                    k,
                    { count: v.count, deltaTokens: v.deltaTokens },
                  ])
                )
              : new Map(),
            recentTurns: carryover ? [...carryover.recentTurns] : [],
            turnStartedAt: 0,
            idleTimer: null,
          });
          this.tabToThread.set(req.tabSessionId, state);
          this.threadToTab.set(threadId, req.tabSessionId);

          this.emit({
            type: 'session_init',
            adapterId: ADAPTER_ID,
            tabSessionId: req.tabSessionId,
            agyConversationId: threadId,
            model: resolvedModel !== 'default' ? resolvedModel : undefined,
          });
        }
      } else {
        if (state.mode !== effectiveMode) {
          state.sessionAllowance.clear();
          state.mode = effectiveMode;
        }
        if (effectiveModel !== 'default' && effectiveModel !== state.model) {
          state.model = effectiveModel;
          state.contextWindow = this.contextWindowFor(effectiveModel);
        }
      }

      const input = this.buildUserInput(req);
      const turnModel =
        effectiveModel && effectiveModel !== 'default'
          ? effectiveModel
          : state.model && state.model !== 'default'
            ? state.model
            : this.cachedDefaultModel || undefined;
      const turnParams: Record<string, unknown> = {
        threadId: state.threadId,
        input,
        cwd,
        approvalPolicy: policies.approvalPolicy,
        approvalsReviewer: policies.approvalsReviewer,
        sandboxPolicy: policies.sandboxPolicy,
        summary: this.cachedSummarySetting || 'auto',
        ...(turnModel ? { model: turnModel } : {}),
        ...(serviceTier ? { serviceTier } : {}),
        ...(effectiveEffort && effectiveEffort !== 'default' ? { effort: effectiveEffort } : {}),
        // Always explicitly set collaborationMode when model is resolved so plan mode doesn't leak into subsequent turns
        ...(turnModel
          ? {
              collaborationMode: {
                mode: effectiveMode === 'plan' ? 'plan' : 'default',
                settings: {
                  model: turnModel,
                  ...(effectiveEffort && effectiveEffort !== 'default'
                    ? { reasoning_effort: effectiveEffort }
                    : {}),
                },
              },
            }
          : {}),
      };

      const { input: _input, ...continuation } = turnParams;
      // Orchestrated workers have their own retry controller and concurrency lease.
      state.auto.params = req.delegatedFrom ? undefined : continuation;
      this.emit(turnContextEvent(req.tabSessionId, 'agent-codex', req.systemPromptAppend, req.mcpServers, req.turnDirective));
      return await this.startTurn(state, client, turnParams);
    } catch (err) {
      const msg = this.formatFriendlyCodexError(err);
      const st = this.tabToThread.get(req.tabSessionId);
      if (!current()) return { ok: false, error: 'Codex 요청이 취소되었습니다.' };
      if (st && !st.activeTurnId && !st.pendingTurnStart) this.scheduleThreadIdleReap(st);
      if (requestedThreadId && !st?.activeTurnId) {
        this.emit({ type: 'notice', tabSessionId: req.tabSessionId, adapterId: ADAPTER_ID,
          level: 'warn', text: 'Codex 요청에 실패했습니다. 새 대화로 전환하지 않고 기존 세션 ID를 유지했습니다.' });
      }
      if (CODEX_AUTH_RE.test(msg)) {
        this.emitAuthRequired(req.tabSessionId);
        return { ok: false, authRequired: true, error: 'Codex CLI 로그인이 필요합니다.' };
      }
      if (/ENOENT|spawn .*codex/i.test(msg)) {
        return {
          ok: false,
          error:
            'Codex CLI(`codex`)가 설치되어 있지 않습니다. 터미널에서 `npm install -g @openai/codex` 후 `codex login`을 실행해 주세요.',
        };
      }
      return { ok: false, error: msg };
    }
  }

  private async startTurn(
    state: ActiveThreadState, client: CodexAppServerClient, turnParams: Record<string, unknown>
  ): Promise<AgentSendPromptResult> {
    if (this.tabToThread.get(state.tabSessionId) !== state || state.auto.disposed || state.interrupting ||
        state.activeTurnId || state.pendingTurnStart || state.auto.compact || state.auto.writerUnconfirmed ||
        this.client !== client) return { ok: false, error: 'Codex 요청을 시작할 수 없습니다. 현재 대화를 확인해 주세요.' };
    this.clearThreadIdleTimer(state);
    state.auto.idleSince = undefined;
    state.auto.overflow = false;
    state.auto.retryAtMs = undefined;
    // Register pendingTurnStart BEFORE turn/start RPC to eliminate turn/started arrival race!
    // Keep turnStarted=false until provider explicitly emits `turn/started` (steer.go:39-42).
    state.pendingTurnStart = true;
    state.turnStarted = false;
    state.isCompacting = false;
    state.turnStartedAt = Date.now();
    state.pendingToolNames = [];
    state.interrupting = false;
    state.interruptedTurnId = undefined;
    const ticket = Symbol();
    state.startTicket = ticket;
    state.emittedFinalTexts.clear();
    state.activeToolIds.clear();
    state.latestErrorText = null;

    try {
      const res = await client.request<{ turn?: { id?: string } }>('turn/start', turnParams, 120_000);
      const id = res?.turn?.id;
      if (state.startTicket !== ticket) return { ok: true, turnId: id };
      if (state.auto.disposed || this.client !== client || this.tabToThread.get(state.tabSessionId) !== state) {
        if (id && client.isAlive && state.interruptedTurnId !== id && !this.threadToTab.has(state.threadId)) {
          void client.request('turn/interrupt', { threadId: state.threadId, turnId: id }, 5000).catch(() => {});
        }
        return { ok: false, error: 'Codex 세션이 종료되었습니다.' };
      }
      if ((!id && !state.activeTurnId) || (id && state.activeTurnId && id !== state.activeTurnId)) {
        this.blockUnconfirmedWriter(state);
        throw new Error('Codex가 현재 턴 ID를 확인하지 못했습니다.');
      }
      if (id) {
        state.activeTurnId = id;
        state.auto.retiredTurns.delete(id);
      }
      if (state.interrupting) void this.cancelTurn(state.tabSessionId);
      return { ok: true, turnId: state.activeTurnId || undefined };
    } catch (err) {
      if (!state.auto.disposed && state.startTicket === ticket && !state.activeTurnId) {
        state.pendingTurnStart = false;
        state.interrupting = false;
        state.startTicket = undefined;
        if (!(err instanceof CodexRpcError)) this.blockUnconfirmedWriter(state);
      }
      throw err;
    }
  }

  private async resumeThreadWithRecovery(
    client: CodexAppServerClient,
    threadId: string,
    baseParams: Record<string, unknown>,
    current: () => boolean,
  ): Promise<{ threadId: string; model?: string }> {
    const callResume = async () => {
      if (!current() || this.client !== client) throw new Error('Codex 재개 요청이 취소되었습니다.');
      const res = await client.request<{ thread?: { id?: string }; model?: string }>(
        'thread/resume', { ...baseParams, threadId, excludeTurns: true }, 60_000,
      );
      if (res?.thread?.id !== threadId) throw new Error('Codex가 기존 스레드 ID를 확인하지 못해 전송을 중단했습니다.');
      return { threadId, model: res.model };
    };
    try {
      return await callResume();
    } catch (err) {
      if (!current() || this.client !== client) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('is archived') || msg.includes('codex unarchive')) {
        await client.request('thread/unarchive', { threadId }, 15_000);
      } else if (msg.includes('is closing')) {
        await this.waitForThreadClosed(threadId, 5000);
      } else {
        throw err;
      }
      return callResume();
    }
  }

  private waitForThreadClosed(threadId: string, timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      const list = this.closedThreadWaiters.get(threadId) || [];
      const done = () => {
        clearTimeout(timer);
        if (this.closedThreadWaiters.get(threadId) === list) {
          list.splice(list.indexOf(done), 1);
          if (!list.length) this.closedThreadWaiters.delete(threadId);
        }
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      list.push(done);
      this.closedThreadWaiters.set(threadId, list);
    });
  }

  private buildUserInput(req: AgentSendPromptRequest): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = [];
    if (req.images && req.images.length > 0) {
      for (const imgPath of req.images) {
        if (/\.(png|jpe?g|webp|gif|bmp)$/i.test(imgPath)) {
          out.push({ type: 'localImage', path: imgPath });
        } else {
          out.push({ type: 'text', text: `[첨부 파일: ${imgPath}]` });
        }
      }
    }
    out.push({ type: 'text', text: codexSkillMentionText(truncateOnCodePoints(req.prompt, req.prompt.length)) });
    return out;
  }

  private formatFriendlyCodexError(err: unknown): string {
    if (err instanceof CodexRpcError && err.code === -32600 && err.message.includes('already has an active writer')) {
      return '이 Codex 스레드는 다른 클라이언트(Codex 앱/CLI/IDE)가 이미 사용 중입니다. 해당 창을 닫거나 새 채팅을 시작하세요.';
    }
    return err instanceof Error ? err.message : String(err);
  }

  private getStateByThread(threadId: unknown): ActiveThreadState | null {
    if (typeof threadId !== 'string' || !threadId) return null;
    const tabId = this.threadToTab.get(threadId) ?? this.childThreadToParentTab.get(threadId);
    if (!tabId) return null;
    return this.tabToThread.get(tabId) || null;
  }

  private registerChild(state: ActiveThreadState, item: Record<string, unknown>) {
    const activity = item.type === 'subAgentActivity';
    const ids = activity ? [item.agentThreadId] : item.receiverThreadIds;
    if (!Array.isArray(ids)) return;
    const statuses = item.agentsStates as Record<string, { status?: string }> | undefined;
    for (const id of ids) {
      if (typeof id !== 'string' || !id || this.threadToTab.has(id)) continue;
      const existing = state.auto.children.get(id);
      if (!existing && !activity && item.tool !== 'spawnAgent') continue;
      const kind = activity ? item.kind : statuses?.[id]?.status ??
        (item.tool === 'closeAgent' || item.status === 'failed' ? 'completed' : 'running');
      const active = !['completed', 'interrupted', 'failed', 'errored', 'shutdown', 'notFound'].includes(String(kind));
      const turnId = active ? String(item.agentTurnId || existing?.turnId || this.pendingChildTurns.get(id) || '') || undefined : undefined;
      this.pendingChildTurns.delete(id);
      this.childThreadToParentTab.set(id, state.tabSessionId);
      state.auto.children.set(id, { active, turnId });
    }
  }

  private completeReasoning(state: ActiveThreadState, key: string, item: Record<string, unknown>) {
    const parts = state.auto.reasoning;
    const prefix = key + ':' + item.id + ':';
    for (const stream of ['summary', 'content'] as const) {
      const full = item[stream];
      if (!Array.isArray(full)) continue;
      for (const [index, text] of full.entries()) {
        if (typeof text !== 'string' || !text) continue;
        const id = prefix + stream[0] + ':' + index;
        const previous = parts.get(id) ?? '';
        if (text.startsWith(previous)) {
          const separator = !previous && [...parts.keys()].some(k => k.startsWith(prefix)) ? '\n\n' : '';
          this.thinkingCoalescer.complete(key, id, separator + text.slice(previous.length));
        }
        parts.set(id, text);
      }
    }
    this.thinkingCoalescer.flushTurn(key);
    for (const id of parts.keys()) if (id.startsWith(prefix)) parts.delete(id);
  }

  private handleNotification(method: string, params: Record<string, unknown>): void {
    if (method === 'skills/changed') {
      this.skillNames.clear();
      return;
    }
    if (method === 'account/rateLimits/updated') {
      const rl = params.rateLimits as Record<string, unknown> | undefined;
      if (rl) {
        this.quota?.applySparseUpdate(rl, resolveCodexHome(this.getConfig().codexHome));
        const nowMs = Date.now();
        for (const st of this.tabToThread.values()) {
          if (st.activeTurnId || st.pendingTurnStart) {
            st.usageLimitTracker.onRateLimitsUpdated(rl, nowMs);
          } else if (st.auto.limit.scheduledAt !== null && rl.limitId === 'codex') {
            // A later account event can introduce a second cap or change the reset.
            if (invalidatesCodexResume(rl, st.auto.limitResetMs, nowMs)) st.auto.limit.cancel();
          }
        }
      }
      return;
    }

    if (method === 'thread/closed') {
      const tid = typeof params.threadId === 'string' ? params.threadId : '';
      this.pendingChildTurns.delete(tid);
      const parent = this.getStateByThread(tid);
      if (parent?.auto.children.delete(tid)) {
        this.warnUndelivered(parent, tid);
        this.childThreadToParentTab.delete(tid);
        for (const [id, command] of parent.auto.commands) if (command.threadId === tid) parent.auto.commands.delete(id);
      }
      const waiters = this.closedThreadWaiters.get(tid);
      if (waiters) {
        this.closedThreadWaiters.delete(tid);
        for (const w of waiters) w();
      }
      if (tid) {
        const tabId = this.threadToTab.get(tid);
        if (tabId) {
          const st = this.tabToThread.get(tabId);
          if (st && st.threadId === tid) {
            this.clearThreadIdleTimer(st);
            this.disposeAutomation(st);
            this.saveEvictedThread(st);
            this.threadToTab.delete(tid);
            this.tabToThread.delete(tabId);
            this.clearPendingInteractionsForTab(tabId);
            if (st.activeTurnId || st.pendingTurnStart || st.turnStarted) {
              this.emit({ type: 'turn_state', adapterId: ADAPTER_ID, tabSessionId: tabId, phase: 'idle' });
              this.emit({ type: 'done', adapterId: ADAPTER_ID, tabSessionId: tabId, exitCode: 1,
                error: 'Codex 스레드가 응답 중 종료되었습니다. 기존 대화 ID를 유지합니다.' });
            }
          }
        }
      }
      return;
    }

    const state = this.getStateByThread(params.threadId);
    const eventId = (params.turn as { id?: string } | undefined)?.id || params.turnId;
    if (!state) {
      // turn/started can race the parent spawn item. Retain only bounded IDs, never payloads.
      if (typeof params.threadId !== 'string' || typeof eventId !== 'string') return;
      if (method === 'turn/started') {
        if (this.pendingChildTurns.size >= 64) this.pendingChildTurns.delete(this.pendingChildTurns.keys().next().value!);
        this.pendingChildTurns.set(params.threadId, eventId);
      } else if (method === 'turn/completed') this.pendingChildTurns.delete(params.threadId);
      return;
    }

    const auto = state.auto;
    const nativeId = String(params.threadId);
    const child = auto.children.get(nativeId);
    const rawItem = params.item as Record<string, unknown> | undefined;
    const lifecycle = method === 'item/started' || method === 'item/completed';
    const agentActivity = lifecycle && (rawItem?.type === 'subAgentActivity' || rawItem?.type === 'collabAgentToolCall');
    const lateItem = agentActivity || (lifecycle && (rawItem?.delivery === 'async' ||
      (method === 'item/completed' && auto.commands.has(String(rawItem?.id)))));
    if (child) {
      if (method === 'turn/started') {
        child.active = true;
        child.turnId = String(eventId || '') || undefined;
        return;
      }
      if (method === 'turn/completed') {
        if (!child.turnId || eventId === child.turnId) {
          this.warnUndelivered(state, nativeId);
          child.active = false;
          child.turnId = undefined;
        }
        const key = state.tabSessionId + '::' + eventId;
        for (const id of auto.reasoning.keys()) if (id.startsWith(key + ':')) auto.reasoning.delete(id);
        this.textCoalescer.flushTurn(key);
        this.thinkingCoalescer.flushTurn(key);
        return;
      }
      if (method === 'thread/status/changed') {
        const status = (params.status as { type?: string })?.type ?? params.status;
        if (status === 'idle' || status === 'notLoaded' || status === 'systemError') {
          child.active = false;
          child.turnId = undefined;
        } else if (status === 'active') child.active = true;
        return;
      }
      if (!method.startsWith('item/') && method !== 'model/rerouted') return;
      if (rawItem?.type === 'contextCompaction') return;
      if (typeof eventId === 'string' && child.active) child.turnId ??= eventId;
    }
    if (method === 'model/rerouted') {
      this.emit({ type: 'notice', adapterId: ADAPTER_ID, tabSessionId: state.tabSessionId, level: 'info',
        text: 'Codex 모델 변경: ' + String(params.fromModel || state.model) + ' → ' + String(params.toModel || '') });
      return;
    }
    if (agentActivity) this.registerChild(state, rawItem!);
    if (lifecycle && rawItem) this.receipts.record(nativeId, method, rawItem);
    if (!child && !lateItem && (auto.writerUnconfirmed || (typeof eventId === 'string' && auto.retiredTurns.has(eventId)))) return;
    if (!child && !lateItem && auto.compact) {
      auto.compact.handle(method, params);
      if (method === 'thread/tokenUsage/updated' && auto.compact.id && eventId === auto.compact.id) {
        this.handleTokenUsageUpdate(state, params);
      }
      return;
    }
    if (!child && !lateItem && eventId && state.activeTurnId && eventId !== state.activeTurnId) return;

    if (method === 'thread/status/changed') {
      const statusVal = params.status;
      const rawStatus =
        typeof statusVal === 'string'
          ? statusVal
          : statusVal && typeof statusVal === 'object' && typeof (statusVal as Record<string, unknown>).type === 'string'
            ? String((statusVal as Record<string, unknown>).type)
            : '';
      if (rawStatus) {
        const res = state.usageLimitTracker.onThreadStatusChanged(rawStatus);
        if (res.masked && res.effectiveStatus === 'idle') {
          this.emit({
            type: 'turn_state',
            adapterId: ADAPTER_ID,
            tabSessionId: state.tabSessionId,
            phase: 'idle',
          });
        }
      }
      return;
    }

    if (!child && !lateItem && !state.activeTurnId && method !== 'turn/started') return;
    const turnId = String(params.turnId || state.activeTurnId || 'turn');
    const turnKey = `${state.tabSessionId}::${turnId}`;

    if (method === 'turn/started') {
      if (!state.pendingTurnStart || typeof eventId !== 'string' || !eventId) return;
      auto.idle.cancel();
      if (auto.limit.scheduledAt != null) auto.limit.cancel();
      if (auto.recovery.state === 'waiting') auto.recovery.cancel();
      state.activeTurnId = eventId;
      state.pendingTurnStart = false;
      state.turnStarted = true;
      state.isCompacting = false;
      if (state.activeTurnId) {
        state.usageLimitTracker.onTurnStarted(state.threadId, state.activeTurnId);
        if (state.interrupting) void this.cancelTurn(state.tabSessionId);
      }
      this.emit({
        type: 'turn_state',
        adapterId: ADAPTER_ID,
        tabSessionId: state.tabSessionId,
        phase: 'started',
        turnId: state.activeTurnId || undefined,
      });
      return;
    }

    if (method === 'item/agentMessage/delta') {
      const delta = typeof params.delta === 'string' ? params.delta : '';
      const itemId = String(params.itemId || 'msg');
      if (delta) {
        state.emittedFinalTexts.add(itemId);
        this.textCoalescer.append(turnKey, itemId, delta);
      }
      return;
    }

    if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
      const delta = typeof params.delta === 'string' ? params.delta : '';
      const idx = params.summaryIndex ?? params.contentIndex ?? 0;
      const itemId = `${String(params.itemId || 'r')}:${method.includes('summary') ? 's' : 'c'}:${String(idx)}`;
      if (delta) {
        const prefix = turnKey + ':' + String(params.itemId || 'r') + ':';
        const id = turnKey + ':' + itemId;
        const previous = auto.reasoning.get(id) ?? '';
        const separator = !previous && [...auto.reasoning.keys()].some(k => k.startsWith(prefix)) ? '\n\n' : '';
        auto.reasoning.set(id, previous + delta);
        this.thinkingCoalescer.append(turnKey, id, separator + delta);
      }
      return;
    }

    if (method === 'item/commandExecution/outputDelta' || method === 'item/fileChange/outputDelta') {
      const delta = typeof params.delta === 'string' ? params.delta : '';
      const itemId = String(params.itemId || '');
      if (delta && itemId) {
        this.emit({
          type: 'tool_delta',
          adapterId: ADAPTER_ID,
          tabSessionId: state.tabSessionId,
          toolId: itemId,
          delta,
        });
      }
      return;
    }

    if (method === 'turn/plan/updated') {
      const plan = Array.isArray(params.plan) ? (params.plan as Array<Record<string, unknown>>) : [];
      const steps: ChatStepItem[] = plan.map((p) => {
        const st = String(p.status || 'pending');
        return {
          title: String(p.step || ''),
          status: st === 'completed' ? 'done' : st === 'inProgress' ? 'in_progress' : 'pending',
        };
      });
      if (steps.length > 0) {
        this.emit({ type: 'steps_update', adapterId: ADAPTER_ID, tabSessionId: state.tabSessionId, steps });
      }
      return;
    }

    if (method === 'item/fileChange/patchUpdated') {
      const itemId = String(params.itemId || '');
      if (itemId && Array.isArray(params.changes)) {
        state.fileChangeCache.set(itemId, params.changes as RawFileChange[]);
      }
      return;
    }

    if (method === 'item/started') {
      const item = params.item as Record<string, unknown> | undefined;
      if (!item) return;
      const iType = String(item.type || '');
      const itemId = String(item.id || `item-${Date.now()}`);

      if (iType === 'commandExecution') {
        auto.commands.set(itemId, { threadId: nativeId, processId: item.processId == null ? undefined : String(item.processId) });
      }
      if (iType === 'fileChange' && Array.isArray(item.changes)) {
        state.fileChangeCache.set(itemId, item.changes as RawFileChange[]);
      }

      if (
        iType === 'commandExecution' ||
        iType === 'fileChange' ||
        iType === 'mcpToolCall' ||
        iType === 'dynamicToolCall' ||
        iType === 'imageView' || iType === 'imageGeneration' || agentActivity ||
        iType === 'webSearch'
      ) {
        this.textCoalescer.flushTurn(turnKey);
        this.thinkingCoalescer.flushTurn(turnKey);
        if (!child) state.activeToolIds.add(itemId);
        this.emit({
          type: 'tool_use',
          adapterId: ADAPTER_ID,
          tabSessionId: state.tabSessionId,
          tool: this.buildToolCallItem(item, 'running'),
        });
      } else if (iType === 'contextCompaction') {
        state.isCompacting = true;
        this.emit({
          type: 'turn_state',
          adapterId: ADAPTER_ID,
          tabSessionId: state.tabSessionId,
          phase: 'compacting',
          turnId: state.activeTurnId || undefined,
        });
        this.emit({
          type: 'focus_update',
          adapterId: ADAPTER_ID,
          tabSessionId: state.tabSessionId,
          focus: '컨텍스트 자동 압축 중…',
        });
      }
      return;
    }

    if (method === 'item/completed') {
      const item = params.item as Record<string, unknown> | undefined;
      if (!item) return;
      const iType = String(item.type || '');
      const itemId = String(item.id || '');

      if (iType === 'contextCompaction') {
        state.isCompacting = false;
        if (item.error || item.status === 'failed' || item.status === 'interrupted') {
          this.emit({ type: 'notice', tabSessionId: state.tabSessionId, adapterId: ADAPTER_ID,
            level: 'warn', text: 'Codex 압축에 실패했습니다. 기존 세션을 유지합니다.' });
          return;
        }
        if (turnId !== 'turn') auto.idle.markCompacted(turnId);
        this.emit({
          type: 'turn_state',
          adapterId: ADAPTER_ID,
          tabSessionId: state.tabSessionId,
          phase: 'compacted',
          turnId: state.activeTurnId || undefined,
        });
        return;
      }

      if (iType === 'reasoning') {
        this.completeReasoning(state, turnKey, item);
        return;
      }

      if (iType === 'agentMessage') {
        const text = !state.emittedFinalTexts.delete(itemId) && typeof item.text === 'string' ? item.text : '';
        this.textCoalescer.complete(turnKey, itemId, text);
        if (item.delivery === 'async' && Array.isArray(item.questions) && item.questions.length) {
          const questions: QuestionItem[] = item.questions.map((q, i) => ({
            id: String(i), header: '질문', question: String(q.title || q.question || ''),
            options: Array.isArray(q.options) ? q.options.map((label: string) => ({ label })) : undefined,
          }));
          const requestId = 'codex-async-' + itemId;
          const tabSessionId = state.tabSessionId;
          this.pendingQuestions.set(requestId, { tabSessionId, resolve: answers => {
            this.emit({ type: 'question_cleared', adapterId: ADAPTER_ID, tabSessionId, requestId });
            if (!answers || auto.disposed) return;
            const message = questions.map(q => q.question + ': ' + (answers[q.id] ?? '')).join('\n');
            const warn = () => this.emit({ type: 'notice', adapterId: ADAPTER_ID, tabSessionId,
              level: 'warn', text: '답변을 전달하지 못했습니다. 채팅으로 다시 보내 주세요.' });
            if (child) {
              if (!child.turnId || !child.active || !this.client?.isAlive) return warn();
              const clientUserMessageId = this.receipts.begin(nativeId);
              void this.client.request('turn/steer', { threadId: nativeId, expectedTurnId: child.turnId,
                clientUserMessageId, input: [{ type: 'text', text: truncateOnCodePoints(message, message.length) }] })
                .catch(() => { this.receipts.remove(nativeId, clientUserMessageId); warn(); });
              return;
            }
            if (state.activeTurnId) {
              void this.sendPrompt({ tabSessionId, cwd: state.cwd, agyConversationId: state.threadId, model: state.model,
                mode: state.mode, effort: 'default', prompt: message, deliveryMode: 'steer',
                expectedTurnId: state.activeTurnId }).then(result => { if (!result.ok) warn(); }, warn);
            } else if (this.canAutomate(state)) {
              void this.continueTurn(state, message, new AbortController().signal).catch(warn);
            } else warn();
          } });
          this.emit({ type: 'question_request', adapterId: ADAPTER_ID, tabSessionId, request: { requestId, questions } });
        }
        return;
      }

      if (iType === 'plan' && typeof item.text === 'string' && item.text.trim()) {
        this.emit({
          type: 'plan_proposed',
          adapterId: ADAPTER_ID,
          tabSessionId: state.tabSessionId,
          plan: item.text,
        });
        return;
      }

      if (
        iType === 'commandExecution' ||
        iType === 'fileChange' ||
        iType === 'mcpToolCall' ||
        iType === 'dynamicToolCall' ||
        iType === 'imageView' || iType === 'imageGeneration' || agentActivity ||
        iType === 'webSearch'
      ) {
        if (iType === 'commandExecution') auto.commands.delete(itemId);
        if (!child) state.activeToolIds.delete(itemId);
        const toolLabel =
          iType === 'commandExecution'
            ? 'Bash'
            : iType === 'fileChange'
              ? 'Edit'
              : iType === 'webSearch'
                ? 'WebSearch'
                : String(item.tool || item.name || iType);
        if (!child && state.activeTurnId) state.pendingToolNames.push(toolLabel);
        const status = String(item.status || 'completed');
        const isError = status === 'failed' || status === 'declined' || Boolean(item.error || item.failure);
        let output = '';
        if (iType === 'commandExecution') {
          const exitCode = typeof item.exitCode === 'number' ? `[exit ${item.exitCode}]\n` : '';
          output = `${exitCode}${String(item.aggregatedOutput || '')}`.trim();
        } else if (iType === 'fileChange') {
          const chs = Array.isArray(item.changes) && item.changes.length
            ? (item.changes as RawFileChange[])
            : state.fileChangeCache.get(itemId) || [];
          output = codexFileChangePatch(chs);
          state.fileChangeCache.delete(itemId);
        } else if (agentActivity || iType === 'imageView' || iType === 'imageGeneration') {
          output = String(item.savedPath || item.path || item.failure || item.kind || item.status || '');
        } else if (iType === 'mcpToolCall') {
          const res = item.result as Record<string, unknown> | undefined;
          const err = item.error as Record<string, unknown> | undefined;
          output = err?.message
            ? String(err.message)
            : typeof res?.content === 'string'
              ? res.content
              : res
                ? JSON.stringify(res).slice(0, 800)
                : '';
        } else if (iType === 'webSearch') {
          output = String(item.query || '');
        }
        this.emit({
          type: 'tool_result',
          adapterId: ADAPTER_ID,
          tabSessionId: state.tabSessionId,
          toolId: itemId,
          output: iType === 'fileChange' ? output : truncateOnCodePoints(output, 1500),
          isError,
        });
      }
      return;
    }

    if (method === 'thread/tokenUsage/updated') {
      this.handleTokenUsageUpdate(state, params);
      return;
    }

    if (method === 'error') {
      const errObj = params.error as Record<string, unknown> | undefined;
      const errMsg = typeof errObj?.message === 'string' ? errObj.message : 'Codex 오류';
      if (params.willRetry === true) {
        this.emit({
          type: 'turn_state',
          adapterId: ADAPTER_ID,
          tabSessionId: state.tabSessionId,
          phase: 'retrying',
          turnId: state.activeTurnId || undefined,
        });
        this.emit({
          type: 'focus_update',
          adapterId: ADAPTER_ID,
          tabSessionId: state.tabSessionId,
          focus: `재시도 중: ${safeTruncateUtf16(errMsg, 60)}`,
        });
      } else {
        state.latestErrorText = errMsg;
        auto.overflow = isCodexOverflow(errObj);
        auto.retryAtMs = providerRetryAt(errObj, auto.retryAtMs);
        const errTurnId = typeof params.turnId === 'string' && params.turnId ? params.turnId : state.activeTurnId;
        const tracked = state.usageLimitTracker.onTurnError(errTurnId, errMsg, errObj?.codexErrorInfo);
        if (tracked.threadStatusCorrection === 'idle') {
          this.emit({
            type: 'turn_state',
            adapterId: ADAPTER_ID,
            tabSessionId: state.tabSessionId,
            phase: 'idle',
          });
        }
      }
      return;
    }

    if (method === 'turn/completed') {
      const turn = params.turn as Record<string, unknown> | undefined;
      const status = String(turn?.status || 'completed');
      const errObj = turn?.error as Record<string, unknown> | undefined;
      const codexErrInfo = errObj?.codexErrorInfo;
      if (!state.activeTurnId || eventId !== state.activeTurnId) return;
      const completedTurnId = state.activeTurnId;
      this.warnUndelivered(state, state.threadId);
      for (const id of auto.reasoning.keys()) if (id.startsWith(turnKey + ':')) auto.reasoning.delete(id);

      this.textCoalescer.flushTurn(turnKey);
      this.thinkingCoalescer.flushTurn(turnKey);

      // Force-close any running tool items omitted by Codex on interrupted/failed turns (t3code gotcha)
      if (status !== 'completed') {
        for (const tid of state.activeToolIds) {
          this.emit({
            type: 'tool_result',
            adapterId: ADAPTER_ID,
            tabSessionId: state.tabSessionId,
            toolId: tid,
            output: status === 'interrupted' ? '중단됨' : '실패로 종료됨',
            isError: status === 'failed',
          });
        }
      }
      state.activeToolIds.clear();
      state.activeTurnId = null;
      state.pendingTurnStart = false;
      state.turnStarted = false;
      state.isCompacting = false;

      state.startTicket = undefined;
      this.retireTurn(state, completedTurnId);
      const fiveHourResetMs = state.usageLimitTracker.fiveHourResetAtMs;
      const limitResolved = state.usageLimitTracker.resolveTurnCompleted(completedTurnId, status, errObj);
      const isFailed = status === 'failed' || limitResolved.isUsageLimit;
      const errText = isFailed
        ? limitResolved.errorMessage ||
          (typeof errObj?.message === 'string' && errObj.message) ||
          state.latestErrorText ||
          'Codex 턴 실행 실패'
        : undefined;

      let errorClass: AgentErrorClass | undefined = limitResolved.errorClass;
      if (!errorClass && isFailed) {
        if (codexErrInfo === 'unauthorized') errorClass = 'auth_required';
        else if (codexErrInfo === 'serverOverloaded') errorClass = 'overloaded';
        else if (isCodexOverflow(errObj) || (!errObj?.message && !codexErrInfo && auto.overflow)) errorClass = 'context_overflow';
      }

      if (!state.interrupting && status !== 'interrupted') {
        auto.retryAtMs = providerRetryAt(errObj, auto.retryAtMs);
        const reset = limitResolved.usageLimitResetAt && Date.parse(limitResolved.usageLimitResetAt) === fiveHourResetMs
          ? fiveHourResetMs : null;
        this.onTerminalTurn(state, completedTurnId, status, errorClass, reset);
      }
      // Refresh quota asynchronously on completion or rate limit (never await in notification loop!)
      void this.quota?.fetchLiveQuota(false);

      this.emit({
        type: 'turn_state',
        adapterId: ADAPTER_ID,
        tabSessionId: state.tabSessionId,
        phase: 'idle',
      });

      this.emit({
        type: 'done',
        adapterId: ADAPTER_ID,
        tabSessionId: state.tabSessionId,
        exitCode: isFailed ? 1 : 0,
        error: state.interrupting ? undefined : errText,
        ...(isFailed && !state.interrupting && errorClass ? { errorClass } : {}),
        ...(isFailed && !state.interrupting && limitResolved.usageLimitResetAt
          ? { usageLimitResetAt: limitResolved.usageLimitResetAt }
          : {}),
      });
      state.interrupting = false;
      if (this.tabToThread.get(state.tabSessionId) === state) {
        this.scheduleThreadIdleReap(state);
      }
    }
  }

  private handleTokenUsageUpdate(state: ActiveThreadState, params: Record<string, unknown>): void {
    const tu = params.tokenUsage as Record<string, unknown> | undefined;
    if (!tu) return;
    const total = tu.total as Record<string, unknown> | undefined;
    const last = tu.last as Record<string, unknown> | undefined;
    const win = typeof tu.modelContextWindow === 'number' && tu.modelContextWindow > 0 ? tu.modelContextWindow : state.contextWindow;
    state.contextWindow = win;

    const lastTotal = Number(last?.totalTokens || 0);
    const curTotal: TokenBaseline = {
      inputTokens: Number(total?.inputTokens || 0),
      cachedInputTokens: Number(total?.cachedInputTokens || 0),
      outputTokens: Number(total?.outputTokens || 0),
      totalTokens: Number(total?.totalTokens || 0),
    };

    const prev = state.tokenBaseline;
    const deltaInput =
      prev && curTotal.inputTokens >= prev.inputTokens
        ? curTotal.inputTokens - prev.inputTokens
        : Number(last?.inputTokens || 0);
    const deltaCached =
      prev && curTotal.cachedInputTokens >= prev.cachedInputTokens
        ? curTotal.cachedInputTokens - prev.cachedInputTokens
        : Number(last?.cachedInputTokens || 0);
    const deltaOutput =
      prev && curTotal.outputTokens >= prev.outputTokens
        ? curTotal.outputTokens - prev.outputTokens
        : Number(last?.outputTokens || 0);
    state.tokenBaseline = curTotal;

    const prevCtx = state.lastContextUsed;
    // Codex reports cachedInputTokens INSIDE inputTokens! (t3code CodexTurnTokenUsage invariant)
    const clampedCached = Math.min(deltaInput, deltaCached);
    const uncachedInput = Math.max(0, deltaInput - clampedCached);
    state.invocations += 1;
    state.sessionCumulative += uncachedInput + deltaOutput;
    state.totalInputForCache += uncachedInput;
    state.totalCacheRead += clampedCached;
    if (lastTotal > 0) state.lastContextUsed = lastTotal;

    const used = state.lastContextUsed;
    if (state.pendingToolNames.length > 0) {
      const delta = prevCtx > 0 ? Math.max(0, used - prevCtx) : Math.max(0, uncachedInput);
      const perTool = Math.round(delta / state.pendingToolNames.length);
      for (const tName of state.pendingToolNames) {
        const cur = state.toolDeltaMap.get(tName) || { count: 0, deltaTokens: 0 };
        cur.count += 1;
        cur.deltaTokens += perTool;
        state.toolDeltaMap.set(tName, cur);
      }
      state.pendingToolNames = [];
    }

    const hitPct = deltaInput > 0 ? Number(((clampedCached / deltaInput) * 100).toFixed(1)) : 0;
    const overallDenom = state.totalInputForCache + state.totalCacheRead;
    const elapsedSec = state.turnStartedAt > 0 ? (Date.now() - state.turnStartedAt) / 1000 : 0;
    const tokPerSec = deltaOutput > 0 && elapsedSec >= 0.2 ? Number((deltaOutput / elapsedSec).toFixed(1)) : null;
    const compacted = prevCtx > 20_000 && used > 0 && used < prevCtx * 0.65;
    const cacheMiss = state.invocations > 1 && used > 5000 && hitPct < 20;
    state.recentTurns = [
      {
        invocation: state.invocations,
        contextAtCall: used,
        cacheHitPct: hitPct,
        outputTokens: deltaOutput,
        tokPerSec,
        compacted,
        cacheMiss,
      },
      ...state.recentTurns,
    ].slice(0, 20);
    state.turnStartedAt = Date.now();

    const totalToolDelta = Array.from(state.toolDeltaMap.values()).reduce((sum, x) => sum + x.deltaTokens, 0);
    const toolDeltas: ToolDeltaSummary[] = Array.from(state.toolDeltaMap.entries())
      .map(([name, v]) => ({
        name,
        count: v.count,
        deltaTokens: v.deltaTokens,
        sharePct: totalToolDelta > 0 ? Math.round((v.deltaTokens / totalToolDelta) * 100) : 0,
      }))
      .sort((a, b) => b.deltaTokens - a.deltaTokens || b.count - a.count);

    const snapshot = this.quota?.getCachedSnapshot();
    const qSnap = (snapshot?.accounts
      ? snapshot.accounts.find(a => a.homePath === resolveCodexHome(this.getConfig().codexHome))
      : snapshot) ?? { buckets: [], updatedAt: null };

    const metrics: SessionMetrics = {
      conversationId: state.threadId,
      model: state.model || 'codex',
      invocations: state.invocations,
      currentContext: used,
      contextWindow: win,
      usedPct: win > 0 ? Number(((used / win) * 100).toFixed(1)) : 0,
      lastCacheRead: clampedCached,
      lastInputTokens: uncachedInput,
      lastCacheHitPct: hitPct,
      lastCallAt: Date.now(),
      lastTurnTokens: uncachedInput + deltaOutput,
      lastTurnCalls: 1,
      lastTurnOutput: deltaOutput,
      tokPerSec,
      sessionCumulative: state.sessionCumulative,
      overallCacheHitPct: overallDenom > 0 ? Number(((state.totalCacheRead / overallDenom) * 100).toFixed(1)) : 0,
      toolDeltas,
      recentTurns: state.recentTurns,
      quotaBuckets: qSnap.buckets,
      quotaUpdatedAt: qSnap.updatedAt,
    };
    this.publishAutomation(state, metrics);
  }

  private buildToolCallItem(item: Record<string, unknown>, status: 'running' | 'done' | 'error'): ToolCallItem {
    const iType = String(item.type || 'tool');
    const id = String(item.id || `tc-${Date.now()}`);
    if (iType === 'commandExecution') {
      return {
        id,
        name: 'Bash',
        kind: 'execute',
        argsSummary: safeTruncateUtf16(String(item.command || '명령 실행'), 80),
        status,
        startedAt: Date.now(),
      };
    }
    if (iType === 'fileChange') {
      const chs = Array.isArray(item.changes) ? (item.changes as RawFileChange[]) : [];
      const { summary, patch } = buildFileChangeArtifacts(chs);
      return {
        id,
        name: 'Edit',
        kind: 'edit',
        argsSummary: truncateOnCodePoints(summary || '파일 편집', 240),
        outputPreview: patch,
        status,
        startedAt: Date.now(),
      };
    }
    if (iType === 'mcpToolCall') {
      return {
        id,
        name: `${String(item.server || 'mcp')}:${String(item.tool || 'call')}`,
        kind: 'other',
        argsSummary: safeTruncateUtf16(JSON.stringify(item.arguments || {}), 72),
        status,
        startedAt: Date.now(),
      };
    }
    if (iType === 'webSearch') {
      return {
        id,
        name: 'WebSearch',
        kind: 'search',
        argsSummary: safeTruncateUtf16(String(item.query || ''), 72),
        status,
        startedAt: Date.now(),
      };
    }
    return {
      id,
      name: String(item.tool || iType),
      kind: 'other',
      argsSummary: truncateOnCodePoints(String(item.path || item.savedPath || item.agentPath || item.prompt || item.kind ||
        JSON.stringify(item.arguments || {})), 160),
      status,
      startedAt: Date.now(),
    };
  }

  private async handleServerRequest(
    method: string,
    params: Record<string, unknown>,
    reqId: string | number,
    signal: AbortSignal
  ): Promise<unknown> {
    const state = this.getStateByThread(params.threadId || params.conversationId);

    const elicitation = method === 'mcpServer/elicitation/request';
    if (elicitation) {
      if (params.mode === 'url') return { action: 'cancel' };
      if (isInternalOrchestratorElicitation(params) && !params.requestedSchema && params.mode == null) {
        return { action: 'accept', content: {} };
      }
      if (!state) return { action: 'cancel' };
    }

    if ((elicitation || method === 'item/tool/requestUserInput') && state) {
      const rawQs = Array.isArray(params.questions) ? (params.questions as Array<Record<string, unknown>>) : [];
      const questions: QuestionItem[] = elicitation ? describeMcpElicitation(params) : rawQs.map((q, idx) => ({
        id: String(q.id || `q-${idx}`),
        header: String(q.header || `질문 ${idx + 1}`),
        question: String(q.question || ''),
        isSecret: Boolean(q.isSecret),
        options: Array.isArray(q.options)
          ? (q.options as Array<Record<string, unknown>>).map((o) => ({
              label: String(o.label || ''),
              description: typeof o.description === 'string' ? o.description : undefined,
            }))
          : undefined,
      }));
      if (elicitation && !questions.length) return { action: 'cancel' };
      const requestId = `codex-q-${String(reqId)}`;
      const pending = this.awaitWithAbort<Record<string, string | string[]>>(
        (resolve) => this.pendingQuestions.set(requestId, { tabSessionId: state.tabSessionId, resolve }),
        () => {
          this.pendingQuestions.delete(requestId);
        },
        signal
      );
      this.emit({
        type: 'question_request',
        adapterId: ADAPTER_ID,
        tabSessionId: state.tabSessionId,
        request: { requestId, questions },
      });

      const answers = await pending;
      this.emit({ type: 'question_cleared', adapterId: ADAPTER_ID, tabSessionId: state.tabSessionId, requestId });

      if (elicitation) return toMcpElicitationResponse(params, answers);
      const formatted: Record<string, { answers: string[] }> = {};
      if (answers) {
        for (const [k, v] of Object.entries(answers)) {
          formatted[k] = { answers: Array.isArray(v) ? v : [String(v)] };
        }
      }
      return { answers: formatted };
    }

    // 3. Command / FileChange / Permissions Approval Requests
    if (
      state &&
      (method === 'item/commandExecution/requestApproval' ||
        method === 'item/fileChange/requestApproval' ||
        method === 'item/permissions/requestApproval' ||
        method === 'execCommandApproval' ||
        method === 'applyPatchApproval')
    ) {
      const network = params.networkApprovalContext as { protocol?: string; host?: string } | undefined;
      const amendments = params.proposedNetworkPolicyAmendments as { host?: string; protocol?: string }[] | undefined;
      const networkApproval = !!network || !!amendments?.length;
      let toolName = 'Codex';
      let summary = '';
      let rawInput: string | undefined;

      if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
        toolName = 'Bash';
        const cmd = Array.isArray(params.command) ? params.command.join(' ') : String(params.command || '');
        const targets = network ? [network] : Array.isArray(amendments) ? amendments : [];
        const net = targets.map(t => ['network', t.protocol, t.host].filter(Boolean).join(' ')).join(', ');
        summary = [net, cmd || String(params.reason || '명령 실행 승인')].filter(Boolean).join(' · ');
        rawInput = safeTruncateUtf16(
          [net, cmd ? `$ ${cmd}` : '', params.cwd ? `cwd: ${String(params.cwd)}` : '', params.reason ? `사유: ${String(params.reason)}` : '']
            .filter(Boolean)
            .join('\n'),
          1200
        );
      } else if (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval') {
        toolName = 'Edit';
        const cachedChanges = state.fileChangeCache.get(String(params.itemId || '')) || [];
        const fileList = cachedChanges.map((c) => c.path).filter(Boolean).join(', ');
        summary = fileList || String(params.grantRoot || params.reason || '파일 변경 승인');
        rawInput = cachedChanges.length > 0 ? codexFileChangePatch(cachedChanges) : undefined;
      } else {
        toolName = 'Permissions';
        summary = String(params.reason || '추가 권한 요청');
        rawInput = safeTruncateUtf16(JSON.stringify(params.permissions || {}, null, 2), 1200);
      }

      const allowKey = method.includes('command') || method.includes('Command') ? 'command' : 'file';
      const adminPolicy = loadAdminPolicy();
      const alwaysAllowBlocked = isAlwaysAllowBlockedByPolicy(adminPolicy, toolName, summary);
      if (alwaysAllowBlocked) {
        // Purge any cached session allowance so admin-blocked rules can never be restored mid-turn.
        state.sessionAllowance.delete(allowKey);
      }

      // Auto-accept in turbo mode (unless network allowlist approval or admin-blocked rule)
      if (state.mode === 'turbo' && !networkApproval && !alwaysAllowBlocked) {
        if (method === 'item/permissions/requestApproval') {
          return { permissions: params.permissions || {}, scope: 'turn' };
        }
        if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
          return { decision: 'approved' };
        }
        return { decision: 'accept' };
      }

      // Check session-level allowance maintained by adapter (only when not blocked by admin policy)
      if (!networkApproval && !alwaysAllowBlocked && state.sessionAllowance.has(allowKey)) {
        if (method === 'item/permissions/requestApproval') {
          return { permissions: params.permissions || {}, scope: 'session' };
        }
        if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
          return { decision: 'approved_for_session' };
        }
        return { decision: 'acceptForSession' };
      }

      const requestId = `codex-perm-${String(reqId)}`;

      const prompt: PermissionPrompt = {
        requestId,
        toolName,
        title: `${toolName} 승인 요청`,
        argsSummary: safeTruncateUtf16(summary, 180),
        rawInput,
        options: [
          { optionId: 'accept', name: '허용', kind: 'allow_once' },
          ...(alwaysAllowBlocked || networkApproval
            ? []
            : [{ optionId: 'acceptForSession', name: '이 세션에서 항상 허용', kind: 'allow_always' }]),
          { optionId: 'decline', name: '거절', kind: 'reject_once' },
          { optionId: 'cancel', name: '거절 후 중단', kind: 'reject_always' },
        ],
      };

      this.emit({
        type: 'permission_request',
        adapterId: ADAPTER_ID,
        tabSessionId: state.tabSessionId,
        request: prompt,
      });

      const rawDecision = await this.awaitWithAbort<string>(
        (resolve) => this.pendingPermissions.set(requestId, { tabSessionId: state.tabSessionId, resolve }),
        () => {
          this.pendingPermissions.delete(requestId);
          this.emit({ type: 'permission_cleared', adapterId: ADAPTER_ID, tabSessionId: state.tabSessionId, requestId });
        },
        signal
      );
      this.emit({ type: 'permission_cleared', adapterId: ADAPTER_ID, tabSessionId: state.tabSessionId, requestId });

      const decision = (alwaysAllowBlocked || networkApproval) && rawDecision === 'acceptForSession' ? 'accept' : rawDecision;
      if (decision === 'acceptForSession' && !alwaysAllowBlocked) {
        state.sessionAllowance.add(allowKey);
      }

      if (method === 'item/permissions/requestApproval') {
        if (decision === 'accept') return { permissions: params.permissions || {}, scope: 'turn' };
        if (decision === 'acceptForSession') return { permissions: params.permissions || {}, scope: 'session' };
        return { permissions: {}, scope: 'turn' };
      }

      if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
        if (decision === 'accept') return { decision: 'approved' };
        if (decision === 'acceptForSession') return { decision: 'approved_for_session' };
        if (decision === 'decline') return { decision: { denied: { rejection: 'User declined the request.' } } };
        return { decision: 'abort' };
      }

      if (decision === 'accept' || decision === 'acceptForSession' || decision === 'decline' || decision === 'cancel') {
        return { decision };
      }
      return { decision: 'cancel' };
    }

    return {};
  }

  private awaitWithAbort<T>(
    register: (resolve: (val: T | null) => void) => void,
    cleanup: () => void,
    signal: AbortSignal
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
    });
  }

  /**
   * Releases an ephemeral `codex app-server` started solely for a background quota heartbeat
   * when no Codex threads or interactive prompts are active, preventing idle RAM buildup.
   */
  releaseIdleClientIfUnused(): boolean {
    if (this.clientReaders) return false;
    if (!this.client || !this.client.isAlive) return false;
    if (
      this.tabToThread.size > 0 || this.dispatching.size > 0 || this.resuming.size > 0 ||
      this.pendingPermissions.size > 0 ||
      this.pendingQuestions.size > 0 ||
      this.activeLoginPromise !== null
    ) {
      return false;
    }
    this.client.dispose();
    this.client = null;
    return true;
  }

  dispose(): void {
    this.stopNetworkWatch();
    this.viewedTabIds.clear();
    this.cancelCliLogin();
    for (const state of this.tabToThread.values()) {
      this.clearThreadIdleTimer(state);
      this.disposeAutomation(state);
    }
    for (const p of this.pendingPermissions.values()) p.resolve(null);
    this.pendingPermissions.clear();
    for (const q of this.pendingQuestions.values()) q.resolve(null);
    this.pendingQuestions.clear();
    this.tabToThread.clear();
    this.threadToTab.clear();
    this.evictedThreads.clear();
    this.resumeTargets.clear();
    this.dispatching.clear();
    this.resuming.clear();
    this.client?.dispose();
    this.client = null;
    this.textCoalescer.dispose();
    this.thinkingCoalescer.dispose();
  }
}
