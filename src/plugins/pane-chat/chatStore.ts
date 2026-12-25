import {
  isReadonlyOrchestratorModel,
  READONLY_ORCHESTRATOR_AGENT_PROFILE,
} from '../agent-agy/readonlyOrchestrator';
import { create } from 'zustand';
import { useLayoutStore } from '../../kernel/client/layoutStore';
import {
  agentRpc,
  preservePromptText,
  type AgentDeliveryMode,
  type AgentLoadedSession,
  type AgentModelOption,
  type AgentRuntimeInfo,
  type AgentSendPromptResult,
  type ClientAgentAdapterDescriptor,
} from '../../shared/agentProtocol';
import type {
  AccountQuotaSnapshot,
  AgentEvent,
  AuthPrompt,
  ChatBlock,
  ChatMessage,
  ChatMode,
  OrchestrationMode,
  PermissionPrompt,
  QuestionPrompt,
  SessionMetrics,
} from '../../shared/types';
import { saveSessionOrchestrationPref } from '../../shared/sessionOrchPrefs';
import { piHarnessMode, type PiHarnessMode } from '../../shared/piHarness';
import { FALLBACK_AGY_MODELS } from '../agent-agy/types';
import { FALLBACK_CLAUDE_MODELS } from '../agent-claude/types';
import { sessionProfile, supportsProfiles } from '../../shared/chatProfiles';
import { PI_MODELS } from '../agent-pi/manifest';
import { FALLBACK_CODEX_MODELS } from '../agent-codex/types';
import {
  buildAuthFailureMessage,
  buildAuthRequestErrorMessage,
  buildAuthRequiredFallbackMessage,
  buildAuthSuccessNotice,
  decideDelivery,
  getAdapterCliLabel,
  normalizeDeliveryMode,
  resolveSteerRpcOutcome,
  resolveTargetRuntimeState,
  type ChatPromptDeliveryOption,
} from './deliveryMatrix';

export { getAdapterCliLabel, type ChatPromptDeliveryOption };

function uid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function closeOpenThinkingBlocks(blocks: ChatBlock[], now: number): ChatBlock[] {
  let changed = false;
  const next = blocks.map((b) => {
    if (b.type === 'thinking' && !b.endedAt) {
      changed = true;
      return { ...b, endedAt: now };
    }
    return b;
  });
  return changed ? next : blocks;
}

/**
 * Seals any in-flight streaming assistant message before appending a mid-turn
 * steered user message so subsequent assistant deltas create a fresh reply
 * below the steered bubble instead of piling up above it.
 */
export function appendSteeredUserMessage(
  list: ChatMessage[],
  steerUserMsg: ChatMessage,
  now: number
): ChatMessage[] {
  const next: ChatMessage[] = [];
  for (const msg of list) {
    if (msg.role === 'assistant' && msg.streaming) {
      const hasContent = Boolean(
        msg.text.trim() ||
        msg.thinking?.trim() ||
        msg.focus?.trim() ||
        (msg.tools && msg.tools.length > 0) ||
        (msg.blocks && msg.blocks.length > 0)
      );
      if (!hasContent) {
        continue;
      }
      next.push({
        ...msg,
        streaming: false,
        focus: undefined,
        endedAt: msg.endedAt ?? now,
        blocks: msg.blocks ? closeOpenThinkingBlocks(msg.blocks, now) : msg.blocks,
      });
      continue;
    }
    next.push(msg);
  }
  next.push(steerUserMsg);
  return next;
}

/**
 * Locates the active streaming assistant message even when a mid-turn steered
 * user message has been appended after it in the timeline.
 */
function findActiveAssistantIndex(list: ChatMessage[], toolId?: string): number {
  if (toolId) {
    for (let i = list.length - 1; i >= 0; i--) {
      const msg = list[i];
      if (msg.role === 'assistant' && msg.tools?.some((t) => t.id === toolId)) {
        return i;
      }
    }
  }
  for (let i = list.length - 1; i >= 0; i--) {
    const msg = list[i];
    if (msg.role === 'assistant' && msg.streaming) {
      return i;
    }
  }
  const lastIdx = list.length - 1;
  return lastIdx >= 0 && list[lastIdx].role === 'assistant' ? lastIdx : -1;
}

const DEFAULT_FALLBACK_MODELS_BY_ADAPTER: Record<string, AgentModelOption[]> = {
  'agent-agy': FALLBACK_AGY_MODELS,
  'agent-claude': FALLBACK_CLAUDE_MODELS,
  'agent-codex': FALLBACK_CODEX_MODELS,
  'agent-pi': PI_MODELS,
};

export interface QueuedPromptItem {
  id: string;
  prompt: string;
  images?: string[];
  piHarness?: PiHarnessMode;
}

export interface ChatTabState extends Record<string, unknown> {
  delegatedObserver?: boolean;
  contextOpen?: boolean;
  profileId?: string;
  sessionId: string;
  adapterId: string;
  externalSessionId: string | null;
  agyConversationId: string | null;
  cwd: string;
  addDirs?: string[];
  projectLabel?: string;
  model: string;
  effort: string;
  mode: ChatMode;
  piHarness?: PiHarnessMode;
  orchestrationMode?: OrchestrationMode;
  orchestrationModePinned?: boolean;
  moonshotBoost?: boolean;
  moonshotBoostPinned?: boolean;
  agentProfile?: string;
  workflowId?: string;
  source?: 'cli' | 'app' | 'new';
  initialPrompt?: string;
}

type CoordinatorState = Pick<ChatTabState, 'model' | 'agentProfile' | 'orchestrationMode'>;

export function resolveModelSwitch(state: CoordinatorState, model: string, effort = '') {
  const patch: Partial<ChatTabState> = { model, effort };
  let notice: string | undefined;
  if (isReadonlyOrchestratorModel(model)) {
    patch.agentProfile = READONLY_ORCHESTRATOR_AGENT_PROFILE;
    if (!state.orchestrationMode || state.orchestrationMode === 'solo') {
      patch.orchestrationMode = 'efficiency';
      patch.orchestrationModePinned = true;
      notice = '오케스트레이터 네온(읽기전용) 활성화 — 직접 수정·명령 차단, 멀티에이전트 위임 전담';
    }
  } else if (isReadonlyOrchestratorModel(state.model) && state.agentProfile === READONLY_ORCHESTRATOR_AGENT_PROFILE) {
    patch.agentProfile = undefined;
  }
  return { patch, notice };
}

export function resolveOutgoingPromptCoordinatorParams(
  state: CoordinatorState & { adapterId?: string },
  orchestrationMode = state.orchestrationMode
) {
  if (isReadonlyOrchestratorModel(state.model)) {
    return {
      agentProfile: READONLY_ORCHESTRATOR_AGENT_PROFILE,
      orchestrationMode: !orchestrationMode || orchestrationMode === 'solo' ? 'efficiency' : orchestrationMode,
    };
  }
  return {
    ...(orchestrationMode ? { orchestrationMode } : {}),
    ...((state.adapterId || 'agent-agy') === 'agent-agy' && state.agentProfile && state.agentProfile !== 'default'
      ? { agentProfile: state.agentProfile }
      : {}),
  };
}

// A queued follow-up keeps the mode the author saw at submission, even after a picker change.
function queuedState(state: ChatTabState, item: QueuedPromptItem): ChatTabState {
  return item.piHarness && state.adapterId === 'agent-pi' ? { ...state, piHarness: item.piHarness } : state;
}

export interface ChatRuntimeBridgeCallbacks {
  invokeRpc: <TRes = unknown>(method: string, payload?: unknown) => Promise<TRes>;
  getPendingMessageMode: () => ChatPromptDeliveryOption;
  updateTabStateBySession: (tabSessionId: string, patch: Partial<ChatTabState>) => void;
  updateTabTitleIfDefault: (groupId: string, tabId: string, prompt: string) => void;
  updateTabTitleBySession: (tabSessionId: string, title: string) => void;
  findTabBySessionId: (tabSessionId: string) => { groupId: string; tabId: string; state: ChatTabState } | null;
}

interface HydrateOptions {
  sourceIdentity?: string;
  revision?: string;
  allowEmpty?: boolean;
}

export type SlashCommand = { name: string; description: string };

export interface ChatSessionStoreState {
  evictInactiveSessions: (activeSessionIds: Set<string>, maxWarmInactive?: number) => void;
  keepHistoryBySession: Record<string, boolean>;
  /** Only retain the ID needed to acknowledge a completed response on disk. */
  unflushedTurnBySession: Record<string, string>;
  hydratedSourceBySession: Record<string, string>;
  syncRevisionBySession: Record<string, string>;
  syncGenerationBySession: Record<string, number>;
  syncTriggerBySession: Record<string, number>;
  requestSessionSync: (tabSessionId: string) => void;
  syncSessionFromDisk: (
    tabSessionId: string, adapterId: string, externalSessionId: string, opts?: { force?: boolean }
  ) => Promise<void>;
  messagesBySession: Record<string, ChatMessage[]>;
  metricsBySession: Record<string, SessionMetrics>;
  runningSessions: Record<string, boolean>;
  activeTurnIdBySession: Record<string, string | null>;
  compactingSessions: Record<string, boolean>;
  queuedPromptsBySession: Record<string, QueuedPromptItem[]>;
  authPrompts: Record<string, AuthPrompt>;
  permissionPrompts: Record<string, PermissionPrompt>;
  questionPrompts: Record<string, QuestionPrompt>;
  noticesBySession: Record<string, Array<{ id: string; level: 'info' | 'warn' | 'error'; text: string }>>;
  errorsBySession: Record<string, string>;
  /** Legacy mirror of `accountQuotaByAdapter['agent-agy']` for backward compat */
  accountQuota: AccountQuotaSnapshot | null;
  accountQuotaByAdapter: Record<string, AccountQuotaSnapshot>;
  loadingQuota: boolean;
  loadingQuotaByAdapter: Record<string, boolean>;
  adapterAvailable: boolean;
  availableAdapters: ClientAgentAdapterDescriptor[];
  /** Legacy mirror of `availableModelsByAdapter['agent-agy']` */
  availableModels: AgentModelOption[];
  availableModelsByAdapter: Record<string, AgentModelOption[]>;
  runtimeInfoByAdapter: Record<string, AgentRuntimeInfo>;
  availableCommandsByAdapter: Record<string, SlashCommand[]>;
  availableCommands: SlashCommand[];
  callbacks: ChatRuntimeBridgeCallbacks | null;

