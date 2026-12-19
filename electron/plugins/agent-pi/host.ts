import { BrowserWindow, dialog, safeStorage } from 'electron';
import os from 'node:os';
import path from 'node:path';
import type { HostPluginModule } from '../../../src/kernel/shared/types';
import { AGENT_BUS, type AgentSendPromptRequest } from '../../../src/shared/agentProtocol';
import { PI_ADAPTER, type PiStatus } from '../../../src/plugins/agent-pi/manifest';
import { PiAccounts } from './accounts';
import { previewPiPrompt } from './process';
import { PiBridge } from './bridge';
import { listPiSessions, loadPiSession } from './history';
import { discoverPi } from './runtime';
import { referenceDraft, referenceFormats } from './reference';

export const agentPiHostPlugin: HostPluginModule = {
  activate(ctx) {
    const accounts = new PiAccounts(path.join(ctx.host.dataDir, 'profiles'), safeStorage);
    const bridge = new PiBridge(accounts, event => {
      ctx.bus.publish(PI_ADAPTER.busEventTopic, event);
      ctx.bus.publish(AGENT_BUS.EVENT, event);
    }, url => ctx.host.openExternal(url));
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
    ctx.rpc.handle<AgentSendPromptRequest>('agent-pi:prompt.send', input => bridge.send(input));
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
    ctx.rpc.handle('agent-pi:quota.get', () => ({ adapterId: PI_ADAPTER.id, buckets: [], updatedAt: null }));
    ctx.rpc.handle('agent-pi:runtime.info', () => ({
      appVersion: ctx.host.appVersion, cliVersion: discoverPi().version || '미설치', hostname: os.hostname(),
      email: null, planTier: null, homePath: accounts.root,
    }));
  },
};
