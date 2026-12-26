import React from 'react';
import { useProfileLabel, watchProfiles } from './useChatProfiles';
import { registerAccountSetup } from './AccountSetup';
import { sessionProfile, supportsProfiles } from '../../shared/chatProfiles';
import { ProviderIcon, getProviderBrandMeta } from '../../components/ProviderIcon';
import { MessageSquare } from 'lucide-react';
import {
  BUILTIN_PLUGIN_IDS,
  useLayoutStore,
  usePluginConfigStore,
  type ClientPluginModule,
  type DeskClientContext,
  type PaneComponentProps,
  type PaneTabRecord,
  type SplitDir,
} from '../../kernel/client';
import {
  AGENT_BUS,
  agentRpc,
  safeTruncateUtf16,
  type AgentModelsBusPayload,
  type AgentQuotaBusPayload,
  type ClientAgentAdapterDescriptor,
} from '../../shared/agentProtocol';
import type { AgentEvent, ChatMode, OrchestrationMode, SessionSummary } from '../../shared/types';
import { loadSessionOrchestrationPref, restoredPiHarness } from '../../shared/sessionOrchPrefs';
import { ORCHESTRATOR_PLUGIN_ID, ORCHESTRATOR_RPC } from '../agent-orchestrator/types';
import { ChatPaneView, chatDrafts } from './ChatPaneView';
import { bindSessionTabs } from './SessionTabs';
import { useChatSessionStore, type ChatSessionStoreState, type ChatTabState } from './chatStore';
import { PANE_CHAT_MANIFEST, type PaneChatConfig } from './manifest';
import { resolveConcreteModelSelection } from './modelCatalog';

export interface ChatActivityEntry {
  readonly running: boolean;
  readonly compacting: boolean;
  readonly permissionPending: boolean;
  readonly questionPending: boolean;
  readonly authPending: boolean;
}

export interface ChatActivityService {
  getSnapshot(): Readonly<Record<string, ChatActivityEntry>>;
  subscribe(listener: () => void): () => void;
}

type ActivityMaps = Pick<ChatSessionStoreState,
  'runningSessions' | 'compactingSessions' | 'permissionPrompts' | 'questionPrompts' | 'authPrompts'
>;

function sameActivity(a: ActivityMaps, b: ActivityMaps) {
  return a.runningSessions === b.runningSessions && a.compactingSessions === b.compactingSessions &&
    a.permissionPrompts === b.permissionPrompts && a.questionPrompts === b.questionPrompts &&
    a.authPrompts === b.authPrompts;
}

function createActivityService(): ChatActivityService {
  let cached: ActivityMaps | undefined;
  let snapshot: Readonly<Record<string, ChatActivityEntry>> = {};
  return {
    getSnapshot() {
      const state = useChatSessionStore.getState();
      if (cached && sameActivity(cached, state)) return snapshot;
      const { runningSessions, compactingSessions, permissionPrompts, questionPrompts, authPrompts } = state;
      cached = { runningSessions, compactingSessions, permissionPrompts, questionPrompts, authPrompts };
      const ids = new Set(Object.values(cached).flatMap(map => Object.keys(map)));
      const next: Record<string, ChatActivityEntry> = {};
      for (const sid of ids) {
        next[sid] = Object.freeze({
          running: Boolean(state.runningSessions[sid]),
          compacting: Boolean(state.compactingSessions[sid]),
          permissionPending: Boolean(state.permissionPrompts[sid]),
          questionPending: Boolean(state.questionPrompts[sid]),
          authPending: Boolean(state.authPrompts[sid]),
        });
      }
      snapshot = Object.freeze(next);
      return snapshot;
    },
    subscribe(listener) {
      return useChatSessionStore.subscribe((state, prev) => {
        if (!sameActivity(state, prev)) listener();
      });
    },
  };
}

function uid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

const SessionContext = React.lazy(() => import('./SessionContext'));

function getDefaultCwd(ctx: DeskClientContext<PaneChatConfig>): string {
  const configured = ctx.config.get().defaultCwd;
  if (typeof configured === 'string' && configured.trim()) return configured.trim();
  const env: { homeDir: string; scratchDir?: string } | undefined = window.deskKernel?.env;
  return env?.scratchDir || env?.homeDir || '/';
}

