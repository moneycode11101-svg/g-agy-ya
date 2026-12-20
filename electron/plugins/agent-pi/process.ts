import { promisify } from 'node:util';
import { PI_MODELS } from '../../../src/plugins/agent-pi/models';
import { execFile, fork, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import type { AgentEvent, QuotaBucket } from '../../../src/shared/types';
import type { ChatProfile } from '../../../src/shared/chatProfiles';
import type { PiModel } from '../../../src/plugins/agent-pi/models';
import { piHarnessMode, type PiHarnessMode } from '../../../src/shared/piHarness';
import { type PiAccounts, type Subscription, privateDirectory } from './accounts';
import { discoverPi, workerEnv } from './runtime';

export type Output =
  | { type: 'ready' | 'failed' | 'callback_unavailable' }
  | { type: 'quota'; key: string; buckets?: QuotaBucket[] }
  | { type: 'models'; key: string; items?: PiModel[] }
  | { type: 'browser'; url: string }
  | { type: 'save'; credential: Subscription; key: string }
  | { type: 'steered'; key: string; ok: boolean }
  | { type: 'event'; tab: string; turn: string; event: AgentEvent | { type: 'opened' } }
  | { type: 'done'; tab: string; turn: string; result?: string };

export type Launch = (directory: string, login: boolean, credential?: Subscription) => ChildProcess;

export const launchPi: Launch = (directory, login, credential) => {
  const runtime = discoverPi();
  if (!runtime.node || !runtime.sdk) throw new Error('Node.js 22.19 이상과 Pi 1.10 이상을 설치해 주세요.');
  const agentDir = privateDirectory(directory);
  const child = fork(path.join(__dirname, 'pi-worker.mjs'), [], {
    execPath: runtime.node,
    execArgv: [],
    cwd: agentDir,
    env: workerEnv(runtime.searchPath, agentDir),
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  child.send({ type: 'init', sdk: runtime.sdk, login, credential, media: runtime.ffmpeg ? runtime.media : undefined });
  return child;
};

export async function previewPiPrompt(input: { cwd: string; model: string; addDirs?: string[]; mode: string; effort: string; piHarness?: PiHarnessMode },
  worker = path.join(__dirname, 'pi-worker.mjs')) {
  const runtime = discoverPi();
  if (!runtime.node || !runtime.sdk) throw Error('Pi SDK 미설치');
  const model = PI_MODELS.find(item => item.value === input.model) ??
    (!input.model || input.model === 'default' ? PI_MODELS[0] : { value: input.model, label: input.model });
  const { cwd, addDirs, mode, effort } = input;
  const { stdout } = await promisify(execFile)(runtime.node,
    [worker, '--preview-prompt', runtime.sdk, JSON.stringify({ cwd, addDirs, mode, effort, model, piHarness: piHarnessMode(input.piHarness) })],
    { env: workerEnv(runtime.searchPath, path.dirname(worker)), timeout: 8000 });
  return stdout;
}

export interface LoginResult {
  ok: boolean;
  error?: string;
  profileId?: string;
}

export class PiLogin {
  private cancelPending?: () => void;
  activeProfile?: string;

  constructor(
    private readonly accounts: PiAccounts,
    private readonly open: (url: string) => Promise<void>,
    private readonly launch: Launch,
  ) {}

  get pending() { return Boolean(this.cancelPending); }

  cancel() {
    const cancel = this.cancelPending;
    cancel?.();
    return !!cancel;
  }

  async start(name: string, profile?: ChatProfile): Promise<LoginResult> {
    if (this.pending) return { ok: false, error: '진행 중인 Pi 로그인을 먼저 완료해 주세요.' };
    try {
      this.accounts.validateLogin(name, profile?.id);
      const root = privateDirectory(this.accounts.root);
      const child = this.launch(path.join(root, '.login'), true);
      return await new Promise<LoginResult>(resolve => {
        const finish = (result: LoginResult) => {
          if (this.cancelPending !== cancel) return;
          this.cancelPending = undefined;
          this.activeProfile = undefined;
          clearTimeout(timeout);
          child.kill();
          resolve(result);
        };
        const cancel = () => finish({ ok: false, error: '로그인을 취소했습니다.' });
        const fail = () => finish({ ok: false, error: 'Pi에 로그인하지 못했습니다. 브라우저와 1455 포트를 확인해 주세요.' });
        const timeout = setTimeout(fail, 180000);
        this.cancelPending = cancel;
        this.activeProfile = profile?.id;
        child.once('exit', fail).once('error', fail);
        child.on('message', (message: Output) => {
          if (this.cancelPending !== cancel) return;
          if (message.type === 'failed') return fail();
          if (message.type === 'callback_unavailable') {
            return finish({ ok: false, error: '로그인에 필요한 1455 포트를 열 수 없습니다. 다른 로그인을 마친 뒤 같은 이름으로 다시 시도하세요.' });
          }
          if (message.type === 'browser') {
            try {
              const url = new URL(message.url);
              if (url.origin !== 'https://auth.openai.com' || url.pathname !== '/oauth/authorize' ||
                  url.username || url.password || url.searchParams.get('redirect_uri') !== 'http://localhost:1455/auth/callback') return fail();
              void this.open(url.href).catch(fail);
            } catch { fail(); }
          }
          if (message.type === 'save') {
            try {
              const profileId = this.accounts.save(name, message.credential, profile?.id);
              finish({ ok: true, profileId });
            } catch (error) {
              finish({ ok: false, error: error instanceof Error ? error.message : '키체인 저장에 실패했습니다.' });
            }
          }
        });
      });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'Pi 로그인 시작에 실패했습니다.' };
    }
  }
}
