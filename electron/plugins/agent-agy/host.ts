import os from 'node:os';
import { isReadonlyOrchestratorModel } from '../../../src/plugins/agent-agy/readonlyOrchestrator';
import { assetText, type AssetRead } from '../agent-core/assetText';
import type { DeskHostContext, HostPluginModule } from '../../../src/kernel/shared/types';
import {
  AGENT_BUS,
  localTurnPrompt,
  type AgentAdapterHostService,
  type AgentSendPromptRequest,
  type AgentSendPromptResult,
} from '../../../src/shared/agentProtocol';
import {
  AGY_BUS,
  AGY_RPC,
  type AgyPluginConfig,
} from '../../../src/plugins/agent-agy/types';
import {
  ORCHESTRATOR_SERVICE_TOKEN,
  type OrchestratorHostService,
} from '../../../src/plugins/agent-orchestrator/types';
import { readGenerationPrompt } from './generationPrompt';
import {
  deleteAgyAgentProfile,
  ensureCoordinatorAgentProfile,
  listAgyAgentProfiles,
  normalizeAgentProfileId,
  saveAgyAgentProfile,
} from './agentProfiles';
import { AgyPluginBridge, normalizeReadonlyOrchestratorPrompt } from './bridge';
import { ensureBundledAgyPluginsInstalled } from './bundledPlugins';
import { AgyQuotaService } from './quota';
import { AgyRuntimeAssetProvider } from './runtimeAssets';
import { createTaskLogMonitor } from './taskLogHealth';
import { listRecentSessions, loadTranscriptMessagesWithMeta, watchTranscriptRevision } from './transcript';

