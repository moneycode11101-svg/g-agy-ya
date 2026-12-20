import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Bot, ChevronRight, Globe, Layers, Pencil, Plus } from 'lucide-react';
import {
  getDeskKernelBridge,
  useLayoutStore,
  usePluginConfigStore,
} from '../../kernel/client';
import {
  ORCHESTRATOR_BUS,
  ORCHESTRATOR_RPC,
  type OrchestrationMode,
  type OrchestratorPluginConfig,
  type OrchestratorRole,
} from '../agent-orchestrator/types';
import {
  RouteAgentModal,
  WorkerAgentModal,
  WorkflowRuleModal,
} from './WorkflowModals';
import {
  ROUTE_SLOT_META,
  formatModelEntryLabel,
  resolveWorkflowHubState,
  resolveEffectiveWorkflowPreset,
  type RouteSlotConfig,
  type RouteSlotId,
  type WorkflowAgentItem,
  type WorkflowHubConfig,
  type WorkflowRuleItem,
} from './workflowTypes';
import { useChatSessionStore, type ChatTabState } from '../pane-chat/chatStore';
import { workflowTabPatch } from './WorkflowPickerChip';

function focusedChat(layout: ReturnType<typeof useLayoutStore.getState>) {
  const group = layout.groups[layout.focusedGroupId];
  return group?.tabs.find((tab) => tab.id === group.activeTabId && tab.paneType === 'chat');
}

type ActiveModal =
  | { kind: 'workflow-create' }
  | { kind: 'workflow-edit'; ruleId: string }
  | { kind: 'route-edit'; slotId: RouteSlotId }
  | { kind: 'agent-create' }
  | { kind: 'agent-edit'; agentId: string }
  | null;

const BASIC_ROUTES: readonly { readonly id: Exclude<RouteSlotId, 'lead'>; readonly icon: typeof Globe }[] = [
  { id: 'web_search', icon: Globe },
  { id: 'explore', icon: Bot },
  { id: 'maintainer', icon: Bot },
];

function normalizeMode(raw: unknown): OrchestrationMode {
  return raw === 'solo' || raw === 'performance' ? raw : 'efficiency';
}

function adapterConfigKeyForRole(
  role?: Exclude<OrchestratorRole, 'general'>
): keyof Pick<
  OrchestratorPluginConfig,
  'plannerAdapter' | 'coderAdapter' | 'reviewerAdapter' | 'researcherAdapter' | 'fastAdapter'
> | null {
  switch (role) {
    case 'planner':
      return 'plannerAdapter';
    case 'coder':
      return 'coderAdapter';
    case 'reviewer':
      return 'reviewerAdapter';
    case 'researcher':
      return 'researcherAdapter';
    case 'fast':
      return 'fastAdapter';
    default:
      return null;
  }
}

async function persistPluginPatch(pluginId: string, patch: Record<string, unknown>) {
  const store = usePluginConfigStore.getState();
  store.setPluginConfig(pluginId, { ...store.configsByPlugin[pluginId], ...patch });
  const bridge = getDeskKernelBridge();
  if (!bridge) return;
  const saved = await bridge.rpc.invoke<Record<string, unknown>>('kernel:config:update', { pluginId, patch });
  store.setPluginConfig(pluginId, saved);
}