function getAdapterDefaults(adapterId: string): {
  defaultModel?: string;
  defaultEffort?: string;
  defaultMode?: ChatMode;
  localPermission?: ChatMode;
} {
  return (usePluginConfigStore.getState().configsByPlugin[adapterId] || {}) as {
    defaultModel?: string;
    defaultEffort?: string;
    defaultMode?: ChatMode;
    localPermission?: ChatMode;
  };
}

function getOrchestratorDefaults(): {
  orchestrationMode: OrchestrationMode;
  moonshotBoost: boolean;
} {
  const cfg = (usePluginConfigStore.getState().configsByPlugin[ORCHESTRATOR_PLUGIN_ID] || {}) as {
    orchestrationMode?: unknown;
    moonshotBoost?: unknown;
  };
  const orchestrationMode: OrchestrationMode =
    cfg.orchestrationMode === 'solo' ||
    cfg.orchestrationMode === 'efficiency' ||
    cfg.orchestrationMode === 'performance'
      ? cfg.orchestrationMode
      : 'efficiency';
  return {
    orchestrationMode,
    moonshotBoost: Boolean(cfg.moonshotBoost),
  };
}

function normalizeChatState(raw: Record<string, unknown>, ctx: DeskClientContext<PaneChatConfig>): ChatTabState {
  const config = ctx.config.get();
  const restoring = Boolean(raw.externalSessionId || raw.agyConversationId || raw.sessionId);
  const adapterId = typeof raw.adapterId === 'string' && raw.adapterId ? raw.adapterId :
    (!restoring && config.defaultAdapter) || BUILTIN_PLUGIN_IDS.AGENT_AGY;
  const adapterCfg = getAdapterDefaults(adapterId);
  const modeRaw = (raw.mode as ChatMode | undefined) || adapterCfg.defaultMode || adapterCfg.localPermission || 'auto';
  const validModes: readonly ChatMode[] = ['turbo', 'auto', 'accept-edits', 'plan', 'strict'];
  const mode: ChatMode = validModes.includes(modeRaw) ? modeRaw : 'auto';
  const externalSessionId =
    typeof raw.externalSessionId === 'string'
      ? raw.externalSessionId
      : typeof raw.agyConversationId === 'string'
        ? raw.agyConversationId
        : null;
  const initialPrompt =
    typeof raw.initialPrompt === 'string'
      ? raw.initialPrompt
      : typeof raw.prefillPrompt === 'string'
        ? raw.prefillPrompt
        : typeof raw.prompt === 'string'
          ? raw.prompt
          : undefined;
  const addDirs = Array.isArray(raw.addDirs)
    ? raw.addDirs.filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
    : undefined;

  const profileId = externalSessionId ? sessionProfile(adapterId, externalSessionId) :
    typeof raw.profileId === 'string' ? raw.profileId :
    adapterId === 'agent-codex' && typeof raw.codexProfileId === 'string' ? raw.codexProfileId :
    restoring ? undefined : config.defaultProfiles?.[adapterId];
  const adapterModels = useChatSessionStore.getState().availableModelsByAdapter[adapterId] ?? [];
  const rawModel = typeof raw.model === 'string' && raw.model && raw.model !== 'default' ? raw.model : undefined;
  const rawEffort = typeof raw.effort === 'string' && raw.effort && raw.effort !== 'default' ? raw.effort : undefined;
  const resolved = supportsProfiles(adapterId) && !externalSessionId && !rawModel ?
    { model: 'default', effort: rawEffort || 'default' } : resolveConcreteModelSelection({
    models: adapterModels,
    currentModel: rawModel,
    currentEffort: rawEffort,
    preferredModel: adapterCfg.defaultModel,
    preferredEffort: adapterCfg.defaultEffort,
  });
  const model = resolved.model;
  // The adapter-wide preview can be older than this account's catalog.
  const effort = supportsProfiles(adapterId) && rawModel && rawEffort ? rawEffort : resolved.effort;

  const orchDefaults = getOrchestratorDefaults();
  const savedOrchPref = externalSessionId ? loadSessionOrchestrationPref(externalSessionId) : null;
  const rawOrchMode = raw.orchestrationMode;
  const orchestrationMode: OrchestrationMode =
    rawOrchMode === 'solo' || rawOrchMode === 'efficiency' || rawOrchMode === 'performance'
      ? rawOrchMode
      : savedOrchPref?.orchestrationMode ?? orchDefaults.orchestrationMode;
  const orchestrationModePinned =
    typeof raw.orchestrationModePinned === 'boolean'
      ? raw.orchestrationModePinned
      : Boolean(savedOrchPref?.orchestrationMode);
  const moonshotBoost: boolean =
    typeof raw.moonshotBoost === 'boolean'
      ? raw.moonshotBoost
      : typeof savedOrchPref?.moonshotBoost === 'boolean'
        ? savedOrchPref.moonshotBoost
        : orchDefaults.moonshotBoost;
  const moonshotBoostPinned =
    typeof raw.moonshotBoostPinned === 'boolean'
      ? raw.moonshotBoostPinned
      : typeof savedOrchPref?.moonshotBoost === 'boolean';

  const rawAgentProfile =
    typeof raw.agentProfile === 'string' && raw.agentProfile.trim() && raw.agentProfile.trim() !== 'default'
      ? raw.agentProfile.trim()
      : undefined;

  return {
    sessionId: typeof raw.sessionId === 'string' && raw.sessionId ? raw.sessionId : uid('sess'),
    ...(raw.delegatedObserver === true || (typeof raw.sessionId === 'string' && raw.sessionId.startsWith('orch-child-'))
      ? { delegatedObserver: true } : {}),
    adapterId,
    ...(supportsProfiles(adapterId) && { profileId }),
    externalSessionId,
    agyConversationId: externalSessionId,
    cwd: typeof raw.cwd === 'string' && raw.cwd ? raw.cwd : getDefaultCwd(ctx),
    addDirs: addDirs && addDirs.length > 0 ? addDirs : undefined,
    projectLabel: typeof raw.projectLabel === 'string' ? raw.projectLabel : undefined,
    model,
    effort,
    mode,
    ...(adapterId === 'agent-pi' && {
      piHarness: restoredPiHarness(externalSessionId,
        raw.profileId && raw.profileId !== profileId ? undefined : raw.piHarness, savedOrchPref, raw.sessionId),
    }),
    orchestrationMode,
    ...(orchestrationModePinned ? { orchestrationModePinned: true } : {}),
    moonshotBoost,
    ...(moonshotBoostPinned ? { moonshotBoostPinned: true } : {}),
    ...(adapterId === 'agent-agy' && rawAgentProfile ? { agentProfile: rawAgentProfile } : {}),
    workflowId: typeof raw.workflowId === 'string' && raw.workflowId ? raw.workflowId : undefined,
    source: raw.source === 'cli' || raw.source === 'app' || raw.source === 'new' ? raw.source : 'new',
    initialPrompt,
    ...(!restoring && !config.setupComplete && !config.setupDismissed && !Object.keys(raw).length && { welcome: true }),
  };
}

