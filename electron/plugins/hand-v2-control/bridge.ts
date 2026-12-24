import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { createConnection, type Socket } from 'node:net';
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultBinaryPath, defaultSocketPath, type PendingConfirmation } from '../../../src/plugins/hand-v2-control/manifest';

interface Options {
  binaryPath?: string;
  socketPath?: string;
  autoStartDaemon?: boolean;
  requireConfirmNonIdempotent?: boolean;
  enableIconDetector?: boolean;
  enableLocalVlm?: boolean;
}

export interface ExecOptions {
  command: string;
  dryRun?: boolean;
  requireConfirm?: boolean;
  confirmed?: boolean;
}

interface Reply {
  [key: string]: unknown;
  ok: boolean;
  pendingId?: string;
  confirmationRequired?: boolean;
  confirmationReason?: string;
  error?: string;
}

type Fields = Record<string, unknown>;
const expand = (path: string) => path.startsWith('~/') ? homedir() + path.slice(1) : path;

export class HandV2Bridge extends EventEmitter {
  readonly pendingConfirmations = new Map<string, PendingConfirmation & { dryRun?: boolean }>();
  private readonly requests = new Map<string, {
    resolve: (reply: Reply) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }>();
  private readonly lifetime = new AbortController();
  private socket?: Socket;
  private opening?: Promise<void>;
  private daemon?: ChildProcess;

  constructor(private options: Options = {}) {
    super();
  }

  async start(opts: Options = {}) {
    if (this.lifetime.signal.aborted) throw new Error('hand-v2 disposed');
    if (this.opening) return this.opening;
    if (this.socket && !this.socket.destroyed) return;
    if (this.socket) this.disconnect(this.socket, new Error('hand-v2 disconnected'));
    this.options = { ...this.options, ...opts };
    this.opening = this.connect().finally(() => { this.opening = undefined; });
    return this.opening;
  }

  private async connect() {
    const path = expand(this.options.socketPath || defaultSocketPath);
    const { signal } = this.lifetime;
    // Retry only the initial connection during daemon startup, never a command.
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      const socket = createConnection({ path });
      this.socket = socket;
      socket.setTimeout(3000, () => socket.destroy(new Error('hand-v2 connect timeout')));
      try {
        await once(socket, 'connect', { signal });
      } catch (error) {
        socket.destroy();
        signal.throwIfAborted();
        const code = (error as NodeJS.ErrnoException).code;
        if (this.options.autoStartDaemon !== true || attempt >= 30 ||
            (code !== 'ENOENT' && code !== 'ECONNREFUSED')) throw error;
        if (!this.daemon) {
          if (attempt > 0) throw new Error('hand-v2 daemon failed to start');
          const child = spawn(expand(this.options.binaryPath || defaultBinaryPath),
            ['serve', '--socket', path], { stdio: 'ignore' });
          this.daemon = child;
          const clear = () => { if (this.daemon === child) this.daemon = undefined; };
          child.once('error', clear);
          child.once('exit', clear);
        }
        await delay(100, undefined, { signal });
        continue;
      }
      signal.throwIfAborted();
      socket.setTimeout(0);
      socket.setEncoding('utf8');
      let buffer = '';
      socket.on('data', (chunk) => {
        if (this.socket !== socket) return;
        const lines = (buffer + chunk).split('\n');
        buffer = lines.pop()!;
        for (const line of lines) {
          if (!line.trim()) continue;
          let message;
          try { message = JSON.parse(line); }
          catch { socket.destroy(new Error('Invalid hand-v2 response')); return; }
          if (message && typeof message === 'object') this.receive(message);
        }
      });
      socket.on('error', (error) => this.disconnect(socket, error));
      socket.on('close', () => this.disconnect(socket, new Error('hand-v2 disconnected')));
      socket.write(JSON.stringify({ id: randomUUID(), kind: 'subscribe' }) + '\n');
      return;
    }
  }

  private receive(message: Reply) {
    switch (message.kind) {
      case 'frame':
      case 'ax':
        return;
      case 'input': this.emit('preempted', message); return;
      case 'escalation': this.emit('escalation', message); return;
      case 'confirmation_required':
        if (!this.requests.has(String(message.id))) {
          this.emit('confirmation_required', message);
          return;
        }
        message.confirmationRequired = true;
    }
    const id = String(message.id);
    const request = this.requests.get(id);
    if (!request) return;
    clearTimeout(request.timer);
    this.requests.delete(id);
    request.resolve(message);
  }

  private disconnect(socket: Socket, error: Error) {
    if (this.socket !== socket) return;
    this.socket = undefined;
    for (const request of this.requests.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.requests.clear();
  }

  async request(payload: Fields): Promise<Reply> {
    await this.start();
    const socket = this.socket;
    if (!socket || socket.destroyed) throw new Error('hand-v2 disconnected');
    const id = randomUUID();
    const line = JSON.stringify({ ...payload, id }) + '\n';
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.requests.delete(id);
        reject(new Error('hand-v2 request timeout'));
      }, 30000);
      this.requests.set(id, { resolve, reject, timer });
      socket.write(line);
    });
  }

  doctor() { return this.request({ kind: 'doctor' }); }
  windows() { return this.request({ kind: 'windows' }); }
  look(opts: Fields = {}) { return this.request({ ...opts, kind: 'look' }); }
  detect(opts: Fields = {}) {
    return this.request({ ...opts, kind: 'detect' });
  }
  unloadModels() { return this.request({ kind: 'unloadModels' }); }

  async exec({ command, dryRun = false, requireConfirm, confirmed = false }: ExecOptions): Promise<Reply> {
    if (typeof command !== 'string' || !command.trim()) throw new Error('Invalid hand-v2 command');
    const force = requireConfirm === true;
    const reply = await this.request({
      kind: 'compact', text: command, dryRun, confirmed,
      ...(force ? { requireConfirm: true } : {}),
    });
    if (!reply.confirmationRequired && reply.error !== 'confirmation_required') return reply;
    this.lifetime.signal.throwIfAborted();
    const id = randomUUID();
    const reason = reply.confirmationReason || '실행 승인 필요';
    const pending = { id, command, reason, createdAt: Date.now(), ...(dryRun && { dryRun }), ...(force && { requireConfirm: true }) };
    this.pendingConfirmations.set(id, pending);
    this.emit('confirmation-required', pending);
    return { ok: false, confirmationRequired: true, pendingId: id, reason };
  }

  async approvePending(pendingId: string, approved: boolean): Promise<Reply> {
    const pending = this.pendingConfirmations.get(pendingId);
    if (!pending) return { ok: false, error: 'unknown_pending_id' };
    this.pendingConfirmations.delete(pendingId);
    if (approved !== true) return { ok: false, rejected: true };
    // An approval must never turn a preview into a live command.
    return this.exec({ command: pending.command, dryRun: pending.dryRun, confirmed: true });
  }

  getStatus() {
    return {
      connected: this.socket?.readyState === 'open',
      daemonPid: this.daemon?.pid,
      pendingConfirmations: [...this.pendingConfirmations.values()],
    };
  }

  dispose() {
    this.lifetime.abort();
    if (this.socket) {
      this.socket.destroy();
      this.disconnect(this.socket, new Error('hand-v2 disposed'));
    }
    this.pendingConfirmations.clear();
    this.removeAllListeners();
    const child = this.daemon;
    this.daemon = undefined;
    if (child?.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 1500);
      timer.unref();
      child.once('exit', () => clearTimeout(timer));
    }
  }
}
