import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Check, ChevronDown, Folder, Layers } from 'lucide-react';
import { getDeskKernelBridge, usePluginConfigStore } from '../../kernel/client';
import { ORCHESTRATOR_BUS, ORCHESTRATOR_RPC } from '../agent-orchestrator/types';
import { resolveModelSwitch, type ChatTabState } from '../pane-chat/chatStore';
import { formatModelEntryLabel, type WorkflowRuleItem } from './workflowTypes';

export function workflowTabPatch(
  state: ChatTabState,
  wf: WorkflowRuleItem,
  emptyChat: boolean
): Partial<ChatTabState> {
  const patch: Partial<ChatTabState> = { workflowId: wf.id === 'default' ? undefined : wf.id };
  if (!emptyChat) return patch;
  if (wf.cwd) patch.cwd = wf.cwd;
  patch.addDirs = wf.addDirs?.length ? [...wf.addDirs] : undefined;
  const lead = wf.routes?.lead?.models[0];
  const configs = usePluginConfigStore.getState().configsByPlugin;
  const restoreDefault = !lead && wf.id === 'default' && state.model.startsWith('agy-readonly-orchestrator-');
  const defaultAdapter = configs['pane-chat']?.defaultAdapter;
  const adapterId = lead?.adapterId ?? (restoreDefault && typeof defaultAdapter === 'string' && defaultAdapter
    ? defaultAdapter : state.adapterId);
  const adapterCfg = configs[adapterId];
  const rawMode = wf.mode ?? adapterCfg?.defaultMode ?? adapterCfg?.localPermission;
  patch.mode =
    rawMode === 'turbo' ||
    rawMode === 'auto' ||
    rawMode === 'accept-edits' ||
    rawMode === 'plan' ||
    rawMode === 'strict'
      ? rawMode
      : 'auto';
  if (restoreDefault) {
    const model = adapterCfg?.defaultModel;
    const defaultModel = typeof model === 'string' && model && !model.startsWith('agy-readonly-orchestrator-')
      ? model : 'default';
    return { ...patch, adapterId, ...resolveModelSwitch(state, defaultModel).patch, agentProfile: undefined };
  }
  if (!lead) return patch;
  return {
    ...patch,
    adapterId: lead.adapterId,
    ...resolveModelSwitch(state, lead.model).patch,
  };
}

function presetSummary(wf: WorkflowRuleItem) {
  const lead = formatModelEntryLabel(wf.routes?.lead?.models[0]);
  const parts = lead ? [`Lead: ${lead}`] : [];
  for (const [id, agent] of Object.entries(wf.agents ?? {})) {
    if (agent.enabled && agent.models[0]) {
      parts.push(`${id === 'worker' ? 'Worker' : id}: ${formatModelEntryLabel(agent.models[0])}`);
    }
  }
  return parts.join(' · ');
}

export interface WorkflowPickerChipProps {
  sessionId: string;
  workflowId?: string;
  emptyChat: boolean;
  onSelectWorkflow: (wf: WorkflowRuleItem, emptyChat: boolean) => void;
}

