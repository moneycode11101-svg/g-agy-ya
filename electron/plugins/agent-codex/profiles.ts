import { validProfileName } from '../../../src/shared/chatProfiles';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseCodexSession, type CodexPluginConfig, type CodexProfile } from '../../../src/plugins/agent-codex/types';
import type { AgentEvent } from '../../../src/shared/types';
import type { AgentSendPromptRequest, AgentSendPromptResult } from '../../../src/shared/agentProtocol';
import { CodexPluginBridge } from './bridge';
import { withProfileProbe, isCodexWorkerHome, readCodexAuthMeta, type CodexQuotaService } from './quota';
import { resolveCodexHome } from './rpcClient';

type Options = Pick<ConstructorParameters<typeof CodexPluginBridge>[0], 'getConfig' | 'emit' | 'createClient'> & {
  workersDir?: string;
};

function describe(homePath: string, label: string): CodexProfile {
  const { email, planTier, chatgptAccountId } = readCodexAuthMeta(homePath);
  const identity = [homePath, email?.toLowerCase(), chatgptAccountId];
  const id = createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 24);
  return { id, label, homePath, email, planTier };
}

function sessionId(profile: CodexProfile, thread: string) {
  return 'cx1:' + profile.id + ':' + thread;
}

export class CodexProfiles {
  private disposed = false;
  private readonly workersDir: string;
  private readonly bridges = new Map<string, CodexPluginBridge>();
  private readonly tabs = new Map<string, CodexProfile>();
  private readonly history = new Map<string, { limit: number; at: number; result: ReturnType<CodexPluginBridge['listSessions']> }>();
  private login?: { bridge: CodexPluginBridge; tab?: string; home: string };
  private quota?: CodexQuotaService;

  constructor(private readonly opts: Options) {
    this.workersDir = opts.workersDir ?? path.join(os.homedir(), '.codex-workers');
  }

  attachQuotaService(quota: CodexQuotaService) {
    this.quota = quota;
    for (const bridge of this.bridges.values()) bridge.attachQuotaService(quota);
  }

  profiles(): CodexProfile[] {
    const home = resolveCodexHome(this.opts.getConfig().codexHome);
    const profiles = [describe(fs.existsSync(home) ? fs.realpathSync(home) : home, '기본')];
    if (!fs.lstatSync(this.workersDir, { throwIfNoEntry: false })?.isDirectory()) return profiles;
    for (const dir of fs.readdirSync(this.workersDir, { withFileTypes: true })) {
      if (!dir.isDirectory() || dir.name.startsWith('.')) continue;
      const folder = path.join(this.workersDir, dir.name);
      try {
        if (!isCodexWorkerHome(folder)) continue;
        const real = fs.realpathSync(folder);
        const existing = profiles.find(p => p.homePath === real);
        if (existing) {
          existing.label = dir.name;
          existing.managed = true;
        } else {
          profiles.push({ ...describe(real, dir.name), managed: true });
        }
      } catch {
        continue;
      }
    }
    return profiles;
  }

  resolve(id?: string): CodexProfile {
    const all = this.profiles();
    const profile = id === undefined ? all[0] : all.find(p => p.id === id);
    if (!profile) throw new Error('Codex 프로필 경로나 로그인 계정이 바뀌었습니다. 원래 프로필을 확인해 주세요.');
    return profile;
  }

  private forward(profile: CodexProfile, event: AgentEvent) {
    if (event.type === 'auth_cleared') return;
    if (event.type === 'session_init' || event.type === 'done') this.history.delete(profile.id);
    if ('tabSessionId' in event && event.tabSessionId && this.tabs.get(event.tabSessionId)?.id !== profile.id) return;
    if (event.type === 'session_init') {
      event = { ...event, agyConversationId: sessionId(profile, event.agyConversationId) };
    } else if (event.type === 'metrics') {
      event = { ...event, metrics: { ...event.metrics, conversationId: sessionId(profile, event.metrics.conversationId) } };
    }
    this.opts.emit(event);
  }

