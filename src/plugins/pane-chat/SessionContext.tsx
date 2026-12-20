import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity, AlertCircle, BookOpen, Boxes, Check, ChevronDown, ChevronLeft, ChevronRight, Copy,
  ExternalLink, FileText, Folder, FolderOpen, Layers, ListTree, Maximize2, Network, PanelRight,
  RefreshCw, Search, Sparkles, Terminal, Users, Workflow, Wrench, X, Loader2, type LucideIcon,
} from 'lucide-react';
import { ContextDetailModal, type ContextCategory } from './ContextDetailModal';
import { getDeskKernelBridge, usePluginConfigStore, type RuntimeAssetsProjection, type RuntimeContextAsset } from '../../kernel/client';
import {
  ORCHESTRATOR_BUS,
  ORCHESTRATOR_RPC,
  type OrchestratorTaskRecord,
} from '../agent-orchestrator/types';
import {
  formatModelEntryLabel,
  resolveEffectiveWorkflowPreset,
  type WorkflowHubConfig,
  type WorkflowRuleItem,
} from '../workflow-hub/workflowTypes';
import { ProviderIcon } from '../../components/ProviderIcon';
import { agentRpc } from '../../shared/agentProtocol';
import { PI_HARNESS_MODES } from '../../shared/piHarness';
import type { ChatMessage, ToolCallItem } from '../../shared/types';
import { useShellNavStore } from '../../store/shellNavStore';
import { fmtKo, shortModelLabel } from '../../utils/formatKo';
import { AGY_RPC, type AgyGenerationPrompt } from '../agent-agy/types';
import { Dependencies, Directory } from '../pane-launcher/ProjectOverview';
import { PROJECT_CONTEXT, PROJECT_REFERENCE, type ProjectContext, type ProjectReference } from '../pane-launcher/types';
import { inspectorTarget } from '../runtime-context-inspector/target';
import type { ChatPaneViewProps } from './ChatPaneView';
import { useChatSessionStore, type ChatTabState } from './chatStore';

type InspectorTab = 'overview' | 'prompt' | 'files';

const subtle = 'text-[11px] leading-[1.45] text-[var(--muted)]';
const sectionLabel = 'text-[10.5px] font-semibold tracking-[0.02em] text-[var(--muted)]';
const iconBtn =
  'app-no-drag grid size-7 place-items-center rounded-md cursor-pointer transition-colors hover:bg-[var(--surface-active)] text-[var(--muted)] hover:text-[var(--fg)] outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/40';
const miniBtn =
  'app-no-drag inline-flex items-center justify-center gap-1 h-6 min-w-6 px-1.5 rounded-md cursor-pointer transition-colors hover:bg-[var(--surface-active)] text-[var(--muted)] hover:text-[var(--fg)] text-[10.5px] font-medium outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/40';

const ADAPTER_LABELS: Record<string, string> = {
  'agent-agy': '반중력',
  'agent-claude': 'Claude',
  'agent-codex': 'Codex',
  'agent-pi': 'Pi',
};

const MODE_LABELS: Record<string, string> = {
  turbo: '터보',
  auto: '자동',
  'accept-edits': '편집 허용',
  plan: '계획',
  strict: '엄격',
};

