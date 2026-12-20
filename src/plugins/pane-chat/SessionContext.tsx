import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity, AlertCircle, BookOpen, Boxes, Check, ChevronDown, ChevronLeft, ChevronRight, Copy,
  ExternalLink, FileText, Folder, FolderOpen, Maximize2, Network, PanelRight,
  Search, Sparkles, Terminal, Users, Wrench, X, Loader2, type LucideIcon,
} from 'lucide-react';
import { ContextDetailModal, panelModelLabel, type ContextCategory, type WorkflowRunLogItem } from './ContextDetailModal';
import { getDeskKernelBridge, useLayoutStore, usePluginConfigStore, type RuntimeAssetsProjection, type RuntimeContextAsset } from '../../kernel/client';
import {
  ORCHESTRATOR_BUS,
  ORCHESTRATOR_RPC,
  type OrchestrationMode,
  type OrchestratorTaskRecord,
} from '../agent-orchestrator/types';
import { DEFAULT_WORKFLOW_AGENTS, type WorkflowRuleItem } from '../workflow-hub/workflowTypes';
import { ProviderIcon } from '../../components/ProviderIcon';
import { agentRpc } from '../../shared/agentProtocol';
import type { ChatMessage, ToolCallItem } from '../../shared/types';
import { useShellNavStore } from '../../store/shellNavStore';
import { fmtKo } from '../../utils/formatKo';
import { AGY_RPC, type AgyGenerationPrompt } from '../agent-agy/types';
import { Dependencies, Directory } from '../pane-launcher/ProjectOverview';
import { PROJECT_CONTEXT, PROJECT_REFERENCE, type ProjectContext, type ProjectReference } from '../pane-launcher/types';
import { inspectorTarget } from '../runtime-context-inspector/target';
import type { ChatPaneViewProps } from './ChatPaneView';
import { resolveModelSwitch, useChatSessionStore, type ChatTabState } from './chatStore';
import { sessionProfile, supportsProfiles } from '../../shared/chatProfiles';
import { useChatProfiles } from './useChatProfiles';
import { resolveConcreteModelSelection } from './modelCatalog';
import { READONLY_ORCHESTRATOR_MODELS, isReadonlyOrchestratorModel } from '../agent-agy/readonlyOrchestrator';
import { PI_MODELS } from '../agent-pi/manifest';
import { FALLBACK_CODEX_MODELS } from '../agent-codex/types';
import type { AgentModelOption } from '../../shared/agentProtocol';
import type { PaneChatConfig } from './manifest';

const subtle = 'text-[11px] leading-[1.45] text-[var(--muted)]';
const sectionLabel = 'text-[10.5px] font-semibold tracking-[0.02em] text-[var(--muted)]';
const iconBtn =
  'app-no-drag grid size-7 place-items-center rounded-md cursor-pointer transition-colors hover:bg-[var(--surface-active)] text-[var(--muted)] hover:text-[var(--fg)] outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/40';
const miniBtn =
  'app-no-drag inline-flex items-center justify-center gap-1 h-6 min-w-6 px-1.5 rounded-md cursor-pointer transition-colors hover:bg-[var(--surface-active)] text-[var(--muted)] hover:text-[var(--fg)] text-[10.5px] font-medium outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/40';

const ADAPTER_LABELS: Record<string, string> = {
  'agent-agy': '반중력',
  'agent-pi': 'Pi',
  'agent-codex': 'Codex',
  'agent-claude': 'Claude',
};

const MODE_LABELS: Record<string, string> = {
  turbo: '터보',
  auto: '자동',
  'accept-edits': '편집 허용',
  plan: '계획',
  strict: '엄격',
};

const DELEGATION_LABELS: Record<string, string> = {
  solo: '단독',
  efficiency: '효율',
  performance: '성능',
};

function formatCompactCount(n: number): string {
  if (n >= 1000) {
    const v = n / 1000;
    return `${v >= 100 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, '')}k`;
  }
  return String(n);
}

