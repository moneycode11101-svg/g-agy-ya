import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Bot,
  ChevronDown,
  ChevronRight,
  FileText,
  Globe,
  Layers,
  Plus,
  Sparkles,
} from 'lucide-react';
import {
  getDeskKernelBridge,
  useLayoutStore,
  usePluginConfigStore,
} from '../../kernel/client';
import { PI_HARNESS_MODES } from '../../shared/piHarness';
import {
  useShellNavStore,
  type SelectedWorkflowTarget,
} from '../../store/shellNavStore';
import { shortModelLabel } from '../../utils/formatKo';
import { AGY_RPC, type AgyAgentProfile } from '../agent-agy/types';
import { DEFAULT_DELEGATION_PROMPTS } from '../agent-orchestrator/defaults';
import {
  ORCHESTRATOR_BUS,
  ORCHESTRATOR_RPC,
  type OrchestrationMode,
  type OrchestratorPluginConfig,
  type OrchestratorRole,
  type RouteResolutionDecision,
} from '../agent-orchestrator/types';

type CoreRole = Exclude<OrchestratorRole, 'general'>;

const MODE_LABELS: Record<OrchestrationMode, string> = {
  solo: '단독',
  efficiency: '효율',
  performance: '성능',
};

const CORE_ROLES: readonly CoreRole[] = [
  'researcher',
  'planner',
  'fast',
  'coder',
  'reviewer',
];

const ADAPTER_SHORT_LABELS: Record<string, string> = {
  'agent-agy': '반중력',
  'agent-claude': 'Claude',
  'agent-codex': 'Codex',
  'agent-pi': 'Pi',
};

const PI_SPECIALTY_ORDER: readonly string[] = [
  'coding',
  'design',
  'stem',
  'neural',
  'twin',
  'harness',
  'media',
  'writing',
  'marketing',
];

function normalizeMode(raw: unknown): OrchestrationMode {
  return raw === 'solo' || raw === 'performance' ? raw : 'efficiency';
}

function isSameTarget(
  a: SelectedWorkflowTarget | null,
  b: SelectedWorkflowTarget
): boolean {
  if (!a || a.kind !== b.kind) return false;
  switch (b.kind) {
    case 'rule':
      return a.kind === 'rule' && a.id === b.id;
    case 'lead':
      return a.kind === 'lead';
    case 'role':
      return a.kind === 'role' && a.role === b.role;
    case 'agent':
      return a.kind === 'agent' && a.profileId === b.profileId;
    case 'specialty':
      return a.kind === 'specialty' && a.specialtyId === b.specialtyId;
    case 'new-agent':
      return a.kind === 'new-agent';
  }
}

function formatRoleSubtitle(
  decision: RouteResolutionDecision | undefined,
  configuredAdapter: string | undefined,
  fallbackText: string
): string {
  const selected = decision?.selected;
  if (selected?.model) {
    const modelText = shortModelLabel(selected.model);
    if (modelText && modelText !== '기본 모델') return modelText;
    return ADAPTER_SHORT_LABELS[selected.adapterId] || selected.adapterId;
  }
  if (selected?.adapterId) {
    return ADAPTER_SHORT_LABELS[selected.adapterId] || selected.adapterId;
  }
  if (configuredAdapter) {
    return ADAPTER_SHORT_LABELS[configuredAdapter] || fallbackText;
  }
  return fallbackText;
}

function summarizeProfile(profile: AgyAgentProfile | undefined): string {
  if (!profile || profile.id === 'default' || profile.isBuiltin) return '기본';
  const toolCount = profile.tools?.length ?? 0;
  const lowerId = profile.id.toLowerCase();
  if (profile.isCoordinator) {
    return toolCount > 0 ? `위임 전용 · ${toolCount}툴` : '위임 전용';
  }
  if (lowerId === 'advisor') {
    return toolCount > 0 ? `읽기 전용 · ${toolCount}툴` : '읽기 전용';
  }
  if (lowerId === 'lean') {
    return toolCount > 0 ? `경량 · ${toolCount}툴` : '경량';
  }
  const policy = profile.commandExecutionPolicy?.toLowerCase();
  if (policy === 'off' && toolCount > 0) {
    return `읽기 전용 · ${toolCount}툴`;
  }
  if (toolCount > 0) {
    return `${toolCount}툴`;
  }
  const desc = profile.description?.trim();
  if (desc && desc.length <= 24) return desc;
  return '커스텀';
}

