import { BrowserWindow, dialog, powerSaveBlocker, safeStorage } from 'electron';
import os from 'node:os';
import path from 'node:path';
import type { HostPluginModule } from '../../../src/kernel/shared/types';
import { AGENT_BUS, localTurnPrompt, type AgentAdapterHostService, type AgentSendPromptRequest } from '../../../src/shared/agentProtocol';
import { ORCHESTRATOR_SERVICE_TOKEN, type OrchestratorHostService } from '../../../src/plugins/agent-orchestrator/types';
import { PI_ADAPTER, type PiStatus } from '../../../src/plugins/agent-pi/manifest';
import { PiAccounts } from './accounts';
import { previewPiPrompt } from './process';
import { PiQuotaService } from './quota';
import { PiBridge } from './bridge';
import { listPiSessions, loadPiSession } from './history';
import { buildHarnessSnapshot, loadHarnessConfig, saveHarnessConfig, type HarnessPatch } from './harnessConfig';
import { discoverPi } from './runtime';
import { referenceDraft, referenceFormats } from './reference';

export const agentPiHostPlugin: HostPluginModule = {
  activate(ctx) {
    const snapshot = () => buildHarnessSnapshot(discoverPi().version || undefined);
    ctx.rpc.handle('harness:snapshot', snapshot);
    ctx.rpc.handle('harness:update', (patch: HarnessPatch) => {
      saveHarnessConfig(patch);
      const updated = snapshot();
      ctx.bus.publish('harness:updated', updated);
      return updated;
    });
    const accounts = new PiAccounts(path.join(ctx.host.dataDir, 'profiles'), safeStorage);
    const bridge = new PiBridge(accounts, event => {
      ctx.bus.publish(PI_ADAPTER.busEventTopic, event);
      ctx.bus.publish(AGENT_BUS.EVENT, event);
    }, url => ctx.host.openExternal(url), undefined, powerSaveBlocker, () => !!BrowserWindow.getFocusedWindow());
    const quota = new PiQuotaService(bridge, snapshot => {
      ctx.bus.publish(PI_ADAPTER.busQuotaTopic, snapshot);
      ctx.bus.publish(AGENT_BUS.QUOTA_UPDATED, { adapterId: PI_ADAPTER.id, snapshot });
    });
    ctx.scope.onDispose(() => bridge.dispose(), 'agent-pi:dispose');
    ctx.rpc.handle<void, PiStatus>('agent-pi:status', () => {
      const { version, media, ffmpeg } = discoverPi();
      return { version, media: !!media, ffmpeg, keychain: accounts.keychain };
    });
    ctx.rpc.handle('agent-pi:prompt.preview', (input: Parameters<typeof previewPiPrompt>[0]) => previewPiPrompt(input));
    ctx.rpc.handle<void, string | null>('agent-pi:reference.pick', async () => {
      const win = BrowserWindow.getFocusedWindow();
      if (!win) return null;
      const result = await dialog.showOpenDialog(win, {
        title: '참고자료 본문 넣기', buttonLabel: '초안에 넣기',
        message: '첫 메시지에 파일 전체가 들어갑니다. 전송 전에 내용을 확인하세요. UTF-8, 최대 32 KiB.',
        properties: ['openFile'], filters: [{ name: '텍스트 자료', extensions: referenceFormats }],
      });
      if (result.canceled || !result.filePaths[0]) return null;
      return referenceDraft(result.filePaths[0]).catch(() => { throw Error('reference'); });
    });
    ctx.rpc.handle('agent-pi:profiles.list', () => accounts.list());
    ctx.rpc.handle<{ name: string; profileId?: string }>('agent-pi:profiles.add', async input => {
      const result = await bridge.startLogin(input.name.trim(), input.profileId);
      if (result.ok) ctx.bus.publish('agent-pi:profiles.updated', {});
      return result;
    });
    ctx.rpc.handle('agent-pi:auth.cancel', () => bridge.login.cancel());
    const sendPrompt = async (req: AgentSendPromptRequest) => {
      if (req.mcpServers || req.delegatedFrom) return bridge.send(req);
      const config = loadHarnessConfig();
      if (config.mode === 'raw' || !config.modules.mcpProxy) {
        return bridge.send({ ...req, ...localTurnPrompt(req.prompt) });
      }
      const orchestrator = ctx.services.get<OrchestratorHostService>(ORCHESTRATOR_SERVICE_TOKEN);
      const skipTurnDirective = req.deliveryMode === 'steer' || req.prompt.trim().startsWith('/');
      let confirmDelivery: (() => void) | undefined;
      let soloDirective: string | undefined;
      const inj = orchestrator?.prepareSessionInjection({
        tabSessionId: req.tabSessionId, adapterId: PI_ADAPTER.id, cwd: req.cwd, mode: req.mode,
        orchestrationMode: req.orchestrationMode, moonshotBoost: req.moonshotBoost,
        skipTurnDirective,
        deferTurnDelivery(confirm, directive) {
          confirmDelivery = confirm;
          soloDirective = directive;
        },
      });
      const directive = skipTurnDirective ? undefined : inj
        ? inj.turnDirective : confirmDelivery ? soloDirective : orchestrator?.consumePendingTurnDirective?.(req.tabSessionId);
      const res = await bridge.send({
        ...req,
        ...(inj && { mcpServers: [inj.mcpServer], systemPromptAppend: inj.systemPromptAppend }),
        ...localTurnPrompt(req.prompt, directive ?? undefined),
      });
      if (res.ok) confirmDelivery?.();
      return res;
    };
    // Only host services may supply executable MCP transports or delegation metadata.
    ctx.rpc.handle<AgentSendPromptRequest>('agent-pi:prompt.send',
      ({ mcpServers, delegatedFrom, systemPromptAppend, ...request }) => sendPrompt(request));
    ctx.rpc.handle<{ tabSessionId: string }>('agent-pi:prompt.cancel', input => bridge.cancel(input.tabSessionId));
    ctx.rpc.handle<{ tabSessionId: string; requestId: string; optionId: string | null }>(
      'agent-pi:permission.respond', input => bridge.respond(input.tabSessionId, input.requestId, input.optionId)
    );
    ctx.rpc.handle<{ limit?: number }>('agent-pi:sessions.list', input => listPiSessions(accounts, input?.limit ?? 30));
    ctx.rpc.handle<{ conversationId: string }>('agent-pi:sessions.load', input => loadPiSession(accounts, input.conversationId));
    ctx.rpc.handle('agent-pi:sessions.watch', () => null);
    ctx.rpc.handle('agent-pi:sessions.unwatch', () => {});
    ctx.rpc.handle<{ tabSessionId: string }>('agent-pi:sessions.close', input => bridge.close(input.tabSessionId));
    ctx.rpc.handle<{ profileId?: string; live?: boolean; force?: boolean }>('agent-pi:models.list',
      input => bridge.models(input?.profileId, input?.live, input?.force));
    ctx.rpc.handle<{ force?: boolean } | undefined>('agent-pi:quota.get', input => quota.getQuota(input?.force));
    const runtimeInfo = () => ({
      appVersion: ctx.host.appVersion, cliVersion: discoverPi().version || '미설치', hostname: os.hostname(),
      email: null, planTier: null, homePath: accounts.root,
    });
    ctx.rpc.handle('agent-pi:runtime.info', runtimeInfo);
    const cancel = (sid: string) => bridge.cancel(sid);
    const service: AgentAdapterHostService & { label: string; cancel: typeof cancel } = {
      id: PI_ADAPTER.id, label: 'Pi', displayName: PI_ADAPTER.displayName, capabilities: PI_ADAPTER.capabilities,
      sendPrompt, cancel, cancelTurn: cancel,
      respondPermission: (sid, requestId, optionId) => bridge.respond(sid, requestId, optionId),
      listSessions: (limit = 30) => listPiSessions(accounts, limit),
      loadSession: id => loadPiSession(accounts, id),
      closeSession: sid => bridge.close(sid),
      listModels: force => bridge.models(undefined, true, force),
      getQuota: force => quota.getQuota(force),
      getRuntimeInfo: () => {
        const info = runtimeInfo();
        return accounts.list().length ? info : { ...info, cliVersion: '미설치' };
      },
      listProfiles: () => bridge.listProfiles(),
      getActiveTurnId: sid => bridge.getActiveTurnId(sid),
      getProcessPid: sid => bridge.getProcessPid(sid),
    };
    ctx.services.provide('agent-adapter:pi', service);
    ctx.services.provide('agent-adapter', service);
  },
};