export const WorkflowPickerChip: React.FC<WorkflowPickerChipProps> = ({
  sessionId,
  workflowId,
  emptyChat,
  onSelectWorkflow,
}) => {
  const [open, setOpen] = useState(false);
  const [workflows, setWorkflows] = useState<WorkflowRuleItem[]>([]);
  const containerRef = useRef<HTMLDivElement>(null);

  const activeId = (workflowId || 'default').trim().toLowerCase();

  const loadWorkflows = useCallback(async () => {
    const bridge = getDeskKernelBridge();
    if (!bridge) return;
    try {
      const list = await bridge.rpc.invoke<WorkflowRuleItem[]>(ORCHESTRATOR_RPC.WORKFLOWS_LIST);
      if (Array.isArray(list)) {
        setWorkflows(list);
      }
    } catch {
      // orchestrator disabled or unavailable
    }
  }, []);

  useEffect(() => {
    void loadWorkflows();
    const bridge = getDeskKernelBridge();
    if (!bridge) return;
    return bridge.bus.subscribe(ORCHESTRATOR_BUS.WORKFLOWS_UPDATED, () => {
      void loadWorkflows();
    });
  }, [loadWorkflows]);

  // Sync restored workflowId to backend session map on mount / change
  useEffect(() => {
    const bridge = getDeskKernelBridge();
    if (!bridge || !sessionId) return;
    void bridge.rpc
      .invoke(ORCHESTRATOR_RPC.SESSION_WORKFLOW_SET, {
        tabSessionId: sessionId,
        workflowId: activeId,
      })
      .catch(() => {});
  }, [sessionId, activeId]);

  useEffect(() => {
    if (!open) return;
    const onDocDown = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDocDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onDocDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  const activeWf = workflows.find((w) => w.id === activeId);
  const label = activeWf?.name ?? (activeId === 'default' ? 'Default' : activeId);
  const isCustom = activeId !== 'default';

  const handlePick = (wf: WorkflowRuleItem) => {
    setOpen(false);
    const bridge = getDeskKernelBridge();
    if (bridge && sessionId) {
      void bridge.rpc
        .invoke(ORCHESTRATOR_RPC.SESSION_WORKFLOW_SET, {
          tabSessionId: sessionId,
          workflowId: wf.id,
        })
        .catch(() => {});
    }
    onSelectWorkflow(wf, emptyChat);
  };

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        aria-label={`워크플로우 선택 · ${label}`}
        title={activeWf?.description || `워크플로우: ${label}`}
        onClick={(e) => {
          e.stopPropagation();
          if (!open) void loadWorkflows();
          setOpen((v) => !v);
        }}
        className="inline-flex items-center h-7 gap-1 px-2 rounded-lg hover:bg-[var(--surface)] cursor-pointer transition-colors text-[12px] font-medium max-w-[160px]"
        style={{
          color: isCustom ? 'var(--accent)' : 'var(--fg-soft)',
          background: isCustom
            ? 'color-mix(in srgb, var(--accent) 10%, transparent)'
            : undefined,
        }}
      >
        <Layers size={12.5} className="shrink-0" />
        <span className="truncate">{label}</span>
        <ChevronDown size={11.5} className="shrink-0" style={{ color: 'var(--muted)' }} />
      </button>

      {open && (
        <div
          onClick={(e) => e.stopPropagation()}
          role="menu"
          aria-label="워크플로우 목록"
          className="absolute bottom-full left-0 mb-2 w-64 max-h-[42vh] overflow-y-auto scroll-thin rounded-2xl border p-1.5 z-50 space-y-0.5"
          style={{
            background: 'var(--card)',
            borderColor: 'var(--border)',
            boxShadow: 'var(--shadow-popover)',
          }}
        >
          <div
            className="px-2.5 py-1 text-[11px] font-semibold"
            style={{ color: 'var(--muted)' }}
          >
            워크플로우
          </div>
          {workflows.length === 0 ? (
            <div className="px-2.5 py-2 text-[12px]" style={{ color: 'var(--muted)' }}>
              불러오는 중...
            </div>
          ) : (
            workflows.map((wf) => {
              const selected = wf.id === activeId;
              const summary = presetSummary(wf);
              return (
                <button
                  key={wf.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  onClick={() => handlePick(wf)}
                  className="w-full text-left px-2.5 py-2 rounded-xl cursor-pointer transition-colors hover:bg-[var(--surface)] flex items-start gap-2"
                  style={{
                    background: selected ? 'var(--surface)' : undefined,
                    color: 'var(--fg)',
                  }}
                >
                  <span className="w-4 h-4 mt-0.5 flex items-center justify-center shrink-0">
                    {selected && <Check size={13} style={{ color: 'var(--accent)' }} />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[12.5px] font-medium truncate">
                      {wf.name}
                    </span>
                    {summary && (
                      <span title={summary} className="block truncate text-[11px] text-[var(--muted)]">
                        {summary}
                      </span>
                    )}
                    {wf.description && (
                      <span
                        className="block text-[11px] truncate mt-0.5"
                        style={{ color: 'var(--muted)' }}
                      >
                        {wf.description}
                      </span>
                    )}
                    {wf.cwd && (
                      <span
                        className="inline-flex items-center gap-1 text-[10.5px] font-mono truncate max-w-full mt-0.5"
                        style={{ color: 'var(--muted)' }}
                      >
                        <Folder size={10} className="shrink-0" />
                        <span className="truncate">{wf.cwd}</span>
                      </span>
                    )}
                  </span>
                </button>
              );
            })
          )}
        </div>
      )}
    </div>
  );
};
