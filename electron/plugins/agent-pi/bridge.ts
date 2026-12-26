import { loadHarnessConfig } from './harnessConfig';
import { PiEventCoalescer } from './coalescer';
import { PiConfirmationRegistry } from './confirmation';
import { fetchPiQuota } from './quota';
import type { QuotaBucket } from '../../../src/shared/types';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentSendPromptRequest, AgentSendPromptResult } from '../../../src/shared/agentProtocol';
import type { ChatProfile } from '../../../src/shared/chatProfiles';
import type { AgentEvent, PermissionPrompt } from '../../../src/shared/types';
import { PI_MODELS, piSelection, type PiModel } from '../../../src/plugins/agent-pi/models';
import { piHarnessMode } from '../../../src/shared/piHarness';
import { PiAccounts } from './accounts';
import { conversationFile, parsePiSession, sessionsDir } from './history';
import { launchPi, PiLogin, type Launch, type Output } from './process';

interface Runner {
  child: ChildProcess;
  profile: ChatProfile;
  ready: boolean;
  generation: number;
  idle?: NodeJS.Timeout;
  stopWhenIdle?: boolean;
  readySince?: number;
  quota?: { key: string; promise: Promise<QuotaBucket[]>; finish: (items?: QuotaBucket[]) => void };
  boot?: NodeJS.Timeout;
  catalog?: { key: string; promise: Promise<PiModel[]>; finish: (items?: PiModel[]) => void };
  steering: Map<string, (ok: boolean) => void>;
}

interface Turn {
  id: string;
  model: string;
  runner: Runner;
  start?: () => void;
  permissions: PermissionPrompt[];
  stopped?: NodeJS.Timeout;
  cancelDone?: () => void;
  cancelling?: Promise<void>;
}

interface Tab {
  profileId: string;
  cwd: string;
  conversationId: string;
  opened: boolean;
  lastActiveAt: number;
  released?: boolean;
  active?: Turn;
}

const failures: Record<string, string> = {
  busy: '이 대화의 이전 작업이 끝난 뒤 다시 시도해 주세요.',
  compact: '압축할 기록이 부족하거나 요약에 실패했습니다. 기존 기록은 그대로 유지됩니다.',
  workspace: '기록에 저장된 작업 폴더가 다릅니다. 원래 폴더에서 다시 열어 주세요.',
  image: '지원하는 로컬 이미지 파일을 선택해 주세요. 첨부 합계는 20MB까지입니다.',
  attachment: '첨부 경로를 확인해 주세요. 영상과 음성은 현재 작업 폴더 안의 원본 파일을 선택해 주세요.',
  media: '영상을 보거나 원음을 들으려면 mm 확장과 ffmpeg, ffprobe가 필요합니다. 계정 관리에서 설치 상태를 확인해 주세요.',
  audio: '원음을 들으려면 GPT-6.3 Astra를 선택해 주세요.',
  extensions: 'Pi 도구를 불러오지 못했습니다. 설치된 mm 확장과 SDK 버전을 확인해 주세요.',
  model: '이 Pi 설치에서 선택한 구독 모델을 찾을 수 없습니다.',
  effort: '선택한 모델에서 이 추론 모드를 쓸 수 없습니다. 모델 목록을 새로고침하고 다시 선택해 주세요.',
  login: 'Pi 구독 인증이 만료되었습니다. 계정 관리에서 이 프로필로 다시 로그인해 주세요.',
  subscription: '구독 정보가 바뀌었습니다. Pi 계정을 확인해 주세요.',
  limit: 'ChatGPT 구독 사용량 한도에 도달했습니다.',
  provider: '구독 모델에서 요청을 처리하지 못했습니다. 로그인과 네트워크를 확인해 주세요.',
  interrupted: 'Pi 응답이 끝나기 전에 중단됐습니다. 마지막 작업 결과를 확인해 주세요.',
  runtime: 'Pi 실행 중 오류가 발생했습니다. SDK와 작업 폴더를 확인해 주세요.',
  disconnect: 'Pi 연결이 종료됐습니다. 대화 기록을 확인한 뒤 다시 시도해 주세요.',
};