  private instance(profile: CodexProfile) {
    let bridge = this.bridges.get(profile.id);
    if (!bridge) {
      bridge = new CodexPluginBridge({
        createClient: this.opts.createClient,
        profileValid: () => {
          try {
            return fs.realpathSync(profile.homePath) === profile.homePath &&
              describe(profile.homePath, profile.label).id === profile.id &&
              (profile.label === '기본' || isCodexWorkerHome(profile.homePath));
          } catch {
            return false;
          }
        },
        getConfig: () => ({ ...this.opts.getConfig(), codexHome: profile.homePath }),
        emit: ev => this.forward(profile, ev),
      });
      if (this.quota) bridge.attachQuotaService(this.quota);
      this.bridges.set(profile.id, bridge);
    }
    return bridge;
  }

  get primary() {
    return this.instance(this.resolve());
  }

  forTab(tab: string) {
    const profile = this.tabs.get(tab);
    return profile && this.bridges.get(profile.id);
  }

  async sendPrompt(req: AgentSendPromptRequest & { serviceTier?: string }): Promise<AgentSendPromptResult> {
    try {
      const { threadId, profileId } = parseCodexSession(req.externalSessionId || req.agyConversationId);
      const bound = this.tabs.get(req.tabSessionId);
      if (req.externalSessionId && req.agyConversationId && req.externalSessionId !== req.agyConversationId) {
        return { ok: false, error: 'Codex 대화 ID가 일치하지 않습니다.' };
      }
      const selected = req.profileId ?? req.codexProfileId;
      const profile = this.resolve(profileId ?? selected ?? bound?.id);
      if ((bound && bound.id !== profile.id) ||
          (selected !== undefined && selected !== profile.id) ||
          (req.codexProfileId !== undefined && req.codexProfileId !== profile.id) ||
          (threadId && !profileId && profile.id !== this.resolve().id)) {
        return { ok: false, error: '이 대화의 Codex 계정을 변경할 수 없습니다. 새 탭에서 선택해 주세요.' };
      }
      if (this.login?.home === profile.homePath) return { ok: false, error: '이 계정의 로그인을 먼저 완료해 주세요.' };
      const dirs = [req.cwd, ...(req.addDirs ?? [])];
      if (dirs.some(dir => !path.isAbsolute(dir) || !fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory())) {
        return { ok: false, error: '작업 폴더가 존재하지 않습니다. 원래 경로를 확인해 주세요.' };
      }
      this.tabs.set(req.tabSessionId, profile);
      return await this.instance(profile).sendPrompt({ ...req, externalSessionId: threadId, agyConversationId: threadId });
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Codex 계정을 열 수 없습니다.' };
    }
  }

  async closeSession(tab: string) {
    const bridge = this.forTab(tab);
    this.tabs.delete(tab);
    await bridge?.closeSession(tab);
    bridge?.releaseIdleClientIfUnused();
  }

  async read<T>(profile: CodexProfile, fn: (bridge: CodexPluginBridge) => Promise<T>): Promise<T> {
    const bridge = this.instance(profile);
    const release = bridge.retainClient();
    try {
      return await fn(bridge);
    } finally {
      release();
    }
  }

  liveClient(home: string) {
    const match = this.profiles().find(p => p.homePath === home);
    if (!match) return null;
    const bridge = this.bridges.get(match.id);
    if (!bridge) return null;
    const client = bridge.getClient();
    if (!client.isAlive) return null;
    return {
      get isAlive() { return client.isAlive; },
      ensureStarted: client.ensureStarted.bind(client),
      request: client.request.bind(client),
      dispose: () => {},
      releaseProbe: bridge.retainClient(),
    };
  }

  async listSessions(limit: number, background = false) {
    const profiles = this.profiles();
    for (const id of this.history.keys()) if (!profiles.some(p => p.id === id)) this.history.delete(id);
    const lists = await Promise.all(profiles.map(async profile => {
      let entry = this.history.get(profile.id);
      if (!background || !entry || entry.limit < limit || Date.now() - entry.at > 300_000) {
        entry = {
          limit, at: Date.now(),
          result: withProfileProbe(async () => this.disposed ? [] : this.read(profile, b => b.listSessions(limit))),
        };
        this.history.set(profile.id, entry);
      }
      const items = await entry.result;
      return items.map(item => ({
        ...item, conversationId: sessionId(profile, item.conversationId),
        title: '[' + profile.label + '] ' + item.title,
      }));
    }));
    return lists.flat().sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
  }