function focusOrOpenWorkflowPane(): void {
  const layout = useLayoutStore.getState();
  for (const [groupId, group] of Object.entries(layout.groups)) {
    const found = group.tabs.find((t) => t.paneType === 'workflow');
    if (found) {
      layout.setActiveTab(groupId, found.id);
      return;
    }
  }
  layout.openTab('workflow');
}

export const WorkflowSidebarPanel: React.FC = () => {
  const orchCfg = usePluginConfigStore(
    (s) => s.configsByPlugin['agent-orchestrator']
  ) as Partial<OrchestratorPluginConfig> | undefined;
  const agyDefaultProfileRaw = usePluginConfigStore(
    (s) => s.configsByPlugin['agent-agy']?.defaultAgentProfile
  );
  const selectedWorkflow = useShellNavStore((s) => s.selectedWorkflow);
  const selectWorkflow = useShellNavStore((s) => s.selectWorkflow);

  const [profiles, setProfiles] = useState<AgyAgentProfile[]>([]);
  const [routingPreviews, setRoutingPreviews] = useState<
    Partial<Record<CoreRole, RouteResolutionDecision>>
  >({});
  const [piExpanded, setPiExpanded] = useState(false);

  const activeMode = normalizeMode(orchCfg?.orchestrationMode);
  const isEnabled = orchCfg?.enabled !== false;
  const defaultLeadId =
    typeof agyDefaultProfileRaw === 'string' && agyDefaultProfileRaw.trim()
      ? agyDefaultProfileRaw.trim()
      : 'default';

  const customPromptCount = useMemo(() => {
    const map = orchCfg?.delegationPrompts;
    if (!map) return 0;
    let count = 0;
    (['solo', 'efficiency', 'performance'] as const).forEach((m) => {
      const val = map[m]?.trim();
      if (val && val !== DEFAULT_DELEGATION_PROMPTS[m].trim()) count += 1;
    });
    return count;
  }, [orchCfg?.delegationPrompts]);

  const loadProfiles = useCallback(async () => {
    const bridge = getDeskKernelBridge();
    if (!bridge) return;
    try {
      const list = await bridge.rpc.invoke<AgyAgentProfile[]>(AGY_RPC.AGENTS_LIST);
      if (Array.isArray(list)) {
        setProfiles(list);
      }
    } catch {
      // agent-agy disabled or unavailable
    }
  }, []);

  const loadRoutingPreviews = useCallback(async (mode: OrchestrationMode) => {
    const bridge = getDeskKernelBridge();
    if (!bridge) return;
    try {
      const results = await Promise.allSettled(
        CORE_ROLES.map(async (role) => {
          const decision = await bridge.rpc.invoke<RouteResolutionDecision>(
            ORCHESTRATOR_RPC.ROUTING_PREVIEW,
            { role, orchestrationMode: mode }
          );
          return [role, decision] as const;
        })
      );
      const next: Partial<Record<CoreRole, RouteResolutionDecision>> = {};
      for (const r of results) {
        if (r.status === 'fulfilled' && r.value[1]) {
          next[r.value[0]] = r.value[1];
        }
      }
      setRoutingPreviews(next);
    } catch {
      // orchestrator disabled or unavailable
    }
  }, []);

  useEffect(() => {
    void loadProfiles();
  }, [loadProfiles]);

  useEffect(() => {
    void loadRoutingPreviews(activeMode);
  }, [
    activeMode,
    orchCfg?.plannerAdapter,
    orchCfg?.coderAdapter,
    orchCfg?.reviewerAdapter,
    orchCfg?.researcherAdapter,
    orchCfg?.fastAdapter,
    orchCfg?.quotaAutoOptimize,
    orchCfg?.recipePreset,
    loadRoutingPreviews,
  ]);

  useEffect(() => {
    const bridge = getDeskKernelBridge();
    if (!bridge) return;
    const unsubProfiles = bridge.bus.subscribe('agent-agy:profiles.updated', () => {
      void loadProfiles();
    });
    const unsubOrch = bridge.bus.subscribe(ORCHESTRATOR_BUS.STATE_UPDATED, () => {
      void loadRoutingPreviews(activeMode);
    });
    return () => {
      unsubProfiles();
      unsubOrch();
    };
  }, [activeMode, loadProfiles, loadRoutingPreviews]);

  const handleSelect = (target: SelectedWorkflowTarget) => {
    selectWorkflow(target);
    focusOrOpenWorkflowPane();
  };

  const leadProfile = useMemo(
    () => profiles.find((p) => p.id === defaultLeadId),
    [profiles, defaultLeadId]
  );

  const leadSubtitle = useMemo(() => {
    if (defaultLeadId === 'default') return '기본';
    if (!leadProfile) return defaultLeadId;
    if (leadProfile.isCoordinator) return `${leadProfile.id} · 위임 전용`;
    return `${leadProfile.id} · ${summarizeProfile(leadProfile)}`;
  }, [defaultLeadId, leadProfile]);

  const customAgents = useMemo(
    () => profiles.filter((p) => p.id !== 'default' && !p.isBuiltin),
    [profiles]
  );

  const piSpecialties = useMemo(() => {
    const byId = new Map<string, (typeof PI_HARNESS_MODES)[number]>(
      PI_HARNESS_MODES.map((m) => [m.id, m])
    );
    return PI_SPECIALTY_ORDER.map((id) => byId.get(id)).filter(
      (item): item is (typeof PI_HARNESS_MODES)[number] => Boolean(item)
    );
  }, []);

  const rowClass = (active: boolean) =>
    `w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-lg text-left transition-colors cursor-pointer ${
      active ? '' : 'hover:bg-[var(--surface-active)]'
    }`;

  const rowStyle = (active: boolean): React.CSSProperties =>
    active
      ? {
          background: 'var(--sidebar-row-active)',
          boxShadow: 'var(--sidebar-row-active-shadow)',
          color: 'var(--fg)',
        }
      : { color: 'var(--fg-soft)' };

  const activeRuleTarget: SelectedWorkflowTarget = {
    kind: 'rule',
    id: activeMode,
  };
  const isRuleActive =
    selectedWorkflow?.kind === 'rule' &&
    (selectedWorkflow.id === 'solo' ||
      selectedWorkflow.id === 'efficiency' ||
      selectedWorkflow.id === 'performance');

  return (
    <div
      className="flex flex-col h-full min-h-0 select-none"
      data-workflow-sidebar="true"
    >
      {/* Header */}
      <div className="px-3.5 pt-3 pb-2 shrink-0 flex items-center justify-between">
        <h2
          className="text-[14px] font-semibold tracking-[-0.015em]"
          style={{ color: 'var(--fg)' }}
        >
          워크플로우
        </h2>
        {!isEnabled && (
          <span
            className="text-[10px] font-medium px-1.5 py-0.5 rounded"
            style={{ background: 'var(--surface)', color: 'var(--muted)' }}
          >
            꺼짐
          </span>
        )}
      </div>

      {/* Scrollable Sections */}
      <div className="flex-1 min-h-0 overflow-y-auto desk-sidebar-scroll px-2 pb-4 space-y-4">
        {/* Section 1: 작업 규칙 */}
        <section>
          <div className="flex items-center justify-between px-2 pb-1">
            <span
              className="text-[11px] font-medium"
              style={{ color: 'var(--muted)' }}
            >
              작업 규칙
            </span>
            <button
              type="button"
              aria-label="위임 프롬프트 규칙 편집"
              title="위임 프롬프트 규칙 편집"
              onClick={() => handleSelect({ kind: 'rule', id: 'prompts' })}
              className="w-5 h-5 rounded-md flex items-center justify-center cursor-pointer transition-colors hover:bg-[var(--surface-active)]"
              style={{ color: 'var(--muted)' }}
            >
              <Plus size={13} />
            </button>
          </div>
          <div className="space-y-0.5">
            <button
              type="button"
              onClick={() => handleSelect(activeRuleTarget)}
              className={rowClass(isRuleActive)}
              style={rowStyle(isRuleActive)}
            >
              <span
                className="w-6 h-6 rounded-md flex items-center justify-center shrink-0"
                style={{
                  background: isRuleActive
                    ? 'color-mix(in srgb, var(--accent) 14%, transparent)'
                    : 'var(--surface)',
                  color: isRuleActive ? 'var(--accent)' : 'var(--fg-soft)',
                }}
              >
                <Layers size={13} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-[12.5px] font-medium truncate">
                  Default · {MODE_LABELS[activeMode]}
                </span>
              </span>
            </button>

            <button
              type="button"
              onClick={() => handleSelect({ kind: 'rule', id: 'prompts' })}
              className={rowClass(
                isSameTarget(selectedWorkflow, { kind: 'rule', id: 'prompts' })
              )}
              style={rowStyle(
                isSameTarget(selectedWorkflow, { kind: 'rule', id: 'prompts' })
              )}
            >
              <span
                className="w-6 h-6 rounded-md flex items-center justify-center shrink-0"
                style={{ background: 'var(--surface)', color: 'var(--muted)' }}
              >
                <FileText size={13} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-[12.5px] font-medium truncate">
                  위임 규칙 편집
                </span>
                {customPromptCount > 0 && (
                  <span
                    className="block text-[10.5px] truncate"
                    style={{ color: 'var(--muted)' }}
                  >
                    사용자 정의 {customPromptCount}개
                  </span>
                )}
              </span>
            </button>

            <button
              type="button"
              onClick={() => handleSelect({ kind: 'rule', id: 'monitor' })}
              className={rowClass(
                isSameTarget(selectedWorkflow, { kind: 'rule', id: 'monitor' })
              )}
              style={rowStyle(
                isSameTarget(selectedWorkflow, { kind: 'rule', id: 'monitor' })
              )}
            >
              <span
                className="w-6 h-6 rounded-md flex items-center justify-center shrink-0"
                style={{ background: 'var(--surface)', color: 'var(--muted)' }}
              >
                <Activity size={13} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-[12.5px] font-medium truncate">
                  협업 모니터 · 벤치
                </span>
              </span>
            </button>
          </div>
        </section>

        {/* Section 2: 리드 에이전트 */}
        <section>
          <div className="px-2 pb-1">
            <span
              className="text-[11px] font-medium"
              style={{ color: 'var(--muted)' }}
            >
              리드 에이전트
            </span>
          </div>
          <button
            type="button"
            onClick={() =>
              handleSelect({ kind: 'lead', profileId: defaultLeadId })
            }
            className={rowClass(selectedWorkflow?.kind === 'lead')}
            style={rowStyle(selectedWorkflow?.kind === 'lead')}
          >
            <span
              className="w-6 h-6 rounded-md flex items-center justify-center shrink-0"
              style={{
                background:
                  selectedWorkflow?.kind === 'lead'
                    ? 'color-mix(in srgb, var(--accent) 14%, transparent)'
                    : 'var(--surface)',
                color:
                  selectedWorkflow?.kind === 'lead'
                    ? 'var(--accent)'
                    : 'var(--fg-soft)',
              }}
            >
              <Bot size={13} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-[12.5px] font-medium truncate">
                Lead
              </span>
              <span
                className="block text-[11px] truncate"
                style={{ color: 'var(--muted)' }}
              >
                {leadSubtitle}
              </span>
            </span>
          </button>
        </section>

        {/* Section 3: 기본 에이전트 */}
        <section>
          <div className="px-2 pb-1">
            <span
              className="text-[11px] font-medium"
              style={{ color: 'var(--muted)' }}
            >
              기본 에이전트
            </span>
          </div>
          <div className="space-y-0.5">
            {(
              [
                {
                  role: 'researcher' as const,
                  title: 'Web Search · 조사',
                  icon: Globe,
                  adapter: orchCfg?.researcherAdapter,
                },
                {
                  role: 'planner' as const,
                  title: 'Explore · 기획',
                  icon: Bot,
                  adapter: orchCfg?.plannerAdapter,
                },
                {
                  role: 'fast' as const,
                  title: 'Maintainer · 고속',
                  icon: Bot,
                  adapter: orchCfg?.fastAdapter,
                },
              ] as const
            ).map(({ role, title, icon: Icon, adapter }) => {
              const target: SelectedWorkflowTarget = { kind: 'role', role };
              const active = isSameTarget(selectedWorkflow, target);
              const sub = formatRoleSubtitle(
                routingPreviews[role],
                adapter,
                '기본 모델 따름'
              );
              return (
                <button
                  key={role}
                  type="button"
                  onClick={() => handleSelect(target)}
                  className={rowClass(active)}
                  style={rowStyle(active)}
                >
                  <span
                    className="w-6 h-6 rounded-md flex items-center justify-center shrink-0"
                    style={{
                      background: active
                        ? 'color-mix(in srgb, var(--accent) 14%, transparent)'
                        : 'var(--surface)',
                      color: active ? 'var(--accent)' : 'var(--muted)',
                    }}
                  >
                    <Icon size={13} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[12.5px] font-medium truncate">
                      {title}
                    </span>
                    <span
                      className="block text-[11px] truncate"
                      style={{ color: 'var(--muted)' }}
                    >
                      {sub}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        </section>

        {/* Section 4: 에이전트 */}
        <section>
          <div className="flex items-center justify-between px-2 pb-1">
            <span
              className="text-[11px] font-medium"
              style={{ color: 'var(--muted)' }}
            >
              에이전트
            </span>
            <button
              type="button"
              aria-label="새 에이전트 만들기"
              title="새 AGY 에이전트 프로필 만들기"
              onClick={() => handleSelect({ kind: 'new-agent' })}
              className="w-5 h-5 rounded-md flex items-center justify-center cursor-pointer transition-colors hover:bg-[var(--surface-active)]"
              style={{
                color:
                  selectedWorkflow?.kind === 'new-agent'
                    ? 'var(--accent)'
                    : 'var(--muted)',
              }}
            >
              <Plus size={13} />
            </button>
          </div>

          <div className="space-y-0.5">
            {(
              [
                {
                  role: 'coder' as const,
                  title: 'Worker · 구현',
                  adapter: orchCfg?.coderAdapter,
                },
                {
                  role: 'reviewer' as const,
                  title: 'Reviewer · 리뷰',
                  adapter: orchCfg?.reviewerAdapter,
                },
              ] as const
            ).map(({ role, title, adapter }) => {
              const target: SelectedWorkflowTarget = { kind: 'role', role };
              const active = isSameTarget(selectedWorkflow, target);
              const sub = formatRoleSubtitle(
                routingPreviews[role],
                adapter,
                '기본 모델 따름'
              );
              return (
                <button
                  key={role}
                  type="button"
                  onClick={() => handleSelect(target)}
                  className={rowClass(active)}
                  style={rowStyle(active)}
                >
                  <span
                    className="w-6 h-6 rounded-md flex items-center justify-center shrink-0"
                    style={{
                      background: active
                        ? 'color-mix(in srgb, var(--accent) 14%, transparent)'
                        : 'var(--surface)',
                      color: active ? 'var(--accent)' : 'var(--muted)',
                    }}
                  >
                    <Bot size={13} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[12.5px] font-medium truncate">
                      {title}
                    </span>
                    <span
                      className="block text-[11px] truncate"
                      style={{ color: 'var(--muted)' }}
                    >
                      {sub}
                    </span>
                  </span>
                </button>
              );
            })}

            {customAgents.map((agent) => {
              const target: SelectedWorkflowTarget = {
                kind: 'agent',
                profileId: agent.id,
              };
              const active = isSameTarget(selectedWorkflow, target);
              return (
                <button
                  key={agent.id}
                  type="button"
                  onClick={() => handleSelect(target)}
                  className={rowClass(active)}
                  style={rowStyle(active)}
                >
                  <span
                    className="w-6 h-6 rounded-md flex items-center justify-center shrink-0"
                    style={{
                      background: active
                        ? 'color-mix(in srgb, var(--accent) 14%, transparent)'
                        : 'var(--surface)',
                      color: active ? 'var(--accent)' : 'var(--fg-soft)',
                    }}
                  >
                    <Bot size={13} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[12.5px] font-medium truncate">
                      {agent.name}
                    </span>
                    <span
                      className="block text-[11px] truncate"
                      style={{ color: 'var(--muted)' }}
                    >
                      {summarizeProfile(agent)}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>

          {/* Collapsible Pi Specialties (9) */}
          <div className="mt-2 pt-2 border-t" style={{ borderColor: 'var(--border)' }}>
            <button
              type="button"
              onClick={() => setPiExpanded((v) => !v)}
              className="w-full flex items-center gap-1.5 px-2 py-1 rounded-md text-[11px] font-medium cursor-pointer transition-colors hover:bg-[var(--surface-active)]"
              style={{ color: 'var(--muted)' }}
              aria-expanded={piExpanded}
            >
              {piExpanded ? (
                <ChevronDown size={12} className="shrink-0" />
              ) : (
                <ChevronRight size={12} className="shrink-0" />
              )}
              <Sparkles size={11} className="shrink-0" />
              <span className="truncate">Pi 전문 모드 ({piSpecialties.length})</span>
            </button>

            {piExpanded && (
              <div className="mt-1 space-y-0.5 pl-2">
                {piSpecialties.map((spec) => {
                  const target: SelectedWorkflowTarget = {
                    kind: 'specialty',
                    specialtyId: spec.id,
                  };
                  const active = isSameTarget(selectedWorkflow, target);
                  return (
                    <button
                      key={spec.id}
                      type="button"
                      onClick={() => handleSelect(target)}
                      className={rowClass(active)}
                      style={rowStyle(active)}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block text-[12px] font-medium truncate">
                          {spec.label}
                        </span>
                        <span
                          className="block text-[10.5px] truncate"
                          style={{ color: 'var(--muted)' }}
                        >
                          {spec.id}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
};