function formatDurationMs(ms?: number | null): string | null {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return null;
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1).replace(/\.0$/, '')}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m ${s}s`;
}

function formatDuration(startedAt?: number, endedAt?: number | null): string | null {
  if (!startedAt || !endedAt || endedAt < startedAt) return null;
  return formatDurationMs(endedAt - startedAt);
}

function shortenHome(dir: string): string {
  const home = window.deskKernel?.env.homeDir;
  if (home && (dir === home || dir.startsWith(home + '/'))) {
    return '~' + dir.slice(home.length);
  }
  return dir;
}

function extractThinkingText(msg: ChatMessage): string {
  if (msg.thinking?.trim()) return msg.thinking.trim();
  const blocks = msg.blocks?.filter(b => b.type === 'thinking') ?? [];
  return blocks.map(b => b.text.trim()).filter(Boolean).join('\n\n');
}

type Props = { ctx: ChatPaneViewProps['ctx']; state: ChatTabState; messages: ChatMessage[]; close: () => void };

function useGenerationPrompt(ctx: Props['ctx'], id: string | null, running: boolean, messageId?: string, calls?: number) {
  const [result, setResult] = useState<{ id: string; record: AgyGenerationPrompt | null | 'error' }>();
  useEffect(() => {
    if (!id) return;
    let live = true;
    const read = () => void ctx.rpc.invoke<AgyGenerationPrompt | null>(AGY_RPC.SESSIONS_PROMPT, { conversationId: id })
      .then(
        record => { if (live) setResult({ id, record }); },
        () => { if (live) setResult({ id, record: 'error' }); },
      );
    const timer = setTimeout(read, running ? 400 : 0);
    return () => { live = false; clearTimeout(timer); };
  }, [ctx, id, running, messageId, calls]);
  return result?.id === id ? result.record : undefined;
}


const row = 'flex items-center gap-2.5 h-[30px] px-2 rounded-lg cursor-pointer text-left text-[13px] text-[var(--fg)] transition-colors hover:bg-[var(--surface-active)] min-w-0';
const summary = 'ml-auto text-[12px] font-sans tabular-nums text-[var(--muted)] shrink-0';

function formatModelLabel(model: string) {
  return model === 'gpt-6.1-terra'
    ? 'GPT-6.1 Terra'
    : panelModelLabel(model).replace(/^GPT /, 'GPT-');
}

function roleDisplay(t: Pick<OrchestratorTaskRecord, 'role'> & { agentId?: string }) {
  const agentId = t.agentId;
  if (!agentId) return t.role === 'reviewer' ? 'Reviewer' : 'Worker';
  return DEFAULT_WORKFLOW_AGENTS.find(agent => agent.id === agentId)?.name ?? agentId;
}

function Disclosure({ title, hint, children }: { title: string; hint: React.ReactNode; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <section className="px-2 py-2.5">
      <button type="button" className={row + ' w-full font-semibold text-[13px] text-[var(--fg)]'} aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="truncate">{title}</span>
        <ChevronRight size={13} strokeWidth={1.75} className={`shrink-0 text-[var(--muted)] transition-transform duration-150 ${open ? 'rotate-90' : ''}`} />
        <span className={summary}>{hint}</span>
      </button>
      {open && <div className="px-2 pt-1.5 pb-1 space-y-1.5 text-[12.5px] font-sans tabular-nums">{children}</div>}
    </section>
  );
}

function ModelMenu({ ctx, state, locked, commit }: Pick<Props, 'ctx' | 'state'> & {
  locked: boolean;
  commit: (patch: Partial<ChatTabState>) => void;
}) {
  const { adapterId, externalSessionId } = state;
  const adapters = useChatSessionStore(s => s.availableAdapters);
  const catalogs = useChatSessionStore(s => s.availableModelsByAdapter);
  const profileId = externalSessionId ? sessionProfile(adapterId, externalSessionId) : state.profileId;
  const profiled = supportsProfiles(adapterId) && (!!profileId || !externalSessionId);
  const accounts = useChatProfiles(ctx, profiled ? adapterId : undefined, profileId, state.cwd);
  const catalog = profiled
    ? accounts.models ?? (adapterId === 'agent-codex' ? FALLBACK_CODEX_MODELS : PI_MODELS)
    : catalogs[adapterId] ?? [];
  const models: readonly AgentModelOption[] = adapterId === 'agent-agy'
    ? [...catalog.filter(m => !isReadonlyOrchestratorModel(m.value)), ...READONLY_ORCHESTRATOR_MODELS]
    : catalog;

  const chooseModel = (model: string) => {
    const cfg = usePluginConfigStore.getState().configsByPlugin['pane-chat'] as PaneChatConfig | undefined;
    const tokens = useChatSessionStore.getState().metricsBySession[state.sessionId]?.currentContext ?? 0;
    if (cfg?.warnOnCacheReset !== false && model !== state.model && tokens > 5000 &&
        !window.confirm(`${formatModelLabel(model)} 모델로 변경하면 프롬프트 캐시가 초기화될 수 있습니다. 변경할까요?`)) return;
    const { patch, notice } = resolveModelSwitch(state, model, models.find(m => m.value === model)?.defaultEffort);
    commit(patch);
    if (notice) useChatSessionStore.getState().showInfoNotice(state.sessionId, notice);
  };

  const switchEngine = (next: string) => {
    if (locked || next === adapterId) return;
    const configs = usePluginConfigStore.getState().configsByPlugin;
    const defaults = configs[next] as {
      defaultModel?: string; defaultEffort?: string; defaultMode?: ChatTabState['mode']; localPermission?: ChatTabState['mode'];
    } | undefined;
    const selection = supportsProfiles(next) ? { model: 'default', effort: 'default' }
      : resolveConcreteModelSelection({
          models: catalogs[next] ?? [], preferredModel: defaults?.defaultModel, preferredEffort: defaults?.defaultEffort,
        });
    void ctx.rpc.invoke(agentRpc(adapterId, 'sessions.close'), { tabSessionId: state.sessionId }).catch(() => {});
    commit({
      ...resolveModelSwitch(state, selection.model, selection.effort).patch,
      adapterId: next,
      profileId: (configs['pane-chat'] as PaneChatConfig | undefined)?.defaultProfiles?.[next],
      piHarness: next === 'agent-pi' ? 'efficiency' : undefined,
      mode: defaults?.defaultMode ?? defaults?.localPermission ?? (next === 'agent-pi' ? 'auto' : state.mode),
      externalSessionId: null, agyConversationId: null,
    });
    if (!supportsProfiles(next)) void useChatSessionStore.getState().refreshModels(false, next);
  };

  const selectStyle = 'block w-full mt-1 h-8 rounded-md px-2 bg-[var(--surface)] text-[var(--fg)] disabled:opacity-60';
  return (
    <div className="grid gap-3 p-2 text-[12px]">
      <strong>모델 선택</strong>
      <label>엔진
        <select className={selectStyle} disabled={locked} value={adapterId} onChange={e => switchEngine(e.target.value)}>
          {Object.entries(ADAPTER_LABELS).map(([id, label]) => (
            <option key={id} value={id} disabled={!adapters.some(a => a.id === id)}>{label}</option>
          ))}
        </select>
      </label>
      <label>모델
        <select className={selectStyle} value={state.model} onChange={e => chooseModel(e.target.value)}>
          {!models.some(m => m.value === state.model) && <option value={state.model}>{formatModelLabel(state.model)}</option>}
          {models.map(m => (
            <option key={m.value} value={m.value} disabled={m.requiresUpgrade}>
              {isReadonlyOrchestratorModel(m.value) ? m.label : formatModelLabel(m.value)}
            </option>
          ))}
        </select>
      </label>
      <label>실행 권한
        <select className={selectStyle} value={state.mode} onChange={e => commit({ mode: e.target.value as ChatTabState['mode'] })}>
          {Object.entries(MODE_LABELS).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
        </select>
      </label>
    </div>
  );
}

export default function SessionContext({ ctx, state, messages, close }: Props & { top?: boolean }) {
  const { cwd, adapterId } = state;
  const pi = adapterId === 'agent-pi';
  const agy = adapterId === 'agent-agy';
  const target = inspectorTarget(state);

  const [project, setProject] = useState<ProjectContext | null>();
  const [runtime, setRuntime] = useState<RuntimeAssetsProjection | null>();

  useEffect(() => {
    let live = true;
    void ctx.rpc.invoke<ProjectContext>(PROJECT_CONTEXT, { cwd }).then(
      data => { if (live) setProject(data); },
      () => { if (live) setProject(null); },
    );
    if (target) {
      void ctx.rpc.invoke<RuntimeAssetsProjection>(agentRpc(adapterId, 'assets.scan'), {
        cwd,
        profileId: target.profileId,
      }).then(
        data => { if (live) setRuntime(data ?? null); },
        () => { if (live) setRuntime(null); },
      );
    }
    return () => { live = false; };
  }, [ctx, cwd, adapterId, target?.profileId, !!target]);

  const assistantTurns = useMemo(
    () => messages.filter(m => m.role === 'assistant' && !m.steered),
    [messages],
  );
  const latest = assistantTurns.at(-1);

  const externalId = state.externalSessionId ?? state.agyConversationId;
  const running = useChatSessionStore(s => !!s.runningSessions[state.sessionId]);
  const metrics = useChatSessionStore(s => s.metricsBySession[state.sessionId]);

  useEffect(() => {
    if (!externalId || running || pi) return;
    void useChatSessionStore.getState().syncSessionFromDisk(state.sessionId, adapterId, externalId);
  }, [state.sessionId, adapterId, externalId, running, pi]);

  const snapshot = latest?.turnContext;
  const latestCalls = latest?.tools ?? [];
  const result = useGenerationPrompt(ctx, agy ? externalId : null, running, latest?.id, latestCalls.length);
  const generation = result && result !== 'error' ? result : null;

  const activeTools = generation?.tools ?? snapshot?.activeTools ?? [];
  const inactiveTools = useMemo(
    () => snapshot?.availableTools?.filter(t => !activeTools.includes(t)) ?? [],
    [snapshot?.availableTools, activeTools],
  );

  const assets = runtime?.assets ?? [];
  const mcpAssets = useMemo(() => assets.filter(a => a.kind === 'mcp'), [assets]);
  const ruleAssets = useMemo(
    () => assets.filter(a => a.kind === 'rule' && a.enabled && (a.scope === 'global' || a.scope === 'workspace')),
    [assets],
  );

  const collectReferences = (kind: 'rule' | 'skill', scope: ProjectReference['scope']) => {
    const files = (kind === 'rule' ? project?.instructions : project?.skills)?.filter(f =>
      f.scope === scope && (pi || (adapterId === 'agent-codex' && (
        (kind === 'skill' && /\/\.agents\/skills\//.test(f.path)) ||
        (scope === 'project' && (kind === 'rule' ? /^AGENTS(\.override)?\.md$/.test(f.label) : f.path.includes('/.codex/skills/')))
      )))) ?? [];
    const extras = assets.filter(a => a.kind === kind && (a.scope === 'workspace') === (scope === 'project')
      && !files.some(f => f.path === a.sourcePath));
    return { files, extras, count: files.length + extras.length };
  };

  const globalRules = collectReferences('rule', 'global');
  const projectRules = collectReferences('rule', 'project');
  const projectSkills = collectReferences('skill', 'project');
  const globalSkills = collectReferences('skill', 'global');

  const reveal = (targetPath: string) => void ctx.rpc.invoke('kernel:shell:show-in-finder', { targetPath });
  const toolsRef = useRef<HTMLElement>(null);
  const mcpRef = useRef<HTMLElement>(null);
  const folderName = (state.projectLabel || cwd.split('/').filter(Boolean).at(-1) || cwd).normalize('NFC');
  const adapterLabel = ADAPTER_LABELS[adapterId] || adapterId.replace('agent-', '');
  const [pinnedTurnIdx, setPinnedTurnIdx] = useState<number | null>(null);
  const [infoOpen, setInfoOpen] = useState(true);
  const [detailTab, setDetailTab] = useState<'context' | 'runs' | 'trace' | null>(null);
  const [workerTasks, setWorkerTasks] = useState<OrchestratorTaskRecord[]>([]);
  const [persistedRuns, setPersistedRuns] = useState<WorkflowRunLogItem[]>([]);
  const scrollFadeTimerRef = useRef<number | null>(null);

  const activeDelegationMode: OrchestrationMode =
    state.orchestrationMode === 'solo' || state.orchestrationMode === 'performance'
      ? state.orchestrationMode
      : 'efficiency';


  const [menu, setMenu] = useState<'model' | 'delegation' | 'workflow' | null>(null);
  const queued = useChatSessionStore(s => s.queuedPromptsBySession[state.sessionId]?.length);
  const locked = !!externalId || running || !!queued || messages.length > 0;

  const commit = (patch: Partial<ChatTabState>) => {
    setMenu(null);
    const layout = useLayoutStore.getState();
    for (const [groupId, group] of Object.entries(layout.groups)) {
      const tab = group.tabs.find(t => t.paneType === 'chat' && t.state?.sessionId === state.sessionId);
      if (!tab) continue;
      layout.updateTabState(groupId, tab.id, patch);
      if (patch.orchestrationMode) {
        void ctx.rpc.invoke(ORCHESTRATOR_RPC.SESSION_MODE_SET, {
          tabSessionId: state.sessionId, orchestrationMode: patch.orchestrationMode,
        }).catch(() => {});
      }
      break;
    }
  };

  const pickDirectory = async () => {
    const cwd = await ctx.rpc.invoke<string | null>('pane-chat:pickDirectory').catch(() => null);
    if (cwd) commit({ cwd, projectLabel: undefined });
  };
  const [workflows, setWorkflows] = useState<WorkflowRuleItem[]>([]);
  const activeWorkflow = workflows.find((w) => w.id === (state.workflowId || 'default'));

  useEffect(() => {
    const bridge = getDeskKernelBridge();
    if (!bridge) return;
    let revision = 0;
    const refresh = () => {
      const request = ++revision;
      void bridge.rpc.invoke<WorkflowRuleItem[]>(ORCHESTRATOR_RPC.WORKFLOWS_LIST)
        .then((list) => {
          if (request === revision && Array.isArray(list)) setWorkflows(list);
        })
        .catch(() => {});
    };
    const unsubscribe = bridge.bus.subscribe(ORCHESTRATOR_BUS.WORKFLOWS_UPDATED, refresh);
    refresh();
    return () => {
      revision++;
      unsubscribe();
    };
  }, []);


  useEffect(() => {
    setWorkerTasks([]);
    setPersistedRuns([]);
    const bridge = getDeskKernelBridge();
    if (!bridge || !state.sessionId) return;
    let alive = true;
    const refresh = () => {
      void bridge.rpc
        .invoke<OrchestratorTaskRecord[]>(ORCHESTRATOR_RPC.TASKS_LIST, {
          parentSessionId: state.sessionId,
          limit: 12,
        })
        .then((list) => {
          if (alive && Array.isArray(list)) setWorkerTasks(list);
        })
        .catch(() => {});
      void bridge.rpc
        .invoke<WorkflowRunLogItem[]>(ORCHESTRATOR_RPC.WORKFLOW_RUNS_LIST, {
          parentSessionId: state.sessionId,
          limit: 12,
        })
        .then((list) => {
          if (alive && Array.isArray(list)) setPersistedRuns(list);
        })
        .catch(() => {});
    };
    refresh();
    const off1 = bridge.bus.subscribe(ORCHESTRATOR_BUS.TASK_UPDATED, refresh);
    const off2 = bridge.bus.subscribe(ORCHESTRATOR_BUS.STATE_UPDATED, refresh);
    return () => {
      alive = false;
      off1();
      off2();
    };
  }, [state.sessionId]);

  useEffect(() => {
    return () => {
      if (scrollFadeTimerRef.current !== null) window.clearTimeout(scrollFadeTimerRef.current);
    };
  }, []);
  const effectiveIdx = pinnedTurnIdx !== null && pinnedTurnIdx < assistantTurns.length
    ? pinnedTurnIdx
    : assistantTurns.length - 1;
  const selectedTurn = effectiveIdx >= 0 ? assistantTurns[effectiveIdx] : undefined;

  const contextWindow = metrics?.contextWindow ?? 0;
  const usedPct = metrics && metrics.currentContext > 0
    ? Math.min(100, Math.max(1, Math.round(metrics.usedPct || (contextWindow > 0 ? (metrics.currentContext / contextWindow) * 100 : 0))))
    : 0;
  const cacheHitPct = metrics?.lastCacheHitPct ? Math.round(metrics.lastCacheHitPct) : 0;

  const mergedWorkerRows = useMemo(() => {
    const liveIds = new Set(workerTasks.map((t) => t.taskId));
    const liveRows = workerTasks.map((t) => ({
      taskId: t.taskId,
      role: t.role,
      agentId: (t as { agentId?: string }).agentId,
      model: t.model,
      status: t.status,
      duration: formatDuration(t.startedAtMs ?? t.createdAtMs, t.endedAtMs),
    }));
    const pastRows = persistedRuns
      .filter((r) => !liveIds.has(r.taskId))
      .map((r) => ({
        taskId: r.taskId,
        role: r.role as OrchestratorTaskRecord['role'],
        agentId: undefined as string | undefined,
        model: r.model,
        status: (r.status || 'completed') as OrchestratorTaskRecord['status'],
        duration: formatDurationMs(r.durationMs),
      }));
    return [...liveRows, ...pastRows].slice(0, 12);
  }, [workerTasks, persistedRuns]);

  const needsApproval = mergedWorkerRows.some(t => t.status === 'awaiting_user');
  const busy = running || mergedWorkerRows.some(t => t.status === 'running' || t.status === 'queued');
  const lastTask = mergedWorkerRows[0];
  const duration = lastTask?.duration ?? formatDuration(latest?.createdAt, latest?.endedAt);
  const workflowStatus = needsApproval ? <span className="text-[var(--warn,#d97706)]">승인 필요</span>
    : busy ? <span className="text-[var(--accent)]">● 실행 중</span>
    : lastTask?.status === 'stalled' ? '지연'
    : lastTask?.status === 'failed' ? '실패'
    : lastTask?.status === 'cancelled' ? '취소'
    : lastTask || duration ? [duration, '완료'].filter(Boolean).join(' · ')
    : '대기';

  const detailCategories = useMemo(() => {
    const totalCtx = metrics?.currentContext ?? 0;
    const win = metrics?.contextWindow ?? 0;
    const toolItems = activeTools.map((t) => ({ label: t }));
    const mcpItems = mcpAssets.map((a) => ({ label: a.name, meta: a.scope }));
    const toRefItems = (grp: { files: ProjectReference[]; extras: RuntimeContextAsset[] }) => [
      ...grp.files.map((f) => ({ label: f.label, meta: f.path })),
      ...grp.extras.map((e) => ({ label: e.name, meta: e.scope })),
    ];
    const ruleItems = [...toRefItems(globalRules), ...toRefItems(projectRules)];
    const skillItems = [...toRefItems(projectSkills), ...toRefItems(globalSkills)];
    const msgLen = (m: ChatMessage) =>
      typeof m.text === 'string'
        ? m.text.length
        : (m.blocks ?? []).reduce((s, b) => s + ('text' in b && typeof b.text === 'string' ? b.text.length : 0), 0);
    const msgItems = messages.slice(-12).map((m, idx) => ({
      label: `${m.role === 'user' ? '사용자' : '어시스턴트'} #${idx + 1}`,
      meta: `${msgLen(m).toLocaleString()}자`,
    }));
    const rawWeights = [
      { id: 'tools', name: '시스템 도구', color: '#4ade80', items: toolItems, weight: Math.max(0, toolItems.length * 320) },
      { id: 'rules', name: '지침 · 워크플로우', color: '#9ca3af', items: ruleItems, weight: Math.max(0, ruleItems.length * 600 + (state.workflowId ? 400 : 0)) },
      { id: 'mcp', name: 'MCP 서버', color: '#c084fc', items: mcpItems, weight: Math.max(0, mcpItems.length * 380) },
      { id: 'skills', name: '스킬', color: '#fbbf24', items: skillItems, weight: Math.max(0, skillItems.length * 140) },
      { id: 'messages', name: '메시지', color: '#818cf8', items: msgItems, weight: Math.max(0, messages.reduce((acc, m) => acc + Math.ceil(msgLen(m) / 3), 0)) },
    ];
    const weightSum = rawWeights.reduce((acc, w) => acc + w.weight, 0);
    return rawWeights.map((w): ContextCategory => {
      const estTokens = totalCtx > 0 && weightSum > 0
        ? Math.round((w.weight / weightSum) * totalCtx)
        : w.weight;
      const pct = win > 0 && estTokens > 0
        ? Math.min(100, (estTokens / win) * 100)
        : 0;
      return {
        id: w.id,
        name: w.name,
        count: w.items.length,
        color: w.color,
        estTokens,
        pct,
        items: w.items,
      };
    });
  }, [metrics, activeTools, mcpAssets, globalRules, projectRules, projectSkills, globalSkills, messages, state.workflowId]);

  return (
    <aside
      aria-label="세션 정보"
      className="w-[clamp(260px,22vw,308px)] shrink-0 h-full min-h-0 flex flex-col border-l border-[var(--border)] bg-[var(--sidebar)] text-[var(--fg)] text-[13px] overflow-x-hidden"
      onKeyDown={e => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          if (menu) setMenu(null);
          else close();
        }
      }}
    >
      <header className="app-drag h-11 px-4 shrink-0 flex items-center justify-between">
        <button type="button" className={row + ' -ml-2 app-no-drag font-semibold text-[13px] text-[var(--fg)]'} aria-expanded={infoOpen}
          onClick={() => setInfoOpen(!infoOpen)}>
          <span>정보</span>
          <ChevronDown size={13} strokeWidth={1.75} className={`shrink-0 text-[var(--muted)] transition-transform duration-150 ${infoOpen ? '' : '-rotate-90'}`} />
        </button>
        <button type="button" aria-label="패널 닫기" className={iconBtn + ' -mr-1.5'} onClick={close}><PanelRight size={15} /></button>
      </header>
      <div
        className="overflow-y-auto overflow-x-hidden scroll-thin min-h-0 flex-1"
        onScroll={({ currentTarget: el }) => {
          el.classList.add('is-scrolling');
          if (scrollFadeTimerRef.current !== null) window.clearTimeout(scrollFadeTimerRef.current);
          scrollFadeTimerRef.current = window.setTimeout(() => {
            el.classList.remove('is-scrolling');
            scrollFadeTimerRef.current = null;
          }, 700);
        }}
      >
        {infoOpen && (
          <div className="px-2 pb-3 space-y-0.5 text-[13px]">
            <button type="button" className={row + ' w-full'} title={cwd} onClick={pickDirectory}>
              <Folder size={15} strokeWidth={1.65} className="shrink-0 text-[var(--muted)]" />
              <span className="truncate">{folderName}</span>
            </button>
            <button type="button" className={row + ' w-full'} onClick={() => setMenu('model')}>
              <ProviderIcon adapterId={adapterId} size={15} tone="mono" className="text-[var(--muted)] shrink-0" title={adapterLabel} />
              <span className="truncate">{formatModelLabel(state.model)}</span>
              <span className={summary}>{MODE_LABELS[state.mode]}</span>
            </button>
            <div className="flex items-center min-w-0">
              <button type="button" className={row + ' shrink-0'} onClick={() => setMenu('delegation')}>
                <Users size={15} strokeWidth={1.65} className="shrink-0 text-[var(--muted)]" />
                <span>{DELEGATION_LABELS[activeDelegationMode]}</span>
              </button>
              <span className="text-[var(--muted)] select-none">·</span>
              <button type="button" className={row + ' min-w-0 flex-1'} onClick={() => setMenu('workflow')}>
                <span className="truncate">{activeWorkflow?.name || state.workflowId || '기본'}</span>
              </button>
            </div>
            <button type="button" className={row + ' w-full font-sans tabular-nums'} onClick={() => setDetailTab('context')}>
              <Activity size={15} strokeWidth={1.65} className="shrink-0 text-[var(--muted)]" />
              <span className="truncate">{fmtKo(metrics?.currentContext ?? 0)} 토큰 · {metrics?.tokPerSec?.toFixed(0) ?? '–'} tok/s · 캐시 {cacheHitPct}%</span>
            </button>
          </div>
        )}
        <div className="mx-4 border-t border-[var(--border)]" />
        <Disclosure
          title="컨텍스트"
          hint={
            <>
              {fmtKo(metrics?.currentContext ?? 0)} / {fmtKo(contextWindow)} ·{' '}
              <span className="text-[var(--fg)] font-medium">{usedPct}%</span>
            </>
          }
        >
          <div className="flex h-1.5 overflow-hidden rounded-full bg-[var(--surface-active)]">
            {detailCategories.map(c => <span key={c.id} style={{ width: c.pct + '%', background: c.color }} />)}
          </div>
          {detailCategories.map(c => (
            <div key={c.id} className="flex items-center gap-2 min-w-0">
              <span className="size-2 rounded-full shrink-0" style={{ background: c.color }} />
              <span className="truncate text-[var(--fg-soft)]">{c.name}</span>
              <span className={summary}>≈ {fmtKo(c.estTokens)} · {c.pct.toFixed(1)}%</span>
            </div>
          ))}
          <button type="button" className={miniBtn} onClick={() => setDetailTab('context')}>세부 항목 보기</button>
        </Disclosure>
        <div className="mx-4 border-t border-[var(--border)]" />
        <Disclosure title="워크플로우" hint={workflowStatus}>
          <div className="flex items-center gap-2 min-w-0">
            <span className="shrink-0 text-[var(--fg-soft)]">Lead</span>
            <span className="truncate text-[var(--fg)]">{formatModelLabel(state.model)}</span>
            <span className={summary}>
              {fmtKo(metrics?.currentContext ?? 0)} · 캐시 {cacheHitPct}%
            </span>
          </div>
          {mergedWorkerRows.map(t => (
            <div key={t.taskId} className="flex items-center gap-2 min-w-0">
              <span className="shrink-0 text-[var(--fg-soft)]">{roleDisplay(t)}</span>
              <span className="truncate text-[var(--fg)]">{formatModelLabel(t.model)}</span>
              <span className={summary}>
                {t.duration ? `${t.duration} ` : ''}
                {{ stalled: '지연', running: '실행 중', queued: '대기', awaiting_user: '승인 필요', completed: '완료', failed: '실패', cancelled: '취소' }[t.status] ?? t.status}
              </span>
            </div>
          ))}
          <div className="pt-1 flex items-center justify-end">
            <button type="button" className={miniBtn} onClick={() => setDetailTab('runs')}>판 이력 →</button>
          </div>
        </Disclosure>
      </div>

      {menu && (
        <div className="fixed inset-0 z-[1240] app-no-drag" onMouseDown={e => {
          if (e.target === e.currentTarget) setMenu(null);
        }}>
          <div role="dialog" aria-label={{ model: '모델 선택', delegation: '위임 방식', workflow: '워크플로우' }[menu]}
            className="absolute right-4 top-28 w-64 max-h-[65vh] overflow-y-auto rounded-xl border border-[var(--border)] bg-[var(--card)] p-2 shadow-xl">
            {menu === 'model' && <ModelMenu ctx={ctx} state={state} locked={locked} commit={commit} />}
            {menu === 'delegation' && (['solo', 'efficiency', 'performance'] as const).map(mode => (
              <button key={mode} type="button" className={row + ' w-full'}
                onClick={() => commit({ orchestrationMode: mode, orchestrationModePinned: true })}>
                {DELEGATION_LABELS[mode]} {mode === activeDelegationMode && <Check size={13} />}
              </button>
            ))}
            {menu === 'workflow' && (
              <>
                {workflows.map(w => (
                  <button key={w.id} type="button" className={row + ' w-full'} onClick={() => commit({ workflowId: w.id })}>
                    <span className="truncate">{w.name}</span>{w === activeWorkflow && <Check size={13} />}
                  </button>
                ))}
                <button type="button" className={row + ' w-full'} onClick={() => {
                  setMenu(null);
                  useShellNavStore.getState().setActiveRail('workflow');
                }}>워크플로우 설정 열기</button>
              </>
            )}
          </div>
        </div>
      )}
      {detailTab && (
        <ContextDetailModal
          metrics={metrics}
          categories={detailCategories}
          turnsCount={assistantTurns.length}
          workflowId={state.workflowId}
          initialTab={detailTab}
          onClose={() => setDetailTab(null)}
          traceView={selectedTurn ? (
            <div className="space-y-3">
              <div className="flex items-center justify-center gap-1">
                <button
                  type="button"
                  disabled={effectiveIdx <= 0}
                  aria-label="이전 턴"
                  onClick={() => setPinnedTurnIdx(Math.max(0, effectiveIdx - 1))}
                  className="grid size-6 place-items-center rounded text-[var(--muted)] hover:text-[var(--fg)] hover:bg-[var(--surface-active)] disabled:opacity-30 disabled:pointer-events-none cursor-pointer transition-colors"
                >
                  <ChevronLeft size={13} />
                </button>
                <span className="text-[11px] font-medium tabular-nums text-[var(--fg-soft)] px-1.5 min-w-[56px] text-center">
                  턴 {effectiveIdx + 1} / {assistantTurns.length}
                </span>
                <button
                  type="button"
                  disabled={effectiveIdx >= assistantTurns.length - 1}
                  aria-label="다음 턴"
                  onClick={() => {
                    const next = effectiveIdx + 1;
                    setPinnedTurnIdx(next >= assistantTurns.length - 1 ? null : next);
                  }}
                  className="grid size-6 place-items-center rounded text-[var(--muted)] hover:text-[var(--fg)] hover:bg-[var(--surface-active)] disabled:opacity-30 disabled:pointer-events-none cursor-pointer transition-colors"
                >
                  <ChevronRight size={13} />
                </button>
              </div>
              <TurnTimeline turn={selectedTurn} isLive={running && effectiveIdx === assistantTurns.length - 1} />
            </div>
          ) : (
            <p className="py-6 text-center text-[12px] text-[var(--muted)]">아직 표시할 실행 궤적이 없습니다.</p>
          )}
          promptView={
            <PromptTab
              ctx={ctx}
              state={state}
              pi={pi}
              agy={agy}
              externalId={externalId}
              generation={generation}
              result={result}
              latest={latest}
              snapshot={snapshot}
              ruleAssets={ruleAssets}
              activeTools={activeTools}
              inactiveTools={inactiveTools}
              mcpAssets={mcpAssets}
              runtime={runtime}
              profileId={target?.profileId}
              toolsRef={toolsRef}
              mcpRef={mcpRef}
            />
          }
          filesView={
            <FilesTab
              ctx={ctx}
              state={state}
              project={project}
              runtime={runtime}
              target={target}
              globalRules={globalRules}
              projectRules={projectRules}
              projectSkills={projectSkills}
              globalSkills={globalSkills}
              reveal={reveal}
            />
          }
        />
      )}
    </aside>
  );
}

