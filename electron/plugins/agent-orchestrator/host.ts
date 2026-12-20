import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DeskHostContext, HostPluginModule } from '../../../src/kernel/shared/types';
import {
  AGENT_BUS,
  type AgentAdapterHostService,
  type AgentAdapterId,
  type AgentModelsBusPayload,
  type AgentQuotaBusPayload,
} from '../../../src/shared/agentProtocol';
import type { AgentEvent, ChatMode } from '../../../src/shared/types';
import {
  ORCHESTRATOR_BUS,
  ORCHESTRATOR_RPC,
  ORCHESTRATOR_SERVICE_TOKEN,
  type DelegateTaskInput,
  type OrchestrationMode,
  type OrchestratorCliCheckResult,
  type OrchestratorHostService,
  type OrchestratorPluginConfig,
  type OrchestratorStatusSnapshot,
  type OrchestratorTaskRecord,
  type OrchestratorTaskStatus,
  type QuotaHeartbeatStatus,
  type QuotaScopeKey,
  type RouteResolutionDecision,
  type RouteResolutionRequest,
  type SessionOrchestrationOverride,
} from '../../../src/plugins/agent-orchestrator/types';
import {
  deleteWorkflowFile,
  listWorkflowFiles,
  listWorkflowRunLogs,
  saveWorkflowFile,
  watchWorkflowsDir,
} from './workflowFiles';
import { OrchestratorCoreService, type AdapterRegistryLike } from './service';

function resolveStdioBridgePath(): string {
  const baseDir = typeof __dirname !== 'undefined' ? __dirname : null;
  const candidates: string[] = [];
  if (baseDir) {
    candidates.push(
      path.join(baseDir, 'mcp-stdio-bridge.cjs'),
      path.resolve(baseDir, '../../../dist-electron/mcp-stdio-bridge.cjs')
    );
  }
  candidates.push(path.resolve(process.cwd(), 'dist-electron/mcp-stdio-bridge.cjs'));
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0];
}

function createKernelAdapterRegistry(ctx: DeskHostContext<OrchestratorPluginConfig>): AdapterRegistryLike {
  return {
    getAdapters(): readonly AgentAdapterHostService[] {
      return ctx.services.getAll<AgentAdapterHostService>('agent-adapter').map((entry) => entry.impl);
    },
    getAdapter(adapterId: AgentAdapterId): AgentAdapterHostService | undefined {
      const all = ctx.services.getAll<AgentAdapterHostService>('agent-adapter');
      return all.find((entry) => entry.impl.id === adapterId)?.impl;
    },
  };
}

interface HostDelegateRpcPayload {
  readonly caller?: {
    readonly tabSessionId?: string;
    readonly adapterId?: AgentAdapterId;
    readonly cwd?: string;
    readonly mode?: ChatMode;
  };
  readonly input?: DelegateTaskInput;
  // Flat fallback fields for simpler callers
  readonly tabSessionId?: string;
  readonly adapterId?: AgentAdapterId;
  readonly cwd?: string;
  readonly mode?: ChatMode;
  readonly prompt?: string;
  readonly title?: string;
  readonly role?: DelegateTaskInput['role'];
  readonly targetAdapter?: AgentAdapterId;
  readonly targetModel?: string;
  readonly effort?: string;
  readonly waitMode?: DelegateTaskInput['waitMode'];
  readonly timeoutMs?: number;
  readonly pinDirect?: boolean;
  readonly clientRequestId?: string;
  readonly addDirs?: readonly string[];
}

