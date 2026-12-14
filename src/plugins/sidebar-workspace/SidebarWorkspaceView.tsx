import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getProviderBrandMeta, ProviderIcon } from '../../components/ProviderIcon';
import {
  AtSign,
  ChevronDown,
  ChevronRight,
  Columns2,
  Copy,
  FolderOpen,
  FolderPlus,
  MessageSquare,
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
import type { AgentEvent, SessionSummary } from '../../shared/types';
import { fmtAgo } from '../../utils/formatKo';
import { AGY_BUS } from '../agent-agy/types';
import type { ChatTabState } from '../pane-chat/chatStore';
import { SIDEBAR_CONVERSATION_MIME, type MentionedConversation } from '../pane-chat/composerMentions';
import type { OrchestratorActivityService } from '../agent-orchestrator/client';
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
  BranchGlyphIcon, CheckCircleIcon, ComposeIcon, DashedSpinnerIcon, FilterLinesIcon,
  ShieldAlertIcon, SwarmIcon, WorkspaceGlyph, WorkspacePlusIcon, resolveWorkspaceIconColor,
} from './SidebarIcons';
import {
  computeWorkspacePathHints, partitionFlatSessions, resolveSessionFeedStatus,
  type SessionFilterMode,
} from './sidebarModel';

const iconButton = 'grid place-items-center size-[22px] shrink-0 rounded cursor-pointer hover:bg-[var(--surface-active)] hover:text-[var(--fg)] aria-expanded:bg-[var(--surface-active)]';
const filterLabels = { all: '전체', active: '활성', done: '완료' };
const filterCycle = { all: 'active', active: 'done', done: 'all' } as const;

function normalizePathKey(p: string): string {
  const cleaned = p.trim().replace(/[\\/]+$/, '').normalize('NFC');
  return cleaned.toLowerCase();
}

function folderBasename(dir: string): string {
  const cleaned = dir.trim().replace(/[\\/]+$/, '');
  return (cleaned.split(/[\\/]/).filter(Boolean).pop() || cleaned).normalize('NFC');
}