function TurnTimeline({ turn, isLive }: { turn: ChatMessage; isLive: boolean }) {
  const thinking = extractThinkingText(turn);
  const tools = turn.tools ?? [];
  const duration = formatDuration(turn.createdAt, turn.endedAt);

  if (!thinking && tools.length === 0) {
    return (
      <div className="flex items-center justify-between gap-2 py-2 text-[11.5px] text-[var(--muted)]">
        <span>{isLive ? '응답을 생성하고 있습니다…' : '도구 호출 없이 바로 응답했습니다.'}</span>
        {duration && <span className="tabular-nums shrink-0 text-[10.5px]">{duration}</span>}
      </div>
    );
  }

  return (
    <div className="relative pl-5 space-y-1">
      {/* Vertical connected stem */}
      <span
        aria-hidden="true"
        className="absolute left-[7px] top-2.5 bottom-2.5 w-px bg-[var(--border-strong)]"
      />

      {thinking && <ThinkingStep text={thinking} />}

      {tools.map((tool, i) => (
        <ToolStep key={`${tool.id}-${i}`} tool={tool} />
      ))}

      {duration && (
        <div className="pt-1.5 flex items-center gap-1.5 text-[10.5px] text-[var(--muted)] tabular-nums">
          <span>총 소요 {duration}</span>
          {tools.length > 0 && <span>· 도구 {tools.length}회</span>}
        </div>
      )}
    </div>
  );
}