export const WorkflowSidebarPanel: React.FC = () => {
  const orchCfg = usePluginConfigStore(
    (s) => s.configsByPlugin['agent-orchestrator']
  ) as Partial<OrchestratorPluginConfig> | undefined;

  const [modal, setModal] = useState<ActiveModal>(null);
  const [fileWorkflows, setFileWorkflows] = useState<WorkflowRuleItem[] | null>(null);

  const fallback = useMemo(
    () => resolveWorkflowHubState(orchCfg?.workflowHub),
    [orchCfg?.workflowHub]
  );

  const workflows = fileWorkflows ?? fallback.workflows;
  const [localId, setLocalId] = useState('default');
  const chat = useLayoutStore(focusedChat);
  const selectedWorkflowId = chat ? (chat.state as ChatTabState).workflowId || 'default' : localId;
  const selectedWf = workflows.find((wf) => wf.id === selectedWorkflowId);
  const hubState = useMemo(
    () => resolveEffectiveWorkflowPreset(selectedWf, orchCfg?.workflowHub),
    [selectedWf, orchCfg?.workflowHub]
  );

  const loadWorkflowFiles = useCallback(async () => {
    const bridge = getDeskKernelBridge();
    if (!bridge) return;
    try {
      const list = await bridge.rpc.invoke<WorkflowRuleItem[]>(ORCHESTRATOR_RPC.WORKFLOWS_LIST);
      if (Array.isArray(list) && list.length > 0) {
        setFileWorkflows(list);
      }
    } catch {
      // orchestrator unavailable
    }
  }, []);

  useEffect(() => {
    void loadWorkflowFiles();
    const bridge = getDeskKernelBridge();
    if (!bridge) return;
    return bridge.bus.subscribe(ORCHESTRATOR_BUS.WORKFLOWS_UPDATED, () => {
      void loadWorkflowFiles();
    });
  }, [loadWorkflowFiles]);

  const persistOrchPatch = useCallback(
    (patch: Partial<OrchestratorPluginConfig>) => persistPluginPatch('agent-orchestrator', patch),
    []
  );

  const selectWorkflow = (wf: WorkflowRuleItem) => {
    setLocalId(wf.id);
    const layout = useLayoutStore.getState();
    const tab = focusedChat(layout);
    if (tab) {
      const state = tab.state as ChatTabState;
      const messages = useChatSessionStore.getState().messagesBySession[state.sessionId];
      const empty = !state.externalSessionId && !state.agyConversationId && !messages?.length;
      layout.updateTabState(layout.focusedGroupId, tab.id, workflowTabPatch(state, wf, empty));
      void getDeskKernelBridge()?.rpc.invoke(ORCHESTRATOR_RPC.SESSION_WORKFLOW_SET, {
        tabSessionId: state.sessionId,
        workflowId: wf.id,
      }).catch(console.error);
    }
    const preset = resolveEffectiveWorkflowPreset(wf, orchCfg?.workflowHub);
    void persistOrchPatch({ workflowHub: { ...orchCfg?.workflowHub, ...preset } }).catch(console.error);
  };

  const saveRuleFile = useCallback(async (rule: WorkflowRuleItem) => {
    const bridge = getDeskKernelBridge();
    if (!bridge) return;
    const result = await bridge.rpc.invoke<{ ok: boolean; error?: string }>(
      ORCHESTRATOR_RPC.WORKFLOWS_SAVE,
      {
        id: rule.id || undefined,
        name: rule.name,
        description: rule.description,
        cwd: rule.cwd,
        addDirs: rule.addDirs,
        mode: rule.mode,
        body: rule.body,
        routes: rule.routes,
        agents: rule.agents,
      }
    );
    if (!result.ok) throw new Error(result.error || '워크플로우 저장 실패');
    await loadWorkflowFiles();
  }, [loadWorkflowFiles]);

  const saveWorkflowHub = useCallback(
    async (
      nextHub: Required<Pick<WorkflowHubConfig, 'routes' | 'agents'>>,
      extraPatch?: Partial<OrchestratorPluginConfig>
    ) => {
      if (selectedWf) {
        const agents = Object.fromEntries(
          nextHub.agents.map(({ id, enabled, models }) => [id, { enabled, models }])
        );
        await saveRuleFile({
          ...selectedWf,
          routes: nextHub.routes,
          agents,
        });
      }
      await persistOrchPatch({
        ...extraPatch,
        workflowHub: { ...orchCfg?.workflowHub, ...nextHub },
      });
    },
    [selectedWf, saveRuleFile, orchCfg?.workflowHub, persistOrchPatch]
  );

  // Handlers: Workflows (작업 규칙 — ~/.gemini/config/workflows/*.md 실파일)
  const handleSaveWorkflow = useCallback(
    async (rule: WorkflowRuleItem) => {
      const existing = workflows.find((wf) => wf.id === rule.id);
      await saveRuleFile({
        ...rule,
        addDirs: rule.addDirs ?? existing?.addDirs,
        mode: rule.mode ?? existing?.mode,
        routes: rule.routes ?? existing?.routes,
        agents: rule.agents ?? existing?.agents,
      });

      if (rule.isDefault || rule.id === 'default') {
        const mode = normalizeMode(orchCfg?.orchestrationMode);
        await persistOrchPatch({
          delegationPrompts: {
            ...(orchCfg?.delegationPrompts ?? {}),
            [mode]: rule.body,
          },
        });
      }
    },
    [workflows, saveRuleFile, orchCfg?.delegationPrompts, orchCfg?.orchestrationMode, persistOrchPatch]
  );

  const handleDeleteWorkflow = useCallback(
    async (ruleId: string) => {
      const bridge = getDeskKernelBridge();
      if (bridge) {
        await bridge.rpc.invoke(ORCHESTRATOR_RPC.WORKFLOWS_DELETE, { id: ruleId });
        await loadWorkflowFiles();
      }
    },
    [loadWorkflowFiles]
  );

  // Handlers: Route slots (Lead, Web Search, Explore, Maintainer)
  const handleSaveRoute = useCallback(
    async (slotId: RouteSlotId, nextSlot: RouteSlotConfig) => {
      const nextRoutes: Record<RouteSlotId, RouteSlotConfig> = {
        ...hubState.routes,
        [slotId]: nextSlot,
      };
      const extraPatch: Partial<OrchestratorPluginConfig> = {};
      const linkedRole = ROUTE_SLOT_META[slotId].linkedRole;
      const adapterKey = adapterConfigKeyForRole(linkedRole);
      const firstModel = nextSlot.enabled ? nextSlot.models[0] : undefined;
      if (adapterKey && firstModel?.adapterId) {
        extraPatch[adapterKey] = firstModel.adapterId;
      }

      await saveWorkflowHub(
        {
          routes: nextRoutes,
          agents: hubState.agents,
        },
        extraPatch
      );
      if (slotId === 'lead' && firstModel) {
        await persistPluginPatch(firstModel.adapterId, { defaultModel: firstModel.model });
        await persistPluginPatch('pane-chat', { defaultAdapter: firstModel.adapterId });
      }
    },
    [hubState, saveWorkflowHub]
  );

  // Handlers: Agents (Worker, Heavy Worker, Reviewer, Advisor, Security, Front Worker + custom)
  const handleSaveAgent = useCallback(
    async (agent: WorkflowAgentItem) => {
      const exists = hubState.agents.some((a) => a.id === agent.id);
      const nextAgents = exists
        ? hubState.agents.map((a) => (a.id === agent.id ? agent : a))
        : [...hubState.agents, agent];

      const extraPatch: Partial<OrchestratorPluginConfig> = {};
      const adapterKey = adapterConfigKeyForRole(agent.linkedRole);
      const firstModel = agent.enabled ? agent.models[0] : undefined;
      if (adapterKey && firstModel?.adapterId) {
        extraPatch[adapterKey] = firstModel.adapterId;
      }

      await saveWorkflowHub(
        {
          routes: hubState.routes,
          agents: nextAgents,
        },
        extraPatch
      );
    },
    [hubState, saveWorkflowHub]
  );

  const handleDeleteAgent = useCallback(
    async (agentId: string) => {
      const nextAgents = hubState.agents.filter((a) => a.id !== agentId);
      await saveWorkflowHub({
        routes: hubState.routes,
        agents: nextAgents,
      });
    },
    [hubState, saveWorkflowHub]
  );

  const rowBaseClass =
    'group w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-lg text-left transition-colors cursor-pointer hover:bg-[var(--surface-active)]';

  const activeWorkflowForEdit =
    modal?.kind === 'workflow-edit'
      ? workflows.find((w) => w.id === modal.ruleId)
      : undefined;

  const activeAgentForEdit =
    modal?.kind === 'agent-edit'
      ? hubState.agents.find((a) => a.id === modal.agentId)
      : undefined;

  const leadRoute = hubState.routes.lead;
  const leadSubtitle =
    formatModelEntryLabel(leadRoute.models[0]) || ROUTE_SLOT_META.lead.emptySubtitle;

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
      </div>

      {/* Scrollable Sections */}
      <div className="flex-1 min-h-0 overflow-y-auto desk-sidebar-scroll px-2 pb-5 space-y-5">
        {/* Section 1: 작업 규칙 */}
        <section aria-label="작업 규칙">
          <div className="flex items-center justify-between px-2 pb-1.5">
            <h3
              className="text-[11.5px] font-semibold"
              style={{ color: 'var(--muted)' }}
            >
              작업 규칙
            </h3>
            <button
              type="button"
              aria-label="새 워크플로우"
              title="새 워크플로우"
              onClick={() => setModal({ kind: 'workflow-create' })}
              className="w-5 h-5 rounded-md flex items-center justify-center cursor-pointer transition-colors hover:bg-[var(--surface-active)]"
              style={{ color: 'var(--muted)' }}
            >
              <Plus size={13} />
            </button>
          </div>
          <div className="space-y-0.5">
            {workflows.map((wf) => (
              <div key={wf.id} className="relative">
                <button
                  type="button"
                  aria-pressed={wf.id === selectedWorkflowId}
                  onClick={() => selectWorkflow(wf)}
                  className={`${rowBaseClass} pr-9`}
                  style={{
                    color: 'var(--fg)',
                    background: wf.id === selectedWorkflowId ? 'var(--surface-active)' : undefined,
                  }}
                >
                  <span
                    className="w-6 h-6 rounded-md flex items-center justify-center shrink-0"
                    style={{ color: 'var(--muted)' }}
                  >
                    <Layers size={14} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[12.5px] font-medium truncate">
                      {wf.name}
                    </span>
                  </span>
                </button>
                <button
                  type="button"
                  aria-label={`워크플로우 ${wf.name} 편집`}
                  className="absolute right-1 top-1/2 -translate-y-1/2 p-1.5 rounded-md text-[var(--muted)] hover:text-[var(--fg)]"
                  onClick={(e) => {
                    e.stopPropagation();
                    setModal({ kind: 'workflow-edit', ruleId: wf.id });
                  }}
                >
                  <Pencil size={13} />
                </button>
              </div>
            ))}
          </div>
        </section>

        {/* Section 2: 리드 에이전트 */}
        <section aria-label="리드 에이전트">
          <div className="px-2 pb-1.5">
            <h3
              className="text-[11.5px] font-semibold"
              style={{ color: 'var(--muted)' }}
            >
              리드 에이전트
            </h3>
          </div>
          <button
            type="button"
            aria-label="Lead 편집"
            onClick={() => setModal({ kind: 'route-edit', slotId: 'lead' })}
            className={rowBaseClass}
            style={{ color: 'var(--fg)' }}
          >
            <span
              className="w-6 h-6 rounded-md flex items-center justify-center shrink-0"
              style={{ color: 'var(--muted)' }}
            >
              <Bot size={14} />
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-[12.5px] font-medium truncate">Lead</span>
              <span
                className="block text-[11px] truncate"
                style={{ color: 'var(--muted)' }}
              >
                {leadSubtitle}
              </span>
            </span>
            <ChevronRight
              size={13}
              className="shrink-0 opacity-0 group-hover:opacity-60 transition-opacity"
              style={{ color: 'var(--muted)' }}
            />
          </button>
        </section>

        {/* Section 3: 기본 에이전트 */}
        <section aria-label="기본 에이전트">
          <div className="px-2 pb-1.5">
            <h3
              className="text-[11.5px] font-semibold"
              style={{ color: 'var(--muted)' }}
            >
              기본 에이전트
            </h3>
          </div>
          <div className="space-y-0.5">
            {BASIC_ROUTES.map(({ id, icon: Icon }) => {
              const meta = ROUTE_SLOT_META[id];
              const slot = hubState.routes[id];
              const isDimmed = meta.hasToggle && !slot.enabled;
              const subtitle =
                formatModelEntryLabel(slot.models[0]) || meta.emptySubtitle;

              return (
                <button
                  key={id}
                  type="button"
                  aria-label={`${meta.title} 편집`}
                  onClick={() => setModal({ kind: 'route-edit', slotId: id })}
                  className={rowBaseClass}
                  style={{
                    color: 'var(--fg)',
                    opacity: isDimmed ? 0.55 : 1,
                  }}
                >
                  <span
                    className="w-6 h-6 rounded-md flex items-center justify-center shrink-0"
                    style={{ color: 'var(--muted)' }}
                  >
                    <Icon size={14} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[12.5px] font-medium truncate">
                      {meta.title}
                    </span>
                    <span
                      className="block text-[11px] truncate"
                      style={{ color: 'var(--muted)' }}
                    >
                      {subtitle}
                    </span>
                  </span>
                  <ChevronRight
                    size={13}
                    className="shrink-0 opacity-0 group-hover:opacity-60 transition-opacity"
                    style={{ color: 'var(--muted)' }}
                  />
                </button>
              );
            })}
          </div>
        </section>

        {/* Section 4: 에이전트 */}
        <section aria-label="에이전트">
          <div className="flex items-center justify-between px-2 pb-1.5">
            <h3
              className="text-[11.5px] font-semibold"
              style={{ color: 'var(--muted)' }}
            >
              에이전트
            </h3>
            <button
              type="button"
              aria-label="새 에이전트"
              title="새 에이전트"
              onClick={() => setModal({ kind: 'agent-create' })}
              className="w-5 h-5 rounded-md flex items-center justify-center cursor-pointer transition-colors hover:bg-[var(--surface-active)]"
              style={{ color: 'var(--muted)' }}
            >
              <Plus size={13} />
            </button>
          </div>
          <div className="space-y-0.5">
            {hubState.agents.map((agent) => {
              const subtitle = formatModelEntryLabel(agent.models[0]) || '기본';
              return (
                <button
                  key={agent.id}
                  type="button"
                  aria-label={`${agent.name} 편집`}
                  onClick={() => setModal({ kind: 'agent-edit', agentId: agent.id })}
                  className={rowBaseClass}
                  style={{
                    color: 'var(--fg)',
                    opacity: agent.enabled ? 1 : 0.55,
                  }}
                >
                  <span
                    className="w-6 h-6 rounded-md flex items-center justify-center shrink-0"
                    style={{ color: 'var(--muted)' }}
                  >
                    <Bot size={14} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[12.5px] font-medium truncate">
                      {agent.name}
                    </span>
                    <span
                      className="block text-[11px] truncate"
                      style={{ color: 'var(--muted)' }}
                    >
                      {subtitle}
                    </span>
                  </span>
                  <ChevronRight
                    size={13}
                    className="shrink-0 opacity-0 group-hover:opacity-60 transition-opacity"
                    style={{ color: 'var(--muted)' }}
                  />
                </button>
              );
            })}
          </div>
        </section>
      </div>

      {/* Modals */}
      {modal?.kind === 'workflow-create' && (
        <WorkflowRuleModal
          mode="create"
          onSave={handleSaveWorkflow}
          onClose={() => setModal(null)}
        />
      )}
      {modal?.kind === 'workflow-edit' && activeWorkflowForEdit && (
        <WorkflowRuleModal
          mode="edit"
          initial={activeWorkflowForEdit}
          onSave={handleSaveWorkflow}
          onDelete={handleDeleteWorkflow}
          onClose={() => setModal(null)}
        />
      )}
      {modal?.kind === 'route-edit' && (
        <RouteAgentModal
          slotId={modal.slotId}
          initial={hubState.routes[modal.slotId]}
          onSave={handleSaveRoute}
          onClose={() => setModal(null)}
        />
      )}
      {modal?.kind === 'agent-create' && (
        <WorkerAgentModal
          mode="create"
          onSave={handleSaveAgent}
          onClose={() => setModal(null)}
        />
      )}
      {modal?.kind === 'agent-edit' && activeAgentForEdit && (
        <WorkerAgentModal
          mode="edit"
          initial={activeAgentForEdit}
          onSave={handleSaveAgent}
          onDelete={handleDeleteAgent}
          onClose={() => setModal(null)}
        />
      )}
    </div>
  );
};