  setCallbacks: (cbs: ChatRuntimeBridgeCallbacks | null) => void;
  setAdapterAvailable: (available: boolean) => void;
  setAvailableAdapters: (adapters: ClientAgentAdapterDescriptor[]) => void;
  setAccountQuota: (snap: AccountQuotaSnapshot, adapterId?: string) => void;
  setAvailableModels: (models: AgentModelOption[], adapterId?: string) => void;
  refreshAccountQuota: (force?: boolean, adapterId?: string) => Promise<void>;
  refreshAllAccountQuotas: (force?: boolean) => Promise<void>;
  refreshModels: (force?: boolean, adapterId?: string) => Promise<void>;
  refreshRuntimeInfo: (adapterId?: string) => Promise<void>;

  hydrateSession: (
    tabSessionId: string,
    messages: ChatMessage[],
    metrics?: SessionMetrics | null,
    opts?: HydrateOptions
  ) => void;
  setSessionMetrics: (tabSessionId: string, metrics: SessionMetrics) => void;
  sendPrompt: (
    groupId: string,
    tabId: string,
    state: ChatTabState,
    prompt: string,
    images?: string[],
    delivery?: ChatPromptDeliveryOption,
    expectedTurnId?: string | null
  ) => Promise<void>;
  removeQueuedPrompt: (tabSessionId: string, queueId: string) => void;
  updateQueuedPrompt: (tabSessionId: string, queueId: string, nextPrompt: string) => void;
  sendQueuedNow: (groupId: string, tabId: string, state: ChatTabState, queueId: string) => Promise<void>;
  clearQueuedPrompts: (tabSessionId: string) => void;
  cancelTurn: (tabSessionId: string, adapterIdOverride?: string) => Promise<void>;
  submitAuthCode: (tabSessionId: string, code: string) => Promise<void>;
  startCliLogin: (tabSessionId: string, methodId?: string) => Promise<{ ok: boolean; error?: string }>;
  cancelCliLogin: (tabSessionId: string) => Promise<void>;
  dismissAuthPrompt: (tabSessionId: string) => void;
  respondPermission: (
    tabSessionId: string,
    requestId: string,
    optionId: string | null,
    adapterIdOverride?: string
  ) => Promise<void>;
  respondQuestion: (
    tabSessionId: string,
    requestId: string,
    answers: Record<string, string | string[]> | null
  ) => Promise<void>;
  dismissNotice: (tabSessionId: string, noticeId: string) => void;
  showInfoNotice: (tabSessionId: string, text: string) => void;
  appendLocalNotice: (tabSessionId: string, text: string) => void;
  attachStartedSession: (tabSessionId: string) => void;
  handleAgyEvent: (ev: AgentEvent) => void;
  handleAgentEvent: (ev: AgentEvent | { type: 'permission_resolved'; tabSessionId: string; requestId?: string }
    | { type: 'question_resolved'; tabSessionId: string; requestId?: string }) => void;
  cleanupSession: (tabSessionId: string, opts?: { preserveApprovals?: boolean }) => void;
}

function resolveAdapterForSession(
  cbs: ChatRuntimeBridgeCallbacks | null,
  tabSessionId: string,
  override?: string
): string {
  if (override) return override;
  const tab = cbs?.findTabBySessionId(tabSessionId);
  return tab?.state?.adapterId || 'agent-agy';
}

const noCommands: SlashCommand[] = [];
const evictedSessions = new Set<string>();
const lastVisible = new Map<string, number>();
let activation = 0;
let unsubscribeLayout: (() => void) | undefined;

function activeChats() {
  const { groups, focusedGroupId } = useLayoutStore.getState();
  const visible = new Set<string>();
  let adapter = 'agent-agy';
  for (const group of Object.values(groups)) {
    const tab = group.tabs.find(t => t.id === group.activeTabId);
    if (tab?.paneType !== 'chat') continue;
    const state = tab.state as ChatTabState;
    if (state?.sessionId) visible.add(state.sessionId);
    if (group.id === focusedGroupId) adapter = state?.adapterId || 'agent-agy';
  }
  return { visible, adapter };
}

function refreshActiveChats() {
  const { visible, adapter } = activeChats();
  const store = useChatSessionStore.getState();
  const availableCommands = store.availableCommandsByAdapter[adapter] ?? noCommands;
  if (store.availableCommands !== availableCommands) useChatSessionStore.setState({ availableCommands });
  for (const sid of visible) {
    if (!evictedSessions.delete(sid)) continue;
    const state = store.callbacks?.findTabBySessionId(sid)?.state;
    const external = state?.externalSessionId ?? state?.agyConversationId;
    if (external) void store.syncSessionFromDisk(sid, state?.adapterId || 'agent-agy', external);
  }
}

const pendingSyncAfterTurn = new Set<string>();
const inFlightSyncBySession = new Map<string, { source: string; promise: Promise<void> }>();

const activePromptTokens = new Map<string, Set<symbol>>();

function beginPromptToken(sid: string): symbol {
  const token = Symbol();
  const tokens = activePromptTokens.get(sid) ?? new Set<symbol>();
  tokens.add(token);
  activePromptTokens.set(sid, tokens);
  return token;
}

function isPromptTokenAlive(sid: string, token: symbol): boolean {
  return activePromptTokens.get(sid)?.has(token) === true;
}

function endPromptToken(sid: string, token: symbol): void {
  const tokens = activePromptTokens.get(sid);
  if (tokens?.delete(token) && !tokens.size) activePromptTokens.delete(sid);
}

function syncBlocked(state: ChatSessionStoreState, sid: string): boolean {
  return Boolean(state.runningSessions[sid] || state.compactingSessions[sid] ||
    state.queuedPromptsBySession[sid]?.length || state.messagesBySession[sid]?.some(m => m.streaming));
}

function drainPendingSync(sid: string) {
  const store = useChatSessionStore.getState();
  if (!pendingSyncAfterTurn.has(sid) || syncBlocked(store, sid)) return;
  const state = store.callbacks?.findTabBySessionId(sid)?.state;
  const conversationId = state?.externalSessionId ?? state?.agyConversationId;
  if (conversationId) {
    void store.syncSessionFromDisk(sid, state?.adapterId || 'agent-agy', conversationId, { force: true });
  }
}

export function withRuntimeMetrics(metrics: SessionMetrics, current?: SessionMetrics): SessionMetrics {
  if (!current || metrics.conversationId !== current.conversationId) return metrics;
  const merged = { ...metrics };
  for (const key of [
    'autoCompactThreshold', 'isAutoCompactEnabled', 'precomputeCompactionEnabled',
    'idleCompactionEnabled', 'compactRecoveryState', 'limitAutoResumeAt',
  ] as const) {
    if (metrics[key] === undefined && current[key] !== undefined) Object.assign(merged, { [key]: current[key] });
  }
  return merged;
}

// Live and persisted messages can have different IDs. Require matching content
// before acknowledging a completed turn, even for a forced refresh.
function sameContent(a: ChatMessage, b: ChatMessage) {
  if (a.role !== b.role) return false;
  const text = a.text.trim();
  return text ? text.replace(/\s+/g, ' ') === b.text.trim().replace(/\s+/g, ' ') : !b.text.trim() && a.id === b.id;
}

function mergeDiskWindow(old: ChatMessage[], disk: ChatMessage[]): ChatMessage[] | null {
  // Both adapters return a sliding window. Anchor on persistent IDs first.
  let start = old.findIndex(m => m.id === disk[0].id && m.role === disk[0].role);
  if (start < 0 && old.length >= disk.length) {
    // A window made entirely of live messages has no shared IDs.
    for (let overlap = disk.length; overlap > 0; overlap--) {
      const offset = old.length - overlap;
      if (disk.every((m, i) => i >= overlap || sameContent(old[offset + i], m))) {
        start = offset;
        break;
      }
    }
  }
  if (start < 0) return old.length > disk.length ? null : disk;
  if (start + disk.length < old.length) return null;
  return start ? [...old.slice(0, start), ...disk] : disk;
}

function withoutKey<T>(record: Record<string, T>, sid: string): Record<string, T> {
  const next = { ...record };
  delete next[sid];
  return next;
}

function warnSession(state: ChatSessionStoreState, sid: string, text: string) {
  return {
    ...state.noticesBySession,
    [sid]: [...(state.noticesBySession[sid] || []).slice(-3), { id: uid('nt'), level: 'warn' as const, text }],
  };
}

/**
 * Multi-adapter session & streaming store owned by `pane-chat`.
 * Dynamically routes RPCs to `agent-agy`, `agent-claude`, or `agent-codex` via `adapterId`.
 */