export const agentAgyHostPlugin: HostPluginModule<AgyPluginConfig> = {
  activate(ctx: DeskHostContext<AgyPluginConfig>) {
    try {
      ensureCoordinatorAgentProfile();
    } catch (err) {
      console.warn('[agent-agy] unable to seed coordinator profile', err);
    }
    // Seed default bundled skills/plugins (`korean-pack`, `token-band`) on first launch
    const seedResult = ensureBundledAgyPluginsInstalled();
    if (seedResult.installed.length > 0) {
      console.log(`[agent-agy] seeded bundled plugins: ${seedResult.installed.join(', ')}`);
    }

    const quota = new AgyQuotaService();

    const taskLogs = createTaskLogMonitor((alert) => ctx.bus.publish('agent-agy:ssd-alert', alert));
    const tracked = new Map<string, { conversationId: string; stop: () => void }>();
    function trackSession(tabSessionId: string, conversationId?: string) {
      const previous = tracked.get(tabSessionId);
      if (previous?.conversationId === conversationId) return;
      previous?.stop();
      tracked.delete(tabSessionId);
      if (conversationId) {
        const stop = watchTranscriptRevision(conversationId, (revision) => {
          ctx.bus.publish('agent:transcript-updated', {
            adapterId: 'agent-agy', conversationId, tabSessionId, revision,
          });
        });
        tracked.set(tabSessionId, { conversationId, stop });
      }
      taskLogs.setSessions(Array.from(tracked.values(), (entry) => entry.conversationId));
    }

    const bridge = new AgyPluginBridge({
      getConfig: () => ctx.config.get(),
      quota,
      appVersion: ctx.host.appVersion,
      onModelsUpdated: (models) => {
        ctx.bus.publish(AGY_BUS.MODELS_UPDATED, models);
        ctx.bus.publish(AGENT_BUS.MODELS_UPDATED, { adapterId: 'agent-agy', models });
      },
      emit: (ev) => {
        if (ev.type === 'session_init') trackSession(ev.tabSessionId, ev.agyConversationId);
        const tagged = { ...ev, adapterId: 'agent-agy' };
        ctx.bus.publish(AGY_BUS.EVENT, tagged);
        ctx.bus.publish(AGENT_BUS.EVENT, tagged);
        if (ev.type === 'done' && !ev.error) {
          // Respect the 5 minute throttle and failure backoff instead of forcing `agy usage --json` on every single turn.
          void fetchQuotaAfterStartup(false);
        }
      },
    });

    let disposed = false;
    let startupTimer: ReturnType<typeof setTimeout> | undefined;
    let releaseStartup!: () => void;
    const startupGate = Promise.race([
      bridge.warmup(),
      new Promise<void>(resolve => {
        releaseStartup = resolve;
        startupTimer = setTimeout(resolve, 8_000);
      }),
    ]).finally(() => clearTimeout(startupTimer));
    ctx.scope.onDispose(() => {
      disposed = true;
      clearTimeout(startupTimer);
      releaseStartup();
    }, 'agent-agy:startup-gate');

    let probeChain: Promise<unknown> = startupGate;
    function serializeProbe<T>(run: () => Promise<T>, fallback: () => T): Promise<T> {
      const next = probeChain.then(
        () => (disposed ? fallback() : run()),
        () => (disposed ? fallback() : run())
      );
      probeChain = next.then(() => undefined, () => undefined);
      return next;
    }

    async function fetchQuotaAfterStartup(force: boolean) {
      if (force) return quota.fetchLiveQuota(true);
      return serializeProbe(() => quota.fetchLiveQuota(false), () => quota.getCachedSnapshot());
    }

    async function runtimeVersion(): Promise<string> {
      const cached = bridge.getCachedVersion();
      if (cached !== null) return cached;
      // Reserve time for the probe within the orchestrator's 3s deadline.
      const deadline = Date.now() + 2_800;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([startupGate, new Promise<void>(resolve => {
          timer = setTimeout(resolve, 2_000);
        })]);
        clearTimeout(timer);
        const version = bridge.getCachedVersion();
        if (version !== null || disposed) return version ?? '미설치';
        return await Promise.race([bridge.detectVersionAsync(), new Promise<string>(resolve => {
          timer = setTimeout(() => resolve(bridge.getCachedVersion() ?? 'unknown'), deadline - Date.now());
        })]);
      } finally {
        clearTimeout(timer);
      }
    }

    ctx.scope.onDispose(ctx.config.onChange(() => bridge.onConfigChanged()), 'agent-agy:compaction-config');

    const assetProvider = new AgyRuntimeAssetProvider({
      onAssetsMutated: () => {
        bridge.bumpAssetRevision();
        void assetProvider.scanAssets().then((proj) => {
          ctx.bus.publish(AGY_BUS.ASSETS_UPDATED, proj);
          ctx.bus.publish(AGENT_BUS.ASSETS_UPDATED, { adapterId: 'agent-agy', projection: proj });
        });
      },
    });

    ctx.scope.onDispose(() => {
      taskLogs.dispose();
      for (const entry of tracked.values()) entry.stop();
      tracked.clear();
      bridge.dispose();
      quota.dispose();
    }, 'agent-agy:dispose-services');

    // Single-source quota fs.watch + window focus refresh
    ctx.scope.onDispose(quota.startWatcher(), 'agent-agy:quota-watcher');
    ctx.scope.onDispose(
      quota.onChange((snap) => {
        const taggedSnap = { ...snap, adapterId: 'agent-agy' };
        ctx.bus.publish(AGY_BUS.QUOTA_UPDATED, taggedSnap);
        ctx.bus.publish(AGENT_BUS.QUOTA_UPDATED, { adapterId: 'agent-agy', snapshot: taggedSnap });
      }),
      'agent-agy:quota-sub'
    );
    ctx.host.onWindowFocus(() => {
      void fetchQuotaAfterStartup(false);
    });

    // Register Layer 2 RuntimeAssetProvider with Host Kernel Introspection Hub
    ctx.host.registerRuntimeAssetProvider(assetProvider);

    function watchSession(tabSessionId: string, conversationId: string) {
      trackSession(tabSessionId, conversationId);
      return bridge.watchSession(tabSessionId, conversationId);
    }
    function unwatchSession(tabSessionId: string) {
      trackSession(tabSessionId);
      bridge.unwatchSession(tabSessionId);
    }
    function closeSession(tabSessionId: string) {
      trackSession(tabSessionId);
      return bridge.closeSession(tabSessionId);
    }

    const adapterService: AgentAdapterHostService = {
      id: 'agent-agy',
      displayName: 'Antigravity CLI (agy)',
      capabilities: {
        quota: true,
        runtimeAssets: true,
        sessionHistory: true,
        interactiveApproval: true,
        userQuestions: true,
        get steering(): boolean {
          return bridge.supportsSteering();
        },
      },
      sendPrompt: async (request) => {
        const req = normalizeReadonlyOrchestratorPrompt(request, ctx.config.get().defaultModel);
        const requiresInjection = !req.delegatedFrom && isReadonlyOrchestratorModel(req.model);
        if (req.mcpServers === undefined || requiresInjection) {
          const orchestrator = ctx.services.get<OrchestratorHostService>(ORCHESTRATOR_SERVICE_TOKEN);
          if (orchestrator) {
            const effectiveMode = req.mode || ctx.config.get().localPermission || 'auto';
            const isSlashOrSteer = req.deliveryMode === 'steer' || req.prompt.trim().startsWith('/');
            const injection = orchestrator.prepareSessionInjection({
              tabSessionId: req.tabSessionId,
              adapterId: 'agent-agy',
              cwd: req.cwd,
              mode: effectiveMode,
              model: req.model,
              effort: req.effort,
              orchestrationMode: req.orchestrationMode,
              moonshotBoost: req.moonshotBoost,
              agentProfile: req.agentProfile ?? ctx.config.get().defaultAgentProfile,
              delegatedFrom: req.delegatedFrom,
              skipTurnDirective: isSlashOrSteer,
            });
            if (injection) {
              const mergedPromptAppend = [req.systemPromptAppend, injection.systemPromptAppend]
                .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
                .join('\n\n');
              return bridge.sendPrompt({
                ...req,
                ...localTurnPrompt(req.prompt, isSlashOrSteer ? undefined : injection.turnDirective),
                mcpServers: [
                  injection.mcpServer,
                  ...(req.mcpServers ?? []).filter(server => server.name !== injection.mcpServer.name),
                ],
                ...(mergedPromptAppend ? { systemPromptAppend: mergedPromptAppend } : {}),
              });
            }
            if (!requiresInjection && !isSlashOrSteer && !req.delegatedFrom) {
              const pendingDirective = orchestrator.consumePendingTurnDirective?.(req.tabSessionId);
              if (pendingDirective) {
                return bridge.sendPrompt({
                  ...req,
                  ...localTurnPrompt(req.prompt, pendingDirective),
                });
              }
            }
          }
        }
        if (requiresInjection) {
          return { ok: false, error: '오케스트레이터 MCP 서버가 준비되지 않아 읽기전용 코디네이터를 시작할 수 없습니다. 잠시 후 다시 시도하거나 일반 모델로 전환해 주세요.' };
        }
        return bridge.sendPrompt(req);
      },
      cancelTurn: (tabSessionId) => bridge.cancelTurn(tabSessionId),
      submitAuthCode: (tabSessionId, code) => bridge.submitAuthCode(tabSessionId, code),
      startCliLogin: (methodId) => bridge.startCliLogin(methodId),
      cancelCliLogin: () => bridge.cancelCliLogin(),
      respondQuestion: (tabSessionId, requestId, answers) =>
        bridge.respondQuestion(tabSessionId, requestId, answers),
      respondPermission: (tabSessionId, requestId, optionId) =>
        bridge.respondPermission(tabSessionId, requestId, optionId),
      watchSession,
      unwatchSession,
      closeSession,
      listSessions: (limit = 40) => listRecentSessions(limit),
      loadSession: (conversationId) => loadTranscriptMessagesWithMeta(conversationId, quota.getCachedSnapshot()),
      getQuota: async (force = false) => {
        if (force) return fetchQuotaAfterStartup(true);
        const cached = quota.getCachedSnapshot();
        if (cached.buckets.length > 0) {
          void fetchQuotaAfterStartup(false);
          return cached;
        }
        return fetchQuotaAfterStartup(false);
      },
      listModels: async (force = false) => {
        if (force) return bridge.listModels(true);
        return serializeProbe(() => bridge.listModels(false), () => []);
      },
      getRuntimeInfo: async () => {
        const ver = await runtimeVersion();
        const meta = quota.getAccountMeta();
        return {
          appVersion: ctx.host.appVersion,
          cliVersion: ver,
          agyCliVersion: ver,
          hostname: os.hostname(),
          email: meta.email,
          planTier: meta.planTier,
        };
      },
      scanRuntimeAssets: (cwd) => assetProvider.scanAssets(cwd),
      getActiveTurnId: (tabSessionId) => bridge.getActiveTurnId(tabSessionId),
      getProcessPid: (tabSessionId) => bridge.getProcessPid(tabSessionId),
    };

    ctx.services.provide('agent-adapter:agy', adapterService);
    ctx.services.provide('agent-adapter', adapterService);

    // Namespaced RPC endpoints (`agent-agy:*`)
    ctx.rpc.handle<{ limit?: number } | undefined, ReturnType<typeof listRecentSessions>>(
      AGY_RPC.SESSIONS_LIST,
      (payload) => listRecentSessions(payload?.limit ?? 40)
    );
    ctx.rpc.handle<{ conversationId: string }>(
      AGY_RPC.SESSIONS_PROMPT,
      ({ conversationId }) => readGenerationPrompt(conversationId)
    );
    ctx.rpc.handle<{ conversationId: string }, ReturnType<typeof adapterService.loadSession>>(
      AGY_RPC.SESSIONS_LOAD,
      (payload) => adapterService.loadSession(payload.conversationId)
    );
    ctx.rpc.handle<{ tabSessionId: string; conversationId: string }>(
      AGY_RPC.SESSIONS_WATCH,
      (payload) => watchSession(payload.tabSessionId, payload.conversationId)
    );
    ctx.rpc.handle<{ tabSessionId: string }, void>(AGY_RPC.SESSIONS_UNWATCH, (payload) => {
      unwatchSession(payload.tabSessionId);
    });
    ctx.rpc.handle<{ tabSessionId: string }, void>(AGY_RPC.SESSIONS_CLOSE, (payload) =>
      closeSession(payload.tabSessionId)
    );
    ctx.rpc.handle<AgentSendPromptRequest, AgentSendPromptResult>(
      AGY_RPC.PROMPT_SEND,
      ({ mcpServers: _mcp, delegatedFrom: _del, systemPromptAppend: _sys, ...request }) =>
        adapterService.sendPrompt(request)
    );
    ctx.rpc.handle<{ tabSessionId: string; cancelAutoResumeAt?: number }, void>(
      AGY_RPC.PROMPT_CANCEL,
      (payload) => {
        if ('cancelAutoResumeAt' in payload) {
          bridge.cancelAutoResume(payload.tabSessionId, payload.cancelAutoResumeAt);
          return;
        }
        bridge.cancelTurn(payload.tabSessionId);
      }
    );
    ctx.rpc.handle<{ tabSessionId: string; code: string }, boolean>(
      AGY_RPC.AUTH_SUBMIT,
      (payload) => bridge.submitAuthCode(payload.tabSessionId, payload.code)
    );
    ctx.rpc.handle<{ tabSessionId?: string; methodId?: string } | undefined, { ok: boolean; error?: string }>(
      AGY_RPC.AUTH_LOGIN,
      async (payload) => await bridge.startCliLogin(payload?.methodId)
    );
    ctx.rpc.handle<{ tabSessionId?: string } | undefined, boolean>(
      AGY_RPC.AUTH_CANCEL,
      () => bridge.cancelCliLogin()
    );
    ctx.rpc.handle<{ tabSessionId: string; requestId: string; optionId: string | null }, boolean>(
      AGY_RPC.PERMISSION_RESPOND,
      (payload) => bridge.respondPermission(payload.tabSessionId, payload.requestId, payload.optionId)
    );
    ctx.rpc.handle<{ tabSessionId: string; requestId: string; answers: Record<string, string | string[]> | null }, boolean>(
      'agent-agy:question.respond',
      payload => adapterService.respondQuestion!(payload.tabSessionId, payload.requestId, payload.answers)
    );
    ctx.rpc.handle<{ force?: boolean } | undefined>(AGY_RPC.QUOTA_GET, (payload) =>
      adapterService.getQuota(Boolean(payload?.force))
    );
    ctx.rpc.handle<{ force?: boolean } | undefined>(AGY_RPC.MODELS_LIST, (payload) =>
      adapterService.listModels(Boolean(payload?.force))
    );
    ctx.rpc.handle<void>(AGY_RPC.RUNTIME_INFO, () => adapterService.getRuntimeInfo());
    ctx.rpc.handle<AssetRead>('agent-agy:assets.read', async request =>
      assetText(await assetProvider.scanAssets(request.cwd), request));
    ctx.rpc.handle<{ cwd?: string } | undefined>(AGY_RPC.ASSETS_SCAN, (payload) =>
      assetProvider.scanAssets(payload?.cwd)
    );
    ctx.rpc.handle<{ assetId: string; enabled: boolean; scope?: 'session' | 'workspace' | 'global'; cwd?: string }>(
      AGY_RPC.ASSETS_TOGGLE,
      async (payload) => {
        const res = await assetProvider.toggleAsset(payload);
        if (res.ok) {
          const proj = await assetProvider.scanAssets(payload.cwd);
          ctx.bus.publish(AGY_BUS.ASSETS_UPDATED, proj);
          ctx.bus.publish(AGENT_BUS.ASSETS_UPDATED, { adapterId: 'agent-agy', projection: proj });
        }
        return res;
      }
    );
    ctx.rpc.handle<void, ReturnType<typeof listAgyAgentProfiles>>(AGY_RPC.AGENTS_LIST, () =>
      listAgyAgentProfiles()
    );
    ctx.rpc.handle<{ agentProfile?: string }, { ok: boolean; defaultAgentProfile: string }>(
      AGY_RPC.AGENTS_SET_DEFAULT,
      async (payload) => {
        const normalized = normalizeAgentProfileId(payload?.agentProfile);
        const valid = listAgyAgentProfiles().some((p) => p.id === normalized);
        const next = valid ? normalized : 'default';
        await ctx.config.set({ defaultAgentProfile: next });
        return { ok: valid, defaultAgentProfile: next };
      }
    );
    ctx.rpc.handle<
      import('../../../src/plugins/agent-agy/types').AgyAgentSaveRequest,
      import('../../../src/plugins/agent-agy/types').AgyAgentSaveResult
    >(AGY_RPC.AGENTS_SAVE, (payload) => {
      const res = saveAgyAgentProfile(payload);
      if (res.ok) {
        ctx.bus.publish('agent-agy:profiles.updated', { id: res.profile?.id });
      }
      return res;
    });
    ctx.rpc.handle<
      { id: string },
      import('../../../src/plugins/agent-agy/types').AgyAgentDeleteResult
    >(AGY_RPC.AGENTS_DELETE, async (payload) => {
      const res = deleteAgyAgentProfile(payload?.id || '');
      if (res.ok) {
        const currentDefault = ctx.config.get().defaultAgentProfile;
        if (currentDefault === payload?.id) {
          await ctx.config.set({ defaultAgentProfile: 'default' });
        }
        ctx.bus.publish('agent-agy:profiles.updated', { deleted: payload?.id });
      }
      return res;
    });

    void fetchQuotaAfterStartup(false);
  },
};