function directory(input: string) {
  if (!path.isAbsolute(input) || !fs.statSync(input, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('작업 경로가 올바르지 않습니다.');
  }
  return fs.realpathSync(input);
}

export const DEFAULT_PI_IDLE_TTL_MS = 0;

export class PiBridge {
  private readonly runners = new Map<string, Runner>();
  private readonly catalogs = new Map<string, { at: number; items: PiModel[] }>();
  private readonly tabs = new Map<string, Tab>();
  private generation = 0;
  private blocker?: number;
  private readonly confirmations = new PiConfirmationRegistry((sid, turn, requestId) => {
    const active = this.tabs.get(sid)?.active;
    if (active?.id === turn && active.permissions[0]?.requestId === requestId) {
      this.respond(sid, requestId, null);
    }
  });
  private readonly events: PiEventCoalescer;
  readonly login: PiLogin;

  constructor(
    readonly accounts: PiAccounts,
    publish: (event: AgentEvent) => void,
    open: (url: string) => Promise<void>,
    private readonly launch: Launch = launchPi,
    private readonly power?: Electron.PowerSaveBlocker,
    foreground?: (sid: string) => boolean,
    private readonly idleTtlMs = DEFAULT_PI_IDLE_TTL_MS,
  ) {
    this.events = new PiEventCoalescer(publish, foreground);
    this.login = new PiLogin(accounts, open, launch);
  }

  private emit(tabSessionId: string, event: AgentEvent) {
    this.events.push({ ...event, tabSessionId, adapterId: 'agent-pi' } as AgentEvent);
  }

  startLogin(name: string, id?: string) {
    try {
      if (this.login.pending || (id && this.busy(id))) return { ok: false, error: '이 계정의 작업이나 로그인이 진행 중입니다.' };
      const profile = id ? this.accounts.profile(id) : undefined;
      if (id) this.catalogs.delete(id);
      const runner = id && this.runners.get(id);
      if (runner) this.stop(runner);
      return this.login.start(name, profile);
    } catch {
      return { ok: false, error: '원래 Pi 프로필을 확인해 주세요.' };
    }
  }

  private busy(profileId: string) {
    return [...this.tabs.values()].some(tab => tab.active && tab.profileId === profileId);
  }

  // Restoring tabs does not start Pi or unlock the keychain. Only an explicit
  // picker open/refresh performs discovery, shared across tabs of this account.
  async models(id?: string, live = false, force = false): Promise<PiModel[]> {
    if (!id) return PI_MODELS;
    const profile = this.accounts.profile(id);
    const cached = this.catalogs.get(id);
    if (!live && !force) return cached?.items ?? PI_MODELS;
    if (!force && cached && Date.now() - cached.at < 300_000) return cached.items;
    if (this.login.activeProfile === id) throw Error(failures.busy);
    const runner = this.runner(profile);
    if (runner.catalog) return runner.catalog.promise;
    const key = randomUUID();
    let finish!: (items?: PiModel[]) => void;
    const promise = new Promise<PiModel[]>((resolve, reject) => {
      const timer = setTimeout(() => finish(), 15_000);
      finish = items => {
        if (runner.catalog?.key !== key) return;
        clearTimeout(timer);
        runner.catalog = undefined;
        if (items) {
          this.catalogs.set(id, { items, at: Date.now() });
          resolve(items);
        } else reject(Error('구독 모델 목록을 갱신하지 못했습니다.'));
        this.scheduleIdle(runner);
      };
    });
    runner.catalog = { key, promise, finish };
    if (runner.ready) runner.child.send({ type: 'models', key });
    return promise;
  }

  getActiveTurnId(sid: string) { return this.tabs.get(sid)?.active?.id ?? null; }
  getProcessPid(sid: string) { return this.tabs.get(sid)?.active?.runner.child.pid ?? null; }
  listProfiles() { return this.accounts.list(); }

  private updatePower() {
    if (!this.power) return;
    if ([...this.tabs.values()].some(tab => tab.active)) {
      this.blocker ??= this.power.start('prevent-app-suspension');
    } else if (this.blocker !== undefined) {
      this.power.stop(this.blocker);
      this.blocker = undefined;
    }
  }

  async profileQuota(id: string) {
    if (this.login.activeProfile === id) throw Error('busy');
    const runner = this.runners.get(id);
    if (!runner) return fetchPiQuota(this.accounts.read(id));
    if (runner.quota) return runner.quota.promise;
    const key = randomUUID();
    let finish!: (items?: QuotaBucket[]) => void;
    const promise = new Promise<QuotaBucket[]>((resolve, reject) => {
      const timer = setTimeout(() => finish(), 18000);
      finish = items => {
        if (runner.quota?.key !== key) return;
        clearTimeout(timer);
        runner.quota = undefined;
        if (items) resolve(items);
        else reject(Error('quota'));
        if (!runner.idle) this.scheduleIdle(runner);
      };
    });
    runner.quota = { key, promise, finish };
    if (runner.ready) runner.child.send({ type: 'quota', key });
    return promise;
  }

  private scheduleIdle(runner: Runner, closing = false) {
    if (this.runners.get(runner.profile.id) !== runner) return;
    clearTimeout(runner.idle);
    runner.idle = undefined;
    const now = Date.now();
    let next = Infinity;
    let busy = false;
    for (const [sid, tab] of this.tabs) {
      if (tab.profileId !== runner.profile.id || tab.released) continue;
      if (this.idleTtlMs <= 0) return; // An open tab keeps its profile runner alive.
      // Pending approvals belong to the active turn.
      if (tab.active) {
        busy = true;
        continue;
      }
      const remaining = tab.lastActiveAt + this.idleTtlMs - now;
      if (remaining > 0) {
        next = Math.min(next, remaining);
        continue;
      }
      if (runner.ready) runner.child.send({ type: 'release', tab: sid });
      tab.released = true; // keep opened + conversationId for disk resume
      closing = true;
    }
    if (next === Infinity) {
      if (busy) return;
      if (closing) runner.stopWhenIdle = true;
      if (runner.stopWhenIdle) {
        if (!runner.catalog && !runner.quota) this.stop(runner);
        return;
      }
      if (runner.catalog || runner.quota) return;
      next = 30 * 60_000; // catalog-only runner, no tab sessions
    }
    runner.idle = setTimeout(() => this.scheduleIdle(runner, true), next);
    runner.idle.unref();
  }

  private runner(profile: ChatProfile): Runner {
    const existing = this.runners.get(profile.id);
    if (existing) {
      clearTimeout(existing.idle);
      existing.idle = undefined;
      return existing;
    }
    if (!this.accounts.available()) throw new Error('키체인 잠금을 해제해 주세요.');
    const child = this.launch(profile.homePath, false, this.accounts.read(profile.id));
    const runner: Runner = { child, profile, generation: ++this.generation, ready: false, steering: new Map() };
    this.runners.set(profile.id, runner);
    const stop = () => this.stop(runner);
    runner.boot = setTimeout(stop, 30000);
    child.on('message', (message: Output) => {
      if (this.runners.get(profile.id)?.generation !== runner.generation) return;
      if (message.type === 'failed') return stop();
      if (message.type === 'ready') {
        clearTimeout(runner.boot);
        runner.ready = true;
        runner.readySince = Date.now();
        if (runner.quota) child.send({ type: 'quota', key: runner.quota.key });
        if (runner.catalog) child.send({ type: 'models', key: runner.catalog.key });
        for (const { active } of this.tabs.values()) if (active?.runner === runner) active.start?.();
      } else if (message.type === 'quota') {
        if (runner.quota?.key === message.key) runner.quota.finish(message.buckets);
      } else if (message.type === 'models') {
        if (runner.catalog?.key === message.key) runner.catalog.finish(message.items);
      } else if (message.type === 'save') {
        try {
          this.accounts.save(profile.label, message.credential, profile.id);
          child.send({ type: 'saved', key: message.key, ok: true });
        } catch { stop(); }
      } else if (message.type === 'steered') {
        runner.steering.get(message.key)?.(message.ok);
      } else if (message.type === 'event' || message.type === 'done') {
        this.output(runner, message);
      }
    });
    child.once('exit', () => {
      if (this.runners.get(profile.id) !== runner) return;
      if (!runner.readySince || Date.now() - runner.readySince < 30_000) console.warn('Pi worker exited before stabilization', runner.generation);
      stop();
    }).on('error', stop);
    return runner;
  }

  private output(runner: Runner, message: Extract<Output, { tab: string }>) {
    const sid = message.tab;
    const tab = this.tabs.get(sid);
    const active = tab?.active;
    if (!tab || !active || active.runner !== runner || active.id !== message.turn) return;
    if (message.type === 'done') return this.finish(sid, tab, message.result);
    const event = message.event;
    // The SDK reports final usage during cancellation. The runner, tab, turn
    // and conversation checks still apply. Suppress all delayed content.
    if (active.stopped && event.type !== 'metrics') return;
    if (event.type === 'opened') {
      tab.opened = true;
      this.emit(sid, { type: 'session_init', tabSessionId: sid, agyConversationId: tab.conversationId, model: active.model });
    } else if (event.type === 'metrics') {
      if (event.metrics.conversationId === tab.conversationId) this.emit(sid, event);
    } else if (event.type === 'permission_request') {
      if (active.permissions.push(event.request) === 1) this.ask(sid, active);
    } else if (['turn_context', 'turn_state', 'text_delta', 'thinking_delta', 'tool_use', 'tool_result', 'notice'].includes(event.type)) {
      this.emit(sid, event);
    }
  }

  private ask(sid: string, active: Turn) {
    const request = active.permissions[0];
    if (!request) return;
    this.confirmations.mint(sid, active.id, request.requestId, request.options?.map(o => o.optionId) ?? []);
    this.emit(sid, { type: 'permission_request', tabSessionId: sid, request });
  }

  private finish(sid: string, tab: Tab, result?: string) {
    if (!tab.active) return;
    const { stopped, runner, permissions } = tab.active;
    clearTimeout(stopped);
    tab.active.cancelDone?.();
    this.confirmations.revokeTurn(sid, tab.active.id);
    tab.active = undefined;
    tab.lastActiveAt = Date.now();
    this.updatePower();
    if (!tab.opened) this.tabs.delete(sid);
    if (permissions.length) this.emit(sid, { type: 'permission_cleared', tabSessionId: sid });
    const cancelled = stopped || result === 'cancelled';
    const error = !cancelled && result ? failures[result] ?? failures.runtime : undefined;
    const errorClass = !error ? undefined : result === 'limit' ? 'usage_limit' :
      result === 'login' || result === 'subscription' ? 'auth_required' : undefined;
    this.emit(sid, { type: 'done', errorClass, tabSessionId: sid, exitCode: cancelled ? 130 : error ? 1 : 0, error });
    this.scheduleIdle(runner);
  }

  private stop(runner: Runner) {
    if (this.runners.get(runner.profile.id) !== runner) return;
    this.runners.delete(runner.profile.id);
    runner.catalog?.finish();
    clearTimeout(runner.idle);
    runner.quota?.finish();
    clearTimeout(runner.boot);
    for (const resolve of runner.steering.values()) resolve(false);
    for (const [sid, tab] of this.tabs) {
      if (tab.active?.runner === runner) this.finish(sid, tab, 'disconnect');
    }
    runner.child.kill();
  }

  async send(req: AgentSendPromptRequest): Promise<AgentSendPromptResult> {
    try {
      const sid = req.tabSessionId;
      const external = req.externalSessionId || req.agyConversationId;
      const parsed = external ? parsePiSession(external) : null;
      const bound = this.tabs.get(sid);
      const profileId = parsed?.profileId ?? bound?.profileId ?? req.profileId ?? (req.delegatedFrom ? this.accounts.list()[0]?.id : undefined);
      if (!sid || !profileId) throw new Error('계정 관리에서 Pi 구독 계정을 연결하고 선택해 주세요.');
      if (req.codexProfileId || (req.externalSessionId && req.agyConversationId && req.externalSessionId !== req.agyConversationId) ||
          (req.profileId !== undefined && req.profileId !== profileId) ||
          (bound && (bound.profileId !== profileId || (external && bound.conversationId !== external)))) {
        throw new Error('이 탭의 Pi 계정이나 대화를 바꿀 수 없습니다.');
      }
      const profile = this.accounts.profile(profileId);
      const cwd = directory(req.cwd);
      const addDirs = (req.addDirs ?? []).map(directory);
      if (bound && bound.cwd !== cwd) throw new Error(failures.workspace);
      if (req.deliveryMode === 'steer') {
        const active = bound?.active;
        if (!active || active.stopped || active.start || active.permissions.length) return { ok: false, steerRefused: 'not_steerable' };
        if (active.id !== req.expectedTurnId) return { ok: false, steerRefused: 'turn_conflict' };
        const key = randomUUID();
        const ok = await new Promise<boolean>(resolve => {
          active.runner.steering.set(key, value => {
            active.runner.steering.delete(key);
            resolve(value);
          });
          active.runner.child.send({ type: 'steer', key, turn: active.id, tab: sid, prompt: req.prompt, images: req.images });
        });
        return ok ? { ok, steered: true, turnId: active.id } : { ok, steerRefused: 'turn_conflict' };
      }
      if (bound?.active && (req.deliveryMode === 'follow_up' || req.deliveryMode === 'auto')) {
        return { ok: false, steerRefused: 'not_steerable' };
      }
      if (bound?.active || this.login.activeProfile === profileId) throw new Error('진행 중인 작업이나 로그인을 먼저 완료해 주세요.');
      const id = parsed?.id ?? (bound ? parsePiSession(bound.conversationId).id : randomUUID());
      const conversationId = 'pi1:' + profileId + ':' + id;
      if ([...this.tabs.entries()].some(([other, tab]) => sid !== other && tab.conversationId === conversationId)) {
        throw new Error('이미 다른 탭에서 열린 Pi 대화입니다.');
      }
      const dir = sessionsDir(profile);
      const file = parsed || bound?.opened ? conversationFile(profile, id) : undefined;
      if (!file && /^\/compact(?:\s|$)/.test(req.prompt)) throw new Error(failures.compact);
      const { model: selected, effort } = piSelection(this.catalogs.get(profileId)?.items ?? PI_MODELS, req.model, req.effort);
      const model = selected.value;
      const runner = this.runner(profile);
      runner.stopWhenIdle = false;
      const turn = randomUUID();
      const tab: Tab = bound ?? { cwd, profileId, conversationId, opened: !!parsed, lastActiveAt: Date.now() };
      this.tabs.set(sid, tab);
      const active: Turn = { id: turn, model, runner, permissions: [] };
      tab.active = active;
      tab.released = false;
      this.scheduleIdle(runner);
      this.updatePower();
      active.start = () => {
        active.start = undefined;
        runner.child.send({
          type: 'run', turn, tab: sid, cwd, addDirs, prompt: req.prompt, images: req.images,
          id, conversationId, dir, file, modelId: model, mode: req.mode, effort,
          mcpServers: req.mcpServers, delegatedFrom: req.delegatedFrom, systemPromptAppend: req.systemPromptAppend,
          harnessConfig: loadHarnessConfig(),
          piHarness: piHarnessMode(req.piHarness),
          multiAgentEffort: selected.multiAgentEffort, persistentBudget: selected.persistentBudget,
        });
      };
      if (runner.ready) active.start();
      return { ok: true, turnId: turn };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? failures[error.message] ?? error.message : failures.runtime };
    }
  }

  respond(sid: string, requestId: string, option: string | null) {
    const active = this.tabs.get(sid)?.active;
    if (!active || active.stopped || active.permissions[0]?.requestId !== requestId) return false;
    // Only the head has a grant. Denial must also release an expired request.
    if (option === null || option === 'deny') this.confirmations.revokeTurn(sid, active.id);
    else if (!this.confirmations.consume(sid, active.id, requestId, option)) return false;
    active.permissions.shift();
    active.runner.child.send({ type: 'answer', tab: sid, requestId, allow: option === 'once' || option === 'session' || option === 'always', option });
    this.emit(sid, { type: 'permission_cleared', tabSessionId: sid, requestId });
    this.ask(sid, active);
    return true;
  }

  cancel(sid: string) {
    const tab = this.tabs.get(sid);
    const active = tab?.active;
    if (!tab || !active) return;
    this.confirmations.revokeTurn(sid, active.id);
    if (active.cancelling) return active.cancelling;
    if (active.start) return this.finish(sid, tab, 'cancelled');
    active.cancelling = new Promise<void>(done => { active.cancelDone = done; });
    active.stopped = setTimeout(() => {
      if (tab.active !== active) return;
      this.finish(sid, tab, 'cancelled');
      if (!this.busy(tab.profileId)) this.stop(active.runner);
    }, 10000);
    active.runner.child.send({ type: 'cancel', tab: sid });
    return active.cancelling;
  }

  close(sid: string) {
    const tab = this.tabs.get(sid);
    if (!tab) return;
    this.confirmations.revokeTab(sid);
    this.events.flush(sid);
    void this.cancel(sid);
    clearTimeout(tab.active?.stopped);
    tab.active?.cancelDone?.();
    this.tabs.delete(sid);
    const runner = this.runners.get(tab.profileId);
    this.updatePower();
    if (!tab.released && runner?.ready) runner.child.send({ type: 'release', tab: sid });
    if (runner) this.scheduleIdle(runner, true);
  }

  dispose() {
    this.login.cancel();
    this.catalogs.clear();
    for (const tab of this.tabs.values()) {
      clearTimeout(tab.active?.stopped);
      tab.active?.cancelDone?.();
    }
    this.confirmations.dispose();
    this.tabs.clear();
    this.updatePower();
    this.events.dispose();
    for (const runner of this.runners.values()) this.stop(runner);
  }
}
