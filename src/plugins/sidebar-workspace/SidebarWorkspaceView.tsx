import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AtSign,
  ChevronDown,
  ChevronRight,
  Columns2,
  Copy,
  Folder,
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
import type { SidebarWorkspaceConfig } from './manifest';
import type { ProjectModalRequest } from './ProjectEditorModal';
import {
  SIDEBAR_WORKSPACE_BUS,
  SIDEBAR_WORKSPACE_RPC,
  type WorkspaceProjectMutationResult,
  type WorkspaceProjectRecord,
} from './types';

function adapterBadgeMeta(adapterId?: string): { label: string; color: string } {
  if (adapterId === BUILTIN_PLUGIN_IDS.AGENT_CLAUDE) {
    return { label: 'Claude', color: '#d97706' };
  }
  if (adapterId === BUILTIN_PLUGIN_IDS.AGENT_CODEX) {
    return { label: 'Codex', color: '#10b981' };
  }
  return { label: 'agy', color: 'var(--accent)' };
}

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
  const [sharedProjects, setSharedProjects] = useState<WorkspaceProjectRecord[]>([]);
  const [loadingSessions, setLoadingSessions] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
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

  const refreshSessions = useCallback(async () => {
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
      setRecentSessions(merged.slice(0, sessionLimit));
    } catch {
      // keep UI intact if adapters are temporarily unavailable
    } finally {
      setLoadingSessions(false);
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
    const unsubAgent = ctx.bus.subscribe<AgentEvent>(AGENT_BUS.EVENT, (env) => {
      if (env.payload?.type === 'done') {
        void refreshSessions();
      }
    });
    const unsubAgy = ctx.bus.subscribe<AgentEvent>(AGY_BUS.EVENT, (env) => {
      if (env.payload?.type === 'done') {
        void refreshSessions();
      }
    });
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

  useEffect(() => {
    if (filterOpen) {
      filterInputRef.current?.focus();
    }
  }, [filterOpen]);

  const focusedGroup = groups[focusedGroupId];
  const activeTab = focusedGroup?.tabs.find((t) => t.id === focusedGroup.activeTabId);
  const activeChatState = activeTab?.paneType === 'chat' ? (activeTab.state as ChatTabState) : null;
  const activeConvId = activeChatState?.externalSessionId ?? activeChatState?.agyConversationId ?? null;

  const { projectGroups, standaloneSessions } = useMemo(() => {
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
      const existingByLabel = byLabelKey.get(label.toLowerCase());
      if (existingByLabel) {
        if (!existingByLabel.pinnedFolderPath) existingByLabel.pinnedFolderPath = dir;
        if (!existingByLabel.resolvedCwd) existingByLabel.resolvedCwd = dir;
        continue;
      }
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
        target = byLabelKey.get(projectLabel.toLowerCase());
      }

      if (target) {
        if (!target.resolvedCwd && inferredCwd) {
          target.resolvedCwd = inferredCwd;
        }
        target.items.push(s);
      } else if (projectLabel) {
        const isDefaultCliProject = s.projectId === 'default-cli-project';
        const entry: MergedProjectGroup = {
          key: `label:${projectLabel.toLowerCase()}`,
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

    const q = filterQuery.trim().normalize('NFC').toLowerCase();
    const allGroups = Array.from(byKey.values());
    if (!q) {
      return { projectGroups: allGroups, standaloneSessions: standalone };
    }

    const filteredGroups: MergedProjectGroup[] = [];
    for (const g of allGroups) {
      const nameMatches =
        g.label.toLowerCase().includes(q) ||
        g.folders.some((f) => f.normalize('NFC').toLowerCase().includes(q));
      if (nameMatches) {
        filteredGroups.push(g);
      } else {
        const matchingItems = g.items.filter((s) => s.title.normalize('NFC').toLowerCase().includes(q));
        if (matchingItems.length > 0) {
          filteredGroups.push({ ...g, items: matchingItems });
        }
      }
    }
    const filteredStandalone = standalone.filter((s) =>
      s.title.normalize('NFC').toLowerCase().includes(q)
    );
    return { projectGroups: filteredGroups, standaloneSessions: filteredStandalone };
  }, [recentSessions, sharedProjects, projectFolders, filterQuery]);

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

  const renderSessionRow = (sess: SessionSummary) => {
    const sessAdapter = sess.adapterId || BUILTIN_PLUGIN_IDS.AGENT_AGY;
    const activeAdapter = activeChatState?.adapterId || BUILTIN_PLUGIN_IDS.AGENT_AGY;
    const isSelected = activeConvId === sess.conversationId && activeAdapter === sessAdapter;
    const badge = adapterBadgeMeta(sessAdapter);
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
        className="group flex min-h-[30px] items-center gap-2 rounded-lg px-2 py-1 cursor-pointer transition-colors text-[var(--fg-soft)] hover:bg-[var(--surface-active)] hover:text-[var(--fg)]"
        style={isSelected ? {
          background: 'var(--sidebar-row-active, var(--surface-active))',
          boxShadow: 'var(--sidebar-row-active-shadow, none)',
          color: 'var(--fg)',
          fontWeight: 500,
        } : undefined}
        title={`[${badge.label}] ${sess.title} · 채팅 입력창으로 드래그해 멘션`}
      >
        <button
          type="button"
          aria-current={isSelected ? 'true' : undefined}
          className="flex flex-1 items-center gap-2 min-w-0 cursor-pointer text-left"
        >
          <span
            className="w-1.5 h-1.5 rounded-full shrink-0"
            style={{ background: badge.color }}
            title={badge.label}
          />
          <span className="truncate text-[12.5px]">{sess.title}</span>
        </button>

        <div className="grid items-center justify-items-end shrink-0">
          <span
            className="col-start-1 row-start-1 text-[10.5px] num group-hover:invisible group-focus-within:invisible"
            style={{ color: 'var(--muted)' }}
          >
            {fmtAgo(sess.updatedAt)}
          </span>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              openSession(sess, 'h');
            }}
            className="col-start-1 row-start-1 invisible group-hover:visible group-focus-within:visible p-1 rounded hover:bg-[var(--card)] cursor-pointer"
            style={{ color: 'var(--muted)' }}
            title="옆 창으로 분할 열기"
          >
            <Columns2 size={13} />
          </button>
        </div>
      </div>
    );
  };

  return (
    <div className="flex flex-col">
      <div className="sticky top-0 z-10 -mx-2 px-2 pt-2.5 pb-2 border-b" style={{ background: 'var(--sidebar)', borderColor: 'var(--border)' }}>
        <div className="flex items-center gap-1 text-[var(--fg-soft)]">
          <button
            type="button"
            onClick={() => ctx.workspace.openTab('chat')}
            className="flex flex-1 h-8 items-center gap-2 px-2.5 rounded-lg border text-[12.5px] font-medium cursor-pointer transition-colors border-[var(--border)] hover:border-[var(--border-strong)]"
            style={{ background: 'var(--card)', boxShadow: 'var(--shadow-sm, none)', color: 'var(--fg)' }}
            title="새 대화 (⌘N)"
          >
            <Plus size={15} />
            <span>새 대화</span>
          </button>
          <button
            type="button"
            onClick={() => {
              if (filterOpen) setFilterQuery('');
              setFilterOpen(!filterOpen);
            }}
            aria-expanded={filterOpen}
            className="grid place-items-center h-8 w-8 rounded-lg cursor-pointer transition-colors hover:bg-[var(--surface-active)] hover:text-[var(--fg)] aria-expanded:bg-[var(--surface-active)] aria-expanded:text-[var(--fg)]"
            title="프로젝트·대화 검색"
            aria-label="프로젝트·대화 검색"
          >
            <Search size={15} />
          </button>
          <div ref={projectMenuWrapRef} className="relative">
            <button
              type="button"
              onClick={() => setProjectMenuOpen((v) => !v)}
              aria-expanded={projectMenuOpen}
              className="grid place-items-center h-8 w-8 rounded-lg cursor-pointer transition-colors hover:bg-[var(--surface-active)] hover:text-[var(--fg)] aria-expanded:bg-[var(--surface-active)] aria-expanded:text-[var(--fg)]"
              title="새 프로젝트 (⌘⇧N)"
              aria-label="새 프로젝트"
            >
              <FolderPlus size={16} />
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
        </div>
        {filterOpen && (
          <div
            className="mt-2 flex items-center gap-1.5 h-7.5 px-2 py-1 rounded-lg border text-[12px]"
            style={{ background: 'var(--card)', borderColor: 'var(--border-strong)' }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation();
                setFilterQuery('');
                setFilterOpen(false);
              }
            }}
          >
            <Search size={12} style={{ color: 'var(--muted)' }} className="shrink-0" />
            <input
              ref={filterInputRef}
              type="text"
              value={filterQuery}
              onChange={(e) => setFilterQuery(e.target.value)}
              placeholder="프로젝트·대화 검색..."
              aria-label="프로젝트·대화 검색"
              className="flex-1 min-w-0 bg-transparent outline-none text-[var(--fg)]"
            />
            {filterQuery && (
              <button
                type="button"
                onClick={() => {
                  setFilterQuery('');
                  filterInputRef.current?.focus();
                }}
                aria-label="검색어 지우기"
                className="p-0.5 rounded hover:bg-[var(--surface)] cursor-pointer text-[var(--muted)]"
              >
                <X size={11} />
              </button>
            )}
          </div>
        )}
      </div>

      <div>
        <div className="flex items-center justify-between px-2 h-7 text-[11px] font-semibold tracking-[0.01em] uppercase text-[var(--muted)]">
          <span>프로젝트 <span className="num">{projectGroups.length}</span></span>
          <button
            type="button"
            onClick={() => void refreshAll()}
            className="p-1 rounded hover:bg-[var(--surface-active)] hover:text-[var(--fg)] cursor-pointer"
            title="새로고침"
            aria-label="새로고침"
          >
            <RefreshCw size={12} className={loadingSessions ? 'animate-spin' : ''} />
          </button>
        </div>

        {projectGroups.length === 0 ? (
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
            {projectGroups.map((pg) => {
              const targetCwd = pg.resolvedCwd || pg.folders[0];
              const extraDirs = pg.folders.length > 1 ? pg.folders.slice(1) : [];
              const isCollapsed = Boolean(collapsedKeys[pg.key]) && !filterQuery.trim();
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
                    className="group flex h-8 items-center gap-2 px-2 text-[12.5px] font-medium rounded-lg cursor-pointer transition-colors text-[var(--fg-soft)] hover:bg-[var(--surface-active)] hover:text-[var(--fg)]"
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
                        {pg.items.length > 0 && !isCollapsed ? <FolderOpen size={14} /> : <Folder size={14} />}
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
                      {pg.folders.length > 1 && (
                        <span
                          className="text-[10px] px-1 rounded num shrink-0"
                          style={{ background: 'var(--surface)', color: 'var(--muted)' }}
                        >
                          {pg.folders.length}
                        </span>
                      )}
                    </button>

                    {isCollapsed && pg.items.length > 0 && (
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
                      {pg.items.map(renderSessionRow)}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {(standaloneSessions.length > 0 || projectGroups.length === 0) && (
        <div className="mt-3">
          <div className="flex items-center px-2 h-7 text-[11px] font-semibold tracking-[0.01em] uppercase text-[var(--muted)]">
            대화
          </div>
          {standaloneSessions.length === 0 ? (
            <div className="px-2.5 py-3 text-[12px]" style={{ color: 'var(--muted)' }}>
              {filterQuery.trim() ? '일치하는 대화가 없습니다.' : '저장된 대화가 없습니다.'}
            </div>
          ) : (
            <div className="space-y-0.5">{standaloneSessions.map(renderSessionRow)}</div>
          )}
        </div>
      )}
    </div>
  );
};