export const useChatSessionStore = create<ChatSessionStoreState>((set, get) => ({
  keepHistoryBySession: {},
  unflushedTurnBySession: {},
  hydratedSourceBySession: {},
  syncRevisionBySession: {},
  syncGenerationBySession: {},
  syncTriggerBySession: {},
  messagesBySession: {},
  metricsBySession: {},
  runningSessions: {},
  activeTurnIdBySession: {},
  compactingSessions: {},
  queuedPromptsBySession: {},
  authPrompts: {},
  permissionPrompts: {},
  questionPrompts: {},
  noticesBySession: {},
  errorsBySession: {},
  accountQuota: null,
  accountQuotaByAdapter: {},
  loadingQuota: false,
  loadingQuotaByAdapter: {},
  adapterAvailable: true,
  availableAdapters: [],
  availableModels: FALLBACK_AGY_MODELS,
  availableModelsByAdapter: { ...DEFAULT_FALLBACK_MODELS_BY_ADAPTER },
  runtimeInfoByAdapter: {},
  availableCommandsByAdapter: {},
  availableCommands: noCommands,
  callbacks: null,

  setCallbacks: (callbacks) => {
    unsubscribeLayout?.();
    set({ callbacks });
    unsubscribeLayout = undefined;
    if (!callbacks) return;
    refreshActiveChats();
    unsubscribeLayout = useLayoutStore.subscribe((next, prev) => {
      if (next.groups !== prev.groups || next.focusedGroupId !== prev.focusedGroupId) refreshActiveChats();
    });
  },

  evictInactiveSessions: (activeSessionIds, maxWarmInactive = 10) => {
    const visible = activeChats().visible;
    for (const sid of activeSessionIds) visible.add(sid);
    for (const sid of visible) lastVisible.set(sid, ++activation);
    set(prev => {
      const candidates = Object.keys(prev.messagesBySession).reverse().filter(sid =>
        !visible.has(sid) && !prev.permissionPrompts[sid] && !prev.questionPrompts[sid] &&
        !prev.authPrompts[sid] && !prev.keepHistoryBySession[sid] && !syncBlocked(prev, sid)
      );
      const cold = candidates.sort((a, b) => (lastVisible.get(b) ?? 0) - (lastVisible.get(a) ?? 0))
        .slice(Math.max(0, maxWarmInactive));
      if (!cold.length) return prev;
      const messagesBySession = { ...prev.messagesBySession };
      const unflushedTurnBySession = { ...prev.unflushedTurnBySession };
      const hydratedSourceBySession = { ...prev.hydratedSourceBySession };
      const syncRevisionBySession = { ...prev.syncRevisionBySession };
      for (const sid of cold) {
        delete messagesBySession[sid];
        delete unflushedTurnBySession[sid];
        delete hydratedSourceBySession[sid];
        delete syncRevisionBySession[sid];
        lastVisible.delete(sid);
        evictedSessions.add(sid);
        inFlightSyncBySession.delete(sid);
      }
      return { messagesBySession, unflushedTurnBySession, hydratedSourceBySession, syncRevisionBySession };
    });
  },
  setAdapterAvailable: (adapterAvailable) => set({ adapterAvailable }),

  setAvailableAdapters: (adapters) =>
    set((prev) => {
      const nextModels = { ...prev.availableModelsByAdapter };
      for (const a of adapters) {
        if (!nextModels[a.id] && a.fallbackModels?.length) {
          nextModels[a.id] = [...a.fallbackModels];
        }
      }
      return {
        availableAdapters: adapters,
        adapterAvailable: adapters.length > 0,
        availableModelsByAdapter: nextModels,
      };
    }),

  setAccountQuota: (snap, adapterId) => {
    const id = adapterId || snap?.adapterId || 'agent-agy';
    if (!snap) return;
    set((prev) => {
      const hasBuckets = snap.buckets.length > 0;
      const existing = prev.accountQuotaByAdapter[id];
      if (!hasBuckets && existing && existing.buckets.length > 0) {
        // Preserve existing buckets while recording latest error if any
        if (!snap.error) return prev;
        return {
          accountQuotaByAdapter: {
            ...prev.accountQuotaByAdapter,
            [id]: { ...existing, error: snap.error },
          },
        };
      }
      return {
        accountQuotaByAdapter: { ...prev.accountQuotaByAdapter, [id]: { ...snap, adapterId: id } },
        ...(id === 'agent-agy' && hasBuckets ? { accountQuota: snap } : {}),
      };
    });
  },

  refreshAccountQuota: async (force = false, adapterId = 'agent-agy') => {
    const cbs = get().callbacks;
    if (!cbs) return;
    set((prev) => {
      const next = { ...prev.loadingQuotaByAdapter, [adapterId]: true };
      return { loadingQuotaByAdapter: next, loadingQuota: true };
    });
    try {
      const snap = await cbs.invokeRpc<AccountQuotaSnapshot>(agentRpc(adapterId, 'quota.get'), { force });
      if (snap) {
        get().setAccountQuota(snap, adapterId);
      }
    } catch (err) {
      const existing = get().accountQuotaByAdapter[adapterId];
      if (!existing || existing.buckets.length === 0) {
        get().setAccountQuota(
          {
            adapterId,
            buckets: [],
            updatedAt: null,
            error: err instanceof Error ? err.message : String(err),
          },
          adapterId
        );
      }
    } finally {
      set((prev) => {
        const next = { ...prev.loadingQuotaByAdapter, [adapterId]: false };
        return {
          loadingQuotaByAdapter: next,
          loadingQuota: Object.values(next).some(Boolean),
        };
      });
    }
  },

  refreshAllAccountQuotas: async (force = false) => {
    const adapters = get().availableAdapters;
    const ids =
      adapters.length > 0 ? adapters.map((a) => a.id) : ['agent-agy', 'agent-claude', 'agent-codex'];
    await Promise.allSettled(ids.map((id) => get().refreshAccountQuota(force, id)));
  },

  setAvailableModels: (models, adapterId = 'agent-agy') => {
    if (!Array.isArray(models) || models.length === 0) return;
    const cleaned = models.filter((m) => m && m.value && m.value !== 'default');
    if (cleaned.length === 0) return;
    set((prev) => ({
      availableModelsByAdapter: { ...prev.availableModelsByAdapter, [adapterId]: cleaned },
      ...(adapterId === 'agent-agy' ? { availableModels: cleaned } : {}),
    }));
  },

  refreshModels: async (force = false, adapterId = 'agent-agy') => {
    const cbs = get().callbacks;
    if (!cbs) return;
    try {
      const models = await cbs.invokeRpc<AgentModelOption[]>(agentRpc(adapterId, 'models.list'), { force });
      if (Array.isArray(models) && models.length > 0) {
        get().setAvailableModels(models, adapterId);
      }
    } catch {
      // keep fallback models
    }
  },

  refreshRuntimeInfo: async (adapterId = 'agent-agy') => {
    const cbs = get().callbacks;
    if (!cbs) return;
    try {
      const info = await cbs.invokeRpc<AgentRuntimeInfo>(agentRpc(adapterId, 'runtime.info'));
      if (info && typeof info === 'object') {
        set((prev) => ({
          runtimeInfoByAdapter: { ...prev.runtimeInfoByAdapter, [adapterId]: info },
        }));
      }
    } catch {
      // ignore if adapter unavailable
    }
  },

  requestSessionSync: (sid) => set(prev => ({
    syncTriggerBySession: { ...prev.syncTriggerBySession, [sid]: (prev.syncTriggerBySession[sid] || 0) + 1 },
  })),

  syncSessionFromDisk: async (sid, adapterId, externalSessionId, opts) => {
    const state = get();
    const cbs = state.callbacks;
    if (!cbs || !externalSessionId) return;
    if (syncBlocked(state, sid)) {
      pendingSyncAfterTurn.add(sid);
      return;
    }
    const source = `${adapterId}:${externalSessionId}`;
    const current = inFlightSyncBySession.get(sid);
    if (current?.source === source && !opts?.force) return current.promise;

    pendingSyncAfterTurn.delete(sid);
    const generation = (state.syncGenerationBySession[sid] || 0) + 1;
    set({ syncGenerationBySession: { ...state.syncGenerationBySession, [sid]: generation } });
    const load = async () => {
      const loaded = await cbs.invokeRpc<AgentLoadedSession & { revision?: string }>(
        agentRpc(adapterId, 'sessions.load'), { conversationId: externalSessionId }
      );
      const latest = get();
      if (!loaded || latest.syncGenerationBySession[sid] !== generation ||
          inFlightSyncBySession.get(sid)?.promise !== promise || latest.callbacks !== cbs) return;
      const tab = cbs.findTabBySessionId(sid);
      if (!tab || (tab.state.adapterId || 'agent-agy') !== adapterId ||
          (tab.state.externalSessionId ?? tab.state.agyConversationId) !== externalSessionId) return;
      latest.hydrateSession(sid, loaded.messages, loaded.metrics, {
        sourceIdentity: source, revision: loaded.revision,
      });
    };
    const promise = load().catch(() => {
      // A missing or partially written transcript must not clear the current view.
    }).finally(() => {
      if (inFlightSyncBySession.get(sid)?.promise === promise) inFlightSyncBySession.delete(sid);
    });
    inFlightSyncBySession.set(sid, { source, promise });
    return promise;
  },

  hydrateSession: (sid, diskMessages, diskMetrics, opts) => {
    set(prev => {
      const old = prev.messagesBySession[sid];
      const source = opts?.sourceIdentity;
      const changedSource = source !== undefined && source !== prev.hydratedSourceBySession[sid];
      const current = prev.metricsBySession[sid];
      const metrics = diskMetrics && withRuntimeMetrics(diskMetrics, current);
      let messages = diskMessages;
      if (syncBlocked(prev, sid)) {
        pendingSyncAfterTurn.add(sid);
        if (!changedSource && metrics?.lastCallAt && (!current || current.conversationId === metrics.conversationId) &&
            metrics.lastCallAt > (current?.lastCallAt ?? 0)) {
          return { metricsBySession: { ...prev.metricsBySession, [sid]: metrics } };
        }
        return prev;
      }
      // Automatic rollover changes the sync target, not ownership of the
      // visible history. Only an explicit source change may replace it.
      if (!changedSource && prev.keepHistoryBySession[sid]) {
        return metrics ? { metricsBySession: { ...prev.metricsBySession, [sid]: metrics } } : prev;
      }
      if (!messages.length && old?.length && !opts?.allowEmpty) return prev;
      const completed = prev.unflushedTurnBySession[sid];
      if (old?.length && messages.length && (!changedSource || !prev.hydratedSourceBySession[sid])) {
        const merged = mergeDiskWindow(old, messages);
        if (!merged) return prev;
        // An identical answer from an earlier turn is not an acknowledgement.
        if (completed) {
          const index = old.findIndex(message => message.id === completed);
          if (index >= 0 && !merged.some((m, i) => i >= index && sameContent(old[index], m))) return prev;
        }
        // The disk transcript can omit in-memory context and tool metadata.
        // Keep it only for the same response at the same position in this session.
        messages = merged.map((message, i) => {
          const live = old[i];
          if (!live?.turnContext || live === message || !sameContent(live, message) ||
              (live.id !== message.id && (!i || !sameContent(old[i - 1], merged[i - 1])))) return message;
          const disk = message.turnContext;
          const turnContext = !disk ? live.turnContext : live.turnContext.fromTranscript ? disk : {
            ...live.turnContext,
            systemPrompt: disk.systemPrompt ?? live.turnContext.systemPrompt,
            directive: live.turnContext.directive || disk.directive,
            activeTools: disk.activeTools ?? live.turnContext.activeTools,
            recordedMessages: disk.recordedMessages,
            requestMetadata: disk.requestMetadata,
          };
          return { ...message, turnContext, tools: message.tools?.length ? message.tools : live.tools };
        });
      }
      const last = old?.at(-1);
      const next = messages.at(-1);
      const replace = changedSource || !old?.length ||
        (opts?.revision !== undefined && opts.revision !== prev.syncRevisionBySession[sid]) ||
        old.length !== messages.length || last?.id !== next?.id || last?.role !== next?.role ||
        last?.text !== next?.text || last?.blocks?.length !== next?.blocks?.length ||
        last?.turnContext?.systemPrompt !== next?.turnContext?.systemPrompt ||
        last?.turnContext?.recordedMessages !== next?.turnContext?.recordedMessages;
      return {
        keepHistoryBySession: changedSource ? withoutKey(prev.keepHistoryBySession, sid) : prev.keepHistoryBySession,
        unflushedTurnBySession: completed ? withoutKey(prev.unflushedTurnBySession, sid) : prev.unflushedTurnBySession,
        messagesBySession: replace ? { ...prev.messagesBySession, [sid]: messages } : prev.messagesBySession,
        metricsBySession: metrics ? { ...prev.metricsBySession, [sid]: metrics }
          : changedSource ? withoutKey(prev.metricsBySession, sid) : prev.metricsBySession,
        hydratedSourceBySession: changedSource
          ? { ...prev.hydratedSourceBySession, [sid]: source } : prev.hydratedSourceBySession,
        syncRevisionBySession: opts?.revision !== undefined
          ? { ...prev.syncRevisionBySession, [sid]: opts.revision }
          : replace ? withoutKey(prev.syncRevisionBySession, sid) : prev.syncRevisionBySession,
      };
    });
    if (get().callbacks) refreshActiveChats();
  },

  setSessionMetrics: (tabSessionId, metrics) => {
    set((prev) => ({
      metricsBySession: { ...prev.metricsBySession, [tabSessionId]: metrics },
    }));
  },

  sendPrompt: async (groupId, tabId, state, prompt, images, delivery, expectedTurnId) => {
    const trimmed = preservePromptText(prompt);
    const hasImages = Array.isArray(images) && images.length > 0;
    if (!trimmed && !hasImages) return;
    const cbs = get().callbacks;
    if (!cbs) return;

    const sid = state.sessionId;
    const latestState = cbs.findTabBySessionId(sid)?.state;
    const adapterId = state.adapterId || 'agent-agy';
    const pi = adapterId === 'agent-pi';
    const harness = pi ? { piHarness: piHarnessMode(state.piHarness ?? latestState?.piHarness) } : {};
    const coordinatorParams = resolveOutgoingPromptCoordinatorParams(state, latestState?.orchestrationMode);
    const effectiveMoonshotBoost =
      typeof latestState?.moonshotBoost === 'boolean'
        ? latestState.moonshotBoost
        : state.moonshotBoost;
    const enqueue = () => {
      set((prev) => ({
        queuedPromptsBySession: {
          ...prev.queuedPromptsBySession,
          [sid]: [...(prev.queuedPromptsBySession[sid] || []), { id: uid('q'), prompt: trimmed, images, ...harness }],
        },
      }));
    };

    const snap = get();
    const adapterDesc = snap.availableAdapters.find((a) => a.id === adapterId) || null;
    const isAdapterOnline =
      snap.availableAdapters.length > 0 ? Boolean(adapterDesc) : snap.adapterAvailable;
    const adapterSupportsSteering = Boolean(adapterDesc?.capabilities?.steering);
    const rawMode: ChatPromptDeliveryOption = delivery || cbs.getPendingMessageMode() || 'auto';

    if (rawMode === 'immediate') {
      if (!isAdapterOnline) {
        enqueue();
        return;
      }
      if (snap.runningSessions[sid]) {
        await get().cancelTurn(sid, adapterId);
      }
    } else {
      const deliveryMode = normalizeDeliveryMode(rawMode);
      const targetState = resolveTargetRuntimeState({
        adapterAvailable: isAdapterOnline,
        hasQuestionPrompt: Boolean(snap.questionPrompts[sid]),
        hasPermissionPrompt: Boolean(snap.permissionPrompts[sid]),
        isCompacting: Boolean(snap.compactingSessions[sid]),
        isRunning: Boolean(snap.runningSessions[sid]),
      });
      const activeTurnId = snap.activeTurnIdBySession[sid] ?? null;
      const effectiveExpectedTurnId = expectedTurnId !== undefined ? expectedTurnId : activeTurnId;

      const decision = decideDelivery({
        state: targetState,
        mode: deliveryMode,
        expectedTurnId: effectiveExpectedTurnId,
        activeTurnId,
        adapterSupportsSteering,
      });

      if (decision.kind === 'queued_offline') {
        enqueue();
        return;
      }

      if (decision.kind === 'refuse') {
        enqueue();
        set((prev) => ({
          noticesBySession: {
            ...prev.noticesBySession,
            [sid]: [
              ...(prev.noticesBySession[sid] || []).slice(-3),
              {
                id: uid('nt'),
                level: 'info',
                text:
                  decision.reason === 'turn_conflict'
                    ? '진행 중인 턴이 변경되어 스티어링 대신 대기열에 추가했습니다.'
                    : '현재 상태에서는 스티어링할 수 없어 대기열에 추가했습니다.',
              },
            ],
          },
        }));
        return;
      }

      if (decision.deliverAs === 'follow_up' && decision.expect === 'queued') {
        enqueue();
        return;
      }

      if (decision.deliverAs === 'steer') {
        const now = Date.now();
        const convId = state.externalSessionId ?? state.agyConversationId ?? null;
        const steerUserMsg: ChatMessage = {
          id: uid('u'),
          role: 'user',
          text: trimmed,
          images: images && images.length > 0 ? images : undefined,
          createdAt: now,
          steered: true,
        };

        const promptToken = beginPromptToken(sid);
        try {
          const res = await cbs.invokeRpc<AgentSendPromptResult>(agentRpc(adapterId, 'prompt.send'), {
            tabSessionId: sid,
            agyConversationId: convId,
            externalSessionId: convId,
            ...(supportsProfiles(adapterId) && { profileId: state.profileId }),
            prompt: trimmed,
            cwd: state.cwd,
            addDirs: state.addDirs,
            model: state.model,
            effort: state.effort,
            mode: state.mode,
            ...harness,
            ...coordinatorParams,
            ...(typeof effectiveMoonshotBoost === 'boolean' ? { moonshotBoost: effectiveMoonshotBoost } : {}),
            images,
            deliveryMode: 'steer' as AgentDeliveryMode,
            expectedTurnId: decision.expectedTurnId ?? activeTurnId,
          });

          if (!isPromptTokenAlive(sid, promptToken)) return;
          const outcome = resolveSteerRpcOutcome(res);
          if (outcome.action === 'steered_in_flight') {
            set((prev) => ({
              messagesBySession: {
                ...prev.messagesBySession,
                [sid]: appendSteeredUserMessage(prev.messagesBySession[sid] || [], steerUserMsg, now),
              },
              activeTurnIdBySession: outcome.turnId
                ? { ...prev.activeTurnIdBySession, [sid]: outcome.turnId }
                : prev.activeTurnIdBySession,
              errorsBySession: { ...prev.errorsBySession, [sid]: '' },
            }));
            return;
          }

          if (outcome.action === 'downgrade_to_queue') {
            enqueue();
            // If the active turn already finished while the steer RPC was in flight, drain cleanly.
            if (!get().runningSessions[sid] && !get().errorsBySession[sid]) {
              const queued = get().queuedPromptsBySession[sid] || [];
              const head = queued[0];
              if (head) {
                const target = cbs.findTabBySessionId(sid);
                if (target) {
                  get().removeQueuedPrompt(sid, head.id);
                  setTimeout(() => {
                    const fresh = cbs.findTabBySessionId(sid);
                    if (fresh) {
                      void get().sendPrompt(
                        fresh.groupId,
                        fresh.tabId,
                        queuedState(fresh.state, head),
                        head.prompt,
                        head.images,
                        'follow_up'
                      );
                    }
                  }, 80);
                }
              }
            }
            return;
          }

          if (outcome.action === 'auth_required') {
            set((prev) => {
              const existingAuth = prev.authPrompts[sid];
              return {
                authPrompts: {
                  ...prev.authPrompts,
                  [sid]: {
                    ...existingAuth,
                    mode: existingAuth?.mode || ('acp' as const),
                    message: existingAuth?.message || buildAuthRequiredFallbackMessage(adapterId),
                    pendingRetry: {
                      groupId,
                      tabId,
                      prompt: trimmed,
                      images,
                    },
                  },
                },
                errorsBySession: { ...prev.errorsBySession, [sid]: '' },
              };
            });
            return;
          }

          enqueue();
          set((prev) => ({
            errorsBySession: { ...prev.errorsBySession, [sid]: outcome.error },
          }));
          return;
        } catch (err) {
          if (!isPromptTokenAlive(sid, promptToken)) return;
          enqueue();
          set((prev) => ({
            errorsBySession: {
              ...prev.errorsBySession,
              [sid]:
                err instanceof Error
                  ? err.message
                  : `에이전트 어댑터(${adapterId})가 비활성화되어 있습니다.`,
            },
          }));
          return;
        } finally {
          endPromptToken(sid, promptToken);
        }
      }
    }

    const now = Date.now();
    const userMsg: ChatMessage = {
      id: uid('u'),
      role: 'user',
      text: trimmed,
      images: images && images.length > 0 ? images : undefined,
      createdAt: now,
    };
    const assistantMsg: ChatMessage = {
      id: uid('a'),
      role: 'assistant',
      text: '',
      tools: [],
      blocks: [],
      createdAt: now,
      streaming: true,
    };

    const isFirst = (get().messagesBySession[sid]?.length || 0) === 0;
    if (isFirst) {
      cbs.updateTabTitleIfDefault(groupId, tabId, trimmed || (images?.[0]?.split('/').pop() ?? '이미지'));
    }

    set((prev) => ({
      messagesBySession: {
        ...prev.messagesBySession,
        [sid]: [...(prev.messagesBySession[sid] || []), userMsg, assistantMsg],
      },
      runningSessions: { ...prev.runningSessions, [sid]: true },
      activeTurnIdBySession: { ...prev.activeTurnIdBySession, [sid]: null },
      compactingSessions: { ...prev.compactingSessions, [sid]: false },
      errorsBySession: { ...prev.errorsBySession, [sid]: '' },
    }));

    const promptToken = beginPromptToken(sid);
    try {
      const convId = state.externalSessionId ?? state.agyConversationId ?? null;
      const res = await cbs.invokeRpc<AgentSendPromptResult>(
        agentRpc(adapterId, 'prompt.send'),
        {
          tabSessionId: sid,
          agyConversationId: convId,
          externalSessionId: convId,
          ...(supportsProfiles(adapterId) && { profileId: state.profileId }),
          prompt: trimmed,
          cwd: state.cwd,
          addDirs: state.addDirs,
          model: state.model,
          effort: state.effort,
          mode: state.mode,
          ...harness,
          ...coordinatorParams,
          ...(typeof effectiveMoonshotBoost === 'boolean' ? { moonshotBoost: effectiveMoonshotBoost } : {}),
          images,
          deliveryMode: 'follow_up' as AgentDeliveryMode,
        }
      );

      if (!isPromptTokenAlive(sid, promptToken)) return;
      if (res?.ok && res.turnId) {
        set((prev) => {
          if (!prev.runningSessions[sid] || prev.activeTurnIdBySession[sid]) return prev;
          return {
            activeTurnIdBySession: { ...prev.activeTurnIdBySession, [sid]: res.turnId! },
          };
        });
      }

      if (res && !res.ok && res.steerRefused) {
        set((prev) => ({
          runningSessions: { ...prev.runningSessions, [sid]: false },
          activeTurnIdBySession: { ...prev.activeTurnIdBySession, [sid]: null },
          compactingSessions: { ...prev.compactingSessions, [sid]: false },
          messagesBySession: {
            ...prev.messagesBySession,
            [sid]: (prev.messagesBySession[sid] || []).filter(
              (m) => m.id !== userMsg.id && m.id !== assistantMsg.id
            ),
          },
          queuedPromptsBySession: {
            ...prev.queuedPromptsBySession,
            [sid]: [...(prev.queuedPromptsBySession[sid] || []), { id: uid('q'), prompt: trimmed, images, ...harness }],
          },
        }));
        return;
      }

      if (res && !res.ok) {
        set((prev) => {
          const existingAuth = prev.authPrompts[sid];
          const isAuthFlow = Boolean(res.authRequired || existingAuth);
          const list = isAuthFlow
            ? (prev.messagesBySession[sid] || []).filter((m) => m.id !== assistantMsg.id)
            : (prev.messagesBySession[sid] || []).map((m) =>
                m.streaming ? { ...m, streaming: false, endedAt: Date.now() } : m
              );
          const nextAuthPrompts = isAuthFlow
            ? {
                ...prev.authPrompts,
                [sid]: {
                  ...existingAuth,
                  mode: existingAuth?.mode || ('acp' as const),
                  message: existingAuth?.message || buildAuthRequiredFallbackMessage(adapterId),
                  pendingRetry: {
                    groupId,
                    tabId,
                    prompt: trimmed,
                    images,
                    userMessageId: userMsg.id,
                  },
                },
              }
            : prev.authPrompts;
          return {
            messagesBySession: { ...prev.messagesBySession, [sid]: list },
            runningSessions: { ...prev.runningSessions, [sid]: false },
            activeTurnIdBySession: { ...prev.activeTurnIdBySession, [sid]: null },
            compactingSessions: { ...prev.compactingSessions, [sid]: false },
            authPrompts: nextAuthPrompts,
            errorsBySession: isAuthFlow
              ? { ...prev.errorsBySession, [sid]: '' }
              : { ...prev.errorsBySession, [sid]: res.error || '실행 실패' },
          };
        });
      }
    } catch (err) {
      if (!isPromptTokenAlive(sid, promptToken)) return;
      set((prev) => {
        const list = (prev.messagesBySession[sid] || []).map((m) =>
          m.streaming ? { ...m, streaming: false, endedAt: Date.now() } : m
        );
        return {
          messagesBySession: { ...prev.messagesBySession, [sid]: list },
          runningSessions: { ...prev.runningSessions, [sid]: false },
          activeTurnIdBySession: { ...prev.activeTurnIdBySession, [sid]: null },
          compactingSessions: { ...prev.compactingSessions, [sid]: false },
          errorsBySession: {
            ...prev.errorsBySession,
            [sid]: err instanceof Error ? err.message : `에이전트 어댑터(${adapterId})가 비활성화되어 있습니다.`,
          },
        };
      });
    } finally {
      if (!isPromptTokenAlive(sid, promptToken)) return;
      endPromptToken(sid, promptToken);
      drainPendingSync(sid);
    }
  },

  removeQueuedPrompt: (tabSessionId, queueId) => {
    set((prev) => {
      const cur = prev.queuedPromptsBySession[tabSessionId] || [];
      const next = cur.filter((q) => q.id !== queueId);
      return {
        queuedPromptsBySession: {
          ...prev.queuedPromptsBySession,
          [tabSessionId]: next,
        },
      };
    });
    drainPendingSync(tabSessionId);
  },

  updateQueuedPrompt: (tabSessionId, queueId, nextPrompt) => {
    const trimmed = nextPrompt.trim();
    if (!trimmed) {
      get().removeQueuedPrompt(tabSessionId, queueId);
      return;
    }
    set((prev) => {
      const cur = prev.queuedPromptsBySession[tabSessionId] || [];
      return {
        queuedPromptsBySession: {
          ...prev.queuedPromptsBySession,
          [tabSessionId]: cur.map((q) => (q.id === queueId ? { ...q, prompt: trimmed } : q)),
        },
      };
    });
  },

  sendQueuedNow: async (groupId, tabId, state, queueId) => {
    const sid = state.sessionId;
    const item = (get().queuedPromptsBySession[sid] || []).find((q) => q.id === queueId);
    if (!item) return;
    get().removeQueuedPrompt(sid, queueId);
    await get().sendPrompt(groupId, tabId, queuedState(state, item), item.prompt, item.images, 'immediate');
  },

  clearQueuedPrompts: (tabSessionId) => {
    set((prev) => {
      const next = { ...prev.queuedPromptsBySession };
      delete next[tabSessionId];
      return { queuedPromptsBySession: next };
    });
    drainPendingSync(tabSessionId);
  },

  cancelTurn: async (tabSessionId, adapterIdOverride) => {
    const cbs = get().callbacks;
    const adapterId = resolveAdapterForSession(cbs, tabSessionId, adapterIdOverride);
    if (cbs) {
      try {
        await cbs.invokeRpc(agentRpc(adapterId, 'prompt.cancel'), { tabSessionId });
      } catch {
        // ignore if adapter disabled
      }
    }
    const now = Date.now();
    set((prev) => {
      const msgs = (prev.messagesBySession[tabSessionId] || []).map((m) =>
        m.streaming
          ? {
              ...m,
              streaming: false,
              focus: undefined,
              endedAt: now,
              blocks: m.blocks ? closeOpenThinkingBlocks(m.blocks, now) : m.blocks,
            }
          : m
      );
      const nextPerms = { ...prev.permissionPrompts };
      delete nextPerms[tabSessionId];
      const nextQs = { ...prev.questionPrompts };
      delete nextQs[tabSessionId];
      return {
        messagesBySession: { ...prev.messagesBySession, [tabSessionId]: msgs },
        runningSessions: { ...prev.runningSessions, [tabSessionId]: false },
        activeTurnIdBySession: { ...prev.activeTurnIdBySession, [tabSessionId]: null },
        compactingSessions: { ...prev.compactingSessions, [tabSessionId]: false },
        permissionPrompts: nextPerms,
        questionPrompts: nextQs,
      };
    });
    drainPendingSync(tabSessionId);
  },

  submitAuthCode: async (tabSessionId, code) => {
    const cbs = get().callbacks;
    if (!cbs) return;
    const adapterId = resolveAdapterForSession(cbs, tabSessionId);
    try {
      const ok = await cbs.invokeRpc<boolean>(agentRpc(adapterId, 'auth.submitCode'), { tabSessionId, code });
      if (ok) {
        set((prev) => {
          const next = { ...prev.authPrompts };
          delete next[tabSessionId];
          return { authPrompts: next };
        });
      }
    } catch {
      // ignore
    }
  },

  startCliLogin: async (tabSessionId, methodId = 'oauth-personal') => {
    const cbs = get().callbacks;
    if (!cbs) return { ok: false, error: '초기화되지 않았습니다.' };
    const adapterId = resolveAdapterForSession(cbs, tabSessionId);

    set((prev) => {
      const cur = prev.authPrompts[tabSessionId];
      if (!cur) return prev;
      return {
        authPrompts: {
          ...prev.authPrompts,
          [tabSessionId]: { ...cur, loggingIn: true, error: undefined },
        },
        errorsBySession: { ...prev.errorsBySession, [tabSessionId]: '' },
      };
    });

    try {
      const res = await cbs.invokeRpc<{ ok: boolean; error?: string }>(
        agentRpc(adapterId, 'auth.login'),
        { tabSessionId, methodId }
      );
      if (res?.ok) {
        const retry = get().authPrompts[tabSessionId]?.pendingRetry;
        set((prev) => {
          const nextAuth = { ...prev.authPrompts };
          for (const sid of Object.keys(nextAuth)) {
            if (supportsProfiles(adapterId) ? sid === tabSessionId : resolveAdapterForSession(cbs, sid) === adapterId) {
              delete nextAuth[sid];
            }
          }
          const nextErrors = { ...prev.errorsBySession };
          nextErrors[tabSessionId] = '';
          const nextMsgs = { ...prev.messagesBySession };
          if (retry?.userMessageId && nextMsgs[tabSessionId]) {
            nextMsgs[tabSessionId] = nextMsgs[tabSessionId].filter((m) => m.id !== retry.userMessageId);
          }
          return {
            authPrompts: nextAuth,
            errorsBySession: nextErrors,
            messagesBySession: nextMsgs,
          };
        });

        void get().refreshModels(true, adapterId);
        void get().refreshAccountQuota(true, adapterId);

        if (retry) {
          const target = cbs.findTabBySessionId(tabSessionId);
          if (target) {
            void get().sendPrompt(
              target.groupId,
              target.tabId,
              target.state,
              retry.prompt,
              retry.images
            );
          }
        } else {
          set((prev) => ({
            noticesBySession: {
              ...prev.noticesBySession,
              [tabSessionId]: [
                ...(prev.noticesBySession[tabSessionId] || []).slice(-3),
                { id: uid('n'), level: 'info', text: buildAuthSuccessNotice(adapterId) },
              ],
            },
          }));
        }
        return { ok: true };
      }

      const errMsg = res?.error || buildAuthFailureMessage(adapterId);
      set((prev) => {
        const cur = prev.authPrompts[tabSessionId];
        if (!cur) return prev;
        return {
          authPrompts: {
            ...prev.authPrompts,
            [tabSessionId]: { ...cur, loggingIn: false, error: errMsg },
          },
        };
      });
      return { ok: false, error: errMsg };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : buildAuthRequestErrorMessage(adapterId);
      set((prev) => {
        const cur = prev.authPrompts[tabSessionId];
        if (!cur) return prev;
        return {
          authPrompts: {
            ...prev.authPrompts,
            [tabSessionId]: { ...cur, loggingIn: false, error: errMsg },
          },
        };
      });
      return { ok: false, error: errMsg };
    }
  },

  cancelCliLogin: async (tabSessionId) => {
    const cbs = get().callbacks;
    if (!cbs) return;
    const adapterId = resolveAdapterForSession(cbs, tabSessionId);
    try {
      await cbs.invokeRpc(agentRpc(adapterId, 'auth.cancel'), { tabSessionId });
    } catch {
      // ignore
    }
    set((prev) => {
      const cur = prev.authPrompts[tabSessionId];
      if (!cur) return prev;
      return {
        authPrompts: {
          ...prev.authPrompts,
          [tabSessionId]: { ...cur, loggingIn: false },
        },
      };
    });
  },

  dismissAuthPrompt: (tabSessionId) => {
    set((prev) => {
      if (!prev.authPrompts[tabSessionId]) return prev;
      const next = { ...prev.authPrompts };
      delete next[tabSessionId];
      return { authPrompts: next };
    });
  },

  respondPermission: async (tabSessionId, requestId, optionId, adapterIdOverride) => {
    const cbs = get().callbacks;
    if (!cbs) return;
    const adapterId = adapterIdOverride || resolveAdapterForSession(cbs, tabSessionId);
    set((prev) => {
      const next = { ...prev.permissionPrompts };
      if (next[tabSessionId]?.requestId === requestId) {
        delete next[tabSessionId];
      }
      return { permissionPrompts: next };
    });
    try {
      const accepted = await cbs.invokeRpc<boolean>(agentRpc(adapterId, 'permission.respond'), {
        tabSessionId,
        requestId,
        optionId,
      });
      if (accepted === false) {
        set(prev => ({ noticesBySession: warnSession(prev, tabSessionId, '승인 요청이 만료됐거나 응답을 처리하지 못했습니다.') }));
      }
    } catch {
      set(prev => ({ noticesBySession: warnSession(prev, tabSessionId, '승인 응답을 전송하지 못했습니다.') }));
    }
  },

  respondQuestion: async (tabSessionId, requestId, answers) => {
    const cbs = get().callbacks;
    if (!cbs) return;
    const adapterId = resolveAdapterForSession(cbs, tabSessionId);
    set((prev) => {
      const next = { ...prev.questionPrompts };
      if (next[tabSessionId]?.requestId === requestId) {
        delete next[tabSessionId];
      }
      return { questionPrompts: next };
    });
    try {
      await cbs.invokeRpc<boolean>(agentRpc(adapterId, 'question.respond'), {
        tabSessionId,
        requestId,
        answers,
      });
    } catch {
      // ignore
    }
  },

  dismissNotice: (tabSessionId, noticeId) => {
    set((prev) => ({
      noticesBySession: {
        ...prev.noticesBySession,
        [tabSessionId]: (prev.noticesBySession[tabSessionId] || []).filter((n) => n.id !== noticeId),
      },
    }));
  },

  // Unlike a transcript message, a banner is visible even before the first prompt.
  showInfoNotice: (sid, text) => set(prev => ({
    noticesBySession: {
      ...prev.noticesBySession,
      [sid]: [...(prev.noticesBySession[sid] || []).slice(-3), { id: uid('nt'), level: 'info' as const, text }],
    },
  })),

  appendLocalNotice: (tabSessionId, text) => {
    const clean = text.trim();
    if (!tabSessionId || !clean) return;
    set((prev) => {
      const existing = prev.messagesBySession[tabSessionId] || [];
      if (existing.length === 0) return prev;
      const msg: ChatMessage = {
        id: `sys-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        role: 'system',
        text: clean,
        createdAt: Date.now(),
      };
      return {
        messagesBySession: {
          ...prev.messagesBySession,
          [tabSessionId]: [...existing, msg],
        },
      };
    });
  },

  attachStartedSession: (sid) => {
    set(prev => ({
      runningSessions: { ...prev.runningSessions, [sid]: prev.runningSessions[sid] ?? true },
    }));
  },

  handleAgyEvent: (ev) => get().handleAgentEvent(ev),

  handleAgentEvent: (ev) => {
    if ('tabSessionId' in ev && ev.tabSessionId?.startsWith('btw-')) return;
    if (ev.type === 'commands_update') {
      const adapter = ev.adapterId || 'agent-agy';
      const availableCommandsByAdapter = { ...get().availableCommandsByAdapter, [adapter]: ev.commands };
      set({ availableCommandsByAdapter, availableCommands: availableCommandsByAdapter[activeChats().adapter] ?? noCommands });
      return;
    }

    const cbs = get().callbacks;

    if (ev.type === 'auth_cleared') {
      const targetSid = ev.tabSessionId;
      set((prev) => {
        if (targetSid) {
          if (!prev.authPrompts[targetSid]) return prev;
          const next = { ...prev.authPrompts };
          delete next[targetSid];
          return { authPrompts: next };
        }
        const evAdapter = ev.adapterId;
        if (!evAdapter) return { authPrompts: {} };
        const next = { ...prev.authPrompts };
        for (const k of Object.keys(next)) {
          if (resolveAdapterForSession(cbs, k) === evAdapter) {
            delete next[k];
          }
        }
        return { authPrompts: next };
      });
      return;
    }

    const sid = ev.tabSessionId;

    // Workers without an observer retain approvals, not a live transcript.
    if (sid.startsWith('orch-child-') && cbs && !cbs.findTabBySessionId(sid) &&
        ev.type !== 'permission_request' && ev.type !== 'permission_cleared' && ev.type !== 'permission_resolved' &&
        ev.type !== 'question_request' && ev.type !== 'question_cleared' && ev.type !== 'question_resolved' &&
        ev.type !== 'auth_required') return;

    if (ev.type === 'turn_context') {
      set(prev => {
        const list = prev.messagesBySession[sid] || [];
        const index = findActiveAssistantIndex(list);
        if (index < 0 || !list[index].streaming) return prev;
        const next = list.slice();
        next[index] = { ...list[index], turnContext: ev.context };
        return { messagesBySession: { ...prev.messagesBySession, [sid]: next } };
      });
      return;
    }

    if (ev.type === 'session_init') {
      const currentTab = cbs?.findTabBySessionId(sid);
      const prevConvId = currentTab?.state.externalSessionId || currentTab?.state.agyConversationId;
      const nextConvId = ev.agyConversationId;
      const source = `${ev.adapterId || currentTab?.state.adapterId || 'agent-agy'}:${nextConvId}`;
      if (nextConvId && (prevConvId !== nextConvId || get().hydratedSourceBySession[sid] !== source)) {
        if (inFlightSyncBySession.get(sid)?.source !== source) inFlightSyncBySession.delete(sid);
        set(prev => ({
          metricsBySession: prev.metricsBySession[sid] && prev.metricsBySession[sid].conversationId !== nextConvId
            ? withoutKey(prev.metricsBySession, sid) : prev.metricsBySession,
          keepHistoryBySession: prevConvId && prevConvId !== nextConvId && prev.messagesBySession[sid]?.length
            ? { ...prev.keepHistoryBySession, [sid]: true } : prev.keepHistoryBySession,
          hydratedSourceBySession: { ...prev.hydratedSourceBySession, [sid]: source },
          syncRevisionBySession: withoutKey(prev.syncRevisionBySession, sid),
          noticesBySession: prevConvId && prevConvId !== nextConvId && prev.messagesBySession[sid]?.length
            ? warnSession(prev, sid, `⚠️ 세션 ID가 새 대화로 전환되었습니다 (${prevConvId} → ${nextConvId}). 이전 대화 맥락이 이어지지 않을 수 있습니다.`)
            : prev.noticesBySession,
        }));
      }
      cbs?.updateTabStateBySession(sid, {
        ...(ev.adapterId ? { adapterId: ev.adapterId } : {}),
        externalSessionId: ev.agyConversationId,
        ...(ev.adapterId && supportsProfiles(ev.adapterId) && { profileId: sessionProfile(ev.adapterId, ev.agyConversationId) }),
        agyConversationId: ev.agyConversationId,
        ...(ev.model ? { model: ev.model } : {}),
        source: 'cli',
      });
      const isPi = currentTab?.state.adapterId === 'agent-pi';
      if (
        ev.agyConversationId &&
        currentTab?.state &&
        (isPi || currentTab.state.orchestrationModePinned || currentTab.state.moonshotBoostPinned)
      ) {
        saveSessionOrchestrationPref(ev.agyConversationId, {
          ...(isPi ? { piHarness: piHarnessMode(currentTab.state.piHarness) } : {}),
          ...(currentTab.state.orchestrationModePinned
            ? { orchestrationMode: currentTab.state.orchestrationMode }
            : {}),
          ...(currentTab.state.moonshotBoostPinned
            ? { moonshotBoost: currentTab.state.moonshotBoost }
            : {}),
        });
      }
      return;
    }

    if (ev.type === 'session_title') {
      cbs?.updateTabTitleBySession(sid, ev.title);
      return;
    }

    if (ev.type === 'turn_state') {
      set((prev) => {
        if (ev.phase === 'started') {
          return {
            runningSessions: { ...prev.runningSessions, [sid]: true },
            activeTurnIdBySession: {
              ...prev.activeTurnIdBySession,
              [sid]: ev.turnId || prev.activeTurnIdBySession[sid] || 'active',
            },
            compactingSessions: { ...prev.compactingSessions, [sid]: false },
          };
        }
        if (ev.phase === 'compacting') {
          return {
            compactingSessions: { ...prev.compactingSessions, [sid]: true },
          };
        }
        if (ev.phase === 'compacted') {
          return {
            compactingSessions: { ...prev.compactingSessions, [sid]: false },
          };
        }
        if (ev.phase === 'retrying') {
          return {
            ...(ev.turnId
              ? { activeTurnIdBySession: { ...prev.activeTurnIdBySession, [sid]: ev.turnId } }
              : {}),
            compactingSessions: { ...prev.compactingSessions, [sid]: false },
          };
        }
        return {
          activeTurnIdBySession: { ...prev.activeTurnIdBySession, [sid]: null },
          compactingSessions: { ...prev.compactingSessions, [sid]: false },
        };
      });
      drainPendingSync(sid);
      return;
    }

    if (ev.type === 'auth_required') {
      set((prev) => ({
        authPrompts: {
          ...prev.authPrompts,
          [sid]: {
            ...prev.authPrompts[sid],
            title: ev.title,
            url: ev.url,
            message: ev.message,
            mode: ev.mode || (ev.url ? 'code' : 'acp'),
            methods: ev.methods,
            loggingIn: false,
            error: undefined,
          },
        },
      }));
      return;
    }

    if (ev.type === 'permission_request') {
      set((prev) => ({
        permissionPrompts: {
          ...prev.permissionPrompts,
          [sid]: ev.request,
        },
      }));
      return;
    }

    if (ev.type === 'permission_cleared' || ev.type === 'permission_resolved') {
      set((prev) => {
        if (!prev.permissionPrompts[sid]) return prev;
        if (ev.requestId && prev.permissionPrompts[sid].requestId !== ev.requestId) return prev;
        const next = { ...prev.permissionPrompts };
        delete next[sid];
        return { permissionPrompts: next };
      });
      return;
    }

    if (ev.type === 'question_request') {
      set((prev) => ({
        questionPrompts: {
          ...prev.questionPrompts,
          [sid]: ev.request,
        },
      }));
      return;
    }

    if (ev.type === 'question_cleared' || ev.type === 'question_resolved') {
      set((prev) => {
        if (!prev.questionPrompts[sid]) return prev;
        if (ev.requestId && prev.questionPrompts[sid].requestId !== ev.requestId) return prev;
        const next = { ...prev.questionPrompts };
        delete next[sid];
        return { questionPrompts: next };
      });
      return;
    }

    if (ev.type === 'notice') {
      set((prev) => ({
        noticesBySession: {
          ...prev.noticesBySession,
          [sid]: [...(prev.noticesBySession[sid] || []).slice(-3), { id: uid('nt'), level: ev.level, text: ev.text }],
        },
      }));
      return;
    }

    if (ev.type === 'metrics') {
      set((prev) => ({
        metricsBySession: { ...prev.metricsBySession, [sid]: ev.metrics },
      }));
      return;
    }

    if (ev.type === 'usage_delta') {
      set((prev) => {
        const cur = prev.metricsBySession[sid];
        const win = ev.size > 0 ? ev.size : cur?.contextWindow || 200_000;
        const usedPct = win > 0 ? Number(((ev.used / win) * 100).toFixed(1)) : 0;
        if (!cur) {
          return {
            metricsBySession: {
              ...prev.metricsBySession,
              [sid]: {
                conversationId: sid,
                model: '',
                invocations: 1,
                currentContext: ev.used,
                contextWindow: win,
                usedPct,
                lastCacheRead: 0,
                lastInputTokens: ev.used,
                lastCacheHitPct: 0,
                lastCallAt: Date.now(),
                lastTurnTokens: ev.used,
                lastTurnCalls: 1,
                lastTurnOutput: 0,
                tokPerSec: null,
                sessionCumulative: ev.used,
                overallCacheHitPct: 0,
                toolDeltas: [],
                recentTurns: [],
                quotaBuckets: [],
                quotaUpdatedAt: null,
              },
            },
          };
        }
        return {
          metricsBySession: {
            ...prev.metricsBySession,
            [sid]: { ...cur, currentContext: ev.used, contextWindow: win, usedPct },
          },
        };
      });
      return;
    }

    if (ev.type === 'focus_update') {
      set((prev) => {
        const list = [...(prev.messagesBySession[sid] || [])];
        const idx = findActiveAssistantIndex(list);
        if (idx < 0) {
          list.push({
            id: uid('a'),
            role: 'assistant',
            text: '',
            tools: [],
            blocks: [],
            focus: ev.focus,
            createdAt: Date.now(),
            streaming: true,
          });
        } else {
          list[idx] = { ...list[idx], focus: ev.focus };
        }
        return { messagesBySession: { ...prev.messagesBySession, [sid]: list } };
      });
      return;
    }

    if (ev.type === 'steps_update') {
      set((prev) => {
        const list = [...(prev.messagesBySession[sid] || [])];
        const idx = findActiveAssistantIndex(list);
        if (idx < 0) {
          list.push({
            id: uid('a'),
            role: 'assistant',
            text: '',
            tools: [],
            blocks: [{ id: uid('st'), type: 'steps', items: ev.steps }],
            createdAt: Date.now(),
            streaming: true,
          });
        } else {
          const target = list[idx];
          const blocks = [...(target.blocks || [])];
          const existingIdx = blocks.findIndex((b) => b.type === 'steps');
          if (existingIdx >= 0) {
            blocks[existingIdx] = { ...blocks[existingIdx], type: 'steps', items: ev.steps };
          } else {
            blocks.push({ id: uid('st'), type: 'steps', items: ev.steps });
          }
          list[idx] = { ...target, blocks };
        }
        return { messagesBySession: { ...prev.messagesBySession, [sid]: list } };
      });
      return;
    }

    if (ev.type === 'plan_proposed') {
      const now = Date.now();
      set((prev) => {
        const list = [...(prev.messagesBySession[sid] || [])];
        const idx = findActiveAssistantIndex(list);
        if (idx < 0) {
          list.push({
            id: uid('a'),
            role: 'assistant',
            text: '',
            tools: [],
            blocks: [{ id: uid('pl'), type: 'plan', text: ev.plan }],
            createdAt: now,
            streaming: true,
          });
        } else {
          const target = list[idx];
          const blocks = closeOpenThinkingBlocks([...(target.blocks || [])], now);
          blocks.push({ id: uid('pl'), type: 'plan', text: ev.plan });
          list[idx] = { ...target, blocks };
        }
        return { messagesBySession: { ...prev.messagesBySession, [sid]: list } };
      });
      return;
    }

    if (ev.type === 'thinking_delta') {
      const now = Date.now();
      set((prev) => {
        const list = [...(prev.messagesBySession[sid] || [])];
        const idx = findActiveAssistantIndex(list);
        if (idx < 0) {
          list.push({
            id: uid('a'),
            role: 'assistant',
            text: '',
            thinking: ev.delta,
            tools: [],
            blocks: [{ id: uid('th'), type: 'thinking', text: ev.delta, startedAt: now }],
            createdAt: now,
            streaming: true,
          });
        } else {
          const target = list[idx];
          const blocks = [...(target.blocks || [])];
          const tail = blocks[blocks.length - 1];
          if (tail && tail.type === 'thinking' && !tail.endedAt) {
            blocks[blocks.length - 1] = { ...tail, text: tail.text + ev.delta };
          } else {
            blocks.push({ id: uid('th'), type: 'thinking', text: ev.delta, startedAt: now });
          }
          list[idx] = {
            ...target,
            thinking: (target.thinking || '') + ev.delta,
            blocks,
          };
        }
        return { messagesBySession: { ...prev.messagesBySession, [sid]: list } };
      });
      return;
    }

    if (ev.type === 'text_delta') {
      const now = Date.now();
      set((prev) => {
        const list = [...(prev.messagesBySession[sid] || [])];
        const idx = findActiveAssistantIndex(list);
        if (idx < 0) {
          list.push({
            id: uid('a'),
            role: 'assistant',
            text: ev.delta,
            tools: [],
            blocks: [{ id: uid('tx'), type: 'text', text: ev.delta }],
            createdAt: now,
            streaming: true,
          });
        } else {
          const target = list[idx];
          const blocks = closeOpenThinkingBlocks([...(target.blocks || [])], now);
          const tail = blocks[blocks.length - 1];
          let nextFullText = target.text;
          if (tail && tail.type === 'text') {
            blocks[blocks.length - 1] = { ...tail, text: tail.text + ev.delta };
            nextFullText = target.text + ev.delta;
          } else {
            blocks.push({ id: uid('tx'), type: 'text', text: ev.delta });
            nextFullText = target.text ? `${target.text}\n\n${ev.delta}` : ev.delta;
          }
          list[idx] = {
            ...target,
            text: nextFullText,
            blocks,
          };
        }
        return { messagesBySession: { ...prev.messagesBySession, [sid]: list } };
      });
      return;
    }

    if (ev.type === 'tool_use') {
      const now = Date.now();
      set((prev) => {
        const list = [...(prev.messagesBySession[sid] || [])];
        const idx = findActiveAssistantIndex(list);
        if (idx < 0) {
          list.push({
            id: uid('a'),
            role: 'assistant',
            text: '',
            tools: [ev.tool],
            blocks: [{ id: `tb-${ev.tool.id}`, type: 'tool', tool: ev.tool }],
            createdAt: now,
            streaming: true,
          });
        } else {
          const target = list[idx];
          const blocks = closeOpenThinkingBlocks([...(target.blocks || [])], now);
          blocks.push({ id: `tb-${ev.tool.id}`, type: 'tool', tool: ev.tool });
          list[idx] = {
            ...target,
            tools: [...(target.tools || []), ev.tool],
            blocks,
          };
        }
        return { messagesBySession: { ...prev.messagesBySession, [sid]: list } };
      });
      return;
    }

    if (ev.type === 'tool_delta') {
      set((prev) => {
        const list = [...(prev.messagesBySession[sid] || [])];
        const idx = findActiveAssistantIndex(list, ev.toolId);
        if (idx < 0) return prev;
        const target = list[idx];
        const current = target.tools?.find(t => t.id === ev.toolId)?.outputPreview;
        const outputPreview = ((current || '') + ev.delta).slice(-2400);
        const tools = (target.tools || []).map((t) =>
          t.id === ev.toolId ? { ...t, outputPreview } : t
        );
        const blocks = (target.blocks || []).map((b) =>
          b.type === 'tool' && b.tool.id === ev.toolId
            ? { ...b, tool: { ...b.tool, outputPreview } }
            : b
        );
        list[idx] = { ...target, tools, blocks };
        return { messagesBySession: { ...prev.messagesBySession, [sid]: list } };
      });
      return;
    }

    if (ev.type === 'tool_result') {
      const now = Date.now();
      set((prev) => {
        const list = [...(prev.messagesBySession[sid] || [])];
        const idx = findActiveAssistantIndex(list, ev.toolId);
        if (idx < 0) return prev;
        const target = list[idx];
        const preview = ev.output?.slice(-2400);
        const nextStatus: 'done' | 'error' = ev.isError ? 'error' : 'done';
        const tools = (target.tools || []).map((t) =>
          t.id === ev.toolId || (!ev.toolId && t.status === 'running')
            ? { ...t, outputPreview: preview || t.outputPreview, status: nextStatus, endedAt: now }
            : t
        );
        const blocks = (target.blocks || []).map((b) =>
          b.type === 'tool' && (b.tool.id === ev.toolId || (!ev.toolId && b.tool.status === 'running'))
            ? { ...b, tool: { ...b.tool, outputPreview: preview || b.tool.outputPreview, status: nextStatus, endedAt: now } }
            : b
        );
        list[idx] = { ...target, tools, blocks };
        return { messagesBySession: { ...prev.messagesBySession, [sid]: list } };
      });
      return;
    }

    if (ev.type === 'done') {
      const now = Date.now();
      // A load started before this turn may still resolve after streaming stops.
      if (inFlightSyncBySession.delete(sid)) pendingSyncAfterTurn.add(sid);
      if (ev.sessionInvalidated === true) {
        pendingSyncAfterTurn.delete(sid);
        set(prev => {
          const announced = /(?:다음.{0,20}새(?:로운)?\s*(?:세션|대화)|새\s*세션으로\s*시작|next.{0,30}new session)/i;
          const alreadyNotified = announced.test(ev.error || '') ||
            prev.noticesBySession[sid]?.some(n => announced.test(n.text));
          return {
            keepHistoryBySession: prev.messagesBySession[sid]?.length
              ? { ...prev.keepHistoryBySession, [sid]: true } : prev.keepHistoryBySession,
            hydratedSourceBySession: withoutKey(prev.hydratedSourceBySession, sid),
            syncRevisionBySession: withoutKey(prev.syncRevisionBySession, sid),
            noticesBySession: prev.messagesBySession[sid]?.length && !alreadyNotified
              ? warnSession(prev, sid, '⚠️ 기존 세션이 무효화되었습니다. 다음 턴은 새 세션으로 시작합니다.')
              : prev.noticesBySession,
          };
        });
        cbs?.updateTabStateBySession(sid, {
          externalSessionId: null,
          agyConversationId: null,
        });
      }

      const queued = get().queuedPromptsBySession[sid] || [];
      const nextQueuedItem = queued[0];
      const shouldDequeue = Boolean(nextQueuedItem && !ev.error && ev.exitCode === 0 && !ev.sessionInvalidated && cbs);
      const remainingQueue = shouldDequeue ? queued.slice(1) : queued;

      set((prev) => {
        const list = (prev.messagesBySession[sid] || []).map((m) =>
          m.streaming
            ? {
                ...m,
                streaming: false,
                focus: undefined,
                endedAt: now,
                tools: m.tools?.map((t) =>
                  t.status === 'running' ? { ...t, status: 'done' as const, endedAt: now } : t
                ),
                blocks: m.blocks
                  ? closeOpenThinkingBlocks(m.blocks, now).map((b) =>
                      b.type === 'tool' && b.tool.status === 'running'
                        ? { ...b, tool: { ...b.tool, status: 'done' as const, endedAt: now } }
                        : b
                    )
                  : m.blocks,
              }
            : m
        );
        const nextAuth = { ...prev.authPrompts };
        delete nextAuth[sid];
        const nextPerms = { ...prev.permissionPrompts };
        delete nextPerms[sid];
        const nextQs = { ...prev.questionPrompts };
        delete nextQs[sid];
        const assistantIndex = findActiveAssistantIndex(prev.messagesBySession[sid] || []);
        const completed = list[assistantIndex] ?? list.at(-1);
        return {
          unflushedTurnBySession: completed?.role === 'assistant' && completed.text.trim() && !ev.error && ev.exitCode === 0 && !ev.sessionInvalidated
            ? { ...prev.unflushedTurnBySession, [sid]: completed.id } : withoutKey(prev.unflushedTurnBySession, sid),
          messagesBySession: { ...prev.messagesBySession, [sid]: list },
          runningSessions: { ...prev.runningSessions, [sid]: false },
          activeTurnIdBySession: { ...prev.activeTurnIdBySession, [sid]: null },
          compactingSessions: { ...prev.compactingSessions, [sid]: false },
          queuedPromptsBySession: { ...prev.queuedPromptsBySession, [sid]: remainingQueue },
          authPrompts: nextAuth,
          permissionPrompts: nextPerms,
          questionPrompts: nextQs,
          errorsBySession: ev.error ? { ...prev.errorsBySession, [sid]: ev.error } : prev.errorsBySession,
        };
      });

      if (shouldDequeue && nextQueuedItem && cbs) {
        const target = cbs.findTabBySessionId(sid);
        if (target) {
          void get().sendPrompt(target.groupId, target.tabId, queuedState(target.state, nextQueuedItem),
            nextQueuedItem.prompt, nextQueuedItem.images, 'follow_up');
        }
      } else {
        drainPendingSync(sid);
      }
      if (get().callbacks) refreshActiveChats();
    }
  },

  cleanupSession: (tabSessionId, opts) => {
    lastVisible.delete(tabSessionId);
    evictedSessions.delete(tabSessionId);
    inFlightSyncBySession.delete(tabSessionId);
    pendingSyncAfterTurn.delete(tabSessionId);
    activePromptTokens.delete(tabSessionId);
    set((prev) => {
      const messagesBySession = { ...prev.messagesBySession };
      const metricsBySession = { ...prev.metricsBySession };
      const runningSessions = { ...prev.runningSessions };
      const activeTurnIdBySession = { ...prev.activeTurnIdBySession };
      const compactingSessions = { ...prev.compactingSessions };
      const queuedPromptsBySession = { ...prev.queuedPromptsBySession };
      const authPrompts = { ...prev.authPrompts };
      const permissionPrompts = { ...prev.permissionPrompts };
      const questionPrompts = { ...prev.questionPrompts };
      const noticesBySession = { ...prev.noticesBySession };
      const errorsBySession = { ...prev.errorsBySession };
      delete messagesBySession[tabSessionId];
      delete metricsBySession[tabSessionId];
      delete runningSessions[tabSessionId];
      delete activeTurnIdBySession[tabSessionId];
      delete compactingSessions[tabSessionId];
      delete queuedPromptsBySession[tabSessionId];
      if (!opts?.preserveApprovals) {
        delete authPrompts[tabSessionId];
        delete permissionPrompts[tabSessionId];
        delete questionPrompts[tabSessionId];
      }
      delete noticesBySession[tabSessionId];
      delete errorsBySession[tabSessionId];
      return {
        keepHistoryBySession: withoutKey(prev.keepHistoryBySession, tabSessionId),
        unflushedTurnBySession: withoutKey(prev.unflushedTurnBySession, tabSessionId),
        hydratedSourceBySession: withoutKey(prev.hydratedSourceBySession, tabSessionId),
        syncRevisionBySession: withoutKey(prev.syncRevisionBySession, tabSessionId),
        syncGenerationBySession: withoutKey(prev.syncGenerationBySession, tabSessionId),
        syncTriggerBySession: withoutKey(prev.syncTriggerBySession, tabSessionId),
        messagesBySession,
        metricsBySession,
        runningSessions,
        activeTurnIdBySession,
        compactingSessions,
        queuedPromptsBySession,
        authPrompts,
        permissionPrompts,
        questionPrompts,
        noticesBySession,
        errorsBySession,
      };
    });
    refreshActiveChats();
  },
}));