function ThinkingStep({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="relative">
      <span
        aria-hidden="true"
        className="absolute -left-5 top-[7px] grid size-[15px] place-items-center rounded-full bg-[var(--bg)] ring-1 ring-[var(--border-strong)]"
      >
        <Sparkles size={8.5} className="text-[var(--muted)]" />
      </span>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(v => !v)}
        className="w-full flex items-center gap-1.5 py-1 text-left cursor-pointer group outline-none"
      >
        <span className="text-[11.5px] font-medium text-[var(--fg-soft)] group-hover:text-[var(--fg)] transition-colors">
          추론 요약
        </span>
        <span className="text-[10px] tabular-nums text-[var(--muted)]">
          {formatCompactCount(text.length)}자
        </span>
        <ChevronRight
          size={11.5}
          className={`ml-auto text-[var(--muted)] transition-transform duration-150 ${open ? 'rotate-90' : ''}`}
        />
      </button>
      {open && (
        <div className="mt-1 mb-2 rounded-lg border border-[var(--border)] bg-[var(--bg)] p-2.5 max-h-44 overflow-y-auto scroll-thin">
          <pre className="whitespace-pre-wrap [overflow-wrap:anywhere] font-mono text-[10.5px] leading-[1.55] text-[var(--fg-soft)] select-text">
            {text}
          </pre>
        </div>
      )}
    </div>
  );
}