  async loadSession(id: string) {
    const { profileId, threadId } = parseCodexSession(id);
    if (!threadId) throw new Error('Codex 대화 ID가 없습니다.');
    const loaded = await this.read(this.resolve(profileId), b => b.loadSession(threadId));
    return loaded.metrics ? { ...loaded, metrics: { ...loaded.metrics, conversationId: id } } : loaded;
  }

  async startLogin(tab?: string, newName?: string) {
    if (this.login) return { ok: false, error: '다른 Codex 로그인이 진행 중입니다.' };
    try {
      let profile: CodexProfile;
      if (newName !== undefined) {
        if (!validProfileName(newName)) throw new Error('프로필 이름을 확인해 주세요.');
        fs.mkdirSync(this.workersDir, { recursive: true, mode: 0o700 });
        const folder = path.join(this.workersDir, newName);
        const pending = path.join(folder, '.agy-login-pending');
        if (fs.lstatSync(this.workersDir).isSymbolicLink()) throw new Error('계정 폴더가 연결 경로입니다.');
        if (fs.existsSync(folder)) {
          if (!fs.lstatSync(folder).isDirectory() || !fs.lstatSync(pending, { throwIfNoEntry: false })?.isFile() ||
              fs.lstatSync(path.join(folder, 'auth.json'), { throwIfNoEntry: false })) {
            throw new Error('이미 있는 프로필입니다. 다른 이름을 선택해 주세요.');
          }
        } else {
          fs.mkdirSync(folder, { mode: 0o700 });
          fs.writeFileSync(pending, '', { flag: 'wx', mode: 0o600 });
        }
        profile = describe(fs.realpathSync(folder), newName);
      } else {
        if (tab && !this.tabs.has(tab)) throw new Error('로그인할 계정을 확인할 수 없습니다.');
        profile = this.resolve(tab ? this.tabs.get(tab)?.id : undefined);
        if (!profile.managed) throw new Error('기본 경로의 인증은 원래 앱에서 관리합니다. 계정 관리에서 독립 계정을 추가해 주세요.');
      }
      const bridge = this.instance(profile);
      if (bridge.busyForLogin()) throw new Error('이 계정에서 실행 중인 작업이 끝난 뒤 로그인해 주세요.');
      this.login = { bridge, tab, home: profile.homePath };
      try {
        const result = await bridge.startCliLogin();
        if (result.ok) {
          if (newName) {
            if (!isCodexWorkerHome(profile.homePath)) return { ok: false, error: '프로필에 로그인 정보가 저장되지 않았습니다.' };
            fs.unlinkSync(path.join(profile.homePath, '.agy-login-pending'));
          }
          const updated = describe(profile.homePath, profile.label);
          if (updated.id !== profile.id) {
            for (const [key, bound] of this.tabs) {
              if (bound.id === profile.id && !profile.email && !profile.planTier) this.tabs.delete(key);
            }
            bridge.dispose();
            this.bridges.delete(profile.id);
          }
          return { ...result, profileId: updated.id };
        }
        return result;
      } finally {
        this.login = undefined;
      }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : '프로필을 만들지 못했습니다.' };
    }
  }

  cancelLogin(tab?: string) {
    return this.login?.tab === tab && !!this.login?.bridge.cancelCliLogin();
  }

  onConfigChanged() {
    this.history.clear();
    for (const b of this.bridges.values()) b.onConfigChanged();
  }

  releaseIdle() {
    for (const b of this.bridges.values()) b.releaseIdleClientIfUnused();
  }

  dispose() {
    this.disposed = true;
    for (const b of this.bridges.values()) b.dispose();
    this.bridges.clear();
    this.tabs.clear();
    this.history.clear();
  }
}