const EFFORT_LABELS: Record<string, string> = {
  low: '낮음',
  medium: '보통',
  high: '높음',
  xhigh: '최고',
  max: '최대',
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

function formatDuration(startedAt?: number, endedAt?: number): string | null {
  if (!startedAt || !endedAt || endedAt < startedAt) return null;
  const ms = endedAt - startedAt;
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1).replace(/\.0$/, '')}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m ${s}s`;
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

const TABS: { id: InspectorTab; label: string }[] = [
  { id: 'overview', label: '개요' },
  { id: 'prompt', label: '프롬프트' },
  { id: 'files', label: '파일' },
];

type Props = { ctx: ChatPaneViewProps['ctx']; state: ChatTabState; messages: ChatMessage[]; close: () => void };

export default function SessionContext({ close, ...props }: Props & { top?: boolean }) {
  const [revision, refresh] = useState(0);
  const [activeTab, setActiveTab] = useState<InspectorTab>('overview');
  const [focusSection, setFocusSection] = useState<string | null>(null);

  const running = useChatSessionStore(s => !!s.runningSessions[props.state.sessionId]);
  const turnCount = useMemo(
    () => props.messages.filter(m => m.role === 'assistant' && !m.steered).length,
    [props.messages],
  );

  const jumpTo = (tab: InspectorTab, section?: string) => {
    setActiveTab(tab);
    if (section) setFocusSection(section);
  };

  return (
    <aside
      aria-label="X-Ray 세션 인스펙터"
      className="w-[clamp(284px,24.5vw,368px)] shrink-0 h-full min-h-0 flex flex-col border-l border-[var(--border)] bg-[var(--sidebar)] text-[var(--fg)] text-[12.5px]"
      onKeyDown={e => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          close();
        }
      }}
    >
      {/* Header */}
      <header className="h-11 app-drag flex items-center gap-1.5 pl-4 pr-2 shrink-0 border-b border-[var(--border)] bg-[var(--sidebar)]">
        <span className="relative flex size-2 shrink-0" aria-hidden="true">
          {running && (
            <span
              className="absolute inline-flex h-full w-full animate-ping rounded-full opacity-60"
              style={{ background: 'var(--accent)' }}
            />
          )}
          <span
            className="relative inline-flex size-2 rounded-full transition-colors"
            style={{
              background: running
                ? 'var(--accent)'
                : turnCount > 0
                  ? 'var(--ok)'
                  : 'color-mix(in srgb, var(--muted) 45%, transparent)',
            }}
          />
        </span>
        <h3 className="text-[12.5px] font-semibold tracking-[-0.015em] text-[var(--fg)]">X-Ray</h3>
        {running ? (
          <span
            className="shrink-0 rounded-full px-1.5 py-[1px] text-[10px] font-medium leading-[1.4]"
            style={{
              background: 'color-mix(in srgb, var(--accent) 13%, transparent)',
              color: 'var(--accent)',
            }}
          >
            실행 중
          </span>
        ) : turnCount > 0 ? (
          <span className="shrink-0 rounded-full px-1.5 py-[1px] text-[10px] font-medium leading-[1.4] tabular-nums bg-[color-mix(in_srgb,var(--fg)_6%,transparent)] text-[var(--muted)]">
            턴 {turnCount}
          </span>
        ) : null}
        <div className="ml-auto flex items-center gap-0.5">
          <button
            type="button"
            className={iconBtn}
            title="새로고침"
            aria-label="X-Ray 새로고침"
            onClick={() => refresh(v => v + 1)}
          >
            <RefreshCw size={13} />
          </button>
          <button
            type="button"
            className={iconBtn}
            title="인스펙터 닫기"
            aria-label="X-Ray 닫기"
            onClick={close}
          >
            <PanelRight size={14} />
          </button>
        </div>
      </header>

      {/* 3-Tab Underline Bar */}
      <nav
        role="tablist"
        aria-label="X-Ray 탭"
        className="flex items-stretch gap-1 px-3 h-9 shrink-0 border-b border-[var(--border)] bg-[var(--sidebar)]"
      >
        {TABS.map(tab => {
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => {
                setActiveTab(tab.id);
                setFocusSection(null);
              }}
              className={`app-no-drag relative px-2.5 flex items-center text-[12px] cursor-pointer transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent)]/40 ${
                active
                  ? 'font-semibold text-[var(--fg)]'
                  : 'font-medium text-[var(--muted)] hover:text-[var(--fg-soft)]'
              }`}
            >
              {tab.label}
              {active && (
                <span
                  aria-hidden="true"
                  className="absolute inset-x-1.5 bottom-0 h-[1.5px] rounded-full bg-[var(--fg)]"
                />
              )}
            </button>
          );
        })}
      </nav>

      {/* Body */}
      <InspectorBody
        key={revision}
        {...props}
        activeTab={activeTab}
        focusSection={focusSection}
        onClearFocus={() => setFocusSection(null)}
        onJump={jumpTo}
      />
    </aside>
  );
}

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

function InspectorBody({
  ctx,
  state,
  messages,
  activeTab,
  focusSection,
  onClearFocus,
  onJump,
}: Omit<Props, 'close'> & {
  activeTab: InspectorTab;
  focusSection: string | null;
  onClearFocus: () => void;
  onJump: (tab: InspectorTab, section?: string) => void;
}) {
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

  const totalRulesCount = globalRules.count + projectRules.count;
  const totalSkillsCount = projectSkills.count + globalSkills.count;
  const mcpCount = mcpAssets.length > 0
    ? mcpAssets.length
    : (snapshot && !snapshot.fromTranscript ? snapshot.servers.length : 0);
  const depsCount = project?.dependencies.length ?? 0;
  const resourcesCount = snapshot?.resources?.length ?? 0;

  const reveal = (targetPath: string) => void ctx.rpc.invoke('kernel:shell:show-in-finder', { targetPath });

  // Focus-scroll helper when jumping from Overview chips
  const scrollRef = useRef<HTMLDivElement>(null);
  const toolsRef = useRef<HTMLElement>(null);
  const mcpRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (activeTab !== 'prompt' || !focusSection) return;
    const node = focusSection === 'tools' ? toolsRef.current : focusSection === 'mcp' ? mcpRef.current : null;
    if (node) node.scrollIntoView({ behavior: 'smooth', block: 'start' });
    onClearFocus();
  }, [activeTab, focusSection, onClearFocus]);

  useEffect(() => {
    if (scrollRef.current && !focusSection) scrollRef.current.scrollTop = 0;
  }, [activeTab]);

  // Display metadata
  const folderName = (state.projectLabel || cwd.split('/').filter(Boolean).at(-1) || cwd).normalize('NFC');
  const adapterLabel = ADAPTER_LABELS[adapterId] || adapterId.replace('agent-', '');
  const modeLabel = pi && state.mode === 'auto' ? '승인 요청'
    : pi && state.mode === 'strict' ? '읽기 전용'
    : MODE_LABELS[state.mode] || state.mode;
  const rawModel = state.model && state.model !== 'default' ? state.model : '';
  const modelLabel = rawModel ? shortModelLabel(rawModel) : '기본 모델';
  const effortLabel = state.effort && state.effort !== 'default'
    ? (EFFORT_LABELS[state.effort] || state.effort)
    : null;
  const agyProfile = agy && state.agentProfile && state.agentProfile !== 'default' ? state.agentProfile : null;
  const piHarnessLabel = pi && state.piHarness
    ? PI_HARNESS_MODES.find(m => m.id === state.piHarness)?.label
    : null;
  const delegationLabel = !pi && state.orchestrationMode
    ? DELEGATION_LABELS[state.orchestrationMode] || state.orchestrationMode
    : null;

  return (
    <div ref={scrollRef} className="overflow-y-auto scroll-thin flex-1 min-h-0">
      {activeTab === 'overview' && (
        <OverviewTab
          state={state}
          cwd={cwd}
          folderName={folderName}
          adapterId={adapterId}
          adapterLabel={adapterLabel}
          modelLabel={modelLabel}
          rawModel={rawModel}
          modeLabel={modeLabel}
          effortLabel={effortLabel}
          delegationLabel={delegationLabel}
          agyProfile={agyProfile}
          piHarnessLabel={piHarnessLabel}
          metrics={metrics}
          assistantTurns={assistantTurns}
          running={running}
          counts={{
            tools: activeTools.length,
            mcp: mcpCount,
            rules: totalRulesCount,
            skills: totalSkillsCount,
            deps: depsCount,
            resources: resourcesCount,
          }}
          detailCategories={(() => {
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
          })()}
          reveal={reveal}
          onJump={onJump}
        />
      )}

      {activeTab === 'prompt' && (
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
      )}

      {activeTab === 'files' && (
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
      )}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*                               Tab 1: 개요                                  */
/* -------------------------------------------------------------------------- */

function OverviewTab({
  state,
  cwd,
  folderName,
  adapterId,
  adapterLabel,
  modelLabel,
  rawModel,
  modeLabel,
  effortLabel,
  delegationLabel,
  agyProfile,
  piHarnessLabel,
  metrics,
  assistantTurns,
  running,
  counts,
  detailCategories,
  reveal,
  onJump,
}: {
  state: ChatTabState;
  cwd: string;
  folderName: string;
  adapterId: string;
  adapterLabel: string;
  modelLabel: string;
  rawModel: string;
  modeLabel: string;
  effortLabel: string | null;
  delegationLabel: string | null;
  agyProfile: string | null;
  piHarnessLabel: string | null | undefined;
  metrics: ReturnType<typeof useChatSessionStore.getState>['metricsBySession'][string] | undefined;
  assistantTurns: ChatMessage[];
  running: boolean;
  counts: { tools: number; mcp: number; rules: number; skills: number; deps: number; resources: number };
  detailCategories: readonly ContextCategory[];
  reveal: (path: string) => void;
  onJump: (tab: InspectorTab, section?: string) => void;
}) {
  // Scrubbing state: null means follow the latest turn automatically.
  const [pinnedTurnIdx, setPinnedTurnIdx] = useState<number | null>(null);
  const [infoOpen, setInfoOpen] = useState(true);
  const [ctxOpen, setCtxOpen] = useState(true);
  const [wfOpen, setWfOpen] = useState(true);
  const [detailTab, setDetailTab] = useState<'context' | 'runs' | null>(null);
  const [workerTasks, setWorkerTasks] = useState<OrchestratorTaskRecord[]>([]);
  const workflowHub = usePluginConfigStore(
    (s) => s.configsByPlugin['agent-orchestrator']?.workflowHub
  ) as WorkflowHubConfig | undefined;
  const [workflows, setWorkflows] = useState<WorkflowRuleItem[]>([]);
  const activeWorkflow = workflows.find((w) => w.id === (state.workflowId || 'default'));
  const activeAgents = resolveEffectiveWorkflowPreset(activeWorkflow, workflowHub).agents.filter((a) => a.enabled);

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
  const effectiveIdx = pinnedTurnIdx !== null && pinnedTurnIdx < assistantTurns.length
    ? pinnedTurnIdx
    : assistantTurns.length - 1;
  const selectedTurn = effectiveIdx >= 0 ? assistantTurns[effectiveIdx] : undefined;

  const contextWindow = metrics?.contextWindow ?? 0;
  const usedPct = metrics && metrics.currentContext > 0
    ? Math.min(100, Math.max(1, Math.round(metrics.usedPct || (contextWindow > 0 ? (metrics.currentContext / contextWindow) * 100 : 0))))
    : 0;
  const barColor = usedPct >= 90 ? 'var(--danger)' : usedPct >= 75 ? 'var(--warn)' : 'var(--accent)';
  const cacheHitPct = metrics?.lastCacheHitPct ? Math.round(metrics.lastCacheHitPct) : 0;

  const allChips: { key: string; label: string; count: number; tab: InspectorTab; section?: string }[] = [
    { key: 'tools', label: '도구', count: counts.tools, tab: 'prompt', section: 'tools' },
    { key: 'mcp', label: 'MCP', count: counts.mcp, tab: 'prompt', section: 'mcp' },
    { key: 'resources', label: '읽은 리소스', count: counts.resources, tab: 'prompt' },
    { key: 'rules', label: '지침', count: counts.rules, tab: 'files' },
    { key: 'skills', label: '스킬', count: counts.skills, tab: 'files' },
    { key: 'deps', label: '의존성', count: counts.deps, tab: 'files' },
  ];
  const activeChips = allChips.filter(c => c.count > 0);

  const workflowPrimary = delegationLabel || piHarnessLabel || (agyProfile ? agyProfile : null);
  const activeWorkflowLabel = activeWorkflow?.name
    || state.workflowId || 'Default';

  return (
    <div className="divide-y divide-[var(--border)]">
      {/* Mixdog-faithful Flat Info Section */}
      <section className="px-4 py-3.5 space-y-2.5" aria-label="세션 정보">
        <button
          type="button"
          onClick={() => setInfoOpen((v) => !v)}
          className="flex items-center gap-1 text-[12px] font-semibold text-[var(--fg)] cursor-pointer"
        >
          <span>정보</span>
          <ChevronDown
            size={12}
            className={`text-[var(--muted)] transition-transform ${infoOpen ? '' : '-rotate-90'}`}
          />
        </button>

        {infoOpen && (
          <div className="space-y-2 text-[12px]">
            {/* 프로젝트 */}
            <button
              type="button"
              onClick={() => reveal(cwd)}
              title={`${cwd}\n클릭하여 Finder에서 열기`}
              className="w-full flex items-center gap-2.5 min-w-0 cursor-pointer text-[var(--fg-soft)] hover:text-[var(--fg)] transition-colors text-left"
            >
              <Folder size={13.5} className="shrink-0 text-[var(--muted)]" />
              <span className="truncate">{folderName}</span>
            </button>

            {/* 엔진 · 모델 */}
            <div className="flex items-center gap-2.5 min-w-0 text-[var(--fg-soft)]" title={rawModel || adapterLabel}>
              <ProviderIcon adapterId={adapterId} size={13.5} tone="brand" title={adapterLabel} />
              <span className="truncate text-[var(--fg)] font-medium">{modelLabel}</span>
              <span className="shrink-0 text-[11px] text-[var(--muted)]">
                {effortLabel || modeLabel}
              </span>
            </div>

            {/* 위임 방식 + 워크플로우 */}
            <button
              type="button"
              onClick={() => useShellNavStore.getState().setActiveRail('workflow')}
              title="워크플로우 설정 열기"
              className="w-full flex items-center gap-2.5 min-w-0 cursor-pointer text-[var(--fg-soft)] hover:text-[var(--fg)] transition-colors text-left"
            >
              <Users size={13.5} className="shrink-0 text-[var(--muted)]" />
              <span className="truncate">{workflowPrimary || '효율'}</span>
              <span className="text-[var(--muted)]">·</span>
              <Layers size={12.5} className="shrink-0 text-[var(--muted)]" />
              <span className="truncate text-[var(--fg)]">{activeWorkflowLabel}</span>
            </button>

            {/* 1줄 토큰·속도·캐시 요약 */}
            <div className="flex items-center gap-2.5 min-w-0 text-[11.5px] text-[var(--muted)] font-mono tabular-nums">
              <Activity size={13.5} className="shrink-0" />
              <span className="truncate">
                {metrics && metrics.currentContext > 0
                  ? `${fmtKo(metrics.currentContext)} 토큰${metrics.tokPerSec ? ` · ${metrics.tokPerSec.toFixed(0)} tok/s` : ''} · 캐시 히트 ${cacheHitPct}%`
                  : '0 토큰 · 캐시 히트 0%'}
              </span>
            </div>
          </div>
        )}
      </section>

      {/* Mixdog-faithful Flat Context Section */}
      <section className="px-4 py-3.5 space-y-2.5" aria-label="컨텍스트 요약">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setCtxOpen((v) => !v)}
            className="flex items-center gap-1 text-[12px] font-semibold text-[var(--fg)] cursor-pointer"
          >
            <span>컨텍스트</span>
            <ChevronDown
              size={12}
              className={`text-[var(--muted)] transition-transform ${ctxOpen ? '' : '-rotate-90'}`}
            />
          </button>
          <span className="text-[11px] font-mono tabular-nums text-[var(--muted)]">
            {metrics && metrics.currentContext > 0 ? fmtKo(metrics.currentContext) : '0'}
            {contextWindow > 0 ? ` / ${fmtKo(contextWindow)}` : ''}
            {` · `}
            <strong className="text-[var(--fg)]">{usedPct}%</strong>
          </span>
        </div>

        {ctxOpen && (
          <div className="space-y-3">
            {/* 4px Segmented Context Bar */}
            <div
              className="h-[4px] w-full rounded-full overflow-hidden flex"
              style={{ background: 'color-mix(in srgb, var(--fg) 9%, transparent)' }}
              role="progressbar"
              aria-valuenow={usedPct}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label="컨텍스트 사용률"
            >
              {detailCategories.map((cat) =>
                cat.pct > 0 ? (
                  <div
                    key={cat.id}
                    style={{ width: `${Math.max(1, cat.pct)}%`, background: cat.color }}
                    title={`${cat.name} ${cat.pct.toFixed(1)}%`}
                  />
                ) : null
              )}
              {usedPct > 0 && detailCategories.every((c) => c.pct === 0) && (
                <div className="h-full" style={{ width: `${usedPct}%`, background: barColor }} />
              )}
            </div>

            {/* Flat Category List (NO card boxes) */}
            <div className="space-y-1.5 text-[11.5px] font-mono tabular-nums">
              {detailCategories.map((cat) => (
                <div key={cat.id} className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-2 font-sans text-[var(--muted)] min-w-0">
                    <span
                      className="w-2 h-2 rounded-[2px] shrink-0"
                      style={{ background: cat.color }}
                    />
                    <span className="truncate">{cat.name}</span>
                  </span>
                  <span className="shrink-0">
                    <span className="text-[var(--fg)]">
                      {cat.estTokens > 0 ? fmtKo(cat.estTokens) : `${cat.count}개`}
                    </span>
                    <span className="text-[var(--muted)] ml-2 inline-block w-9 text-right">
                      {cat.pct.toFixed(1)}%
                    </span>
                  </span>
                </div>
              ))}
            </div>

            {/* Subtle Ghost Action Button: 세부 항목 보기 */}
            <div className="flex items-center justify-end pt-0.5">
              <button
                type="button"
                onClick={() => setDetailTab('context')}
                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-active)] text-[11.5px] font-medium text-[var(--fg-soft)] hover:text-[var(--fg)] cursor-pointer transition-colors"
              >
                <ListTree size={12.5} />
                세부 항목 보기
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Mixdog-tone Workflow Execution Section (Lead + Live Delegated Workers + Run History) */}
      <section className="px-4 py-3.5 space-y-2.5" aria-label="워크플로우 실행">
        {(() => {
          const fallbackCount = workerTasks.filter(
            (t) => t.provenance === 'quota_fallback' || t.provenance === 'cooldown_fallback'
          ).length;
          const totalMs = workerTasks.reduce(
            (sum, t) =>
              sum + Math.max(0, (t.endedAtMs ?? Date.now()) - (t.startedAtMs ?? t.createdAtMs)),
            0
          );
          const totalDurText =
            totalMs > 0
              ? totalMs >= 60_000
                ? `${Math.floor(totalMs / 60_000)}m ${Math.round((totalMs % 60_000) / 1000)}s`
                : `${(totalMs / 1000).toFixed(1)}s`
              : null;
          const roleDisplay = (role: string) => {
            if (role === 'coder') return 'Worker';
            if (role === 'reviewer') return 'Reviewer';
            if (role === 'planner') return 'Explore';
            if (role === 'researcher') return 'Web Search';
            if (role === 'fast') return 'Maintainer';
            return role;
          };

          return (
            <>
              <div className="flex items-center justify-between gap-2">
                <button
                  type="button"
                  onClick={() => setWfOpen((v) => !v)}
                  className="flex items-center gap-1 text-[12px] font-semibold text-[var(--fg)] cursor-pointer"
                >
                  <span>워크플로우</span>
                  <ChevronDown
                    size={12}
                    className={`text-[var(--muted)] transition-transform ${wfOpen ? '' : '-rotate-90'}`}
                  />
                </button>
                <span className="text-[11px] font-mono tabular-nums text-[var(--muted)]">
                  {totalDurText ? `${totalDurText} · ` : ''}폴백 {fallbackCount}
                </span>
              </div>

              {wfOpen && (
                <div className="space-y-1.5 text-[11.5px] font-mono tabular-nums">
                  {/* Lead row */}
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-sans text-[var(--fg)] truncate">
                      Lead{' '}
                      <span className="text-[var(--muted)]">{modelLabel}</span>
                    </span>
                    <span className="shrink-0">
                      <span className="text-[var(--fg)]">
                        {metrics && metrics.currentContext > 0 ? fmtKo(metrics.currentContext) : '0'}
                      </span>
                      <span
                        className="ml-2 inline-block w-9 text-right"
                        style={{ color: cacheHitPct >= 50 ? 'var(--ok, #22c55e)' : 'var(--muted)' }}
                      >
                        {cacheHitPct}%
                      </span>
                    </span>
                  </div>

                  {/* Live delegated worker rows */}
                  {workerTasks.length === 0 ? (
                    activeAgents.length === 0 ? (
                      <button
                        type="button"
                        className="w-full truncate text-left font-sans cursor-pointer text-[var(--muted)] hover:text-[var(--fg)]"
                        onClick={() => useShellNavStore.getState().setActiveRail('workflow')}
                      >
                        활성 워커 없음 · 워크플로우에서 설정
                      </button>
                    ) : activeAgents.map((agent) => (
                      <div key={agent.id} className="flex items-center justify-between gap-2 opacity-65">
                        <span className="font-sans text-[var(--fg-soft)] truncate">
                          {agent.name}{' '}
                          <span className="text-[var(--muted)]">{formatModelEntryLabel(agent.models[0]) || '기본'}</span>
                        </span>
                        <span className="shrink-0 text-[var(--muted)]">대기</span>
                      </div>
                    ))
                  ) : (
                    workerTasks.slice(0, 6).map((t) => {
                      const isFallback =
                        t.provenance === 'quota_fallback' || t.provenance === 'cooldown_fallback';
                      const isRun = t.status === 'running' || t.status === 'queued';
                      const durS = Math.max(
                        0,
                        ((t.endedAtMs ?? Date.now()) - (t.startedAtMs ?? t.createdAtMs)) / 1000
                      );
                      const statusColor = isRun
                        ? 'var(--accent)'
                        : t.status === 'completed'
                          ? 'var(--ok, #22c55e)'
                          : 'var(--danger, #ef4444)';
                      return (
                        <div key={t.taskId} className="flex items-center justify-between gap-2">
                          <span className="font-sans text-[var(--fg)] truncate" title={t.title}>
                            {roleDisplay(t.role)}{' '}
                            <span style={{ color: isFallback ? 'var(--warn, #d97706)' : 'var(--muted)' }}>
                              {shortModelLabel(t.model) || t.model}
                              {isFallback ? ' ↳' : ''}
                            </span>
                          </span>
                          <span className="shrink-0 flex items-center gap-2">
                            <span className="text-[var(--muted)]">
                              {isRun ? '실행 중' : `${durS.toFixed(1)}s`}
                            </span>
                            <span style={{ color: statusColor }}>
                              {isRun ? '●' : t.status === 'completed' ? '완료' : '실패'}
                            </span>
                          </span>
                        </div>
                      );
                    })
                  )}

                  <button
                    type="button"
                    onClick={() => setDetailTab('runs')}
                    className="mt-1 w-full py-1.5 rounded-md border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--surface-active)] text-[11.5px] font-sans font-medium text-[var(--muted)] hover:text-[var(--fg)] cursor-pointer transition-colors"
                  >
                    판(Run) 이력 비교 보기 →
                  </button>
                </div>
              )}
            </>
          );
        })()}
      </section>

      {detailTab && (
        <ContextDetailModal
          metrics={metrics}
          categories={detailCategories}
          turnsCount={assistantTurns.length}
          workflowId={state.workflowId}
          initialTab={detailTab}
          onClose={() => setDetailTab(null)}
        />
      )}

      {/* 실시간 실행 궤적 (Turn X-Ray Timeline) */}
      <section className="px-4 py-3.5 space-y-3" aria-label="실행 궤적">
        <div className="flex items-center gap-2">
          <h4 className={sectionLabel}>실행 궤적</h4>
          {assistantTurns.length > 0 && (
            <div className="ml-auto flex items-center gap-1">
              {assistantTurns.length > 1 ? (
                <>
                  <button
                    type="button"
                    disabled={effectiveIdx <= 0}
                    aria-label="이전 턴"
                    onClick={() => setPinnedTurnIdx(Math.max(0, effectiveIdx - 1))}
                    className="grid size-5 place-items-center rounded text-[var(--muted)] hover:text-[var(--fg)] hover:bg-[var(--surface-active)] disabled:opacity-30 disabled:pointer-events-none cursor-pointer transition-colors"
                  >
                    <ChevronLeft size={12.5} />
                  </button>
                  <span className="text-[10.5px] font-medium tabular-nums text-[var(--fg-soft)] px-1 min-w-[48px] text-center">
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
                    className="grid size-5 place-items-center rounded text-[var(--muted)] hover:text-[var(--fg)] hover:bg-[var(--surface-active)] disabled:opacity-30 disabled:pointer-events-none cursor-pointer transition-colors"
                  >
                    <ChevronRight size={12.5} />
                  </button>
                </>
              ) : (
                <span className="text-[10.5px] tabular-nums text-[var(--muted)]">턴 1</span>
              )}
            </div>
          )}
        </div>

        {selectedTurn ? (
          <TurnTimeline turn={selectedTurn} isLive={running && effectiveIdx === assistantTurns.length - 1} />
        ) : (
          <div className="py-6 flex flex-col items-center justify-center text-center gap-2">
            <Activity size={16} className="text-[var(--muted)] opacity-55" />
            <p className="text-[11.5px] leading-[1.55] text-[var(--muted)] max-w-[230px]">
              요청을 보내면 실행 궤적과 프롬프트 구성이 여기에 실시간으로 투영됩니다.
            </p>
          </div>
        )}
      </section>

      {/* 활성 컨텍스트 요약 스트립 (non-zero chips only) */}
      {activeChips.length > 0 && (
        <section className="px-4 py-3.5 space-y-2.5" aria-label="활성 컨텍스트 요약">
          <h4 className={sectionLabel}>구성 요약</h4>
          <div className="flex flex-wrap gap-1.5">
            {activeChips.map(chip => (
              <button
                key={chip.key}
                type="button"
                onClick={() => onJump(chip.tab, chip.section)}
                className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium cursor-pointer transition-colors border border-[var(--border)] bg-[var(--bg)]/60 text-[var(--fg-soft)] hover:text-[var(--fg)] hover:border-[var(--border-strong)] hover:bg-[var(--surface)]"
              >
                <span>{chip.label}</span>
                <span className="tabular-nums text-[var(--muted)]">{chip.count}</span>
              </button>
            ))}
          </div>
        </section>
      )}
    </div>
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

      {thinking && <ThinkingStep text={thinking} defaultOpen={tools.length === 0} />}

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

function ThinkingStep({ text, defaultOpen }: { text: string; defaultOpen: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="relative">
      <span
        aria-hidden="true"
        className="absolute -left-5 top-[7px] grid size-[15px] place-items-center rounded-full bg-[var(--sidebar)] ring-1 ring-[var(--border-strong)]"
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
        className="absolute -left-5 top-[7px] grid size-[15px] place-items-center rounded-full bg-[var(--sidebar)]"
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
          <div className="flex items-center justify-between px-2.5 py-1 border-b border-[var(--border)]">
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
              <div className={tool.argsSummary ? 'pt-2 border-t border-[var(--border)]' : ''}>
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
    <div className="divide-y divide-[var(--border)]">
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
    <div className="divide-y divide-[var(--border)]">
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
        <section className="divide-y divide-[var(--border)]" aria-label="지침 스킬 의존성">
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
        <div className="flex items-center gap-1.5 h-8 px-2.5 border-b border-[var(--border)] bg-[color-mix(in_srgb,var(--fg)_2.5%,var(--bg))]">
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
        <div className="flex items-center gap-2 px-4 h-11 border-b border-[var(--border)] bg-[var(--sidebar)]">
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
