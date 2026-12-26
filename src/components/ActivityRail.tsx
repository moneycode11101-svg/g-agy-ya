import React, { useEffect, useMemo, useState } from 'react';
import {
  Blocks,
  Cpu,
  Gauge,
  Layers,
  MessageSquare,
  Settings,
  UsersRound,
} from 'lucide-react';
import {
  getDeskKernelBridge,
  useCommandRegistry,
  useLayoutStore,
} from '../kernel/client';
import { ORCHESTRATOR_BUS } from '../plugins/agent-orchestrator/types';
import { bucketUsedPct, buildGlobalProviderSummaries } from '../plugins/hud-token-bar/quotaModel';
import { useChatSessionStore } from '../plugins/pane-chat/chatStore';
import { useShellNavStore, type RailSection } from '../store/shellNavStore';

interface RailItemDef {
  id: RailSection;
  label: string;
  icon: React.FC<{ size?: number; strokeWidth?: number }>;
}

const PRIMARY_ITEMS: readonly RailItemDef[] = [
  { id: 'chats', label: '대화', icon: MessageSquare },
  { id: 'workflow', label: '워크플로우', icon: Layers },
  { id: 'extensions', label: '익스텐션', icon: Blocks },
  { id: 'harness', label: '하네스', icon: Cpu },
];

interface OrchTaskMini {
  taskId: string;
  status: string;
}

function readTaskList(payload: unknown): OrchTaskMini[] | null {
  if (!payload || typeof payload !== 'object') return null;
  const tasks = (payload as { tasks?: unknown }).tasks;
  if (!Array.isArray(tasks)) return null;
  const out: OrchTaskMini[] = [];
  for (const item of tasks) {
    if (item && typeof item === 'object') {
      const rec = item as { taskId?: unknown; status?: unknown };
      if (typeof rec.taskId === 'string' && typeof rec.status === 'string') {
        out.push({ taskId: rec.taskId, status: rec.status });
      }
    }
  }
  return out;
}

function readSingleTask(payload: unknown): OrchTaskMini | null {
  if (!payload || typeof payload !== 'object') return null;
  const rec = payload as { taskId?: unknown; status?: unknown; task?: unknown };
  if (typeof rec.taskId === 'string' && typeof rec.status === 'string') {
    return { taskId: rec.taskId, status: rec.status };
  }
  if (rec.task && typeof rec.task === 'object') {
    const inner = rec.task as { taskId?: unknown; status?: unknown };
    if (typeof inner.taskId === 'string' && typeof inner.status === 'string') {
      return { taskId: inner.taskId, status: inner.status };
    }
  }
  return null;
}

export interface ActivityRailProps {
  isMac: boolean;
}

