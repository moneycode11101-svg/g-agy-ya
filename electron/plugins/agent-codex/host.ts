import os from 'node:os';
import { assetText, type AssetRead } from '../agent-core/assetText';
import type { DeskHostContext, HostPluginModule } from '../../../src/kernel/shared/types';
import {
  AGENT_BUS,
  localTurnPrompt,
  type AgentAdapterHostService,
  type AgentSendPromptRequest,
} from '../../../src/shared/agentProtocol';
import {
  CODEX_BUS,
  CODEX_RPC,
  parseCodexSession,
  type CodexPluginConfig,
} from '../../../src/plugins/agent-codex/types';
import {
  ORCHESTRATOR_SERVICE_TOKEN,
  type OrchestratorHostService,
} from '../../../src/plugins/agent-orchestrator/types';
import { CodexProfiles } from './profiles';
import { CodexQuotaService } from './quota';
import { CodexRuntimeAssetProvider } from './runtimeAssets';

export const agentCodexHostPlugin: HostPluginModule<CodexPluginConfig> = {
  activate(ctx: DeskHostContext<CodexPluginConfig>) {
    const bridge = new CodexProfiles({
      getConfig: () => ctx.config.get(),
      emit: (ev) => {
        ctx.bus.publish(CODEX_BUS.EVENT, ev);
        ctx.bus.publish(AGENT_BUS.EVENT, ev);
      },
    });

    const quota = new CodexQuotaService({
      getClient: () => bridge.primary.getClient(),
      liveClient: home => bridge.liveClient(home),
      getConfig: () => ctx.config.get(),
      onEphemeralProbeFinished: () => {
        bridge.releaseIdle();
      },
    });
    bridge.attachQuotaService(quota);
    const profilesChanged = () => ctx.bus.publish(CODEX_BUS.PROFILES_UPDATED, {});
    ctx.scope.onDispose(ctx.config.onChange(() => {
      bridge.onConfigChanged();
      profilesChanged();
    }), 'agent-codex:automation-config');

    const assetProvider = new CodexRuntimeAssetProvider({
      getCodexHome: () => String(ctx.config.get().codexHome || ''),
    });

    ctx.scope.onDispose(() => {
      bridge.dispose();
      quota.dispose();
    }, 'agent-codex:dispose-services');

    ctx.scope.onDispose(
      quota.onChange((snap) => {
        ctx.bus.publish(CODEX_BUS.QUOTA_UPDATED, snap);
        ctx.bus.publish(AGENT_BUS.QUOTA_UPDATED, { adapterId: 'agent-codex', snapshot: snap });
      }),
      'agent-codex:quota-sub'
    );

    ctx.host.registerRuntimeAssetProvider(assetProvider);

    const adapterService: AgentAdapterHostService = {
      listProfiles: () => bridge.profiles(),
      id: 'agent-codex',
      displayName: 'Codex CLI (app-server)',
      capabilities: {
        quota: true,
        runtimeAssets: true,
        sessionHistory: true,
        interactiveApproval: true,
        userQuestions: true,
        steering: true,
      },
      sendPrompt: (req) => {
        let enriched = req;
        if (!req.mcpServers && req.deliveryMode !== 'steer') {
          const orch = ctx.services.get<OrchestratorHostService>(ORCHESTRATOR_SERVICE_TOKEN);
          const effectiveMode = req.mode || ctx.config.get().localPermission || 'auto';
          const isSlash = req.prompt.trim().startsWith('/');
          const injection = orch?.prepareSessionInjection({
            tabSessionId: req.tabSessionId,
            adapterId: 'agent-codex',
            cwd: req.cwd,
            mode: effectiveMode,
            orchestrationMode: req.orchestrationMode,
            moonshotBoost: req.moonshotBoost,
            delegatedFrom: req.delegatedFrom,
            skipTurnDirective: isSlash,
          });
          if (injection) {
            const combinedAppend = [req.systemPromptAppend, injection.systemPromptAppend]
              .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
              .join('\n\n');
            enriched = {
              ...req,
              ...localTurnPrompt(req.prompt, isSlash ? undefined : injection.turnDirective),
              mcpServers: [injection.mcpServer],
              ...(combinedAppend ? { systemPromptAppend: combinedAppend } : {}),
            };
          } else if (!isSlash && !req.delegatedFrom) {
            const pendingDirective = orch?.consumePendingTurnDirective?.(req.tabSessionId);
            if (pendingDirective) {
              enriched = {
                ...req,
                ...localTurnPrompt(req.prompt, pendingDirective),
              };
            }
          }
        }
        return bridge.sendPrompt(enriched);
      },
      cancelTurn: (tabSessionId) => bridge.forTab(tabSessionId)?.cancelTurn(tabSessionId) ?? Promise.resolve(),
      closeSession: (tabSessionId) => bridge.closeSession(tabSessionId),
      getActiveTurnId: (tabSessionId) => bridge.forTab(tabSessionId)?.getActiveTurnId(tabSessionId) ?? null,
      startCliLogin: () => bridge.startLogin(),
      cancelCliLogin: () => bridge.cancelLogin(),
      respondPermission: (tabSessionId, requestId, optionId) =>
        bridge.forTab(tabSessionId)?.respondPermission(tabSessionId, requestId, optionId) ?? false,
      respondQuestion: (tabSessionId, requestId, answers) =>
        bridge.forTab(tabSessionId)?.respondQuestion(tabSessionId, requestId, answers) ?? false,
      listSessions: (limit = 30) => bridge.listSessions(limit),
      loadSession: (conversationId) => bridge.loadSession(conversationId),
      getQuota: async (force = false) => {
        if (force) return quota.fetchLiveQuota(true);
        const cached = quota.getCachedSnapshot();
        if (cached.buckets.length > 0) {
          void quota.fetchLiveQuota(false);
          return cached;
        }
        return quota.fetchLiveQuota(false);
      },
      listModels: (force = false) => bridge.read(bridge.resolve(), b => b.listModels(force)),
      getRuntimeInfo: () => {
        const profile = bridge.resolve();
        return {
          appVersion: ctx.host.appVersion,
          cliVersion: bridge.primary.detectVersion(),
          hostname: os.hostname(),
          email: profile.email,
          planTier: profile.planTier,
          homePath: profile.homePath,
        };
      },
      scanRuntimeAssets: (cwd) => assetProvider.scanAssets(cwd),
    };

    ctx.services.provide('agent-adapter:codex', adapterService);
    ctx.services.provide('agent-adapter', adapterService);

    ctx.rpc.handle<void>(CODEX_RPC.PROFILES, () => bridge.profiles());
    ctx.rpc.handle<{ name: string }>(CODEX_RPC.ADD_PROFILE, payload =>
      bridge.startLogin(undefined, typeof payload?.name === 'string' ? payload.name.trim() : '').finally(profilesChanged)
    );
    ctx.rpc.handle<{ limit?: number; background?: boolean } | undefined>(CODEX_RPC.SESSIONS_LIST, (payload) =>
      bridge.listSessions(payload?.limit ?? 30, payload?.background === true)
    );
    ctx.rpc.handle<{ conversationId: string }>(CODEX_RPC.SESSIONS_LOAD, (payload) =>
      adapterService.loadSession(payload.conversationId)
    );
    const setTabViewed = (tab: string, viewed: boolean) => bridge.forTab(tab)?.setTabViewed(tab, viewed);
    ctx.rpc.handle<{ tabSessionId: string; viewed: boolean }>('agent-codex:setTabViewed', p =>
      setTabViewed(p.tabSessionId, p.viewed));
    ctx.rpc.handle<{ tabSessionId: string; conversationId: string }>(CODEX_RPC.SESSIONS_WATCH, p => {
      setTabViewed(p.tabSessionId, true);
      return null;
    });
    ctx.rpc.handle<{ tabSessionId: string }, void>(CODEX_RPC.SESSIONS_UNWATCH, p => setTabViewed(p.tabSessionId, false));

    type ThreadRequest = { threadId: string; profileId?: string };
    const target = (p: ThreadRequest) => {
      const { threadId, profileId } = parseCodexSession(p.threadId);
      if (!threadId || (profileId && p.profileId && profileId !== p.profileId)) throw new Error('Invalid Codex thread');
      return { threadId, profile: bridge.resolve(profileId ?? p.profileId) };
    };
    ctx.rpc.handle<ThreadRequest & { lastTurnId?: string }>('agent-codex:forkThread', async p => {
      const { threadId, profile } = target(p);
      const result = await bridge.read(profile, b => b.forkThread(threadId, p.lastTurnId));
      return { ...result, conversationId: 'cx1:' + profile.id + ':' + result.thread.id };
    });
    ctx.rpc.handle<ThreadRequest & { keptTurnId?: string; numTurns?: number }>('agent-codex:revertThread', p => {
      const { threadId, profile } = target(p);
      const boundary = p.keptTurnId ?? p.numTurns;
      if (boundary == null) throw new Error('Missing Codex revert boundary');
      return bridge.read(profile, b => b.revertThread(threadId, boundary));
    });
    ctx.rpc.handle<{ tabSessionId: string }, void>(CODEX_RPC.SESSIONS_CLOSE, (payload) =>
      bridge.closeSession(payload.tabSessionId)
    );
    ctx.rpc.handle<AgentSendPromptRequest & { serviceTier?: string }>(CODEX_RPC.PROMPT_SEND, (payload) => adapterService.sendPrompt(payload));
    ctx.rpc.handle<{ tabSessionId: string; cancelAutoResumeAt?: number }>(CODEX_RPC.PROMPT_CANCEL, (payload) => {
      if ('cancelAutoResumeAt' in payload) {
        // A stale HUD click must never interrupt a newer turn.
        bridge.forTab(payload.tabSessionId)?.cancelAutoResume(payload.tabSessionId, payload.cancelAutoResumeAt);
        return;
      }
      return adapterService.cancelTurn(payload.tabSessionId);
    });
    ctx.rpc.handle<{ tabSessionId?: string; methodId?: string } | undefined, { ok: boolean; error?: string }>(
      CODEX_RPC.AUTH_LOGIN,
      payload => bridge.startLogin(payload?.tabSessionId).finally(profilesChanged)
    );
    ctx.rpc.handle<{ tabSessionId?: string } | undefined, boolean>(CODEX_RPC.AUTH_CANCEL, payload =>
      bridge.cancelLogin(payload?.tabSessionId)
    );
    ctx.rpc.handle<{ tabSessionId: string; requestId: string; optionId: string | null }, boolean>(
      CODEX_RPC.PERMISSION_RESPOND,
      (payload) => adapterService.respondPermission(payload.tabSessionId, payload.requestId, payload.optionId)
    );
    ctx.rpc.handle<{ tabSessionId: string; requestId: string; answers: Record<string, string | string[]> | null }, boolean>(
      CODEX_RPC.QUESTION_RESPOND,
      (payload) => adapterService.respondQuestion!(payload.tabSessionId, payload.requestId, payload.answers)
    );
    ctx.rpc.handle<{ force?: boolean } | undefined>(CODEX_RPC.QUOTA_GET, (payload) =>
      adapterService.getQuota(Boolean(payload?.force))
    );
    ctx.rpc.handle<{ force?: boolean; profileId?: string } | undefined>(CODEX_RPC.MODELS_LIST, (payload) =>
      bridge.read(bridge.resolve(payload?.profileId), b => b.listModels(Boolean(payload?.force)))
    );
    ctx.rpc.handle<void>(CODEX_RPC.RUNTIME_INFO, () => adapterService.getRuntimeInfo());
    const scanAssets = async (payload?: { cwd?: string; profileId?: string }) => {
      if (!payload?.profileId) return assetProvider.scanAssets(payload?.cwd);
      const profile = bridge.resolve(payload.profileId);
      const scan = await new CodexRuntimeAssetProvider({ getCodexHome: () => profile.homePath }).scanAssets(payload.cwd);
      return { ...scan, adapterLabel: 'Codex · ' + profile.label };
    };
    ctx.rpc.handle(CODEX_RPC.ASSETS_SCAN, scanAssets);
    ctx.rpc.handle<AssetRead>('agent-codex:assets.read', async request => assetText(await scanAssets(request), request));
  },
};