export const agentOrchestratorHostPlugin: HostPluginModule<OrchestratorPluginConfig> = {
  async activate(ctx: DeskHostContext<OrchestratorPluginConfig>): Promise<void> {
    const adapterRegistry = createKernelAdapterRegistry(ctx);
    const stdioBridgePath = resolveStdioBridgePath();

    const service = new OrchestratorCoreService({
      adapters: adapterRegistry,
      getConfig: () => ctx.config.get(),
      stdioBridgePath,
      logger: ctx.logger,
      onSessionUxChanged: () => ctx.bus.publish(ORCHESTRATOR_BUS.SESSION_UX_CHANGED, {}),
      onSideStarted: ({ prompt: _brief, ...child }) => ctx.bus.publish(ORCHESTRATOR_BUS.SIDE_STARTED, child),
      onStateChanged: (snapshot) => {
        ctx.bus.publish(ORCHESTRATOR_BUS.STATE_UPDATED, snapshot);
      },
      onTaskUpdated: (task) => {
        ctx.bus.publish(ORCHESTRATOR_BUS.TASK_UPDATED, task);
      },
      onRouteDecided: (decision) => {
        ctx.bus.publish(ORCHESTRATOR_BUS.ROUTE_DECIDED, decision);
      },
      onReserveConfirmRequired: (payload) => {
        ctx.bus.publish(ORCHESTRATOR_BUS.RESERVE_CONFIRM_REQUIRED, {
          ...payload,
          reason: payload.decision.confirmationReason,
        });
      },
    });

    // Start local loopback MCP server (degrade gracefully if port bind fails).
    try {
      const bound = await service.start();
      ctx.logger.info('[agent-orchestrator] Loopback MCP server listening', {
        url: bound.url,
        stdioBridgePath,
      });
    } catch (err) {
      ctx.logger.warn('[agent-orchestrator] Loopback MCP server failed to bind; continuing degraded', {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    // Dynamically track L2 adapters (`agent-agy`, `agent-claude`, `agent-codex`, `agent-pi`) without modifying kernel core.
    const unsubWhenAvailable = ctx.services.whenAvailable<AgentAdapterHostService>(
      'agent-adapter',
      (adapter) => {
        void (async () => {
          try {
            const models = await adapter.listModels(false);
            if (Array.isArray(models) && models.length > 0) {
              service.onModelsUpdated(adapter.id, models);
            }
          } catch {
            // Optional warm-up
          }
          try {
            const quota = await adapter.getQuota(false);
            if (quota) {
              service.onQuotaUpdated(adapter.id, quota);
            }
          } catch {
            // Optional warm-up
          }
        })();
      }
    );

    const unsubAgentEvent = ctx.bus.subscribe<AgentEvent>(AGENT_BUS.EVENT, (env) => {
      if (env.payload && ['agent-claude', 'agent-agy', 'agent-codex', 'agent-pi'].includes(env.source) &&
          (!('adapterId' in env.payload) || !env.payload.adapterId || env.payload.adapterId === env.source)) {
        service.onAgentEvent(env.payload);
      }
    });

    const unsubQuota = ctx.bus.subscribe<AgentQuotaBusPayload>(AGENT_BUS.QUOTA_UPDATED, (env) => {
      if (env.payload?.adapterId && env.payload?.snapshot) {
        service.onQuotaUpdated(env.payload.adapterId, env.payload.snapshot);
      }
    });

    const unsubModels = ctx.bus.subscribe<AgentModelsBusPayload>(AGENT_BUS.MODELS_UPDATED, (env) => {
      if (env.payload?.adapterId && Array.isArray(env.payload.models)) {
        service.onModelsUpdated(env.payload.adapterId, env.payload.models);
      }
    });

    const unsubConfig = ctx.config.onChange((next) => {
      service.applyConfig(next);
    });

    const hostService: OrchestratorHostService = {
      prepareSessionInjection: (params) => service.prepareSessionInjection(params),
      consumePendingTurnDirective: (tabSessionId) => service.consumePendingTurnDirective(tabSessionId),
      setSessionMode: (tabSessionId, opts) => service.setSessionMode(tabSessionId, opts),
      clearSessionMode: (tabSessionId) => service.clearSessionMode(tabSessionId),
      getStatusSnapshot: () => service.getStatusSnapshot(),
      delegateFromHost: (caller, input) => service.delegateFromHost(caller, input),
      cancelTask: (taskId, reason) => service.cancelTask(taskId, reason),
    };

    ctx.services.provide(ORCHESTRATOR_SERVICE_TOKEN, hostService);

    type TabRequest = { tabSessionId: string };
    const sessionId = (request: TabRequest) =>
      typeof request?.tabSessionId === 'string' ? request.tabSessionId.trim() : '';
    ctx.rpc.handle<TabRequest>(ORCHESTRATOR_RPC.SESSION_UX_GET, req => service.ux.snapshot(sessionId(req)));
    ctx.rpc.handle<TabRequest>(ORCHESTRATOR_RPC.SESSION_HUMAN_INPUT,
      req => service.ux.humanInput(sessionId(req)));
    ctx.rpc.handle<TabRequest & { targetSessionId: string; enabled: boolean }>(ORCHESTRATOR_RPC.PEER_LINK,
      req => service.ux.link(sessionId(req), req?.targetSessionId, req?.enabled));
    ctx.rpc.handle<TabRequest & { messageId: string; decision: 'released' | 'dropped' }>(
      ORCHESTRATOR_RPC.PEER_DECIDE_HOLD, req => service.ux.peers.decideHold(sessionId(req), req?.messageId, req?.decision)
    );
    ctx.rpc.handle<TabRequest & { messageId: string }>(ORCHESTRATOR_RPC.PEER_MARK_READ,
      req => service.ux.peers.markRead(sessionId(req), req?.messageId));
    ctx.rpc.handle<TabRequest & {
      proposalId: string; decision: 'here' | 'new_session'; targetAdapter?: AgentAdapterId; remember?: boolean;
    }>(ORCHESTRATOR_RPC.SIDE_DECIDE, async req => {
      if (!req || (req.decision !== 'here' && req.decision !== 'new_session')) return { ok: false };
      const result = await service.ux.side.decide({
        parentSessionId: sessionId(req), proposal_id: req.proposalId,
        decision: req.decision === 'here' ? 'here' : 'accept', targetAdapter: req.targetAdapter,
      });
      if (result.ok && req.remember === true && req.decision === 'new_session') {
        await ctx.config.set({ newTaskPromptMode: 'new_session' });
      }
      return result;
    });

    ctx.rpc.handle<void, OrchestratorStatusSnapshot>(ORCHESTRATOR_RPC.STATUS_GET, () =>
      service.getStatusSnapshot()
    );

    ctx.rpc.handle<
      { parentSessionId?: string; status?: OrchestratorTaskStatus; limit?: number } | undefined,
      OrchestratorTaskRecord[]
    >(ORCHESTRATOR_RPC.TASKS_LIST, (payload) => service.listTasks(payload));

    ctx.rpc.handle<HostDelegateRpcPayload>(ORCHESTRATOR_RPC.TASKS_DELEGATE, (payload) => {
      const caller = {
        tabSessionId: payload?.caller?.tabSessionId || payload?.tabSessionId || 'host-ui',
        adapterId: (payload?.caller?.adapterId || payload?.adapterId || 'agent-agy') as AgentAdapterId,
        cwd: payload?.caller?.cwd || payload?.cwd || os.homedir(),
        mode: (payload?.caller?.mode || payload?.mode || 'auto') as ChatMode,
      };
      const input: DelegateTaskInput = payload?.input ?? {
        prompt: String(payload?.prompt ?? ''),
        title: payload?.title,
        role: payload?.role,
        targetAdapter: payload?.targetAdapter,
        targetModel: payload?.targetModel,
        effort: payload?.effort,
        mode: payload?.mode,
        waitMode: payload?.waitMode,
        timeoutMs: payload?.timeoutMs,
        pinDirect: payload?.pinDirect,
        clientRequestId: payload?.clientRequestId,
        cwd: payload?.cwd,
        addDirs: payload?.addDirs,
      };
      return service.delegateFromHost(caller, input);
    });

    ctx.rpc.handle<{ taskId: string; reason?: string }, { ok: boolean; error?: string }>(
      ORCHESTRATOR_RPC.TASKS_CANCEL,
      (payload) => service.cancelTask(String(payload?.taskId ?? ''), payload?.reason)
    );

    ctx.rpc.handle<RouteResolutionRequest | undefined, RouteResolutionDecision>(
      ORCHESTRATOR_RPC.ROUTING_PREVIEW,
      (payload) => service.previewRoute(payload)
    );

    ctx.rpc.handle<
      { adapterId?: AgentAdapterId; quotaScope?: QuotaScopeKey } | undefined,
      { ok: true; snapshot: OrchestratorStatusSnapshot }
    >(ORCHESTRATOR_RPC.COOLDOWNS_CLEAR, (payload) => ({
      ok: true,
      snapshot: service.clearCooldowns(payload?.adapterId, payload?.quotaScope),
    }));

    ctx.rpc.handle<
      { reason?: string } | undefined,
      { ok: true; snapshot: OrchestratorStatusSnapshot }
    >(ORCHESTRATOR_RPC.BRAKE_RESET, (payload) => ({
      ok: true,
      snapshot: service.resetBrake(payload?.reason),
    }));

    ctx.rpc.handle<void, OrchestratorCliCheckResult>(ORCHESTRATOR_RPC.CLI_CHECK, () =>
      service.checkCliConnections()
    );

    ctx.rpc.handle<{ force?: boolean } | undefined, QuotaHeartbeatStatus>(
      ORCHESTRATOR_RPC.QUOTA_HEARTBEAT_RUN,
      (payload) => service.runQuotaHeartbeat({ force: payload?.force !== false })
    );

    ctx.rpc.handle<
      { tabSessionId?: string; orchestrationMode?: OrchestrationMode; moonshotBoost?: boolean } | undefined,
      { ok: true; session: SessionOrchestrationOverride; snapshot: OrchestratorStatusSnapshot }
    >(ORCHESTRATOR_RPC.SESSION_MODE_SET, (payload) => {
      const session = service.setSessionMode(String(payload?.tabSessionId ?? ''), {
        orchestrationMode: payload?.orchestrationMode,
        moonshotBoost: payload?.moonshotBoost,
      });
      return { ok: true, session, snapshot: service.getStatusSnapshot() };
    });

    ctx.rpc.handle<{ tabSessionId?: string } | undefined, { ok: true }>(
      ORCHESTRATOR_RPC.SESSION_MODE_CLEAR,
      (payload) => {
        if (payload?.tabSessionId) {
          service.clearSessionMode(String(payload.tabSessionId));
        }
        return { ok: true };
      }
    );

    ctx.rpc.handle(ORCHESTRATOR_RPC.WORKFLOWS_LIST, () => listWorkflowFiles());

    ctx.rpc.handle<
      Partial<Parameters<typeof saveWorkflowFile>[0]> | undefined,
      ReturnType<typeof saveWorkflowFile>
    >(ORCHESTRATOR_RPC.WORKFLOWS_SAVE, (payload) => {
      const result = saveWorkflowFile({
        id: payload?.id,
        name: String(payload?.name ?? ''),
        description: payload?.description,
        cwd: payload?.cwd,
        addDirs: payload?.addDirs,
        mode: payload?.mode,
        routes: payload?.routes,
        agents: payload?.agents,
        body: String(payload?.body ?? ''),
      });
      if (result.ok) {
        ctx.bus.publish(ORCHESTRATOR_BUS.WORKFLOWS_UPDATED, {});
      }
      return result;
    });

    ctx.rpc.handle<
      { id?: string } | undefined,
      ReturnType<typeof deleteWorkflowFile>
    >(ORCHESTRATOR_RPC.WORKFLOWS_DELETE, (payload) => {
      const result = deleteWorkflowFile(String(payload?.id ?? ''));
      if (result.ok) {
        ctx.bus.publish(ORCHESTRATOR_BUS.WORKFLOWS_UPDATED, {});
      }
      return result;
    });

    ctx.rpc.handle<
      { workflowId?: string; limit?: number; parentSessionId?: string } | undefined,
      ReturnType<typeof listWorkflowRunLogs>
    >(ORCHESTRATOR_RPC.WORKFLOW_RUNS_LIST, (payload) =>
      listWorkflowRunLogs(
        payload?.workflowId,
        payload?.limit ?? 40,
        undefined,
        payload?.parentSessionId
      )
    );

    ctx.rpc.handle<
      { tabSessionId?: string; workflowId?: string | null } | undefined,
      { ok: true; workflowId: string }
    >(ORCHESTRATOR_RPC.SESSION_WORKFLOW_SET, (payload) => {
      const workflowId = service.setSessionWorkflow(
        String(payload?.tabSessionId ?? ''),
        payload?.workflowId
      );
      return { ok: true, workflowId };
    });

    const stopWorkflowWatch = watchWorkflowsDir(() => {
      ctx.bus.publish(ORCHESTRATOR_BUS.WORKFLOWS_UPDATED, {});
    });

    ctx.scope.onDispose(async () => {
      stopWorkflowWatch();
      unsubWhenAvailable();
      unsubAgentEvent();
      unsubQuota();
      unsubModels();
      unsubConfig();
      await service.dispose();
    }, 'agent-orchestrator:dispose');
  },
};
