import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getProviderBrandMeta, ProviderIcon } from '../../components/ProviderIcon';
import {
  AtSign,
  ChevronDown,
  ChevronRight,
  Columns2,
  Copy,
  Folder,
  FolderOpen,
  FolderTree,
  FolderPlus,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  Rows2,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import {
  BUILTIN_PLUGIN_IDS,
  useLayoutStore,
  usePluginConfigStore,
  type DeskClientContext,
  type SplitDir,
} from '../../kernel/client';
import {
  AGENT_BUS,
  agentRpc,
  type ClientAgentAdapterDescriptor,
} from '../../shared/agentProtocol';
import type { AgentEvent, OrchestrationMode, SessionSummary } from '../../shared/types';
import { useShellNavStore } from '../../store/shellNavStore';
import { fmtAgo, shortModelLabel } from '../../utils/formatKo';
import { AGY_BUS } from '../agent-agy/types';
import type { ChatTabState } from '../pane-chat/chatStore';
import { SIDEBAR_CONVERSATION_MIME, type MentionedConversation } from '../pane-chat/composerMentions';
import type { OrchestratorActivityService } from '../agent-orchestrator/client';
import { normalizeOrchMode } from '../agent-orchestrator/sessionSync';
import {
  ORCHESTRATOR_RPC,
  type OrchestratorRole,
  type RouteResolutionDecision,
} from '../agent-orchestrator/types';
import { OrchestrationSidebarControls } from './OrchestrationSidebarControls';
import {
  buildOrchestrationHierarchy,
  conversationKey,
  shouldExpandHierarchyNode,
  type ChatActivityEntry,
  type HierarchyNode,
} from './orchestrationHierarchy';
import type { SidebarWorkspaceConfig } from './manifest';
import type { ProjectModalRequest } from './ProjectEditorModal';
import {
  SIDEBAR_WORKSPACE_BUS,
  SIDEBAR_WORKSPACE_RPC,
  type WorkspaceProjectMutationResult,
  type WorkspaceProjectRecord,
} from './types';

import {
  CheckCircleIcon, DashedSpinnerIcon,
  ShieldAlertIcon, SwarmIcon,
} from './SidebarIcons';
import {
  folderBasename, groupSidebarSessions, isDelegatedWorkerSession, sidebarSessions, partitionFlatSessions, resolveSessionFeedStatus, type MergedProjectGroup,
  type SessionFilterMode,
} from './sidebarModel';

const conversationRow = (selected: boolean) =>
  `flex h-[34px] items-center rounded-[9px] text-[13px] transition-colors ${selected
    ? 'bg-[var(--surface-active)] font-medium text-[var(--fg)]'
    : 'text-[var(--fg-soft)] hover:bg-[var(--surface-active)]/60'}`;

const iconButton = 'grid place-items-center size-7 shrink-0 rounded-lg cursor-pointer transition-colors text-[var(--muted)] hover:bg-[var(--surface-active)] hover:text-[var(--fg)] aria-expanded:bg-[var(--surface-active)] aria-expanded:text-[var(--fg)]';
const filterLabels = { all: '전체', active: '활성', done: '완료' };
const menuOption = 'px-1.5 h-6 rounded-md cursor-pointer text-[var(--muted)] hover:text-[var(--fg)] aria-pressed:bg-[var(--surface-active)] aria-pressed:text-[var(--fg)]';

export interface SidebarWorkspaceViewProps {
  ctx: DeskClientContext<SidebarWorkspaceConfig>;
}

export const SidebarWorkspaceView: React.FC<SidebarWorkspaceViewProps> = ({ ctx }) => {
  const cfg = ctx.config.useConfig();
  const projectFolders = useMemo(
    () => (Array.isArray(cfg.projectFolders) ? cfg.projectFolders.map(String) : []),
    [cfg.projectFolders]
  );
  const sessionLimit = typeof cfg.sessionLimit === 'number' ? cfg.sessionLimit : 40;

  const groups = useLayoutStore((s) => s.groups);
  const focusedGroupId = useLayoutStore((s) => s.focusedGroupId);

  const [history, setHistory] = useState<Record<string, SessionSummary[]>>({});
  const [showWorkerSessions, setShowWorkerSessions] = useState(false);
  const sortedHistory = useMemo(() => Object.values(history).flat()
    .sort((a, b) => b.updatedAt - a.updatedAt), [history]);
  const activeRail = useShellNavStore((s) => s.activeRail);
  const isRunsMode = activeRail === 'runs';
  const view = cfg.viewMode === 'recent' || cfg.showWorkspaceDock === false ? 'recent' : 'folders';
  const leadOnly = cfg.leadOnly ?? false;
  const autoExpandAttention = cfg.autoExpandAttention ?? true;
  const snapshot = useActivity<ReturnType<OrchestratorActivityService['getSnapshot']>>(
    ctx.services, 'orchestrator:activity', null
  );
  const chat = useActivity(ctx.services, 'chat:activity', EMPTY_CHAT);
  const { hierarchy, activities, sessions } = useMemo(() => {
    const tabs = Object.values(groups).flatMap(group =>
      group.tabs.filter(tab => tab.paneType === 'chat').map(tab => ({
        groupId: group.id, tabId: tab.id, title: tab.title, state: tab.state as ChatTabState,
      }))
    );
    const activities = new Map<string, ChatActivityEntry>();
    for (const { state } of tabs) {
      const external = state.externalSessionId ?? state.agyConversationId;
      const activity = chat[state.sessionId];
      if (!external || !activity) continue;
      const key = conversationKey(state.adapterId, external);
      const previous = activities.get(key);
      activities.set(key, previous ? {
        running: previous.running || activity.running,
        compacting: previous.compacting || activity.compacting,
        permissionPending: previous.permissionPending || activity.permissionPending,
        questionPending: previous.questionPending || activity.questionPending,
        authPending: previous.authPending || activity.authPending,
      } : activity);
    }
    const hierarchy = buildOrchestrationHierarchy(
      sortedHistory.slice(0, sessionLimit), tabs, snapshot?.tasks ?? [], chat, snapshot?.enabled ? snapshot.mode : undefined
    );
    // Prefer a regular tab when the same conversation also has an observer.
    const regular = tabs.filter(tab => !tab.state.delegatedObserver);
    const observers = tabs.filter(tab => tab.state.delegatedObserver);
    const sessions = sidebarSessions(sortedHistory, [...regular, ...observers]);
    let historyCount = 0;
    sessions.rows = sessions.rows.filter(item => {
      const tab = sessions.open.get(item);
      if (tab) return showWorkerSessions || !tab.state.delegatedObserver;
      if (!showWorkerSessions && isDelegatedWorkerSession(item)) return false;
      return ++historyCount <= sessionLimit;
    });
    return { hierarchy, activities, sessions };
  }, [groups, sortedHistory, sessionLimit, snapshot, chat, showWorkerSessions]);
  const { counts } = hierarchy;
  const openBoard = () => {
    const service = ctx.services.get<OrchestratorActivityService>('orchestrator:activity');
    if (service) service.openOrchestratorPage();
    else void ctx.commands.execute('agent-orchestrator:open-page').catch(() => {
      ctx.ui.toast('멀티모델 협업 플러그인을 켜 주세요.', 'warn');
    });
  };

  const [sharedProjects, setSharedProjects] = useState<WorkspaceProjectRecord[]>([]);
  const [loadingSessions, setLoadingSessions] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [recentCollapsed, setRecentCollapsed] = useState(false);
  const [filterMode, setFilterMode] = useState<SessionFilterMode>('all');
  const [workingCollapsed, setWorkingCollapsed] = useState(false);
  const [settledCollapsed, setSettledCollapsed] = useState(true);
  const [chatQuery, setChatQuery] = useState('');
  const [runsQuery, setRunsQuery] = useState('');
  const filterQuery = isRunsMode ? runsQuery : chatQuery;
  const setFilterQuery = isRunsMode ? setRunsQuery : setChatQuery;
  const [collapsedKeys, setCollapsedKeys] = useState<Record<string, boolean>>({});
  const [expandedKeys, setExpandedKeys] = useState<Record<string, boolean>>({});
  const [projectMenuOpen, setProjectMenuOpen] = useState(false);

  const projectMenuWrapRef = useRef<HTMLDivElement | null>(null);
  const filterInputRef = useRef<HTMLInputElement | null>(null);

  const refreshProjects = useCallback(async () => {
    try {
      const list = await ctx.rpc.invoke<WorkspaceProjectRecord[]>(
        SIDEBAR_WORKSPACE_RPC.LIST_PROJECTS
      );
      if (Array.isArray(list)) {
        setSharedProjects(list);
      }
    } catch {
      // ignore if host handler unavailable
    }
  }, [ctx.rpc]);

  const requests = useRef(new Map<string, symbol>());
  const refreshSessions = useCallback(async (changed?: Set<string>) => {
    const ids = ctx.services.getAll<ClientAgentAdapterDescriptor>('agent-adapter')
      .map(e => e.impl).filter(d => d?.capabilities?.sessionHistory).map(d => d.id);
    const limit = Math.max(12, Math.ceil(sessionLimit / Math.max(1, ids.length)) + 8);
    if (!changed) {
      for (const id of requests.current.keys()) if (!ids.includes(id)) requests.current.delete(id);
      setHistory(prev => Object.fromEntries(Object.entries(prev).filter(([id]) => ids.includes(id))));
    }
    setLoadingSessions(true);
    await Promise.allSettled(ids.map(async adapterId => {
      if (changed && !changed.has(adapterId)) return;
      const request = Symbol();
      requests.current.set(adapterId, request);
      try {
        const rows = await ctx.rpc.invoke<SessionSummary[]>(agentRpc(adapterId, 'sessions.list'), {
          limit, ...(changed && adapterId === 'agent-codex' && { background: true }),
        });
        if (requests.current.get(adapterId) !== request || !Array.isArray(rows)) return;
        const unique = new Map(rows.map(row => [row.conversationId, { ...row, adapterId }]));
        setHistory(prev => ({ ...prev, [adapterId]: [...unique.values()] }));
      } finally {
        if (requests.current.get(adapterId) === request) requests.current.delete(adapterId);
      }
    }));
    setLoadingSessions(requests.current.size > 0);
  }, [ctx.rpc, ctx.services, sessionLimit]);

  const refreshAll = useCallback(async () => {
    await Promise.all([refreshProjects(), refreshSessions()]);
  }, [refreshProjects, refreshSessions]);

  const [, setRelativeTimeTick] = useState(0);

  useEffect(() => {
    const id = window.setInterval(() => {
      setRelativeTimeTick((v) => (v + 1) % 10000);
    }, 30_000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    void refreshProjects();
    const unsubProjects = ctx.bus.subscribe<WorkspaceProjectRecord[]>(
      SIDEBAR_WORKSPACE_BUS.PROJECTS_UPDATED,
      (env) => {
        if (Array.isArray(env.payload)) {
          setSharedProjects(env.payload);
        } else {
          void refreshProjects();
        }
      }
    );
    let timer: number | undefined;
    let refreshAllAdapters = false;
    const changed = new Set<string>();
    const schedule = (id?: string) => {
      if (id) changed.add(id);
      else refreshAllAdapters = true;
      if (timer != null) return;
      timer = window.setTimeout(() => {
        timer = undefined;
        void refreshSessions(refreshAllAdapters ? undefined : new Set(changed));
        changed.clear();
        refreshAllAdapters = false;
      }, 140);
    };
    const onDone = ({ payload }: { payload: AgentEvent }) => {
      if (payload?.type === 'done') schedule(payload.adapterId || BUILTIN_PLUGIN_IDS.AGENT_AGY);
    };
    const unsubAgent = ctx.bus.subscribe<AgentEvent>(AGENT_BUS.EVENT, onDone);
    const unsubAgy = ctx.bus.subscribe<AgentEvent>(AGY_BUS.EVENT, onDone);
    const unsubServices = ctx.services.whenAvailable<ClientAgentAdapterDescriptor>(
      'agent-adapter',
      descriptor => {
        schedule();
        const unsubscribe = ctx.bus.subscribe(descriptor.id + ':profiles.updated', () => schedule(descriptor.id));
        return () => { void unsubscribe(); schedule(); };
      }
    );
    return () => {
      void unsubProjects();
      void unsubAgent();
      void unsubAgy();
      unsubServices();
      window.clearTimeout(timer);
      requests.current.clear();
    };
  }, [ctx.bus, ctx.services, refreshAll, refreshProjects, refreshSessions]);

  useEffect(() => {
    if (!projectMenuOpen && (isRunsMode || !searchOpen)) return;
    const onPointerDown = (e: MouseEvent) => {
      if (
        projectMenuWrapRef.current &&
        !projectMenuWrapRef.current.contains(e.target as Node)
      ) {
        setProjectMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (projectMenuOpen) setProjectMenuOpen(false);
      else {
        setChatQuery('');
        setSearchOpen(false);
      }
    };
    if (projectMenuOpen) window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [projectMenuOpen, searchOpen, isRunsMode]);

  const focusedGroup = groups[focusedGroupId];
  const activeTab = focusedGroup?.tabs.find((t) => t.id === focusedGroup.activeTabId);
  const activeChatState = activeTab?.paneType === 'chat' ? (activeTab.state as ChatTabState) : null;
  const activeConvId = activeChatState?.externalSessionId ?? activeChatState?.agyConversationId ?? null;

  const { projectGroups, standaloneSessions, pathHints } = useMemo(
    () => groupSidebarSessions(sessions.rows, sharedProjects, projectFolders, window.deskKernel?.env.homeDir),
    [sessions.rows, sharedProjects, projectFolders]
  );

  const toEntry = (sess: SessionSummary, group?: MergedProjectGroup) => {
    const key = conversationKey(sess.adapterId, sess.conversationId);
    const hierarchyNode = hierarchy.byConversation.get(key);
    const tab = sessions.open.get(sess);
    return {
      ...sess, sess, tab,
      workspaceLabel: group?.label || (sess.cwd ? folderBasename(sess.cwd) : '독립 세션'),
      workspacePath: group?.resolvedCwd || sess.cwd,
      pathHint: group && [pathHints[group.key], ...group.folders].filter(Boolean).join(' '),
      workers: hierarchyNode?.totalTasks,
      status: resolveSessionFeedStatus({ activity: tab ? chat[tab.state.sessionId] : activities.get(key), hierarchyNode }),
    };
  };
  const workspaces = [...projectGroups, ...(standaloneSessions.length ? [{
    key: 'other', label: '기타 대화', folders: [], items: standaloneSessions,
  } as MergedProjectGroup] : [])].map(group => ({
    ...group, items: group.items.map(sess => toEntry(sess, group)),
  }));
  const entries = workspaces.flatMap(group => group.items);
  const { working, recent, settled } = partitionFlatSessions(entries, {
    filterMode, query: filterQuery, nowMs: Date.now(),
  });
  const query = filterQuery.trim().normalize('NFC').toLowerCase();
  const matches = new Set([...working, ...recent, ...settled]);
  const visibleGroups = query || filterMode !== 'all' ? workspaces.flatMap(group => {
    if (filterMode === 'all' && [group.label, pathHints[group.key], ...group.folders].some(value =>
      value?.normalize('NFC').toLowerCase().includes(query))) return [group];
    const items = group.items.filter(item => matches.has(item));
    return items.length ? [{ ...group, items }] : [];
  }) : workspaces;

  const openProjectModal = (req: ProjectModalRequest) => {
    setProjectMenuOpen(false);
    ctx.bus.publish(SIDEBAR_WORKSPACE_BUS.OPEN_NEW_PROJECT_MODAL, req);
  };

  const handleQuickAddExistingFolder = async () => {
    setProjectMenuOpen(false);
    try {
      const picked = await ctx.rpc.invoke<string[]>(SIDEBAR_WORKSPACE_RPC.PICK_DIRECTORIES, {
        multi: true,
        title: '프로젝트 폴더 선택',
      });
      if (!Array.isArray(picked) || picked.length === 0) return;

      const defaultName = folderBasename(picked[0]);
      const res = await ctx.rpc.invoke<WorkspaceProjectMutationResult>(
        SIDEBAR_WORKSPACE_RPC.CREATE_PROJECT,
        {
          name: defaultName,
          folders: picked,
        }
      );
      if (res?.ok && res.project) {
        ctx.ui.toast(`새 프로젝트 생성됨: ${res.project.name}`, 'info');
        const primary = res.project.folders[0];
        if (primary) {
          const extras = res.project.folders.slice(1);
          ctx.workspace.openTab('chat', {
            cwd: primary,
            inheritCwd: false,
            ...(extras.length > 0 ? { addDirs: extras } : {}),
            projectLabel: res.project.name,
          });
        }
        void refreshAll();
      } else {
        // Fallback to modal prefilled (e.g. duplicate project name) so user can rename cleanly
        openProjectModal({
          mode: 'create',
          initialName: defaultName,
          initialFolders: picked,
          initialFolderMode: 'existing',
        });
      }
    } catch {
      // ignore cancel
    }
  };

  const handleRemovePinnedFolder = async (dir: string) => {
    await ctx.config.set({ projectFolders: projectFolders.filter((x) => x !== dir) });
  };

  const handleDeleteProject = async (proj: WorkspaceProjectRecord, pinnedFolderPath?: string) => {
    const ok = window.confirm(
      `'${proj.name}' 프로젝트를 목록에서 삭제할까요?\n\n디스크의 실제 폴더와 파일은 삭제되지 않으며 프로젝트 등록 정보만 제거됩니다.`
    );
    if (!ok) return;
    try {
      const res = await ctx.rpc.invoke<{ ok: boolean; error?: string }>(
        SIDEBAR_WORKSPACE_RPC.DELETE_PROJECT,
        { id: proj.id }
      );
      if (!res?.ok) {
        ctx.ui.toast(res?.error || '프로젝트 삭제에 실패했습니다.', 'error');
        return;
      }
      if (pinnedFolderPath) {
        await handleRemovePinnedFolder(pinnedFolderPath);
      }
      ctx.ui.toast(`프로젝트 삭제됨: ${proj.name}`, 'info');
      void refreshAll();
    } catch {
      ctx.ui.toast('프로젝트 삭제에 실패했습니다.', 'error');
    }
  };

  const toggleProjectCollapsed = (key: string) => {
    setCollapsedKeys((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const openSession = (summary: SessionSummary, split: boolean | SplitDir = false) => {
    const open = sessions.open.get(summary);
    if (open && !split) {
      ctx.workspace.focusTab(open.groupId, open.tabId);
      return;
    }
    void ctx.commands.execute('pane-chat:open-session', { summary, split });
  };

  const renderSessionRow = (entry: ReturnType<typeof toEntry>) => {
    const { sess, status, workspaceLabel, workspacePath, workers } = entry;
    const sessAdapter = sess.adapterId || BUILTIN_PLUGIN_IDS.AGENT_AGY;
    const activeAdapter = activeChatState?.adapterId || BUILTIN_PLUGIN_IDS.AGENT_AGY;
    const isSelected = (!!entry.tab && activeTab?.id === entry.tab.tabId) ||
      (activeConvId === sess.conversationId && activeAdapter === sessAdapter);
    const transient = entry.tab && !entry.tab.state.externalSessionId && !entry.tab.state.agyConversationId;
    const time = sess.updatedAt ? fmtAgo(sess.updatedAt) : '열림';
    const badge = getProviderBrandMeta(sessAdapter);
    const tooltip = [sess.title, workspaceLabel, sess.cwd || workspacePath, time, badge.label,
      sess.model, statusLabels[status], workers && '워커 ' + workers].filter(Boolean).join(' · ');
    const mentionPayload: MentionedConversation = {
      conversationId: sess.conversationId,
      title: sess.title,
      adapterId: sessAdapter,
      projectLabel: sess.projectLabel || undefined,
      cwd: sess.cwd || undefined,
    };
    return (
      <div
        key={`${sessAdapter}:${sess.conversationId}`}
        draggable={!transient}
        onDragStart={(e) => {
          e.dataTransfer.effectAllowed = 'copy';
          e.dataTransfer.setData(SIDEBAR_CONVERSATION_MIME, JSON.stringify(mentionPayload));
          e.dataTransfer.setData('text/plain', `@[대화: ${sess.title}](conversation://${sess.conversationId})`);
        }}
        onClick={() => openSession(sess, false)}
        onContextMenu={(e) => {
          e.preventDefault();
          if (transient) {
            ctx.ui.showContextMenu(e.clientX, e.clientY, [
              { type: 'item', label: '탭 보기', icon: <MessageSquare size={13} />, onSelect: () => openSession(sess) },
              { type: 'item', label: '제목 복사', icon: <Copy size={13} />, onSelect: () => void navigator.clipboard.writeText(sess.title) },
            ]);
            return;
          }
          ctx.ui.showContextMenu(e.clientX, e.clientY, [
            {
              type: 'item',
              label: '현재 창에서 열기',
              icon: <MessageSquare size={13} />,
              onSelect: () => openSession(sess, false),
            },
            {
              type: 'item',
              label: '오른쪽 분할로 열기',
              icon: <Columns2 size={13} />,
              onSelect: () => openSession(sess, 'h'),
            },
            {
              type: 'item',
              label: '아래 분할로 열기',
              icon: <Rows2 size={13} />,
              onSelect: () => openSession(sess, 'v'),
            },
            { type: 'separator' },
            {
              type: 'item',
              label: '현재 채팅에 멘션하기',
              icon: <AtSign size={13} />,
              onSelect: () => {
                ctx.bus.publish('chat:mention-conversation', {
                  groupId: focusedGroupId,
                  conversation: mentionPayload,
                });
              },
            },
            {
              type: 'item',
              label: '대화 제목 복사',
              icon: <Copy size={13} />,
              onSelect: () => void navigator.clipboard.writeText(sess.title),
            },
            {
              type: 'item',
              label: '세션 ID 복사',
              icon: <Copy size={13} />,
              onSelect: () => void navigator.clipboard.writeText(sess.conversationId),
            },
            { type: 'separator' },
            {
              type: 'item',
              label: '대화 목록 새로고침',
              icon: <RefreshCw size={13} />,
              onSelect: () => void refreshAll(),
            },
          ]);
        }}
        className={`group gap-2.5 px-2.5 cursor-pointer ${conversationRow(isSelected)}`}
        title={tooltip}
      >
        <button type="button" aria-current={isSelected || undefined}
          className="flex min-w-0 flex-1 items-center gap-2.5 text-left cursor-pointer">
          {status === 'running' ? (
            <StatusIcon status={status} />
          ) : (
            <ProviderIcon adapterId={sessAdapter} size={13.5} tone="mono" className="text-[var(--fg-soft)] opacity-80" />
          )}
          <span className="truncate">{sess.title}</span>
        </button>
        {!transient && <button type="button" title="옆 창으로 분할 열기"
          className="hidden group-hover:grid group-focus-within:grid place-items-center size-5 shrink-0 rounded cursor-pointer text-[var(--muted)] hover:text-[var(--fg)]"
          onClick={event => {
            event.stopPropagation();
            openSession(sess, 'h');
          }}>
          <Columns2 size={12.5} />
        </button>}
      </div>
    );
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
      <header className="h-11 px-3.5 flex items-center justify-between shrink-0 app-drag relative z-10">
        <h2 className="text-[14px] font-semibold tracking-[-0.015em]">{isRunsMode ? '협업' : '대화'}</h2>
        <div className="flex items-center gap-0.5 app-no-drag">
          {isRunsMode ? (
            <button type="button" className={iconButton} onClick={openBoard}
              title="협업 보드 열기 (⌘⇧O)" aria-label="협업 보드 열기">
              <SwarmIcon size={16} />
            </button>
          ) : (
            <>
              <button type="button" className={iconButton} aria-expanded={searchOpen}
                title="대화 검색" aria-label="대화 검색" onClick={() => {
                  if (searchOpen) setChatQuery('');
                  setSearchOpen(!searchOpen);
                }}>
                <Search size={15} />
              </button>
              <div ref={projectMenuWrapRef}>
                <button
                  type="button"
                  onClick={() => setProjectMenuOpen((v) => !v)}
                  aria-expanded={projectMenuOpen}
                  className={iconButton}
                  title="보기 및 필터"
                  aria-label="보기 및 필터"
                >
                  <MoreHorizontal size={16} />
                </button>

                {projectMenuOpen && (
                  <div
                    className="absolute right-2 top-full mt-1 z-[110] w-[212px] max-w-[calc(100%-1rem)] app-no-drag max-h-[60vh] overflow-y-auto rounded-xl border p-1 text-[12.5px] select-none"
                    style={{
                      background: 'var(--card)',
                      borderColor: 'var(--border-strong)',
                      boxShadow: 'var(--shadow-popover)',
                      color: 'var(--fg)',
                    }}
                  >
                    {cfg.showWorkspaceDock !== false && (
                      <div role="group" aria-label="대화 보기" className="flex items-center px-2 py-1">
                        <span className="mr-auto">보기</span>
                        {(['recent', 'folders'] as const).map(viewMode => (
                          <button key={viewMode} type="button" className={menuOption} aria-pressed={view === viewMode}
                            onClick={() => void ctx.config.set({ viewMode })}>
                            {viewMode === 'recent' ? '최근' : '프로젝트'}
                          </button>
                        ))}
                      </div>
                    )}
                    <div role="group" aria-label="상태 필터" className="flex items-center px-2 py-1">
                      <span className="mr-auto">상태 필터</span>
                      {(['all', 'active', 'done'] as const).map(mode => (
                        <button key={mode} type="button" className={menuOption} aria-pressed={filterMode === mode}
                          onClick={() => setFilterMode(mode)}>{filterLabels[mode]}</button>
                      ))}
                    </div>
                    <label className="flex items-center justify-between px-2 py-2 cursor-pointer">
                      위임 워커 기록 표시
                      <input type="checkbox" checked={showWorkerSessions}
                        onChange={event => setShowWorkerSessions(event.target.checked)} />
                    </label>
                    <hr className="my-1 border-[var(--border)]" />
                    <button
                      type="button"
                      onClick={() => openProjectModal({ mode: 'create' })}
                      className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg text-left cursor-pointer transition-colors hover:bg-[var(--surface)]"
                    >
                      <span className="flex items-center gap-2 min-w-0">
                        <FolderPlus size={13} style={{ color: 'var(--fg-soft)' }} className="shrink-0" />
                        <span className="truncate font-medium">새 프로젝트</span>
                      </span>
                      <span className="text-[10.5px] font-mono shrink-0" style={{ color: 'var(--muted)' }}>
                        ⌘⇧N
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleQuickAddExistingFolder()}
                      className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-left cursor-pointer transition-colors hover:bg-[var(--surface)]"
                    >
                      <FolderOpen size={13} style={{ color: 'var(--muted)' }} className="shrink-0" />
                      <span className="truncate">기존 폴더 열기...</span>
                    </button>
                    <button type="button" onClick={() => { setProjectMenuOpen(false); void refreshAll(); }}
                      className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg cursor-pointer hover:bg-[var(--surface)]">
                      <RefreshCw size={13} className="text-[var(--muted)]" />목록 새로고침
                    </button>
                  </div>
                )}
              </div>
              <button type="button" className={iconButton} onClick={() => ctx.workspace.openTab('chat')}
                title="새 채팅" aria-label="새 채팅">
                <Plus size={16} />
              </button>
            </>
          )}
          {isRunsMode && <button type="button" className={iconButton} aria-label="새로고침" title="새로고침"
            onClick={() => {
              void refreshAll();
              void ctx.services.get<OrchestratorActivityService>('orchestrator:activity')?.refresh();
            }}>
            <RefreshCw size={14} className={loadingSessions ? 'animate-spin' : undefined} />
          </button>}
        </div>
      </header>
      {(isRunsMode || searchOpen) && <div className="shrink-0 px-2.5 pt-2 pb-1">
        <div className="flex items-center gap-1 text-[var(--fg-soft)]">
          <div className="flex flex-1 min-w-0 h-[30px] items-center gap-1.5 px-2.5 rounded-lg bg-[var(--card)] border border-[var(--border)] focus-within:border-[var(--border-strong)] transition-colors text-[var(--muted)]" style={{ boxShadow: 'var(--shadow-sm)' }}>
            <Search size={12.5} className="shrink-0" />
            <input autoFocus={!isRunsMode} ref={filterInputRef} value={filterQuery} placeholder={isRunsMode ? '대화·작업 검색' : '대화 검색'}
              aria-label={isRunsMode ? '대화·작업 검색' : '프로젝트·대화 검색'}
              className="min-w-0 flex-1 bg-transparent outline-none text-[12px] text-[var(--fg)] placeholder:text-[var(--placeholder)]"
              onChange={event => setFilterQuery(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Escape') {
                  event.stopPropagation();
                  setFilterQuery('');
                  if (!isRunsMode) setSearchOpen(false);
                }
              }} />
            {filterQuery && (
              <button type="button" aria-label="검색어 지우기" className="cursor-pointer hover:text-[var(--fg)]"
                onClick={() => {
                  setFilterQuery('');
                  filterInputRef.current?.focus();
                }}><X size={11} /></button>
            )}
          </div>
        </div>
        {isRunsMode && (
          <>
            <OrchestrationSidebarControls ctx={ctx} mcpListening={snapshot?.mcpListening} />
            <div className="mt-1.5 flex items-center gap-1 text-[11px] text-[var(--muted)]">
              <button
                type="button"
                aria-pressed={leadOnly}
                onMouseDown={(e) => e.preventDefault()}
                className="rounded px-1.5 py-1 cursor-pointer hover:bg-[var(--surface-active)] aria-pressed:bg-[var(--surface-active)] aria-pressed:text-[var(--fg)] outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/40"
                onClick={() => void ctx.config.set({ leadOnly: !leadOnly })}
              >
                리드만
              </button>
              <button
                type="button"
                title="승인 대기 펼치기"
                aria-pressed={autoExpandAttention}
                onMouseDown={(e) => e.preventDefault()}
                className="rounded px-1.5 py-1 cursor-pointer hover:bg-[var(--surface-active)] aria-pressed:bg-[var(--surface-active)] aria-pressed:text-[var(--fg)] outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/40"
                onClick={() => void ctx.config.set({ autoExpandAttention: !autoExpandAttention })}
              >
                승인 대기
              </button>
              {(counts.runningCount + counts.attentionCount > 0) && <button type="button" onClick={openBoard}
                className="ml-auto flex items-center gap-1.5 cursor-pointer text-[11px]">
                {counts.attentionCount > 0 && <span className="text-[var(--sig-amber)]">승인 {counts.attentionCount}</span>}
                {counts.runningCount > 0 && <span>진행 {counts.runningCount}</span>}
              </button>}
            </div>
          </>
        )}
      </div>}

      {isRunsMode ? (
        <div className="flex-1 min-h-0 overflow-y-auto desk-sidebar-scroll px-2 py-1.5">
          <HierarchyTree
            ctx={ctx}
            hierarchy={hierarchy}
            leadOnly={leadOnly}
            autoExpandAttention={autoExpandAttention}
            activeTabId={activeTab?.id}
            query={filterQuery}
            openBoard={openBoard}
            onOpen={({ tab, summary, task }) => {
              if (tab) {
                ctx.workspace.focusTab(tab.groupId, tab.tabId);
                void ctx.commands.execute('pane-chat:sync-session', { sessionId: tab.state.sessionId });
                if (!task) {
                  void refreshSessions();
                  void ctx.services.get<OrchestratorActivityService>('orchestrator:activity')?.refresh();
                }
              } else if (!task && summary) openSession(summary);
              else openBoard();
            }}
          />
        </div>
      ) : view === 'recent' ? (
          <div className="flex-1 min-h-0 overflow-y-auto desk-sidebar-scroll px-2 py-1.5">
            {working.length > 0 && (
              <FeedSection label="진행 중" count={working.length} collapsed={workingCollapsed}
                onToggle={() => setWorkingCollapsed(value => !value)}>
                {working.map(entry => renderSessionRow(entry))}
              </FeedSection>
            )}
            {recent.length > 0 && (
              <FeedSection label="최근" count={recent.length} collapsed={recentCollapsed}
                onToggle={() => setRecentCollapsed(value => !value)}>
                {recent.map(entry => renderSessionRow(entry))}
              </FeedSection>
            )}
            {settled.length > 0 && (
              <FeedSection label="이전 대화" count={settled.length} collapsed={settledCollapsed}
                onToggle={() => setSettledCollapsed(value => !value)}>
                {settled.map(entry => renderSessionRow(entry))}
              </FeedSection>
            )}
            {!matches.size && (
              <div className="px-2 py-3 text-[12px] text-[var(--muted)]">
                {loadingSessions ? '불러오는 중…' : query || filterMode !== 'all' ? '일치하는 대화가 없습니다.' : '저장된 대화가 없습니다.'}
              </div>
            )}
          </div>
      ) : (
            <div className="flex-1 min-h-0 overflow-y-auto desk-sidebar-scroll px-2 py-2">
              {visibleGroups.length === 0 ? (
                <button
                  type="button"
                  onClick={() => openProjectModal({ mode: 'create' })}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-[12px] cursor-pointer transition-colors hover:bg-[var(--surface-active)]"
                  style={{ color: 'var(--muted)' }}
                >
                  <FolderPlus size={13} />
                  <span>{query || filterMode !== 'all' ? '일치하는 프로젝트 없음' : '새 프로젝트 만들기...'}</span>
                </button>
              ) : (
                <div className="space-y-1">
                  {visibleGroups.map((pg) => {
                    const attention = pg.items.some(item => item.status === 'attention');
                    const live = attention || pg.items.some(item => item.status === 'running');
                    const targetCwd = pg.resolvedCwd || pg.folders[0];
                    const extraDirs = pg.folders.length > 1 ? pg.folders.slice(1) : [];
                    const isCollapsed = Boolean(collapsedKeys[pg.key]) && !query;
                    const showAll = expandedKeys[pg.key] || !!query;
                    const shown = pg.items.filter((item, i) => showAll || i < 5 || item.tab || item.status === 'running' || item.status === 'attention');
                    const openNewChatInProject = (split?: SplitDir) => {
                      const paneChatCfg = usePluginConfigStore.getState().configsByPlugin[
                        BUILTIN_PLUGIN_IDS.PANE_CHAT
                      ] as { defaultCwd?: string } | undefined;
                      const env: { homeDir: string; scratchDir?: string } | undefined = window.deskKernel?.env;
                      const defaultFallbackCwd =
                        (typeof paneChatCfg?.defaultCwd === 'string' && paneChatCfg.defaultCwd.trim()) ||
                        env?.scratchDir ||
                        env?.homeDir ||
                        '/';
                      const effectiveCwd = targetCwd || defaultFallbackCwd;
                      const init: Record<string, unknown> = {
                        cwd: effectiveCwd,
                        inheritCwd: false,
                        ...(extraDirs.length > 0 ? { addDirs: extraDirs } : {}),
                        projectLabel: pg.label,
                      };
                      ctx.workspace.openTab('chat', init, split ? { split } : undefined);
                    };

                    return (
                      <div key={pg.key} className="space-y-0.5">
                        <div
                          onClick={() => {
                            if (pg.items.length > 0) {
                              toggleProjectCollapsed(pg.key);
                            } else {
                              openNewChatInProject();
                            }
                          }}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            ctx.ui.showContextMenu(e.clientX, e.clientY, [
                              {
                                type: 'item',
                                label: `${pg.label}에서 새 대화`,
                                icon: <MessageSquare size={13} />,
                                onSelect: () => openNewChatInProject(),
                              },
                              {
                                type: 'item',
                                label: '오른쪽 분할로 새 대화',
                                icon: <Columns2 size={13} />,
                                onSelect: () => openNewChatInProject('h'),
                              },
                              ...(targetCwd ? [{
                                type: 'item' as const, label: '프로젝트 보기', icon: <FolderTree size={13} />,
                                onSelect: () => ctx.workspace.openTab('launcher', { cwd: targetCwd }),
                              }] : []),
                              { type: 'separator' },
                              ...(pg.projectRecord
                                ? [
                                    {
                                      type: 'item' as const,
                                      label: '프로젝트 편집...',
                                      icon: <Pencil size={13} />,
                                      onSelect: () =>
                                        openProjectModal({
                                          mode: 'edit',
                                          project: pg.projectRecord,
                                        }),
                                    },
                                  ]
                                : targetCwd
                                  ? [
                                      {
                                        type: 'item' as const,
                                        label: '공용 프로젝트로 저장...',
                                        icon: <FolderPlus size={13} />,
                                        onSelect: () =>
                                          openProjectModal({
                                            mode: 'create',
                                            initialName: pg.label,
                                            initialFolders: [targetCwd],
                                            initialFolderMode: 'existing',
                                          }),
                                      },
                                    ]
                                  : []),
                              ...(targetCwd
                                ? [
                                    {
                                      type: 'item' as const,
                                      label: 'Finder에서 열기',
                                      icon: <FolderOpen size={13} />,
                                      onSelect: () =>
                                        void ctx.rpc.invoke(SIDEBAR_WORKSPACE_RPC.SHOW_IN_FOLDER, {
                                          targetPath: targetCwd,
                                        }),
                                    },
                                  ]
                                : []),
                              ...(pg.projectRecord
                                ? [
                                    { type: 'separator' as const },
                                    {
                                      type: 'item' as const,
                                      label: '프로젝트 삭제',
                                      icon: <Trash2 size={13} />,
                                      danger: true,
                                      onSelect: () =>
                                        void handleDeleteProject(pg.projectRecord!, pg.pinnedFolderPath),
                                    },
                                  ]
                                : pg.pinnedFolderPath
                                  ? [
                                      { type: 'separator' as const },
                                      {
                                        type: 'item' as const,
                                        label: '프로젝트 목록에서 제거',
                                        icon: <Trash2 size={13} />,
                                        danger: true,
                                        onSelect: () => void handleRemovePinnedFolder(pg.pinnedFolderPath!),
                                      },
                                    ]
                                  : []),
                            ]);
                          }}
                          className="group flex h-7 items-center gap-1.5 px-2 text-[12px] font-medium rounded-lg cursor-pointer transition-colors text-[var(--fg-soft)] hover:bg-[var(--surface-active)] hover:text-[var(--fg)]"
                        >
                          <button
                            type="button"
                            aria-expanded={pg.items.length > 0 ? !isCollapsed : undefined}
                            className="flex flex-1 items-center gap-2 min-w-0 text-left cursor-pointer"
                          >
                            <span className="flex w-4 justify-center shrink-0 text-[var(--muted)]">
                              <Folder size={14} className={pg.items.length ? 'group-hover:hidden group-focus-within:hidden' : ''} />
                              {pg.items.length > 0 && <span className="hidden group-hover:block group-focus-within:block">
                                {isCollapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                              </span>}
                            </span>
                            <span
                              className="truncate"
                              title={(
                                pg.folders.length > 1
                                  ? `${pg.label} (${pg.folders.length}개 폴더)\n${pg.folders.join('\n')}`
                                  : targetCwd || pg.label
                              ).normalize('NFC')}
                            >
                              {pg.label}
                            </span>
                            {pathHints[pg.key] && <span className="truncate text-[10px] font-normal text-[var(--muted)]">{pathHints[pg.key]}</span>}
                            {live && <span className="size-1.5 rounded-full shrink-0"
                              style={{ background: attention ? 'var(--sig-amber)' : 'var(--fg-soft)' }} />}
                          </button>

                          <div className="flex items-center gap-0.5 shrink-0">
                            {targetCwd && <button type="button" title="프로젝트 보기" aria-label={pg.label + ' 프로젝트 보기'}
                              className="invisible group-hover:visible group-focus-within:visible grid place-items-center w-5 h-5 rounded hover:bg-[var(--card)] cursor-pointer text-[var(--muted)]"
                              onClick={e => { e.stopPropagation(); ctx.workspace.openTab('launcher', { cwd: targetCwd }); }}>
                              <FolderTree size={13} />
                            </button>}
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                openNewChatInProject();
                              }}
                              className="grid place-items-center w-5 h-5 rounded hover:bg-[var(--card)] cursor-pointer"
                              style={{ color: 'var(--muted)' }}
                              title={`${pg.label}에서 새 대화`}
                              aria-label={`${pg.label}에서 새 대화`}
                            >
                              <Plus size={13} />
                            </button>
                          </div>
                        </div>
                        {!isCollapsed && pg.items.length > 0 && (
                          <div className="ml-3 pl-2 border-l space-y-0.5" style={{ borderColor: 'var(--border)' }}>
                            {shown.map(item => renderSessionRow(item))}
                            {!query && (shown.length < pg.items.length || showAll) && <button type="button"
                              className="text-[11px] text-[var(--muted)] px-2 py-1 hover:text-[var(--fg)] cursor-pointer"
                              onClick={() => setExpandedKeys(prev => ({ ...prev, [pg.key]: !showAll }))}>
                              {showAll ? '접기' : '대화 ' + (pg.items.length - shown.length) + '개 더 보기'}
                            </button>}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
      )}
    </div>
  );
};

function FeedSection({ label, count, collapsed, onToggle, children }: React.PropsWithChildren<{
  label: string;
  count: number;
  collapsed: boolean;
  onToggle: () => void;
}>) {
  return (
    <section>
      <button type="button" aria-expanded={!collapsed} onClick={onToggle}
        className="flex w-full h-7 items-center gap-1 px-1.5 cursor-pointer text-[11.5px] font-medium text-[var(--fg-soft)] hover:text-[var(--fg)]">
        {collapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
        {label} <span className="tabular-nums text-[var(--muted)] font-normal">{count}</span>
      </button>
      {!collapsed && children}
    </section>
  );
}

function StatusIcon({ status }: { status: keyof typeof statusColors }) {
  if (status === 'running') return <DashedSpinnerIcon size={12} />;
  if (status === 'attention' || status === 'failed') return <ShieldAlertIcon size={12} />;
  if (status === 'completed' || status === 'done') return <CheckCircleIcon size={12} />;
  return null;
}

const EMPTY_CHAT: Readonly<Record<string, ChatActivityEntry>> = {};

interface ActivityService<T> {
  getSnapshot(): T;
  subscribe(listener: () => void): () => void;
}

function useActivity<T>(
  services: SidebarWorkspaceViewProps['ctx']['services'],
  token: string,
  fallback: T,
) {
  const subscribe = useCallback((notify: () => void) =>
    services.whenAvailable<ActivityService<T>>(token, service => {
      const unsubscribe = service.subscribe(notify);
      notify();
      return () => {
        unsubscribe();
        notify();
      };
    }), [services, token]);
  return React.useSyncExternalStore(subscribe, () =>
    services.get<ActivityService<T>>(token)?.getSnapshot() ?? fallback
  );
}

const roleLabels = {
  planner: '기획', coder: '워커', reviewer: '검수', researcher: '탐색', fast: '고속', general: '워커',
};
const TREE_SLOT_ROLES: readonly { readonly role: OrchestratorRole; readonly label: string }[] = [
  { role: 'coder', label: '워커' },
  { role: 'reviewer', label: '검수' },
  { role: 'planner', label: '기획' },
  { role: 'researcher', label: '탐색' },
];
const statusLabels = {
  attention: '승인 필요', failed: '실패', running: '실행 중', queued: '대기',
  done: '완료', completed: '완료', cancelled: '취소', idle: '유휴',
};
const statusColors = {
  attention: 'var(--sig-amber)', failed: 'var(--sig-red)', running: 'var(--fg-soft)',
  queued: 'var(--muted)', done: 'var(--sig-green)', completed: 'var(--sig-green)', cancelled: 'var(--muted)', idle: 'var(--muted)',
};

function nodeProgress(node: HierarchyNode, now: number) {
  if (node.ownStatus === 'attention') return statusLabels.attention;
  if (node.attentionCount) return '막힘 ' + node.attentionCount;
  if (node.ownStatus === 'failed') return statusLabels.failed;
  if (node.failedCount) return '실패 ' + node.failedCount;
  if (node.totalTasks) return node.doneCount + '/' + node.totalTasks;
  if (node.task && node.status === 'running') {
    const seconds = Math.max(0, Math.floor((now - (node.task.startedAtMs ?? node.task.createdAtMs)) / 1000));
    return seconds < 60 ? seconds + '초' : Math.floor(seconds / 60) + '분';
  }
  return statusLabels[node.status];
}

interface HierarchyTreeProps {
  ctx: DeskClientContext<SidebarWorkspaceConfig>;
  hierarchy: ReturnType<typeof buildOrchestrationHierarchy>;
  leadOnly: boolean;
  autoExpandAttention: boolean;
  activeTabId?: string;
  query: string;
  openBoard: () => void;
  onOpen: (node: HierarchyNode) => void;
}

function HierarchyTree({
  ctx, hierarchy, leadOnly, autoExpandAttention, activeTabId, query, openBoard, onOpen,
}: HierarchyTreeProps) {
  const orchCfg = usePluginConfigStore((s) => s.configsByPlugin['agent-orchestrator'] || {});
  const agyDefaultProfile = usePluginConfigStore(
    (s) => s.configsByPlugin['agent-agy']?.defaultAgentProfile
  );
  const globalMode = normalizeOrchMode(orchCfg.orchestrationMode, 'efficiency');
  const defaultProfileId =
    typeof agyDefaultProfile === 'string' && agyDefaultProfile ? agyDefaultProfile : 'default';

  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [previewsByMode, setPreviewsByMode] = useState<
    Partial<Record<'efficiency' | 'performance', Partial<Record<OrchestratorRole, RouteResolutionDecision>>>>
  >({});
  const [now, setNow] = useState(Date.now);
  const ticking = !leadOnly && hierarchy.counts.runningCount > 0;

  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticking]);

  const roleConfigSignature = [
    orchCfg.plannerAdapter,
    orchCfg.coderAdapter,
    orchCfg.reviewerAdapter,
    orchCfg.researcherAdapter,
    orchCfg.fastAdapter,
    orchCfg.quotaAutoOptimize,
    orchCfg.usageReservePolicy,
    orchCfg.recipePreset,
    globalMode,
  ].join('|');

  useEffect(() => {
    let live = true;
    const modesToFetch = ['efficiency', 'performance'] as const;
    void Promise.all(
      modesToFetch.map(async (m) => {
        const entries = await Promise.allSettled(
          TREE_SLOT_ROLES.map(async ({ role }) => {
            const dec = await ctx.rpc.invoke<RouteResolutionDecision>(
              ORCHESTRATOR_RPC.ROUTING_PREVIEW,
              { role, orchestrationMode: m }
            );
            return [role, dec] as const;
          })
        );
        const map: Partial<Record<OrchestratorRole, RouteResolutionDecision>> = {};
        for (const r of entries) {
          if (r.status === 'fulfilled' && r.value[1]) {
            map[r.value[0]] = r.value[1];
          }
        }
        return [m, map] as const;
      })
    )
      .then((results) => {
        if (!live) return;
        const next: Partial<
          Record<'efficiency' | 'performance', Partial<Record<OrchestratorRole, RouteResolutionDecision>>>
        > = {};
        for (const [m, map] of results) next[m] = map;
        setPreviewsByMode(next);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [ctx.rpc, roleConfigSignature]);

  const search = query.trim().normalize('NFC').toLowerCase();

  function resolveLeadMeta(node: HierarchyNode): {
    isLead: boolean;
    isPi: boolean;
    isCoordinator: boolean;
    mode: OrchestrationMode;
  } {
    const isLead = !node.task;
    const st = (node.tab?.state || {}) as {
      adapterId?: string;
      agentProfile?: string;
      orchestrationMode?: OrchestrationMode;
    };
    const adapterId =
      node.task?.adapterId || st.adapterId || node.summary?.adapterId || BUILTIN_PLUGIN_IDS.AGENT_AGY;
    const isPi = adapterId === 'agent-pi';
    const effectiveProfile =
      adapterId === 'agent-agy' ? st.agentProfile || defaultProfileId : 'default';
    const isCoordinator =
      isLead && adapterId === 'agent-agy' && effectiveProfile.toLowerCase() === 'coordinator';
    const baseMode = isPi ? 'solo' : normalizeOrchMode(st.orchestrationMode, globalMode);
    const mode: OrchestrationMode = isCoordinator ? 'efficiency' : baseMode;
    return { isLead, isPi, isCoordinator, mode };
  }

  function renderNode(node: HierarchyNode): React.ReactElement | null {
    const { task, status, key, title, attentionCount } = node;
    const { isLead, isPi, isCoordinator, mode } = resolveLeadMeta(node);
    const showRoutedSlots = isLead && !isPi && mode !== 'solo' && orchCfg.enabled !== false;
    const showSoloLeafNote = isLead && !showRoutedSlots && node.children.length === 0;
    const hasExpandable = node.children.length > 0 || showRoutedSlots || showSoloLeafNote;

    const explicitExpanded = expanded[key];
    const defaultOpen = showRoutedSlots || (autoExpandAttention && attentionCount > 0);
    const isOpen = leadOnly
      ? false
      : search
        ? true
        : explicitExpanded !== undefined
          ? explicitExpanded
          : shouldExpandHierarchyNode({
              leadOnly,
              autoExpandAttention,
              attentionCount,
              manuallyExpanded: defaultOpen,
            });

    const liveChildren =
      node.children.length > 0 && isOpen ? node.children.map(renderNode).filter(Boolean) : [];
    const activeWorkerRoles = new Set<string>(
      node.children
        .filter(
          (c) =>
            c.ownStatus === 'running' ||
            c.ownStatus === 'attention' ||
            c.ownStatus === 'queued'
        )
        .map((c) => c.task?.role)
        .filter((r): r is OrchestratorRole => Boolean(r))
    );

    const routedSlotNodes =
      showRoutedSlots && isOpen && !search
        ? TREE_SLOT_ROLES.filter(({ role }) => !activeWorkerRoles.has(role)).map(({ role, label }) => {
            const dec = previewsByMode[mode as 'efficiency' | 'performance']?.[role];
            const slotAdapter =
              dec?.selected?.adapterId ||
              (role === 'coder'
                ? 'agent-codex'
                : role === 'reviewer' || role === 'planner' || role === 'researcher'
                  ? 'agent-claude'
                  : 'agent-agy');
            const modelText = dec?.selected?.model ? shortModelLabel(dec.selected.model) : '';
            const slotProvider = getProviderBrandMeta(slotAdapter);
            return (
              <div key={`${key}:slot:${role}`} className="desk-orch-node">
                <button
                  type="button"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={openBoard}
                  title={`${label} 슬롯 · ${slotProvider.label}${modelText ? ' ' + modelText : ''} (클릭해 협업 보드 열기)`}
                  className="flex h-7 w-full items-center gap-1.5 rounded-md pl-2 pr-2 text-left text-[11.5px] cursor-pointer text-[var(--muted)] hover:bg-[var(--surface-active)] hover:text-[var(--fg-soft)] transition-colors outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/40"
                >
                  <ProviderIcon
                    adapterId={slotAdapter}
                    size={12}
                    tone="mono"
                    className="text-[var(--muted)] opacity-65"
                  />
                  <span className="font-medium shrink-0 text-[var(--fg-soft)]">{label}</span>
                  <span className="truncate flex-1 text-[10.5px] opacity-85">
                    {modelText || slotProvider.label}
                  </span>
                  <span className="shrink-0 text-[10px] opacity-75">대기</span>
                </button>
              </div>
            );
          })
        : [];

    const soloNoteNode =
      showSoloLeafNote && isOpen && !search ? (
        <div key={`${key}:solo`} className="desk-orch-node">
          <div className="flex h-6 items-center gap-1.5 pl-2 pr-2 text-[10.5px] text-[var(--muted)] opacity-80">
            <span>{isPi ? '독립 세션 · 오케 미연결' : '단독 실행 · 위임 끔'}</span>
          </div>
        </div>
      ) : null;

    const allChildren = [
      ...liveChildren,
      ...routedSlotNodes,
      ...(soloNoteNode ? [soloNoteNode] : []),
    ];

    if (search && !liveChildren.length && !title.normalize('NFC').toLowerCase().includes(search)) {
      return null;
    }

    const locked = !!search || (autoExpandAttention && attentionCount > 0);
    const selected = !!node.tab && node.tab.tabId === activeTabId;
    const nodeAdapterId =
      task?.adapterId || node.tab?.state?.adapterId || node.summary?.adapterId || BUILTIN_PLUGIN_IDS.AGENT_AGY;
    const provider = getProviderBrandMeta(nodeAdapterId);
    const role = !task
      ? isCoordinator
        ? '코디'
        : showRoutedSlots
          ? '오케'
          : '리드'
      : node.children.length > 0
        ? '오케'
        : roleLabels[task.role];

    return (
      <div key={key} className="desk-orch-node">
        <div className={`${conversationRow(selected)} pr-2.5`}>
          {hasExpandable && !leadOnly ? (
            <button
              type="button"
              aria-expanded={isOpen}
              aria-label={title + (isOpen ? ' 접기' : ' 펼치기')}
              disabled={locked}
              title={locked ? '검색 또는 막힘 자동펼침 적용 중' : undefined}
              onMouseDown={(e) => e.preventDefault()}
              className="grid h-6 w-5 shrink-0 place-items-center cursor-pointer disabled:cursor-default outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/40 rounded"
              onClick={() => setExpanded((prev) => ({ ...prev, [key]: !isOpen }))}
            >
              {isOpen ? <ChevronDown size={11.5} /> : <ChevronRight size={11.5} />}
            </button>
          ) : (
            <span className="w-2 shrink-0" />
          )}
          <button
            type="button"
            aria-current={selected || undefined}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onOpen(node)}
            title={title + ' · ' + statusLabels[status] + (task ? ' · ' + provider.label : '')}
            className="flex h-full min-w-0 flex-1 items-center gap-2.5 text-left cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/40 rounded"
          >
            <ProviderIcon
              adapterId={nodeAdapterId}
              size={13.5}
              tone="mono"
              className="text-[var(--fg-soft)] opacity-80"
              title={provider.label}
            />
            <span
              className="rounded text-[10px] px-1 py-px shrink-0 font-medium"
              style={
                role === '코디'
                  ? {
                      background: 'color-mix(in srgb, var(--accent) 14%, var(--surface))',
                      color: 'var(--accent)',
                    }
                  : role === '오케'
                    ? { background: 'var(--surface-active)', color: 'var(--fg-soft)' }
                    : { background: 'var(--surface-active)', color: 'var(--muted)' }
              }
            >
              {role}
            </span>
            <span className="truncate flex-1">
              {title}
            </span>
            <span
              className="flex items-center gap-1 tabular-nums shrink-0 text-[10.5px]"
              style={{ color: statusColors[status] }}
            >
              <StatusIcon status={status} />
              {nodeProgress(node, now)}
            </span>
          </button>
        </div>
        {allChildren.length > 0 && <div className="desk-orch-branch">{allChildren}</div>}
      </div>
    );
  }

  const leads = hierarchy.leads.map(renderNode).filter(Boolean);
  const orphans = leadOnly ? [] : hierarchy.orphans.map(renderNode).filter(Boolean);
  return (
    <div className="pt-1 text-[12px] text-[var(--muted)]">
      {leads}
      {orphans.length > 0 && (
        <>
          <div className="px-2 pt-2 pb-1 text-[11px] font-semibold">미연결 작업</div>
          {orphans}
        </>
      )}
      {!leads.length && !orphans.length && (
        <div className="px-2 py-3 text-[11.5px] leading-relaxed">
          {search ? '일치하는 대화나 작업이 없습니다.' : '열린 대화가 없습니다.'}
          {!search && (
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={openBoard}
              className="mt-2 flex items-center gap-1.5 cursor-pointer text-[var(--fg-soft)] hover:underline"
            >
              <SwarmIcon size={13} />멀티모델 협업 열기
            </button>
          )}
        </div>
      )}
    </div>
  );
}