export const ActivityRail: React.FC<ActivityRailProps> = ({ isMac }) => {
  const activeRail = useShellNavStore((s) => s.activeRail);
  const setActiveRail = useShellNavStore((s) => s.setActiveRail);
  const sidebarOpen = useLayoutStore((s) => s.sidebarOpen);
  const setSidebarOpen = useLayoutStore((s) => s.setSidebarOpen);
  const toggleSidebar = useLayoutStore((s) => s.toggleSidebar);

  const runningSessions = useChatSessionStore((s) => s.runningSessions);
  const compactingSessions = useChatSessionStore((s) => s.compactingSessions);
  const permissionPrompts = useChatSessionStore((s) => s.permissionPrompts);
  const questionPrompts = useChatSessionStore((s) => s.questionPrompts);
  const authPrompts = useChatSessionStore((s) => s.authPrompts);
  const availableAdapters = useChatSessionStore((s) => s.availableAdapters);
  const accountQuotaByAdapter = useChatSessionStore((s) => s.accountQuotaByAdapter);
  const legacyAgyQuota = useChatSessionStore((s) => s.accountQuota);

  const [orchTasks, setOrchTasks] = useState<Record<string, string>>({});

  useEffect(() => {
    const bus = getDeskKernelBridge()?.bus;
    if (!bus) return;

    const applyList = (list: OrchTaskMini[]) => {
      const next: Record<string, string> = {};
      for (const t of list) next[t.taskId] = t.status;
      setOrchTasks(next);
    };

    const offState = bus.subscribe(ORCHESTRATOR_BUS.STATE_UPDATED, (env) => {
      const list = readTaskList(env.payload);
      if (list) applyList(list);
    });

    const offTask = bus.subscribe(ORCHESTRATOR_BUS.TASK_UPDATED, (env) => {
      const list = readTaskList(env.payload);
      if (list) {
        applyList(list);
        return;
      }
      const single = readSingleTask(env.payload);
      if (single) {
        setOrchTasks((prev) =>
          prev[single.taskId] === single.status ? prev : { ...prev, [single.taskId]: single.status }
        );
      }
    });

    return () => {
      void offState();
      void offTask();
    };
  }, []);

  const anyChatRunning = useMemo(
    () =>
      Object.values(runningSessions).some(Boolean) ||
      Object.values(compactingSessions).some(Boolean),
    [runningSessions, compactingSessions]
  );

  const runsIndicator = useMemo<'attention' | 'running' | null>(() => {
    const hasChatPending =
      Object.keys(permissionPrompts).length > 0 ||
      Object.keys(questionPrompts).length > 0 ||
      Object.keys(authPrompts).length > 0;
    const statuses = Object.values(orchTasks);
    if (hasChatPending || statuses.some((s) => s === 'awaiting_user')) {
      return 'attention';
    }
    if (statuses.some((s) => s === 'running' || s === 'queued')) {
      return 'running';
    }
    return null;
  }, [permissionPrompts, questionPrompts, authPrompts, orchTasks]);

  const anyQuotaExhausted = useMemo(() => {
    const providers = buildGlobalProviderSummaries(
      availableAdapters,
      accountQuotaByAdapter,
      legacyAgyQuota
    );
    return providers.some((p) => {
      const isMulti = p.pools.length > 1 && p.pools.every((pool) => Boolean(pool.accountId));
      if (isMulti) {
        const measured = p.pools.filter((pool) => pool.buckets.length > 0);
        return measured.length > 0 && measured.every((pool) => pool.buckets.some((b) => bucketUsedPct(b) >= 95));
      }
      return p.allBuckets.some((b) => bucketUsedPct(b) >= 95);
    });
  }, [availableAdapters, accountQuotaByAdapter, legacyAgyQuota]);

  const handlePrimaryClick = (id: RailSection) => {
    if (activeRail === id) {
      toggleSidebar();
    } else {
      setActiveRail(id);
      setSidebarOpen(true);
      if (id === 'harness') runCommand('harness:open');
    }
  };

  const runCommand = (id: string, args?: unknown) => {
    void useCommandRegistry.getState().execute(id, args);
  };

  return (
    <nav
      aria-label="주 활동 막대"
      className="w-[52px] shrink-0 border-r border-[var(--border)] flex flex-col items-center select-none relative z-20"
      style={{ background: 'var(--rail)' }}
    >
      {/* App reserves the full-width macOS drag strip above the rail. */}
      <div className={`flex flex-col items-center gap-1.5 app-no-drag ${isMac ? 'pt-1.5' : 'pt-3'}`}>
        {PRIMARY_ITEMS.map(({ id, label, icon: Icon }) => {
          const isActive = activeRail === id;
          const isExpanded = isActive && sidebarOpen;
          const dotColor =
            id === 'chats' && anyChatRunning
              ? 'var(--accent)'
              : id === 'workflow' && runsIndicator === 'attention'
                ? 'var(--sig-amber)'
                : id === 'workflow' && runsIndicator === 'running'
                  ? 'var(--accent)'
                  : null;

          return (
            <button
              key={id}
              type="button"
              onClick={() => handlePrimaryClick(id)}
              data-active={isExpanded ? 'true' : 'false'}
              aria-label={label}
              aria-pressed={isExpanded}
              className="desk-rail-btn"
              style={isActive && !sidebarOpen ? { color: 'var(--fg)' } : undefined}
            >
              <Icon size={20} strokeWidth={isExpanded ? 2.1 : 1.85} />
              {dotColor && (
                <span
                  aria-hidden="true"
                  className="absolute top-[5px] right-[5px] size-[6px] rounded-full"
                  style={{
                    background: dotColor,
                    boxShadow: '0 0 0 1.5px var(--rail)',
                  }}
                />
              )}
              <span role="tooltip" className="desk-rail-tooltip">
                {label}
              </span>
            </button>
          );
        })}
      </div>

      {/* 하단 유틸리티 아이콘 */}
      <div className="mt-auto pb-3 flex flex-col items-center gap-1.5 app-no-drag">
        <button
          type="button"
          onClick={() => runCommand('hud-token-bar:open-global')}
          aria-label="사용량"
          className="desk-rail-btn"
          style={anyQuotaExhausted ? { color: 'var(--danger)' } : undefined}
        >
          <Gauge size={20} strokeWidth={1.85} />
          {anyQuotaExhausted && (
            <span
              aria-hidden="true"
              className="absolute top-[5px] right-[5px] size-[6px] rounded-full"
              style={{
                background: 'var(--danger)',
                boxShadow: '0 0 0 1.5px var(--rail)',
              }}
            />
          )}
          <span role="tooltip" className="desk-rail-tooltip">
            사용량
            <span className="ml-1.5 text-[10px] text-[var(--muted)]">⌘⇧U</span>
          </span>
        </button>

        <button
          type="button"
          onClick={() => runCommand('pane-chat:accounts')}
          aria-label="계정 · 프로필"
          className="desk-rail-btn"
        >
          <UsersRound size={20} strokeWidth={1.85} />
          <span role="tooltip" className="desk-rail-tooltip">
            계정 · 프로필
          </span>
        </button>

        <button
          type="button"
          onClick={() => runCommand('settings:open')}
          aria-label="설정"
          className="desk-rail-btn"
        >
          <Settings size={20} strokeWidth={1.85} />
          <span role="tooltip" className="desk-rail-tooltip">
            설정
            <span className="ml-1.5 text-[10px] text-[var(--muted)]">⌘,</span>
          </span>
        </button>
      </div>
    </nav>
  );
};