export const paneChatClientPlugin: ClientPluginModule<PaneChatConfig> = {
  activate(ctx: DeskClientContext<PaneChatConfig>) {
    const store = useChatSessionStore.getState();

    store.setCallbacks({
      invokeRpc: (method, payload) => ctx.rpc.invoke(method, payload),
      getPendingMessageMode: () => ctx.config.get().pendingMessageMode || 'auto',
      updateTabStateBySession: (tabSessionId, patch) => {
        const s = useLayoutStore.getState();
        for (const grp of Object.values(s.groups)) {
          const t = grp.tabs.find((x) => x.paneType === 'chat' && (x.state as ChatTabState)?.sessionId === tabSessionId);
          if (t) {
            s.updateTabState(grp.id, t.id, patch);
            break;
          }
        }
      },
      updateTabTitleIfDefault: (groupId, tabId, prompt) => {
        const grp = useLayoutStore.getState().groups[groupId];
        const tab = grp?.tabs.find((t) => t.id === tabId);
        if (
          tab &&
          (tab.title === '새 채팅' ||
            tab.title === '새 대화' ||
            tab.title === '메인 채팅' ||
            tab.title.startsWith('새 채팅 ('))
        ) {
          const shortTitle = safeTruncateUtf16(prompt, 26);
          useLayoutStore.getState().updateTabMeta(groupId, tabId, { title: shortTitle });
        }
      },
      updateTabTitleBySession: (tabSessionId, title) => {
        const s = useLayoutStore.getState();
        for (const grp of Object.values(s.groups)) {
          const t = grp.tabs.find((x) => x.paneType === 'chat' && (x.state as ChatTabState)?.sessionId === tabSessionId);
          if (t) {
            const clean = title.trim();
            if (clean) {
              const shortTitle = safeTruncateUtf16(clean, 32);
              s.updateTabMeta(grp.id, t.id, { title: shortTitle });
            }
            break;
          }
        }
      },
      findTabBySessionId: (tabSessionId) => {
        const s = useLayoutStore.getState();
        for (const grp of Object.values(s.groups)) {
          const t = grp.tabs.find((x) => x.paneType === 'chat' && (x.state as ChatTabState)?.sessionId === tabSessionId);
          if (t) {
            return { groupId: grp.id, tabId: t.id, state: t.state as ChatTabState };
          }
        }
        return null;
      },
    });
    ctx.scope.onDispose(() => {
      chatDrafts.clear();
      useChatSessionStore.getState().setCallbacks(null);
    }, 'pane-chat:store-callbacks');

    // Reactively sync all active agent-adapter plugins (`agent-agy`, `agent-claude`, `agent-codex`, ...)
    const syncAdapters = () => {
      const list = ctx.services
        .getAll<ClientAgentAdapterDescriptor>('agent-adapter')
        .map((e) => e.impl)
        .filter((d): d is ClientAgentAdapterDescriptor => Boolean(d && d.id));
      const order: Record<string, number> = {
        'agent-agy': 1,
        'agent-claude': 2,
        'agent-codex': 3,
        'agent-pi': 4,
      };
      list.sort((a, b) => (order[a.id] ?? 99) - (order[b.id] ?? 99));
      useChatSessionStore.getState().setAvailableAdapters(list);
      return list;
    };

    syncAdapters();
    ctx.services.whenAvailable<ClientAgentAdapterDescriptor>('agent-adapter', (desc) => {
      syncAdapters();
      const stop = desc?.id && supportsProfiles(desc.id) ? watchProfiles(ctx, desc.id) : undefined;
      if (desc?.id) {
        const store = useChatSessionStore.getState();
        if (desc.capabilities?.quota) void store.refreshAccountQuota(false, desc.id);
        if (!supportsProfiles(desc.id)) {
          void store.refreshModels(false, desc.id);
          void store.refreshRuntimeInfo(desc.id);
        }
      }
      return () => {
        stop?.();
        syncAdapters();
      };
    });

    registerAccountSetup(ctx);
    ctx.scope.onDispose(bindSessionTabs(ctx), 'pane-chat:session-tabs');

    // Unified cross-adapter Event Bus subscription (`agent:event` + `agent:quota.updated`)
    ctx.bus.subscribe<AgentEvent>(AGENT_BUS.EVENT, (env) => {
      if (env.payload) {
        useChatSessionStore.getState().handleAgentEvent(env.payload);
      }
    });
    ctx.bus.subscribe<AgentQuotaBusPayload>(AGENT_BUS.QUOTA_UPDATED, (env) => {
      if (env.payload?.snapshot) {
        useChatSessionStore.getState().setAccountQuota(env.payload.snapshot, env.payload.adapterId);
      }
    });
    ctx.bus.subscribe<AgentModelsBusPayload>(AGENT_BUS.MODELS_UPDATED, (env) => {
      if (env.payload?.adapterId && Array.isArray(env.payload.models) && env.payload.models.length > 0) {
        useChatSessionStore.getState().setAvailableModels(env.payload.models, env.payload.adapterId);
      }
    });

    // Provide lightweight telemetry service for decoupled widgets (`hud-token-bar`, etc.)
    ctx.services.provide('chat:activity', createActivityService());
    ctx.services.provide('chat:telemetry', {
      useChatSessionStore,
      refreshQuota: (force?: boolean, adapterId?: string) =>
        useChatSessionStore.getState().refreshAccountQuota(force, adapterId),
      sendPromptToTab: (groupId: string, tabId: string, state: ChatTabState, prompt: string) =>
        useChatSessionStore.getState().sendPrompt(groupId, tabId, state, prompt),
    });

    const BoundChatPane: React.FC<PaneComponentProps<ChatTabState>> = (props) => (
      <ChatPaneView {...props} ctx={ctx} />
    );

    const ChatTabIcon: React.FC<{ tab: PaneTabRecord<ChatTabState>; active: boolean; size?: number }> = ({
      tab,
      size = 12,
    }) => {
      const running = useChatSessionStore((s) => Boolean(s.runningSessions[tab.state?.sessionId]));
      return (
        <ProviderIcon
          adapterId={tab.state?.adapterId || BUILTIN_PLUGIN_IDS.AGENT_AGY}
          size={size}
          tone="mono"
          className={running ? 'opacity-65 motion-safe:animate-pulse' : 'opacity-65'}
        />
      );
    };

    const profileForTab = (state: Partial<ChatTabState>) => {
      const external = state.externalSessionId || state.agyConversationId;
      return external ? sessionProfile(state.adapterId ?? '', external) : state.profileId;
    };

    const ChatTabBadge: React.FC<{ tab: PaneTabRecord<ChatTabState>; tabs: readonly PaneTabRecord[] }> = ({ tab, tabs }) => {
      const running = useChatSessionStore((s) => Boolean(s.runningSessions[tab.state?.sessionId]));
      const adapterId = tab.state?.adapterId || BUILTIN_PLUGIN_IDS.AGENT_AGY;
      const id = profileForTab(tab.state);
      const label = useProfileLabel(adapterId, id);
      // The active account is already shown in the picker. Label tabs only to tell accounts apart.
      const distinguish = id && tabs.some(other =>
        other.paneType === 'chat' && other.state.adapterId === adapterId && profileForTab(other.state) !== id
      );
      return <>
        {distinguish && <span className="desk-account" title={label || '계정 확인 필요'}>{label || '?'}</span>}
        {running && <span className="w-1.5 h-1.5 rounded-full motion-safe:animate-pulse shrink-0"
          style={{ background: getProviderBrandMeta(adapterId).brandColor }} title="응답 생성 중" />}
      </>;
    };

    ctx.panes.registerType<ChatTabState>({
      type: 'chat',
      label: '새 채팅',
      description: '반중력 · Claude Code · Codex · Pi 멀티 엔진 대화',
      icon: MessageSquare,
      accentColor: '#3b82f6',
      shortcut: '⌘N',
      keepAlive: 'never',
      showInLauncher: true,
      showInOmnibox: true,
      order: 10,
      createDefaultState: (init) => {
        const state = normalizeChatState(init || {}, ctx);
        const title = typeof init?.title === 'string' && init.title ? init.title : '새 채팅';
        return { title, state };
      },
      duplicateState: (src) => {
        const s = src.state;
        const next = normalizeChatState(
          {
            cwd: s.cwd,
            addDirs: s.addDirs,
            projectLabel: s.projectLabel,
            model: s.model,
            effort: s.effort,
            mode: s.mode,
            orchestrationMode: s.orchestrationMode,
            orchestrationModePinned: s.orchestrationModePinned,
            moonshotBoost: s.moonshotBoost,
            moonshotBoostPinned: s.moonshotBoostPinned,
            agentProfile: s.agentProfile,
            workflowId: s.workflowId,
            adapterId: s.adapterId,
            profileId: s.profileId,
          },
          ctx
        );
        return { title: '새 채팅', state: next };
      },
      migrateState: (raw) => normalizeChatState(raw, ctx),
      matchOmnibox: (query) => {
        const q = query.trim().toLowerCase();
        if (q === 'claude' || q === '클로드') {
          return { score: 110, label: '새 채팅 (Claude Code)', init: { adapterId: 'agent-claude' } };
        }
        if (q === 'pi' || q === '파이') {
          return { score: 110, label: '새 채팅 (Pi)', init: { adapterId: 'agent-pi' } };
        }
        if (q === 'codex' || q === 'gpt' || q === 'openai') {
          return { score: 110, label: '새 채팅 (Codex CLI)', init: { adapterId: 'agent-codex' } };
        }
        if (q === 'chat' || q === '채팅') {
          return { score: 100, label: '새 채팅', init: {} };
        }
        if (q === 'agy' || q === '반중력') {
          return { score: 100, label: '새 채팅 (반중력)', init: { adapterId: 'agent-agy' } };
        }
        return null;
      },
      beforeClose: async (tab) => {
        if (tab.state?.delegatedObserver === true) return true;
        const sid = tab.state?.sessionId;
        if (!sid) return true;
        const isBusy = Boolean(useChatSessionStore.getState().runningSessions[sid]);
        if (isBusy && ctx.config.get().confirmCloseRunning !== false) {
          return ctx.ui.confirm('응답을 생성 중인 채팅입니다. 중단하고 닫으시겠습니까?');
        }
        return true;
      },
      onTabDispose: async (tab) => {
        const sid = tab.state?.sessionId;
        if (!sid) return;
        const adapterId = tab.state?.adapterId || 'agent-agy';
        // Invalidate prompt callbacks before waiting for any host cleanup.
        chatDrafts.delete(sid);
        const observer = tab.state?.delegatedObserver === true;
        useChatSessionStore.getState().cleanupSession(sid, { preserveApprovals: observer });
        try {
          await ctx.rpc.invoke(agentRpc(adapterId, 'sessions.unwatch'), { tabSessionId: sid });
        } catch {
          // A failed watcher cleanup must not prevent process termination.
        }
        // The orchestrator owns the worker and any pending approvals.
        if (observer) return;
        try {
          await ctx.rpc.invoke(agentRpc(adapterId, 'sessions.close'), { tabSessionId: sid }).catch(async () => {
            await ctx.rpc.invoke(agentRpc(adapterId, 'prompt.cancel'), { tabSessionId: sid });
          });
        } catch {
          // ignore if adapter disabled
        }
        try {
          await ctx.rpc.invoke(ORCHESTRATOR_RPC.SESSION_MODE_CLEAR, { tabSessionId: sid });
        } catch {
          // ignore if orchestrator disabled
        }
      },
      TabIcon: ChatTabIcon,
      TabBadge: ChatTabBadge,
      Component: BoundChatPane,
      SidePanel: ({ tab, top }) => {
        const state = tab.state;
        const messages = useChatSessionStore(s => s.messagesBySession[state.sessionId]);
        return <React.Suspense fallback={null}>
          <SessionContext key={JSON.stringify([state.sessionId, state.adapterId, state.externalSessionId, state.profileId, state.cwd])}
            top={top} ctx={ctx} state={state} messages={messages ?? []}
            close={() => useLayoutStore.getState().setRightSidebarOpen(false)} />
        </React.Suspense>;
      },
    });

    ctx.commands.register({
      id: 'pane-chat:new-chat',
      title: '새 채팅 탭',
      shortcut: 'Mod+N',
      run: (args) => {
        const init = args && typeof args === 'object' ? (args as Record<string, unknown>) : undefined;
        ctx.workspace.openTab('chat', init);
      },
    });

    for (const [engine, label] of [['claude', 'Claude Code'], ['codex', 'Codex'], ['pi', 'Pi']]) {
      const adapterId = 'agent-' + engine;
      ctx.commands.register({
        id: `pane-chat:new-${engine}-chat`,
        title: `새 ${label} 채팅`,
        when: () => useChatSessionStore.getState().availableAdapters.some(a => a.id === adapterId),
        run: args => {
          const init = args && typeof args === 'object' ? args : {};
          ctx.workspace.openTab('chat', { ...init, adapterId });
        },
      });
    }

    ctx.commands.register({
      id: 'pane-chat:send-prompt',
      requiresArgs: true,
      title: '채팅 프롬프트 전송',
      run: async (args) => {
        const req = args as { groupId?: string; tabId?: string; prompt?: string } | undefined;
        if (!req?.prompt) return;
        const focused =
          req.groupId && req.tabId
            ? { groupId: req.groupId, tab: useLayoutStore.getState().groups[req.groupId]?.tabs.find((t) => t.id === req.tabId) }
            : ctx.workspace.getFocusedTab();
        if (!focused?.tab || focused.tab.paneType !== 'chat') return;
        await useChatSessionStore
          .getState()
          .sendPrompt(focused.groupId, focused.tab.id, focused.tab.state as ChatTabState, req.prompt);
      },
    });

    ctx.commands.register({
      id: 'pane-chat:sync-session',
      requiresArgs: true,
      title: '대화 세션 동기화',
      run: (args) => {
        const sid = (args as { sessionId?: unknown } | undefined)?.sessionId;
        if (typeof sid === 'string' && sid) useChatSessionStore.getState().requestSessionSync(sid);
      },
    });

    ctx.commands.register({
      id: 'pane-chat:open-session',
      requiresArgs: true,
      title: '기존 대화 세션 열기',
      run: async (args) => {
        const req = args as { summary: SessionSummary; split?: boolean | SplitDir; targetGroupId?: string } | undefined;
        if (!req?.summary) return;
        const { summary, split = false, targetGroupId } = req;
        const adapterId = summary.adapterId || BUILTIN_PLUGIN_IDS.AGENT_AGY;

        const layout = useLayoutStore.getState();
        for (const grp of Object.values(layout.groups)) {
          const existing = grp.tabs.find((t) => {
            if (t.paneType !== 'chat') return false;
            const state = t.state as ChatTabState;
            return (state.adapterId || BUILTIN_PLUGIN_IDS.AGENT_AGY) === adapterId &&
              (state.externalSessionId ?? state.agyConversationId) === summary.conversationId;
          });
          if (existing) {
            layout.setActiveTab(grp.id, existing.id);
            useChatSessionStore.getState().requestSessionSync((existing.state as ChatTabState).sessionId);
            return;
          }
        }

        const init: Record<string, unknown> = {
          title: summary.title,
          adapterId,
          externalSessionId: summary.conversationId,
          agyConversationId: summary.conversationId,
          inheritCwd: false,
          ...(summary.cwd ? { cwd: summary.cwd } : {}),
          projectLabel: summary.projectLabel || undefined,
          ...(summary.model && summary.model !== 'default' ? { model: summary.model } : {}),
          source: summary.source,
        };

        const baseGroupId = targetGroupId || layout.focusedGroupId;
        let openedTabId: string | null = null;
        if (split) {
          const dir: SplitDir = split === 'v' ? 'v' : 'h';
          openedTabId = layout.splitGroup(baseGroupId, dir, 'chat', init);
        } else {
          const targetGrp = layout.groups[baseGroupId] || Object.values(layout.groups)[0];
          const curActive = targetGrp?.tabs.find((t) => t.id === targetGrp.activeTabId);
          if (curActive && (curActive.paneType === 'launcher' || curActive.paneType === 'core:empty')) {
            layout.convertTab(targetGrp.id, curActive.id, 'chat', init);
            const updatedGrp = useLayoutStore.getState().groups[targetGrp.id];
            openedTabId = updatedGrp?.activeTabId || null;
          } else if (targetGrp) {
            openedTabId = layout.addTabToGroup(targetGrp.id, 'chat', init);
          }
        }

        if (openedTabId) {
          const nextState = useLayoutStore.getState();
          let sessionId: string | null = null;
          for (const grp of Object.values(nextState.groups)) {
            const tab = grp.tabs.find((t) => t.id === openedTabId);
            if (tab) {
              sessionId = (tab.state as ChatTabState).sessionId;
              break;
            }
          }
          if (sessionId) useChatSessionStore.getState().requestSessionSync(sessionId);
        }
      },
    });

    ctx.slots.register('settings.section', {
      id: 'pane-chat-settings',
      group: '일반 · 입력',
      title: '채팅 · 입력',
      description: '메시지 전송 방식, 대기열, 캐시 보호 경고, 트랜스크립트 단계 및 컬럼 너비를 구성합니다.',
      icon: MessageSquare,
      order: 10,
      schema: PANE_CHAT_MANIFEST.configSchema,
    });
  },
};