function ToolStep({ tool }: { tool: ToolCallItem }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const hasDetail = Boolean(tool.argsSummary?.trim() || tool.outputPreview?.trim());
  const dur = formatDuration(tool.startedAt, tool.endedAt);

  const statusColor =
    tool.status === 'error' ? 'var(--danger)' : tool.status === 'running' ? 'var(--accent)' : 'var(--ok)';

  const copyArgs = async (e: React.MouseEvent) => {
    e.stopPropagation();
    const content = [tool.argsSummary, tool.outputPreview].filter(Boolean).join('\n\n---\n\n');
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div className="relative">
      {/* Status Node */}
      <span
        aria-hidden="true"
        className="absolute -left-5 top-[7px] grid size-[15px] place-items-center rounded-full bg-[var(--bg)]"
        style={{
          boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${statusColor} 45%, transparent)`,
          color: statusColor,
        }}
      >
        {tool.status === 'running' ? (
          <Loader2 size={9} className="animate-spin" />
        ) : tool.status === 'error' ? (
          <AlertCircle size={9} />
        ) : (
          <Check size={9} strokeWidth={2.75} />
        )}
      </span>

      <button
        type="button"
        disabled={!hasDetail}
        aria-expanded={hasDetail ? open : undefined}
        onClick={() => hasDetail && setOpen(v => !v)}
        className={`w-full text-left py-1 outline-none ${hasDetail ? 'cursor-pointer group' : 'cursor-default'}`}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <span className="font-mono text-[11.5px] font-medium text-[var(--fg)] truncate group-hover:text-[var(--accent)] transition-colors">
            {tool.name}
          </span>
          {tool.deltaTokens != null && tool.deltaTokens > 0 && (
            <span className="shrink-0 text-[10px] tabular-nums text-[var(--muted)]">
              +{fmtKo(tool.deltaTokens)}
            </span>
          )}
          {dur && (
            <span className="ml-auto shrink-0 text-[10px] tabular-nums text-[var(--muted)]">{dur}</span>
          )}
          {hasDetail && (
            <ChevronRight
              size={11}
              className={`${dur ? '' : 'ml-auto'} shrink-0 text-[var(--muted)] transition-transform duration-150 ${open ? 'rotate-90' : ''}`}
            />
          )}
        </div>
        {!open && tool.argsSummary && (
          <p className="mt-0.5 text-[10.5px] font-mono text-[var(--muted)] truncate">
            {tool.argsSummary}
          </p>
        )}
      </button>

      {open && hasDetail && (
        <div className="mt-1 mb-2 rounded-lg border border-[var(--border)] bg-[var(--bg)] overflow-hidden">
          <div className="flex items-center justify-between px-2.5 py-1">
            <span className="text-[10px] font-medium text-[var(--muted)]">
              {tool.title || (tool.status === 'error' ? '오류 상세' : '입력 / 출력')}
            </span>
            <button type="button" onClick={copyArgs} className={miniBtn} title="복사">
              {copied ? <Check size={11} /> : <Copy size={11} />}
            </button>
          </div>
          <div className="p-2.5 space-y-2 max-h-52 overflow-y-auto scroll-thin">
            {tool.argsSummary && (
              <div>
                <p className="text-[9.5px] font-semibold uppercase tracking-[0.04em] text-[var(--muted)] mb-1">
                  Input
                </p>
                <pre className="whitespace-pre-wrap [overflow-wrap:anywhere] font-mono text-[10.5px] leading-[1.5] text-[var(--fg-soft)] select-text">
                  {tool.argsSummary}
                </pre>
              </div>
            )}
            {tool.outputPreview && (
              <div className={tool.argsSummary ? 'pt-2' : ''}>
                <p className="text-[9.5px] font-semibold uppercase tracking-[0.04em] text-[var(--muted)] mb-1">
                  Output
                </p>
                <pre
                  className="whitespace-pre-wrap [overflow-wrap:anywhere] font-mono text-[10.5px] leading-[1.5] select-text"
                  style={{ color: tool.status === 'error' ? 'var(--danger)' : 'var(--fg-soft)' }}
                >
                  {tool.outputPreview}
                </pre>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*                              Tab 2: 프롬프트                                */
/* -------------------------------------------------------------------------- */

function PromptTab({
  ctx,
  state,
  pi,
  agy,
  externalId,
  generation,
  result,
  latest,
  snapshot,
  ruleAssets,
  activeTools,
  inactiveTools,
  mcpAssets,
  runtime,
  profileId,
  toolsRef,
  mcpRef,
}: {
  ctx: Props['ctx'];
  state: ChatTabState;
  pi: boolean;
  agy: boolean;
  externalId: string | null;
  generation: AgyGenerationPrompt | null;
  result: AgyGenerationPrompt | null | 'error' | undefined;
  latest: ChatMessage | undefined;
  snapshot: ChatMessage['turnContext'];
  ruleAssets: RuntimeContextAsset[];
  activeTools: string[];
  inactiveTools: string[];
  mcpAssets: RuntimeContextAsset[];
  runtime: RuntimeAssetsProjection | null | undefined;
  profileId?: string;
  toolsRef: React.RefObject<HTMLElement | null>;
  mcpRef: React.RefObject<HTMLElement | null>;
}) {
  const [toolFilter, setToolFilter] = useState('');
  const [showInactive, setShowInactive] = useState(false);

  const filteredTools = useMemo(() => {
    const q = toolFilter.trim().toLowerCase();
    if (!q) return activeTools;
    return activeTools.filter(t => t.toLowerCase().includes(q));
  }, [activeTools, toolFilter]);

  const mcpSections = generation?.sections.filter(s => s.name === 'mcp_servers') ?? [];
  const hasMcp = mcpSections.length > 0
    || mcpAssets.length > 0
    || Boolean(snapshot && !snapshot.fromTranscript && snapshot.servers.length > 0);

  const hasPromptContent = Boolean(
    generation
    || agy
    || pi
    || snapshot?.systemPrompt
    || snapshot?.append
    || snapshot?.recordedMessages
    || snapshot?.directive
    || snapshot?.requestMetadata
    || ruleAssets.length > 0,
  );

  return (
    <div className="space-y-5">
      {/* System Prompt & Directives */}
      <section className="px-4 py-3.5 space-y-3" aria-label="시스템 프롬프트">
        <div className="flex items-center gap-2">
          <Terminal size={12.5} className="text-[var(--muted)] shrink-0" />
          <h4 className={sectionLabel}>시스템 프롬프트</h4>
          {generation && (
            <span className="ml-auto text-[10px] tabular-nums text-[var(--muted)]">
              요청 #{generation.generation}{generation.step != null ? ` · 단계 ${generation.step}` : ''}
            </span>
          )}
        </div>

        {generation ? (
          <GenerationPrompt key={externalId} record={generation} />
        ) : agy ? (
          <p className={subtle}>
            {!externalId
              ? '첫 요청이 저장되면 시스템 프롬프트 원문이 표시됩니다.'
              : result === undefined
                ? '반중력 요청 원문 읽는 중…'
                : result === 'error'
                  ? '요청 DB를 읽지 못했습니다. 새로고침해 주세요.'
                  : '이 세션의 최근 요청에 저장된 원문이 없습니다.'}
          </p>
        ) : null}

        <LocalPrompt ctx={ctx} state={state} snapshot={snapshot} />

        {!pi && !generation && (!agy || result !== undefined) && !snapshot?.systemPrompt && (
          <>
            {!agy && latest && <p className={subtle}>기록에 기본 프롬프트 전문은 없습니다.</p>}
            {!agy && !latest && !ruleAssets.length && (
              <p className={subtle}>첫 요청 후 기록된 지시문이 여기에 표시됩니다.</p>
            )}
            {ruleAssets.length > 0 && (
              <div className="space-y-1">
                <p className={subtle}>로컬 지침 파일 기준</p>
                {ruleAssets.map((rule, i) => (
                  <Reference
                    key={rule.sourcePath}
                    ctx={ctx}
                    cwd={state.cwd}
                    adapterId={state.adapterId}
                    profileId={profileId}
                    asset={rule}
                    expanded={i === 0 && !snapshot?.append}
                    file={{
                      path: rule.sourcePath,
                      label: rule.name,
                      scope: rule.scope === 'workspace' ? 'project' : 'global',
                    }}
                  />
                ))}
              </div>
            )}
          </>
        )}

        {snapshot?.requestMetadata && (
          <PromptText title="요청 환경 · 설정 원문" text={snapshot.requestMetadata} />
        )}

        {!hasPromptContent && (
          <p className={subtle}>표시할 프롬프트 정보가 없습니다.</p>
        )}
      </section>

      {/* 읽은 지침과 스킬 (non-zero only) */}
      {!!snapshot?.resources?.length && (
        <section className="px-4 py-3.5 space-y-2" aria-label="읽은 지침과 스킬">
          <div className="flex items-center gap-2">
            <BookOpen size={12.5} className="text-[var(--muted)] shrink-0" />
            <h4 className={sectionLabel}>읽은 리소스</h4>
            <span className="ml-auto text-[10.5px] tabular-nums text-[var(--muted)]">
              {snapshot.resources.length}
            </span>
          </div>
          <div className="space-y-1">
            {snapshot.resources.map((resource, i) => (
              <div key={i} className="flex items-center gap-2 py-0.5 min-w-0">
                <span className="shrink-0 rounded px-1.5 py-[1px] text-[10px] font-medium bg-[color-mix(in_srgb,var(--fg)_6%,transparent)] text-[var(--fg-soft)]">
                  {resource.scope === 'project' ? '프로젝트' : '전역'} · {resource.kind === 'skill' ? '스킬' : '지침'}
                </span>
                <span className="truncate text-[11.5px] text-[var(--fg)]">{resource.label}</span>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* 활성 도구 (non-zero only) */}
      {(activeTools.length > 0 || inactiveTools.length > 0) && (
        <section ref={toolsRef} className="px-4 py-3.5 space-y-2.5" aria-label="도구">
          <div className="flex items-center gap-2">
            <Wrench size={12.5} className="text-[var(--muted)] shrink-0" />
            <h4 className={sectionLabel}>{generation ? '포함된 도구' : '활성 도구'}</h4>
            <span className="ml-auto text-[10.5px] tabular-nums text-[var(--muted)]">
              {activeTools.length}
            </span>
          </div>

          {activeTools.length > 10 && (
            <label className="relative flex items-center">
              <Search size={12} className="absolute left-2 text-[var(--muted)] pointer-events-none" />
              <input
                type="search"
                value={toolFilter}
                onChange={e => setToolFilter(e.target.value)}
                placeholder="도구 필터…"
                aria-label="도구 이름 필터"
                className="w-full h-7 pl-7 pr-2 rounded-md border border-[var(--border)] bg-[var(--bg)] text-[11.5px] text-[var(--fg)] placeholder:text-[var(--placeholder)] outline-none focus:border-[var(--accent)]"
              />
            </label>
          )}

          <div className="flex flex-wrap gap-1">
            {filteredTools.map(t => (
              <code
                key={t}
                className="rounded-md border border-[var(--border)] bg-[var(--bg)] px-1.5 py-0.5 text-[10.5px] font-mono text-[var(--fg-soft)]"
              >
                {t}
              </code>
            ))}
            {toolFilter && filteredTools.length === 0 && (
              <p className={subtle}>일치하는 도구 없음</p>
            )}
          </div>

          {inactiveTools.length > 0 && (
            <div className="pt-1">
              <button
                type="button"
                aria-expanded={showInactive}
                onClick={() => setShowInactive(v => !v)}
                className="flex items-center gap-1 text-[11px] text-[var(--muted)] hover:text-[var(--fg-soft)] cursor-pointer transition-colors outline-none"
              >
                <ChevronRight
                  size={11}
                  className={`transition-transform duration-150 ${showInactive ? 'rotate-90' : ''}`}
                />
                <span>지연 로드 {inactiveTools.length}개</span>
              </button>
              {showInactive && (
                <div className="mt-2 flex flex-wrap gap-1">
                  {inactiveTools.map(t => (
                    <code
                      key={t}
                      className="rounded-md bg-[color-mix(in_srgb,var(--fg)_4%,transparent)] px-1.5 py-0.5 text-[10.5px] font-mono text-[var(--muted)]"
                    >
                      {t}
                    </code>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>
      )}

      {/* MCP 서버 */}
      {(hasMcp || (!pi && runtime === null)) && (
        <section ref={mcpRef} className="px-4 py-3.5 space-y-2.5" aria-label="MCP 서버">
          <div className="flex items-center gap-2">
            <Network size={12.5} className="text-[var(--muted)] shrink-0" />
            <h4 className={sectionLabel}>MCP 서버</h4>
            {(mcpAssets.length > 0 || (snapshot && !snapshot.fromTranscript && snapshot.servers.length > 0)) && (
              <span className="ml-auto text-[10.5px] tabular-nums text-[var(--muted)]">
                {mcpAssets.length || snapshot?.servers.length}
              </span>
            )}
          </div>

          {mcpSections.map(s => (
            <PromptText key={s.name} title="mcp_servers" text={s.text} />
          ))}

          {snapshot && !snapshot.fromTranscript && snapshot.servers.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {snapshot.servers.map(name => (
                <span
                  key={name}
                  className="inline-flex items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--bg)] px-1.5 py-0.5 text-[11px] font-mono text-[var(--fg-soft)]"
                >
                  <span className="size-1.5 rounded-full bg-[var(--ok)]" />
                  {name}
                </span>
              ))}
            </div>
          )}

          {!pi && mcpAssets.length > 0 && (
            <div className="space-y-1">
              {mcpAssets.map(item => {
                const statusColor = item.authIssue?.required || item.pendingNextSession
                  ? 'var(--warn)'
                  : item.enabled
                    ? 'var(--ok)'
                    : 'var(--muted)';
                const statusText = item.pendingNextSession
                  ? '다음 세션'
                  : !item.enabled
                    ? '꺼짐'
                    : item.authIssue?.required
                      ? '인증 필요'
                      : '활성';
                return (
                  <div key={item.id} title={item.sourcePath} className="flex items-center gap-2 py-0.5 min-w-0">
                    <span
                      className="size-1.5 shrink-0 rounded-full"
                      style={{ background: statusColor }}
                    />
                    <span className="truncate text-[11.5px] text-[var(--fg)]">{item.name}</span>
                    <span className="ml-auto shrink-0 text-[10.5px] text-[var(--muted)]">{statusText}</span>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}
    </div>
  );
}

function GenerationPrompt({ record }: { record: AgyGenerationPrompt }) {
  const [selected, setSelected] = useState('');
  const part = record.sections.find(s => s.name === selected);
  const displayText = part?.text ?? record.prompt;
  const displayTitle = part?.name ?? '전체 원문';

  return (
    <div className="space-y-2.5">
      {record.sections.length > 0 && (
        <div className="flex flex-wrap gap-1" role="tablist" aria-label="프롬프트 섹션">
          <button
            type="button"
            role="tab"
            aria-selected={!part}
            onClick={() => setSelected('')}
            className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium cursor-pointer transition-colors outline-none ${
              !part
                ? 'bg-[var(--fg)] text-[var(--bg)]'
                : 'bg-[color-mix(in_srgb,var(--fg)_6%,transparent)] text-[var(--fg-soft)] hover:text-[var(--fg)] hover:bg-[color-mix(in_srgb,var(--fg)_10%,transparent)]'
            }`}
          >
            <span>전체</span>
            <span className="tabular-nums opacity-70">{formatCompactCount(record.prompt.length)}</span>
          </button>
          {record.sections.map(s => {
            const active = part?.name === s.name;
            return (
              <button
                key={s.name}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setSelected(s.name)}
                className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium cursor-pointer transition-colors outline-none ${
                  active
                    ? 'bg-[var(--fg)] text-[var(--bg)]'
                    : 'bg-[color-mix(in_srgb,var(--fg)_6%,transparent)] text-[var(--fg-soft)] hover:text-[var(--fg)] hover:bg-[color-mix(in_srgb,var(--fg)_10%,transparent)]'
                }`}
              >
                <span className="truncate max-w-[140px]">{s.name}</span>
                <span className="tabular-nums opacity-70">{formatCompactCount(s.text.length)}</span>
              </button>
            );
          })}
        </div>
      )}
      <PromptText key={part?.name ?? '__all__'} title={displayTitle} text={displayText} />
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*                                Tab 3: 파일                                  */
/* -------------------------------------------------------------------------- */

interface ReferenceGroup {
  key: string;
  title: string;
  icon: LucideIcon;
  files: ProjectReference[];
  extras: RuntimeContextAsset[];
  count: number;
}

function FilesTab({
  ctx,
  state,
  project,
  runtime,
  target,
  globalRules,
  projectRules,
  projectSkills,
  globalSkills,
  reveal,
}: {
  ctx: Props['ctx'];
  state: ChatTabState;
  project: ProjectContext | null | undefined;
  runtime: RuntimeAssetsProjection | null | undefined;
  target: ReturnType<typeof inspectorTarget>;
  globalRules: { files: ProjectReference[]; extras: RuntimeContextAsset[]; count: number };
  projectRules: { files: ProjectReference[]; extras: RuntimeContextAsset[]; count: number };
  projectSkills: { files: ProjectReference[]; extras: RuntimeContextAsset[]; count: number };
  globalSkills: { files: ProjectReference[]; extras: RuntimeContextAsset[]; count: number };
  reveal: (path: string) => void;
}) {
  const { cwd, adapterId } = state;
  const [showEmpty, setShowEmpty] = useState(false);

  const groups: ReferenceGroup[] = [
    { key: 'project-rules', title: '프로젝트 지침', icon: BookOpen, ...projectRules },
    { key: 'global-rules', title: '전역 지침', icon: BookOpen, ...globalRules },
    { key: 'project-skills', title: '프로젝트 스킬', icon: Sparkles, ...projectSkills },
    { key: 'global-skills', title: '전역 스킬', icon: Sparkles, ...globalSkills },
  ];

  const depsCount = project?.dependencies.length ?? 0;
  const nonEmptyGroups = groups.filter(g => g.count > 0);
  const emptyGroups = groups.filter(g => g.count === 0);
  const showDepsByDefault = depsCount > 0;
  const emptyCount = emptyGroups.length + (showDepsByDefault ? 0 : 1);
  const dirs = [cwd, ...(state.addDirs ?? [])];

  return (
    <div className="space-y-5">
      {/* 프로젝트 파일 트리 (즉시 펼쳐진 상태) */}
      <section className="px-3 py-3.5 space-y-2" aria-label="프로젝트 파일">
        <div className="flex items-center justify-between px-1">
          <h4 className={sectionLabel}>프로젝트 파일</h4>
          <button
            type="button"
            onClick={() => reveal(cwd)}
            title={`Finder에서 보기 · ${cwd}`}
            className="inline-flex items-center gap-1 text-[10.5px] text-[var(--muted)] hover:text-[var(--accent)] cursor-pointer transition-colors"
          >
            <span>Finder</span>
            <ExternalLink size={10.5} />
          </button>
        </div>
        <div className="space-y-3">
          {dirs.map((dir, i) => (
            <div key={dir} className="space-y-1">
              <button
                type="button"
                onClick={() => reveal(dir)}
                title={`${dir}\nFinder에서 열기`}
                className="flex items-center gap-1.5 w-full px-1 py-0.5 text-left text-[11.5px] font-medium text-[var(--fg-soft)] hover:text-[var(--accent)] cursor-pointer transition-colors min-w-0"
              >
                <FolderOpen size={12.5} className="shrink-0 text-[var(--accent)]" />
                <span className="truncate">{i > 0 ? '추가 · ' : ''}{shortenHome(dir).normalize('NFC')}</span>
              </button>
              <div className="text-[12px]">
                <Directory ctx={ctx} cwd={dir} parts={[]} />
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* 지침 · 스킬 · 의존성 (non-zero만 기본 노출) */}
      {(nonEmptyGroups.length > 0 || showDepsByDefault || (showEmpty && emptyCount > 0)) && (
        <section className="space-y-5" aria-label="지침 스킬 의존성">
          {[...nonEmptyGroups, ...(showEmpty ? emptyGroups : [])].map(group => (
            <FlatGroup
              key={group.key}
              icon={group.icon}
              title={group.title}
              count={group.count}
              expanded={group.key === 'project-rules' && group.count > 0}
            >
              {group.files.map(file => (
                <Reference key={file.path} ctx={ctx} cwd={cwd} file={file} />
              ))}
              {group.extras.map(asset => (
                <Reference
                  key={asset.sourcePath}
                  ctx={ctx}
                  cwd={cwd}
                  adapterId={adapterId}
                  profileId={target?.profileId}
                  asset={asset}
                  file={{
                    path: asset.sourcePath,
                    label: asset.name,
                    scope: asset.scope === 'workspace' ? 'project' : 'global',
                  }}
                />
              ))}
              {group.count === 0 && (
                <p className={subtle}>
                  {project ? '발견된 파일 없음' : project === null ? '폴더 확인 실패' : '확인 중…'}
                </p>
              )}
            </FlatGroup>
          ))}

          {(showDepsByDefault || showEmpty) && (
            <FlatGroup icon={Boxes} title="의존성" count={project ? depsCount : undefined}>
              {project ? (
                <Dependencies ctx={ctx} cwd={cwd} data={project} />
              ) : project === null ? (
                <p className={subtle}>조회 실패</p>
              ) : (
                <p className={subtle}>확인 중…</p>
              )}
            </FlatGroup>
          )}
        </section>
      )}

      {/* Discreet footer toggle for empty groups */}
      {project !== undefined && emptyCount > 0 && (
        <div className="px-4 py-2.5 flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setShowEmpty(v => !v)}
            className="text-[11px] text-[var(--muted)] hover:text-[var(--fg-soft)] cursor-pointer transition-colors outline-none"
          >
            {showEmpty ? '비어 있는 항목 숨기기' : `비어 있는 항목 ${emptyCount}개 보기`}
          </button>
          {adapterId !== 'agent-pi' && runtime === null && (
            <span className="text-[10.5px] text-[var(--muted)] opacity-75">계정 설정 미확인</span>
          )}
        </div>
      )}

      {project?.notes && project.notes.length > 0 && (
        <div className="px-4 py-2.5 space-y-1">
          {project.notes.map(note => (
            <p key={note} className={subtle}>{note}</p>
          ))}
        </div>
      )}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*                            Shared UI Primitives                            */
/* -------------------------------------------------------------------------- */

function FlatGroup({
  icon: Icon,
  title,
  count,
  expanded,
  children,
}: {
  icon: LucideIcon;
  title: string;
  count?: number;
  expanded?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(!!expanded);
  const empty = count === 0;
  return (
    <div>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(v => !v)}
        className="flex items-center w-full h-9 gap-2 px-4 text-left cursor-pointer transition-colors hover:bg-[color-mix(in_srgb,var(--fg)_3.5%,transparent)] outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent)]/40"
      >
        <ChevronRight
          size={12}
          className={`shrink-0 text-[var(--muted)] transition-transform duration-150 ${open ? 'rotate-90' : ''}`}
        />
        <Icon size={13} className={`shrink-0 ${empty ? 'text-[var(--muted)] opacity-60' : 'text-[var(--fg-soft)]'}`} />
        <span className={`truncate text-[12px] font-medium ${empty ? 'text-[var(--muted)]' : 'text-[var(--fg)]'}`}>
          {title}
        </span>
        {count != null && (
          <span className="ml-auto shrink-0 text-[10.5px] tabular-nums text-[var(--muted)]">
            {count}
          </span>
        )}
      </button>
      {open && (
        <div className="px-4 pb-3 pt-1 space-y-1 text-[11.5px] text-[var(--fg-soft)] [overflow-wrap:anywhere]">
          {children}
        </div>
      )}
    </div>
  );
}

function PromptText({ title, text }: { title: string; text: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [copied, setCopied] = useState<'ok' | 'err' | null>(null);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied('ok');
    } catch {
      setCopied('err');
    }
    setTimeout(() => setCopied(null), 1500);
  };

  const approxTokens = Math.max(1, Math.round(text.length / 3.8));
  const preClass = 'select-text whitespace-pre-wrap [overflow-wrap:anywhere] scroll-thin overflow-auto font-mono text-[var(--fg)]';

  return (
    <>
      <div className="rounded-lg border border-[var(--border)] bg-[var(--bg)] overflow-hidden">
        <div className="flex items-center gap-1.5 h-8 px-2.5 bg-[color-mix(in_srgb,var(--fg)_2.5%,var(--bg))]">
          <span className="text-[11px] font-medium text-[var(--fg-soft)] truncate">{title}</span>
          <span className="ml-auto shrink-0 text-[10px] tabular-nums text-[var(--muted)]">
            {formatCompactCount(text.length)}자 · ~{fmtKo(approxTokens)}
          </span>
          <button type="button" className={miniBtn} title="원문 복사" aria-label="원문 복사" onClick={copy}>
            {copied === 'ok' ? (
              <>
                <Check size={11} className="text-[var(--ok)]" />
                <span>복사됨</span>
              </>
            ) : copied === 'err' ? (
              <span>실패</span>
            ) : (
              <Copy size={11.5} />
            )}
          </button>
          <button
            type="button"
            className={miniBtn}
            title="크게 보기"
            aria-label="크게 보기"
            onClick={() => dialog.current?.showModal()}
          >
            <Maximize2 size={11.5} />
          </button>
        </div>
        <pre className={preClass + ' text-[11px] leading-[1.6] max-h-64 p-2.5'}>{text}</pre>
      </div>

      <dialog
        ref={dialog}
        aria-label={title}
        onKeyDown={e => e.stopPropagation()}
        onClick={e => {
          if (e.target === e.currentTarget) e.currentTarget.close();
        }}
        className="m-auto w-[min(860px,90vw)] rounded-xl border border-[var(--border-strong)] bg-[var(--card)] text-[var(--fg)] p-0 overflow-hidden backdrop:bg-black/45 backdrop:backdrop-blur-[2px]"
        style={{ boxShadow: 'var(--shadow-popover)' }}
      >
        <div className="flex items-center gap-2 px-4 h-11 bg-[var(--bg)]">
          <span className="text-[13px] font-semibold text-[var(--fg)] truncate">{title}</span>
          <span className="ml-auto shrink-0 text-[11px] tabular-nums text-[var(--muted)]">
            {formatCompactCount(text.length)}자 · ~{fmtKo(approxTokens)} tok
          </span>
          <button type="button" className={miniBtn} title="원문 복사" aria-label="원문 복사" onClick={copy}>
            {copied === 'ok' ? (
              <>
                <Check size={12} className="text-[var(--ok)]" />
                <span>복사됨</span>
              </>
            ) : (
              <Copy size={12.5} />
            )}
          </button>
          <button type="button" className={iconBtn} aria-label="닫기" onClick={() => dialog.current?.close()}>
            <X size={14.5} />
          </button>
        </div>
        <pre className={preClass + ' text-[12px] leading-[1.68] p-5 max-h-[75vh] bg-[var(--bg)]'}>{text}</pre>
      </dialog>
    </>
  );
}

function LocalPrompt({ ctx, state, snapshot }: Pick<Props, 'ctx' | 'state'> & { snapshot?: ChatMessage['turnContext'] }) {
  const { adapterId, cwd, model, effort, mode, addDirs, piHarness } = state;
  const [preview, setPreview] = useState<string | null>();
  const needsPreview = adapterId === 'agent-pi' && !snapshot?.systemPrompt;

  useEffect(() => {
    if (!needsPreview) return;
    let live = true;
    setPreview(undefined);
    void ctx.rpc.invoke<string>('agent-pi:prompt.preview', { cwd, model, effort, mode, addDirs, piHarness })
      .then(text => { if (live) setPreview(text); }, () => { if (live) setPreview(null); });
    return () => { live = false; };
  }, [ctx, needsPreview, cwd, model, effort, mode, addDirs, piHarness]);

  return (
    <>
      {snapshot?.systemPrompt ? (
        <PromptText
          title={adapterId === 'agent-codex'
            ? 'Codex 세션 기본 지침'
            : adapterId === 'agent-claude'
              ? 'Claude 요청 원문'
              : 'Pi 요청 원문'}
          text={snapshot.systemPrompt}
        />
      ) : needsPreview ? (
        preview ? (
          <PromptText title="Pi 미리보기 · 현재 설정" text={preview} />
        ) : (
          <p className={subtle}>{preview === null ? 'Pi 미리보기를 불러오지 못했습니다.' : 'Pi 원문 생성 중…'}</p>
        )
      ) : null}
      {adapterId !== 'agent-pi' && snapshot?.append && <PromptText title="앱 추가 지침" text={snapshot.append} />}
      {snapshot?.recordedMessages && <PromptText title="응답 전 시스템 메시지" text={snapshot.recordedMessages} />}
      {snapshot?.directive && <PromptText title="이번 요청의 추가 지시" text={snapshot.directive} />}
    </>
  );
}

function Reference({
  ctx,
  cwd,
  file,
  asset,
  adapterId,
  profileId,
  expanded,
}: {
  ctx: Props['ctx'];
  cwd: string;
  file: ProjectReference;
  asset?: RuntimeContextAsset;
  adapterId?: string;
  profileId?: string;
  expanded?: boolean;
}) {
  const [open, setOpen] = useState(!!expanded);
  const [text, setText] = useState<string | null>();

  useEffect(() => {
    if (!open) return;
    let live = true;
    setText(undefined);
    const request = asset && adapterId
      ? ctx.rpc.invoke<string>(agentRpc(adapterId, 'assets.read'), { cwd, profileId, file: file.path, id: asset.id })
      : ctx.rpc.invoke<string>(PROJECT_REFERENCE, { cwd, file: file.path });
    void request.then(
      value => { if (live) setText(value); },
      () => { if (live) setText(null); },
    );
    return () => { live = false; };
  }, [ctx, cwd, file.path, open, asset?.id, adapterId, profileId]);

  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-1 rounded-md px-1 -mx-1 hover:bg-[var(--surface-active)] transition-colors">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen(v => !v)}
          title={file.path}
          className="flex w-full items-center gap-1.5 py-1 text-left min-w-0 cursor-pointer text-[var(--fg)] hover:text-[var(--accent)] outline-none"
        >
          <ChevronRight
            size={11.5}
            className={`shrink-0 text-[var(--muted)] transition-transform duration-150 ${open ? 'rotate-90' : ''}`}
          />
          <span className="truncate font-medium text-[11.5px]">{file.label.normalize('NFC')}</span>
          {asset && !asset.enabled && (
            <span className="shrink-0 rounded px-1 py-[1px] text-[9.5px] bg-[color-mix(in_srgb,var(--fg)_6%,transparent)] text-[var(--muted)]">
              꺼짐
            </span>
          )}
          {file.path.endsWith('/SKILL.md') && (
            <span className="ml-auto shrink-0 text-[10px] text-[var(--muted)]">
              {file.path.split('/skills/')[0].split('/').at(-1)}
            </span>
          )}
        </button>
        <button
          type="button"
          className={miniBtn + ' shrink-0'}
          title={`Finder에서 보기 · ${file.path}`}
          onClick={() => void ctx.rpc.invoke('kernel:shell:show-in-finder', { targetPath: file.path })}
        >
          <FileText size={11.5} />
        </button>
      </div>
      {open && asset && (
        <p className={subtle + ' select-text break-all'}>
          {asset.sourcePath}{asset.realPath && asset.realPath !== asset.sourcePath && ' → ' + asset.realPath}
        </p>
      )}
      {open && (
        text ? (
          <PromptText title={file.label.normalize('NFC')} text={text} />
        ) : (
          <p className={subtle}>
            {text === null ? '파일 경로와 크기(512 KiB 이하)를 확인하세요.' : text === '' ? '빈 파일' : '읽는 중…'}
          </p>
        )
      )}
    </div>
  );
}