interface MergedProjectGroup {
  key: string;
  label: string;
  projectRecord?: WorkspaceProjectRecord;
  pinnedFolderPath?: string;
  folders: string[];
  resolvedCwd?: string;
  items: SessionSummary[];
}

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

  const [recentSessions, setRecentSessions] = useState<SessionSummary[]>([]);
  const orchestration = cfg.viewMode === 'orchestration';
  const leadOnly = cfg.leadOnly ?? false;
  const autoExpandAttention = cfg.autoExpandAttention ?? true;
  const snapshot = useActivity<ReturnType<OrchestratorActivityService['getSnapshot']>>(
    ctx.services, 'orchestrator:activity', null
  );
  const chat = useActivity(ctx.services, 'chat:activity', EMPTY_CHAT);
  const { hierarchy, activities } = useMemo(() => {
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
      recentSessions, tabs, snapshot?.tasks ?? [], chat, snapshot?.enabled ? snapshot.mode : undefined
    );
    return { hierarchy, activities };
  }, [groups, recentSessions, snapshot, chat]);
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
  const compact = cfg.sidebarDensity === 'compact';
  const [filterMode, setFilterMode] = useState<SessionFilterMode>('all');
  const [workingCollapsed, setWorkingCollapsed] = useState(false);
  const [settledCollapsed, setSettledCollapsed] = useState(true);
  const [filterQuery, setFilterQuery] = useState('');
  const [collapsedKeys, setCollapsedKeys] = useState<Record<string, boolean>>({});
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

  const refreshReqIdRef = useRef(0);
  const refreshSessions = useCallback(async () => {
    const requestId = ++refreshReqIdRef.current;
    setLoadingSessions(true);
    try {
      const descriptors = ctx.services
        .getAll<ClientAgentAdapterDescriptor>('agent-adapter')
        .map((e) => e.impl)
        .filter((d): d is ClientAgentAdapterDescriptor => Boolean(d && d.id && d.capabilities?.sessionHistory));

      const adapterIds =
        descriptors.length > 0 ? descriptors.map((d) => d.id) : [BUILTIN_PLUGIN_IDS.AGENT_AGY];

      const perAdapterLimit = Math.max(12, Math.ceil(sessionLimit / Math.max(1, adapterIds.length)) + 8);
      const settled = await Promise.allSettled(
        adapterIds.map(async (adapterId) => {
          const list = await ctx.rpc.invoke<SessionSummary[]>(agentRpc(adapterId, 'sessions.list'), {
            limit: perAdapterLimit,
          });
          if (!Array.isArray(list)) return [];
          return list.map((s) => ({ ...s, adapterId: s.adapterId || adapterId }));
        })
      );

      const seen = new Set<string>();
      const merged: SessionSummary[] = [];
      for (const r of settled) {
        if (r.status !== 'fulfilled') continue;
        for (const item of r.value) {
          const key = `${item.adapterId || BUILTIN_PLUGIN_IDS.AGENT_AGY}:${item.conversationId}`;
          if (seen.has(key)) continue;
          seen.add(key);
          merged.push(item);
        }
      }
      merged.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      if (requestId === refreshReqIdRef.current) setRecentSessions(merged.slice(0, sessionLimit));
    } catch {
      // keep UI intact if adapters are temporarily unavailable
    } finally {
      if (requestId === refreshReqIdRef.current) setLoadingSessions(false);
    }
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
    void refreshAll();
    const unsubProjects = ctx.bus.subscribe<WorkspaceProjectRecord[]>(
      SIDEBAR_WORKSPACE_BUS.PROJECTS_UPDATED,
      (env) => {
        if (Array.isArray(env.payload)) {
          setSharedProjects(env.payload);
        } else {
          void refreshProjects();
        }
        void refreshSessions();
      }
    );
    let doneTimer: number | undefined;
    const onDone = ({ payload }: { payload: AgentEvent }) => {
      if (payload?.type !== 'done') return;
      window.clearTimeout(doneTimer);
      doneTimer = window.setTimeout(() => void refreshSessions(), 150);
    };
    const unsubAgent = ctx.bus.subscribe<AgentEvent>(AGENT_BUS.EVENT, onDone);
    const unsubAgy = ctx.bus.subscribe<AgentEvent>(AGY_BUS.EVENT, onDone);
    const unsubServices = ctx.services.whenAvailable<ClientAgentAdapterDescriptor>(
      'agent-adapter',
      () => {
        void refreshSessions();
        return () => {
          void refreshSessions();
        };
      }
    );
    return () => {
      void unsubProjects();
      void unsubAgent();
      void unsubAgy();
      unsubServices();
      window.clearTimeout(doneTimer);
      refreshReqIdRef.current++;
    };
  }, [ctx.bus, ctx.services, refreshAll, refreshProjects, refreshSessions]);

  useEffect(() => {
    if (!projectMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (
        projectMenuWrapRef.current &&
        !projectMenuWrapRef.current.contains(e.target as Node)
      ) {
        setProjectMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setProjectMenuOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [projectMenuOpen]);

  const focusedGroup = groups[focusedGroupId];
  const activeTab = focusedGroup?.tabs.find((t) => t.id === focusedGroup.activeTabId);
  const activeChatState = activeTab?.paneType === 'chat' ? (activeTab.state as ChatTabState) : null;
  const activeConvId = activeChatState?.externalSessionId ?? activeChatState?.agyConversationId ?? null;

  const { projectGroups, standaloneSessions, pathHints } = useMemo(() => {
    const byKey = new Map<string, MergedProjectGroup>();
    const byProjectId = new Map<string, MergedProjectGroup>();
    const byFolderKey = new Map<string, MergedProjectGroup>();
    const byLabelKey = new Map<string, MergedProjectGroup>();
    const standalone: SessionSummary[] = [];

    const registerEntry = (entry: MergedProjectGroup) => {
      byKey.set(entry.key, entry);
      if (entry.projectRecord?.id) {
        byProjectId.set(entry.projectRecord.id, entry);
      }
      for (const f of entry.folders) {
        const fKey = normalizePathKey(f);
        if (fKey && !byFolderKey.has(fKey)) {
          byFolderKey.set(fKey, entry);
        }
      }
      const lKey = entry.label.normalize('NFC').toLowerCase();
      if (lKey && !byLabelKey.has(lKey)) {
        byLabelKey.set(lKey, entry);
      }
    };

    // 1) Shared Antigravity projects (~/.gemini/config/projects/*.json)
    for (const proj of sharedProjects) {
      const label = proj.name.normalize('NFC');
      const folders = Array.isArray(proj.folders) ? proj.folders : [];
      registerEntry({
        key: `proj:${proj.id}`,
        label,
        projectRecord: proj,
        folders,
        resolvedCwd: folders[0],
        items: [],
      });
    }

    // 2) Legacy pinned projectFolders from plugin config (deduplicated against shared projects)
    for (const dir of projectFolders) {
      const fKey = normalizePathKey(dir);
      const existingByPath = byFolderKey.get(fKey);
      if (existingByPath) {
        if (!existingByPath.pinnedFolderPath) existingByPath.pinnedFolderPath = dir;
        continue;
      }
      const label = folderBasename(dir);
      registerEntry({
        key: `pin:${fKey || label}`,
        label,
        pinnedFolderPath: dir,
        folders: [dir],
        resolvedCwd: dir,
        items: [],
      });
    }

    // 3) Attach recent sessions to matching projects (ID -> folder path -> label)
    for (const s of recentSessions) {
      const inferredCwd =
        (s.cwd && s.cwd.startsWith('/') ? s.cwd : undefined) ||
        (s.projectId && s.projectId.startsWith('/') ? s.projectId : undefined);
      const projectLabel = s.projectLabel ? s.projectLabel.normalize('NFC') : '';

      let target: MergedProjectGroup | undefined;
      if (s.projectId && byProjectId.has(s.projectId)) {
        target = byProjectId.get(s.projectId);
      }
      if (!target && inferredCwd) {
        target = byFolderKey.get(normalizePathKey(inferredCwd));
      }
      if (!target && projectLabel) {
        const named = byLabelKey.get(projectLabel.toLowerCase());
        if (!inferredCwd || !named?.resolvedCwd || s.projectId === 'default-cli-project') target = named;
      }
      if (target) {
        if (!target.resolvedCwd && inferredCwd) {
          target.resolvedCwd = inferredCwd;
        }
        target.items.push(s);
      } else if (projectLabel) {
        const isDefaultCliProject = s.projectId === 'default-cli-project';
        const entry: MergedProjectGroup = {
          key: `label:${projectLabel.toLowerCase()}:${normalizePathKey(inferredCwd || '')}`,
          label: projectLabel,
          folders: !isDefaultCliProject && inferredCwd ? [inferredCwd] : [],
          resolvedCwd: inferredCwd,
          items: [s],
        };
        registerEntry(entry);
      } else {
        standalone.push(s);
      }
    }

    const projectGroups = Array.from(byKey.values());
    const pathHints = computeWorkspacePathHints(projectGroups, window.deskKernel?.env.homeDir);
    return { projectGroups, standaloneSessions: standalone, pathHints };
  }, [recentSessions, sharedProjects, projectFolders]);

  const toEntry = (sess: SessionSummary, group?: MergedProjectGroup) => {
    const key = conversationKey(sess.adapterId, sess.conversationId);
    const hierarchyNode = hierarchy.byConversation.get(key);
    return {
      ...sess, sess,
      workspaceLabel: group?.label || (sess.cwd ? folderBasename(sess.cwd) : '독립 세션'),
      workspacePath: group?.resolvedCwd || sess.cwd,
      pathHint: group && pathHints[group.key],
      workers: hierarchyNode?.totalTasks,
      status: resolveSessionFeedStatus({ activity: activities.get(key), hierarchyNode }),
    };
  };
  const workspaces = projectGroups.map(group => ({
    ...group, items: group.items.map(sess => toEntry(sess, group)),
  }));
  const entries = workspaces.flatMap(group => group.items).concat(standaloneSessions.map(sess => toEntry(sess)));
  const { working, recent, settled } = partitionFlatSessions(entries, {
    filterMode, query: filterQuery, nowMs: Date.now(),
  });
  const query = filterQuery.trim().normalize('NFC').toLowerCase();
  const matches = new Set([...working, ...recent, ...settled]);
  const visibleGroups = query ? workspaces.flatMap(group => {
    if ([group.label, pathHints[group.key], ...group.folders].some(value =>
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
    void ctx.commands.execute('pane-chat:open-session', { summary, split });
  };

  const renderSessionRow = (entry: ReturnType<typeof toEntry>, nested = false) => {
    const { sess, status, workspaceLabel, workspacePath, pathHint, workers } = entry;
    const sessAdapter = sess.adapterId || BUILTIN_PLUGIN_IDS.AGENT_AGY;
    const activeAdapter = activeChatState?.adapterId || BUILTIN_PLUGIN_IDS.AGENT_AGY;
    const isSelected = activeConvId === sess.conversationId && activeAdapter === sessAdapter;
    const badge = getProviderBrandMeta(sessAdapter);
    const provider = <ProviderIcon adapterId={sessAdapter} size={nested ? 13 : 13.5} tone="brand" title={badge.label} />;
    const hint = workers ? '워커 ' + workers : sess.model || (sess.cwd && folderBasename(sess.cwd));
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
        draggable
        onDragStart={(e) => {
          e.dataTransfer.effectAllowed = 'copy';
          e.dataTransfer.setData(SIDEBAR_CONVERSATION_MIME, JSON.stringify(mentionPayload));
          e.dataTransfer.setData('text/plain', `@[대화: ${sess.title}](conversation://${sess.conversationId})`);
        }}
        onClick={() => openSession(sess, false)}
        onContextMenu={(e) => {
          e.preventDefault();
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
        className={`group relative flex items-center gap-1 rounded-md px-2 cursor-pointer text-[var(--fg-soft)] hover:bg-[var(--surface-active)] ${nested ? 'h-6' : compact ? 'py-1' : 'py-1.5'}`}
        style={isSelected ? {
          background: 'var(--sidebar-row-active, var(--surface-active))',
          boxShadow: 'var(--sidebar-row-active-shadow, none)',
          color: 'var(--fg)',
          fontWeight: 500,
        } : undefined}
        title={`[${badge.label}] ${sess.title} · 채팅 입력창으로 드래그해 멘션`}
      >
        <button type="button" aria-current={isSelected || undefined}
          className="min-w-0 flex-1 text-left cursor-pointer">
          {nested ? (
            <span className="flex items-center gap-1.5 text-[11.5px]">
              {provider}
              <span className="truncate">{sess.title}</span>
              <span className="ml-auto shrink-0 group-hover:invisible group-focus-within:invisible" style={{ color: statusColors[status] }}>
                <StatusIcon status={status} />
              </span>
            </span>
          ) : (
            <>
              <span className="flex items-center gap-1 h-4 text-[10.5px] text-[var(--muted)]">
                <WorkspaceGlyph name={workspaceLabel} path={workspacePath} size={13} className="shrink-0" />
                <span className="truncate">{workspaceLabel}</span>
                {pathHint && <span className="truncate opacity-75">{pathHint}</span>}
                <span className="ml-auto flex items-center gap-1 shrink-0 tabular-nums group-hover:invisible group-focus-within:invisible"
                  style={{ color: statusColors[status] }}>
                  <StatusIcon status={status} />
                  {status === 'idle' ? fmtAgo(sess.updatedAt) : status === 'attention' ? '승인' : statusLabels[status]}
                </span>
              </span>
              <span className={`flex items-center gap-1 text-[var(--fg)] ${compact ? 'text-[12px]' : 'text-[12.5px]'} ${isSelected ? 'font-medium' : ''}`}>
                <span className="truncate flex-1">{sess.title}</span>
                {compact && !!workers && <span className="text-[10px] text-[var(--muted)]">{hint}</span>}
                {compact && provider}
              </span>
              {!compact && (
                <span className="flex items-center justify-between gap-2 text-[10.5px] text-[var(--muted)]">
                  <span className="truncate">{hint}</span>
                  {provider}
                </span>
              )}
            </>
          )}
        </button>
        <button type="button" title="옆 창으로 분할 열기"
          className={`${iconButton} absolute right-1 top-0.5 invisible group-hover:visible group-focus-within:visible`}
          onClick={event => {
            event.stopPropagation();
            openSession(sess, 'h');
          }}>
          <Columns2 size={12.5} />
        </button>
      </div>
    );
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
      <div className="shrink-0 px-2.5 pt-0.5 pb-2 border-b border-[var(--border)] relative z-10">
        <div className="flex items-center gap-1 text-[var(--fg-soft)]">
          <div className="flex flex-1 min-w-0 h-7 items-center gap-1.5 px-2 rounded-md border border-[var(--border)] focus-within:border-[var(--border-strong)] text-[var(--muted)]">
            <Search size={12.5} className="shrink-0" />
            <input ref={filterInputRef} value={filterQuery} placeholder="Search" aria-label="프로젝트·대화 검색"
              className="min-w-0 flex-1 bg-transparent outline-none text-[12px] text-[var(--fg)]"
              onChange={event => setFilterQuery(event.target.value)}
              onKeyDown={event => {
                if (event.key === 'Escape') {
                  event.stopPropagation();
                  setFilterQuery('');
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
          {!orchestration && (
            <button type="button" className={`${iconButton} relative`}
              title={`세션 필터: ${filterLabels[filterMode]} → ${filterLabels[filterCycle[filterMode]]}`}
              onClick={() => setFilterMode(filterCycle[filterMode])}>
              <FilterLinesIcon size={15} />
              {filterMode !== 'all' && <span className="absolute -bottom-1 text-[8px] leading-none">{filterLabels[filterMode]}</span>}
            </button>
          )}
          <div ref={projectMenuWrapRef} className="relative">
            <button
              type="button"
              onClick={() => setProjectMenuOpen((v) => !v)}
              aria-expanded={projectMenuOpen}
              className={iconButton}
              title="새 프로젝트 (⌘⇧N)"
              aria-label="새 프로젝트"
            >
              <WorkspacePlusIcon size={15} />
            </button>

            {projectMenuOpen && (
              <div
                className="absolute right-0 top-full mt-1 z-[110] min-w-[184px] max-h-[60vh] overflow-y-auto rounded-xl border p-1 text-[12.5px] select-none"
                style={{
                  background: 'var(--card)',
                  borderColor: 'var(--border-strong)',
                  boxShadow: 'var(--shadow-popover)',
                  color: 'var(--fg)',
                }}
              >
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
              </div>
            )}
          </div>
          <button type="button" className={iconButton} title="새 대화 (⌘N)" onClick={() => ctx.workspace.openTab('chat')}>
            <ComposeIcon size={15} />
          </button>
        </div>
        <div className="mt-2 flex rounded-lg bg-[var(--surface-active)] p-0.5 text-[12px]">
          {(['projects', 'orchestration'] as const).map(viewMode => (
            <button
              key={viewMode}
              type="button"
              aria-pressed={(cfg.viewMode ?? 'projects') === viewMode}
              onClick={() => void ctx.config.set({ viewMode })}
              className="flex flex-1 items-center justify-center gap-1 h-7 rounded-md cursor-pointer text-[var(--muted)] hover:text-[var(--fg)] aria-pressed:bg-[var(--card)] aria-pressed:text-[var(--fg)] aria-pressed:shadow-sm"
            >
              {viewMode === 'projects' ? '세션' : (
                <>
                  <BranchGlyphIcon size={12.5} style={{ color: orchestration ? 'var(--accent)' : undefined }} /> 오케 계층
                  {counts.runningCount > 0 && <span className="text-[10px] text-[var(--accent)]" title="실행 중">∙ {counts.runningCount}</span>}
                  {counts.attentionCount > 0 && <span className="desk-orch-chip text-[var(--sig-amber)]" title="승인 필요">{counts.attentionCount}</span>}
                  {counts.failedCount > 0 && <span className="desk-orch-chip text-[var(--sig-red)]" title="실패">{counts.failedCount}</span>}
                </>
              )}
            </button>
          ))}
        </div>
        {orchestration && (
          <div className="mt-1.5 flex items-center gap-1 text-[11px] text-[var(--muted)]">
            <button type="button" aria-pressed={leadOnly} className="rounded px-1.5 py-1 cursor-pointer hover:bg-[var(--surface-active)] aria-pressed:bg-[var(--surface-active)] aria-pressed:text-[var(--fg)]"
              onClick={() => void ctx.config.set({ leadOnly: !leadOnly })}>리드만</button>
            <button type="button" aria-pressed={autoExpandAttention} className="rounded px-1.5 py-1 cursor-pointer hover:bg-[var(--surface-active)] aria-pressed:bg-[var(--surface-active)] aria-pressed:text-[var(--fg)]"
              onClick={() => void ctx.config.set({ autoExpandAttention: !autoExpandAttention })}>막힘 자동펼침</button>
            <button type="button" onClick={openBoard} title="오케 보드 열기 (⌘⇧O)" aria-label="오케 보드 열기"
              className="ml-auto rounded-md p-1.5 cursor-pointer hover:bg-[var(--surface-active)] hover:text-[var(--fg)]">
              <SwarmIcon size={14} style={{ color: '#8b5cf6' }} />
            </button>
          </div>
        )}
      </div>

      {orchestration ? (
        <div className="flex-1 min-h-0 overflow-y-auto desk-sidebar-scroll px-2 py-1.5">
          <HierarchyTree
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
      ) : (
        <>
          <div className="flex-1 min-h-0 overflow-y-auto desk-sidebar-scroll px-2 py-1.5">
            {working.length > 0 && (
              <FeedSection label="Working" count={working.length} collapsed={workingCollapsed}
                onToggle={() => setWorkingCollapsed(value => !value)}>
                {working.map(entry => renderSessionRow(entry))}
              </FeedSection>
            )}
            {recent.map(entry => renderSessionRow(entry))}
            {settled.length > 0 && (
              <FeedSection label="Settled" count={settled.length} collapsed={settledCollapsed}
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
          {cfg.showWorkspaceDock !== false && (
            <WorkspaceDock count={visibleGroups.length} loading={loadingSessions}
              onRefresh={() => void refreshAll()} onCreate={() => openProjectModal({ mode: 'create' })}>
              {visibleGroups.length === 0 ? (
                <button
                  type="button"
                  onClick={() => openProjectModal({ mode: 'create' })}
                  className="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-[12px] cursor-pointer transition-colors hover:bg-[var(--surface-active)]"
                  style={{ color: 'var(--muted)' }}
                >
                  <FolderPlus size={13} />
                  <span>{filterQuery ? '일치하는 프로젝트 없음' : '새 프로젝트 만들기...'}</span>
                </button>
              ) : (
                <div className="space-y-1">
                  {visibleGroups.map((pg) => {
                    const attention = pg.items.some(item => item.status === 'attention');
                    const live = attention || pg.items.some(item => item.status === 'running');
                    const targetCwd = pg.resolvedCwd || pg.folders[0];
                    const extraDirs = pg.folders.length > 1 ? pg.folders.slice(1) : [];
                    const isCollapsed = Boolean(collapsedKeys[pg.key]) && !query;
                    const openNewChatInProject = (split?: SplitDir) => {
                      const paneChatCfg = usePluginConfigStore.getState().configsByPlugin[
                        BUILTIN_PLUGIN_IDS.PANE_CHAT
                      ] as { defaultCwd?: string } | undefined;
                      const defaultFallbackCwd =
                        (typeof paneChatCfg?.defaultCwd === 'string' && paneChatCfg.defaultCwd.trim()) ||
                        window.deskKernel?.env.homeDir ||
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
                            <span className="flex items-center gap-1 shrink-0 text-[var(--muted)]">
                              {pg.items.length > 0 && (
                                isCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />
                              )}
                              <span
                                className="grid place-items-center w-[19px] h-[19px] rounded-[5px] shrink-0"
                                style={{
                                  background: `color-mix(in srgb, ${resolveWorkspaceIconColor(pg.label, targetCwd)} 13%, transparent)`,
                                }}
                              >
                                <WorkspaceGlyph name={pg.label} path={targetCwd} size={12.5} />
                              </span>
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

                          {pg.items.length > 0 && (
                            <span className="text-[10.5px] num px-1 rounded bg-[var(--surface)] text-[var(--muted)] group-hover:hidden group-focus-within:hidden">
                              {pg.items.length}
                            </span>
                          )}
                          <div className="hidden group-hover:flex group-focus-within:flex items-center gap-0.5 shrink-0">
                            {pg.projectRecord && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  openProjectModal({ mode: 'edit', project: pg.projectRecord });
                                }}
                                className="grid place-items-center w-5 h-5 rounded hover:bg-[var(--card)] cursor-pointer"
                                style={{ color: 'var(--muted)' }}
                                title="프로젝트 편집"
                              >
                                <Pencil size={11} />
                              </button>
                            )}
                            {(pg.projectRecord || pg.pinnedFolderPath) && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  if (pg.projectRecord) {
                                    void handleDeleteProject(pg.projectRecord, pg.pinnedFolderPath);
                                  } else if (pg.pinnedFolderPath) {
                                    void handleRemovePinnedFolder(pg.pinnedFolderPath);
                                  }
                                }}
                                className="grid place-items-center w-5 h-5 rounded hover:bg-[var(--card)] cursor-pointer"
                                style={{ color: 'var(--muted)' }}
                                title={pg.projectRecord ? '프로젝트 삭제' : '프로젝트 목록에서 제거'}
                              >
                                <Trash2 size={11} />
                              </button>
                            )}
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
                            {pg.items.map(item => renderSessionRow(item, true))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </WorkspaceDock>
          )}
        </>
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
        className="flex w-full h-7 items-center gap-1 px-1.5 cursor-pointer text-[11px] text-[var(--muted)] hover:text-[var(--fg)]">
        {collapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
        {label} <span className="tabular-nums">{count}</span>
      </button>
      {!collapsed && children}
    </section>
  );
}

const dockHeightKey = 'agy-desk:sidebar-ws-dock-height';
const clampHeight = (height: number) => Math.max(110, Math.min(380, height));

function WorkspaceDock({ count, loading, onRefresh, onCreate, children }: React.PropsWithChildren<{
  count: number;
  loading: boolean;
  onRefresh: () => void;
  onCreate: () => void;
}>) {
  const [wsDockCollapsed, setCollapsed] = useState(false);
  const [height, setHeight] = useState(() => {
    const saved = Number(localStorage.getItem(dockHeightKey) ?? 196);
    return Number.isFinite(saved) ? clampHeight(saved) : 196;
  });
  const [drag, setDrag] = useState<{ y: number; height: number } | null>(null);
  useEffect(() => {
    if (!drag) localStorage.setItem(dockHeightKey, String(height));
  }, [height, drag]);

  return (
    <>
      <div className={`desk-sidebar-split-handle ${drag ? 'dragging' : ''}`}
        role="separator" aria-label="작업공간 높이" aria-orientation="horizontal"
        aria-valuemin={110} aria-valuemax={380} aria-valuenow={height} tabIndex={wsDockCollapsed ? -1 : 0}
        style={{ touchAction: 'none', cursor: wsDockCollapsed ? 'default' : 'row-resize' }}
        onKeyDown={event => {
          if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
          event.preventDefault();
          setHeight(clampHeight(height + (event.key === 'ArrowUp' ? 10 : -10)));
        }}
        onPointerDown={event => {
          if (wsDockCollapsed || event.button !== 0 || !event.isPrimary) return;
          event.preventDefault();
          event.currentTarget.setPointerCapture(event.pointerId);
          setDrag({ y: event.clientY, height });
        }}
        onPointerMove={event => {
          if (drag && event.currentTarget.hasPointerCapture(event.pointerId)) {
            setHeight(clampHeight(drag.height + drag.y - event.clientY));
          }
        }}
        onLostPointerCapture={() => setDrag(null)}
      />
      <section className="flex flex-col shrink-0 min-h-0 max-h-[80%] text-[var(--muted)]"
        style={{ height: wsDockCollapsed ? 30 : height, background: 'var(--sidebar-dock-bg)' }}>
        <div className="flex items-center h-[30px] px-2.5 shrink-0 gap-1">
          <button type="button" aria-expanded={!wsDockCollapsed} onClick={() => setCollapsed(value => !value)}
            className="flex flex-1 items-center gap-1.5 text-[11px] font-medium cursor-pointer hover:text-[var(--fg)]">
            {wsDockCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
            작업공간 <span className="tabular-nums">{count}</span>
          </button>
          <button type="button" className={iconButton} onClick={onRefresh} title="새로고침">
            <RefreshCw size={12} className={loading ? 'animate-spin' : ''} />
          </button>
          <button type="button" className={iconButton} onClick={onCreate} title="새 프로젝트">
            <Plus size={14} />
          </button>
        </div>
        {!wsDockCollapsed && (
          <div className="flex-1 min-h-0 overflow-y-auto desk-sidebar-scroll px-1.5 pb-1.5">{children}</div>
        )}
      </section>
    </>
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
  planner: '기획', coder: '구현', reviewer: '리뷰', researcher: '탐색', fast: '빠름', general: '워커',
};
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
  hierarchy: ReturnType<typeof buildOrchestrationHierarchy>;
  leadOnly: boolean;
  autoExpandAttention: boolean;
  activeTabId?: string;
  query: string;
  openBoard: () => void;
  onOpen: (node: HierarchyNode) => void;
}

function HierarchyTree({
  hierarchy, leadOnly, autoExpandAttention, activeTabId, query, openBoard, onOpen,
}: HierarchyTreeProps) {
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [now, setNow] = useState(Date.now);
  const ticking = !leadOnly && hierarchy.counts.runningCount > 0;
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ticking]);

  const search = query.trim().normalize('NFC').toLowerCase();
  function renderNode(node: HierarchyNode): React.ReactElement | null {
    const { task, status, key, title, attentionCount } = node;
    const branch = node.children.length > 0;
    const isOpen = shouldExpandHierarchyNode({
      leadOnly, autoExpandAttention, attentionCount, manuallyExpanded: expanded[key] || !!search,
    });
    const children = branch && isOpen ? node.children.map(renderNode).filter(Boolean) : [];
    if (search && !children.length && !title.normalize('NFC').toLowerCase().includes(search)) return null;

    const locked = !!search || (autoExpandAttention && attentionCount > 0);
    const selected = !!node.tab && node.tab.tabId === activeTabId;
    const nodeAdapterId = task?.adapterId || node.tab?.state?.adapterId || node.summary?.adapterId || BUILTIN_PLUGIN_IDS.AGENT_AGY;
    const provider = getProviderBrandMeta(nodeAdapterId);
    const role = !task ? '리드' : branch ? '오케' : roleLabels[task.role];
    return (
      <div key={key} className="desk-orch-node">
        <div
          className="flex h-8 items-center rounded-lg pr-2 text-[var(--fg-soft)] hover:bg-[var(--surface-active)]"
          style={selected ? { background: 'var(--sidebar-row-active, var(--surface-active))' } : undefined}
        >
          {branch && !leadOnly ? (
            <button
              type="button"
              aria-expanded={isOpen}
              aria-label={title + (isOpen ? ' 접기' : ' 펼치기')}
              disabled={locked}
              title={locked ? '검색 또는 막힘 자동펼침 적용 중' : undefined}
              className="grid h-6 w-6 shrink-0 place-items-center cursor-pointer disabled:cursor-default"
              onClick={() => setExpanded(prev => ({ ...prev, [key]: !prev[key] }))}
            >
              {isOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            </button>
          ) : <span className="w-2 shrink-0" />}
          <button
            type="button"
            aria-current={selected || undefined}
            onClick={() => onOpen(node)}
            title={title + ' · ' + statusLabels[status] + (task ? ' · ' + provider.label : '')}
            className="flex h-full min-w-0 flex-1 items-center gap-1.5 text-left text-[12px] cursor-pointer"
          >
            <ProviderIcon
              adapterId={nodeAdapterId}
              size={13.5}
              tone="brand"
              className={status === 'running' ? 'motion-safe:animate-pulse' : undefined}
              title={provider.label}
            />
            <span className="rounded bg-[var(--surface-active)] text-[10px] px-1 shrink-0 text-[var(--muted)]">{role}</span>
            <span className="truncate flex-1">{title}</span>
            <span className="flex items-center gap-1 tabular-nums shrink-0 text-[10.5px]" style={{ color: statusColors[status] }}>
              <StatusIcon status={status} />
              {nodeProgress(node, now)}
            </span>
          </button>
        </div>
        {children.length > 0 && <div className="desk-orch-branch">{children}</div>}
      </div>
    );
  }

  const leads = hierarchy.leads.map(renderNode).filter(Boolean);
  const orphans = leadOnly ? [] : hierarchy.orphans.map(renderNode).filter(Boolean);
  return (
    <div className="pt-1.5 text-[12px] text-[var(--muted)]">
      {leads}
      {orphans.length > 0 && (
        <>
          <div className="px-2 pt-2 pb-1 text-[11px] font-semibold">미연결 작업</div>
          {orphans}
        </>
      )}
      {!leads.length && !orphans.length && (search || hierarchy.counts.totalTasks > 0) && (
        <div className="px-2 py-3">{search ? '일치하는 대화나 작업이 없습니다.' : '열린 리드가 없습니다.'}</div>
      )}
      {!search && !hierarchy.counts.totalTasks && (
        <div className="px-2 py-3 leading-relaxed">
          멀티모델 협업(효율/성능)으로 대화를 시작하면 리드·워커 계층이 실시간으로 표시됩니다.
          <button type="button" onClick={openBoard}
            className="mt-2 flex items-center gap-1.5 cursor-pointer text-[var(--fg-soft)] hover:underline">
            <SwarmIcon size={13} />멀티모델 협업 열기
          </button>
        </div>
      )}
    </div>
  );
}
