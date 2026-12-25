import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { existsSync, statSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import {
  defaultBinaryPath,
  defaultContinuousEnginePath,
  defaultSocketPath,
  type PendingConfirmation,
} from '../../../src/plugins/hand-v2-control/manifest';
import {
  appendLogEntry,
  applyContinuousEvent,
  createInitialContinuousSnapshot,
  createInitialTelemetry,
  isRunActivePhase,
  normalizeBrainMode,
  parseContinuousEventLine,
  redactSecrets,
  sanitizeApprovalSummary,
  type BrainMode,
  type ContinuousCommandResult,
  type ContinuousRunStartRequest,
  type ContinuousSessionSnapshot,
  type ContinuousStdinCommand,
  type PendingApproval,
  type ThreeTierStatus,
} from '../../../src/plugins/hand-v2-control/protocol';

export interface HandV2BridgeOptions {
  binaryPath?: string;
  socketPath?: string;
  continuousEnginePath?: string;
  continuousEngineExtraArgs?: string[];
  nodePath?: string;
  defaultBrainMode?: BrainMode;
  showFloatingHud?: boolean;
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
const expand = (filePath: string) => (filePath.startsWith('~/') ? homedir() + filePath.slice(1) : filePath);
const isNodeScript = (filePath: string) => /\.(?:m?js|cjs)$/i.test(filePath);

function downgradeActiveTiers(tiers: ThreeTierStatus, localConnected: boolean): ThreeTierStatus {
  return {
    localMac: {
      ...tiers.localMac,
      status: localConnected ? 'connected' : tiers.localMac.status === 'active' ? 'idle' : tiers.localMac.status,
    },
    externalL4: {
      ...tiers.externalL4,
      status: tiers.externalL4.status === 'active' ? 'idle' : tiers.externalL4.status,
    },
    cloudWs: {
      ...tiers.cloudWs,
      status: tiers.cloudWs.status === 'active' ? 'idle' : tiers.cloudWs.status,
    },
  };
}

export class HandV2Bridge extends EventEmitter {
  readonly pendingConfirmations = new Map<string, PendingConfirmation & { dryRun?: boolean }>();
  private readonly pendingContinuousApprovals = new Map<string, PendingApproval>();
  private readonly requests = new Map<string, {
    resolve: (reply: Reply) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }>();
  private readonly lifetime = new AbortController();
  private socket?: Socket;
  private opening?: Promise<void>;
  private daemon?: ChildProcess;
  private continuousProc?: ChildProcess;
  private continuousStopMode: 'none' | 'graceful' | 'emergency' = 'none';
  private continuous: ContinuousSessionSnapshot;

  constructor(private options: HandV2BridgeOptions = {}) {
    super();
    const resolved = this.resolveContinuousEngine();
    this.continuous = createInitialContinuousSnapshot({
      brainMode: normalizeBrainMode(options.defaultBrainMode, 'auto'),
      localConnected: false,
      engineAvailable: resolved.found,
    });
  }

  private resolveContinuousEngine(): { found: boolean; path: string | null; expectedPaths: string[] } {
    const explicit = typeof this.options.continuousEnginePath === 'string'
      ? this.options.continuousEnginePath.trim()
      : '';
    const envPath = typeof process.env.HAND_V3_ENGINE_PATH === 'string'
      ? process.env.HAND_V3_ENGINE_PATH.trim()
      : '';

    const candidates: string[] = [];
    if (explicit && explicit !== defaultContinuousEnginePath) {
      candidates.push(expand(explicit));
    } else {
      if (envPath) candidates.push(expand(envPath));
      candidates.push(expand(explicit || defaultContinuousEnginePath));
    }

    for (const candidate of candidates) {
      try {
        if (existsSync(candidate) && statSync(candidate).isFile()) {
          return { found: true, path: candidate, expectedPaths: candidates };
        }
      } catch {
        // Ignore stat permission errors and continue checking candidates.
      }
    }
    return { found: false, path: null, expectedPaths: candidates };
  }

  private emitContinuousUpdate() {
    this.emit('continuous-update', this.getContinuousSnapshot());
  }

  private writeContinuousCommand(cmd: ContinuousStdinCommand): boolean {
    const stdin = this.continuousProc?.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) return false;
    try {
      stdin.write(JSON.stringify(cmd) + '\n');
      return true;
    } catch {
      return false;
    }
  }

  private terminateChildProcess(child: ChildProcess, killAfterMs = 1500) {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill('SIGTERM');
    } catch {
      return;
    }
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // Process already terminated.
        }
      }
    }, killAfterMs);
    timer.unref();
    child.once('exit', () => clearTimeout(timer));
  }

  async start(opts: HandV2BridgeOptions = {}) {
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
      if (this.continuous.tiers.localMac.status === 'idle' || this.continuous.tiers.localMac.status === 'offline') {
        this.continuous = {
          ...this.continuous,
          tiers: {
            ...this.continuous.tiers,
            localMac: { ...this.continuous.tiers.localMac, status: 'connected', updatedAt: Date.now() },
          },
        };
        this.emitContinuousUpdate();
      }
      return;
    }
  }

  private receive(message: Reply) {
    switch (message.kind) {
      case 'frame':
      case 'ax':
        return;
      case 'input':
        this.continuous = applyContinuousEvent(this.continuous, message);
        this.emit('preempted', message);
        this.emitContinuousUpdate();
        return;
      case 'escalation':
        this.emit('escalation', message);
        return;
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
    const reason = redactSecrets(reply.confirmationReason || '실행 승인 필요');
    const pending = { id, command, reason, createdAt: Date.now(), ...(dryRun && { dryRun }), ...(force && { requireConfirm: true }) };
    this.pendingConfirmations.set(id, pending);
    this.emit('confirmation-required', pending);
    this.emitContinuousUpdate();
    return { ok: false, confirmationRequired: true, pendingId: id, reason };
  }

  async approvePending(pendingId: string, approved: boolean): Promise<Reply> {
    const pending = this.pendingConfirmations.get(pendingId);
    if (!pending) return { ok: false, error: 'unknown_pending_id' };
    this.pendingConfirmations.delete(pendingId);
    this.emitContinuousUpdate();
    if (approved !== true) return { ok: false, rejected: true };
    // An approval must never turn a preview into a live command.
    return this.exec({ command: pending.command, dryRun: pending.dryRun, confirmed: true });
  }

  // ==========================================================================
  // hand-v3 Continuous Autonomous Control (JSONL stdout + stdin control)
  // ==========================================================================

  async startRun(req: ContinuousRunStartRequest): Promise<ContinuousCommandResult> {
    if (this.lifetime.signal.aborted) {
      return { ok: false, error: 'hand_v2_disposed', snapshot: this.getContinuousSnapshot() };
    }
    const goal = typeof req?.goal === 'string' ? req.goal.trim() : '';
    if (!goal) {
      return {
        ok: false,
        error: 'empty_goal',
        message: '1줄 목표(goal)를 입력하세요.',
        snapshot: this.getContinuousSnapshot(),
      };
    }
    if (this.continuousProc && isRunActivePhase(this.continuous.phase)) {
      return {
        ok: false,
        error: 'run_already_active',
        message: '이미 연속 자율 실행이 진행 중입니다. 스티어링하거나 중단 후 다시 시작하세요.',
        snapshot: this.getContinuousSnapshot(),
      };
    }

    const brainMode = normalizeBrainMode(req.brainMode ?? this.options.defaultBrainMode, 'auto');
    const targetLabel = req.targetWindowTitle
      ? redactSecrets(req.targetApp ? `${req.targetApp} — ${req.targetWindowTitle}` : req.targetWindowTitle)
      : req.targetApp
        ? redactSecrets(req.targetApp)
        : '현재 활성 창 (Auto)';

    const resolved = this.resolveContinuousEngine();
    const now = Date.now();
    const localConnected = this.socket?.readyState === 'open';

    if (!resolved.found || !resolved.path) {
      const msg = 'hand-v3 연속 실행 엔진을 찾을 수 없습니다. 설정에서 continuousEnginePath(bench/v3/continuous-engine.mjs 또는 hand-v2-run)를 확인하세요.';
      this.continuous = {
        ...this.continuous,
        runId: null,
        phase: 'unavailable',
        goal: redactSecrets(goal),
        targetLabel,
        brainMode,
        engineAvailable: false,
        engineMode: 'unavailable',
        pid: undefined,
        errorMessage: msg,
        tiers: {
          localMac: { status: localConnected ? 'connected' : 'offline', updatedAt: now },
          externalL4: { status: 'offline', updatedAt: now },
          cloudWs: { status: 'offline', updatedAt: now },
        },
        recentEvents: appendLogEntry(this.continuous.recentEvents, {
          at: now,
          level: 'warn',
          text: msg,
        }),
      };
      this.emitContinuousUpdate();
      return {
        ok: false,
        unavailable: true,
        error: 'engine_not_found',
        message: msg,
        expectedPaths: resolved.expectedPaths,
        snapshot: this.getContinuousSnapshot(),
      };
    }

    const runId = randomUUID();
    const cliArgs = [
      '--jsonl',
      '--goal', goal,
      '--brain-mode', brainMode,
      '--run-id', runId,
      ...(req.targetApp ? ['--target-app', req.targetApp] : []),
      ...(req.targetWindowId ? ['--target-window-id', req.targetWindowId] : []),
      ...(req.targetWindowTitle ? ['--target-window-title', req.targetWindowTitle] : []),
      '--socket', expand(this.options.socketPath || defaultSocketPath),
      ...(typeof req.maxSteps === 'number' && Number.isFinite(req.maxSteps) && req.maxSteps > 0
        ? ['--max-steps', String(Math.floor(req.maxSteps))]
        : []),
      ...(this.options.continuousEngineExtraArgs ?? []),
    ];

    const scriptMode = isNodeScript(resolved.path);
    const spawnCmd = scriptMode ? (this.options.nodePath || process.execPath) : resolved.path;
    const spawnArgs = scriptMode ? [resolved.path, ...cliArgs] : cliArgs;
    const spawnEnv = scriptMode && !this.options.nodePath && process.versions.electron
      ? { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
      : process.env;

    this.pendingContinuousApprovals.clear();
    this.continuousStopMode = 'none';

    let child: ChildProcess;
    try {
      child = spawn(spawnCmd, spawnArgs, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: spawnEnv,
      });
    } catch (error) {
      const msg = redactSecrets(`연속 실행 엔진 시작 실패: ${error instanceof Error ? error.message : String(error)}`);
      this.continuous = {
        ...this.continuous,
        phase: 'failed',
        errorMessage: msg,
        recentEvents: appendLogEntry(this.continuous.recentEvents, { at: now, level: 'error', text: msg }),
      };
      this.emitContinuousUpdate();
      return { ok: false, error: 'spawn_failed', message: msg, snapshot: this.getContinuousSnapshot() };
    }

    this.continuousProc = child;
    this.continuous = {
      runId,
      phase: 'starting',
      goal: redactSecrets(goal),
      targetLabel,
      brainMode,
      engineAvailable: true,
      engineMode: 'continuous-cli',
      pid: child.pid,
      startedAt: now,
      endedAt: null,
      lastSteer: null,
      tiers: {
        localMac: { status: localConnected ? 'connected' : 'active', updatedAt: now },
        externalL4: { status: brainMode === 'hand-v2-safe' ? 'idle' : 'connected', updatedAt: now },
        cloudWs: { status: brainMode === 'l4-fast' || brainMode === 'hand-v2-safe' ? 'idle' : 'connected', updatedAt: now },
      },
      telemetry: createInitialTelemetry(),
      preemption: null,
      pendingApprovals: [],
      recentEvents: appendLogEntry([], {
        at: now,
        level: 'info',
        text: `연속 자율 실행 시작 (${brainMode}) — ${goal}`,
      }),
    };

    // Never let EPIPE on stdin crash the host if the child exits quickly.
    child.stdin?.on('error', () => {});

    let stdoutBuffer = '';
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      if (this.continuousProc !== child) return;
      const lines = (stdoutBuffer + chunk).split('\n');
      stdoutBuffer = lines.pop() ?? '';
      for (const line of lines) {
        this.handleContinuousStdoutLine(line);
      }
    });

    let stderrBuffer = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (this.continuousProc !== child) return;
      const lines = (stderrBuffer + chunk).split('\n');
      stderrBuffer = lines.pop() ?? '';
      for (const line of lines) {
        const clean = redactSecrets(line).trim();
        if (!clean) continue;
        this.continuous = {
          ...this.continuous,
          recentEvents: appendLogEntry(this.continuous.recentEvents, {
            at: Date.now(),
            level: 'warn',
            text: clean,
          }),
        };
        this.emitContinuousUpdate();
      }
    });

    child.once('error', (error) => {
      if (this.continuousProc !== child) return;
      this.continuousProc = undefined;
      this.pendingContinuousApprovals.clear();
      const msg = redactSecrets(`엔진 프로세스 오류: ${error.message}`);
      this.continuous = {
        ...this.continuous,
        phase: 'failed',
        pid: undefined,
        endedAt: Date.now(),
        errorMessage: msg,
        pendingApprovals: [],
        tiers: downgradeActiveTiers(this.continuous.tiers, this.socket?.readyState === 'open'),
        recentEvents: appendLogEntry(this.continuous.recentEvents, {
          at: Date.now(),
          level: 'error',
          text: msg,
        }),
      };
      this.emitContinuousUpdate();
    });

    child.once('exit', (code, signal) => {
      if (this.continuousProc !== child) return;
      // Flush any trailing unterminated stdout line before closing state.
      if (stdoutBuffer.trim()) {
        this.handleContinuousStdoutLine(stdoutBuffer);
        stdoutBuffer = '';
      }
      this.continuousProc = undefined;
      this.pendingContinuousApprovals.clear();
      const stopMode = this.continuousStopMode;
      this.continuousStopMode = 'none';
      const exitNow = Date.now();
      const localUp = this.socket?.readyState === 'open';

      if (stopMode === 'emergency' || stopMode === 'graceful') {
        this.continuous = {
          ...this.continuous,
          phase: 'idle',
          pid: undefined,
          endedAt: this.continuous.endedAt ?? exitNow,
          pendingApprovals: [],
          tiers: downgradeActiveTiers(this.continuous.tiers, localUp),
        };
      } else if (this.continuous.phase === 'completed' || this.continuous.phase === 'failed' || this.continuous.phase === 'preempted') {
        this.continuous = {
          ...this.continuous,
          pid: undefined,
          endedAt: this.continuous.endedAt ?? exitNow,
          pendingApprovals: [],
          tiers: downgradeActiveTiers(this.continuous.tiers, localUp),
        };
      } else if (code === 0) {
        this.continuous = {
          ...this.continuous,
          phase: 'completed',
          pid: undefined,
          endedAt: exitNow,
          pendingApprovals: [],
          tiers: downgradeActiveTiers(this.continuous.tiers, localUp),
          recentEvents: appendLogEntry(this.continuous.recentEvents, {
            at: exitNow,
            level: 'info',
            text: '연속 자율 실행 정상 종료',
          }),
        };
      } else {
        const msg = `연속 실행 엔진 비정상 종료 (code=${code ?? 'null'}, signal=${signal ?? 'none'})`;
        this.continuous = {
          ...this.continuous,
          phase: 'failed',
          pid: undefined,
          endedAt: exitNow,
          errorMessage: msg,
          pendingApprovals: [],
          tiers: downgradeActiveTiers(this.continuous.tiers, localUp),
          recentEvents: appendLogEntry(this.continuous.recentEvents, {
            at: exitNow,
            level: 'error',
            text: msg,
          }),
        };
      }
      this.emitContinuousUpdate();
    });

    this.emitContinuousUpdate();
    return {
      ok: true,
      runId,
      snapshot: this.getContinuousSnapshot(),
    };
  }

  private handleContinuousStdoutLine(line: string) {
    const parsed = parseContinuousEventLine(line);
    if (!parsed) return;
    const prevApprovals = new Set(this.continuous.pendingApprovals.map((a) => a.id));
    const prevPreemptGen = this.continuous.preemption?.generation ?? 0;

    this.continuous = applyContinuousEvent(this.continuous, parsed, Date.now());

    // Sync host-authoritative 1-time approval map with parsed continuous events.
    const liveIds = new Set<string>();
    for (const item of this.continuous.pendingApprovals) {
      if (item.source === 'continuous') {
        liveIds.add(item.id);
        this.pendingContinuousApprovals.set(item.id, item);
        if (!prevApprovals.has(item.id)) {
          this.emit('continuous-approval-required', item);
        }
      }
    }
    for (const id of [...this.pendingContinuousApprovals.keys()]) {
      if (!liveIds.has(id)) this.pendingContinuousApprovals.delete(id);
    }

    if (this.continuous.preemption?.active && this.continuous.preemption.generation > prevPreemptGen) {
      this.emit('continuous-preempted', this.continuous.preemption);
    }

    this.emit('continuous-event', parsed);
    this.emitContinuousUpdate();
  }

  async steer(text: string, source: 'text' | 'voice' = 'text'): Promise<ContinuousCommandResult> {
    const trimmed = typeof text === 'string' ? text.trim() : '';
    if (!trimmed) {
      return { ok: false, error: 'empty_steer', message: '방향 수정 메시지를 입력하세요.', snapshot: this.getContinuousSnapshot() };
    }
    const runId = this.continuous.runId;
    if (!this.continuousProc || !runId || !isRunActivePhase(this.continuous.phase)) {
      return { ok: false, error: 'no_active_run', message: '실행 중인 연속 세션이 없습니다.', snapshot: this.getContinuousSnapshot() };
    }
    const now = Date.now();
    const sent = this.writeContinuousCommand({
      type: 'steer',
      runId,
      text: trimmed,
      source: source === 'voice' ? 'voice' : 'text',
      ts: now,
    });
    if (!sent) {
      return { ok: false, error: 'stdin_unavailable', message: '엔진 제어 채널(stdin)이 닫혀 있습니다.', snapshot: this.getContinuousSnapshot() };
    }
    const safeText = redactSecrets(trimmed);
    this.continuous = {
      ...this.continuous,
      lastSteer: { text: safeText, source: source === 'voice' ? 'voice' : 'text', at: now },
      recentEvents: appendLogEntry(this.continuous.recentEvents, {
        at: now,
        level: 'steer',
        text: `${source === 'voice' ? '[음성] ' : ''}스티어링 전송: ${safeText}`,
      }),
    };
    this.emitContinuousUpdate();
    return { ok: true, runId, snapshot: this.getContinuousSnapshot() };
  }

  async pause(): Promise<ContinuousCommandResult> {
    const runId = this.continuous.runId;
    if (!this.continuousProc || !runId || !isRunActivePhase(this.continuous.phase)) {
      return { ok: false, error: 'no_active_run', message: '일시정지할 실행 세션이 없습니다.', snapshot: this.getContinuousSnapshot() };
    }
    const now = Date.now();
    const sent = this.writeContinuousCommand({
      type: 'pause',
      runId,
      ts: now,
    });
    if (!sent) {
      return { ok: false, error: 'stdin_unavailable', snapshot: this.getContinuousSnapshot() };
    }
    this.continuous = {
      ...this.continuous,
      phase: 'paused',
      recentEvents: appendLogEntry(this.continuous.recentEvents, {
        at: now,
        level: 'info',
        text: '일시정지 요청됨',
      }),
    };
    this.emitContinuousUpdate();
    return { ok: true, runId, snapshot: this.getContinuousSnapshot() };
  }

  async resume(): Promise<ContinuousCommandResult> {
    const runId = this.continuous.runId;
    if (!this.continuousProc || !runId ||
        (this.continuous.phase !== 'paused' && this.continuous.phase !== 'preempted')) {
      return { ok: false, error: 'not_resumable', message: '재개 가능한 일시정지/개입 중단 세션이 없습니다.', snapshot: this.getContinuousSnapshot() };
    }
    const now = Date.now();
    const sent = this.writeContinuousCommand({
      type: 'resume',
      runId,
      ts: now,
    });
    if (!sent) {
      return { ok: false, error: 'stdin_unavailable', snapshot: this.getContinuousSnapshot() };
    }
    this.continuous = {
      ...this.continuous,
      phase: 'running',
      preemption: this.continuous.preemption ? { ...this.continuous.preemption, active: false } : null,
      recentEvents: appendLogEntry(this.continuous.recentEvents, {
        at: now,
        level: 'info',
        text: '재개 요청됨',
      }),
    };
    this.emitContinuousUpdate();
    return { ok: true, runId, snapshot: this.getContinuousSnapshot() };
  }

  async stop(reason = 'user_stop'): Promise<ContinuousCommandResult> {
    const child = this.continuousProc;
    const runId = this.continuous.runId;
    if (!child || !runId) {
      return { ok: true, message: 'already_idle', snapshot: this.getContinuousSnapshot() };
    }
    const now = Date.now();
    this.continuousStopMode = 'graceful';
    this.writeContinuousCommand({
      type: 'stop',
      runId,
      emergency: false,
      cancelLease: true,
      reason,
      ts: now,
    });
    this.continuous = {
      ...this.continuous,
      phase: 'stopping',
      recentEvents: appendLogEntry(this.continuous.recentEvents, {
        at: now,
        level: 'info',
        text: '정상 중단 요청됨',
      }),
    };
    this.emitContinuousUpdate();
    // Ensure termination even if runner does not exit gracefully in time.
    const timer = setTimeout(() => {
      if (this.continuousProc === child) {
        this.terminateChildProcess(child, 500);
      }
    }, 1500);
    timer.unref();
    child.once('exit', () => clearTimeout(timer));
    return { ok: true, runId, snapshot: this.getContinuousSnapshot() };
  }

  async emergencyStop(reason = 'user_emergency_stop'): Promise<ContinuousCommandResult> {
    const now = Date.now();
    const child = this.continuousProc;
    const runId = this.continuous.runId;
    const safeReason = redactSecrets(reason);

    // 1. Immediately invalidate any pending continuous approvals.
    this.pendingContinuousApprovals.clear();

    // 2. Best-effort immediate stdin signal + immediate termination of child runner.
    if (child) {
      this.continuousStopMode = 'emergency';
      if (runId) {
        this.writeContinuousCommand({
          type: 'emergency_stop',
          runId,
          emergency: true,
          cancelLease: true,
          reason: safeReason,
          ts: now,
        });
      }
      this.continuousProc = undefined;
      this.terminateChildProcess(child, 400);
    }

    // 3. Best-effort immediate lease cancellation on connected UDS daemon (never blocks or throws).
    if (this.socket && !this.socket.destroyed && this.socket.readyState === 'open') {
      try {
        this.socket.write(JSON.stringify({ id: randomUUID(), kind: 'cancel_lease', reason: safeReason }) + '\n');
      } catch {
        // Ignore best-effort socket write errors during emergency stop.
      }
    }

    const localConnected = this.socket?.readyState === 'open';
    this.continuous = {
      ...this.continuous,
      phase: 'idle',
      pid: undefined,
      endedAt: now,
      pendingApprovals: [],
      tiers: downgradeActiveTiers(this.continuous.tiers, localConnected),
      recentEvents: appendLogEntry(this.continuous.recentEvents, {
        at: now,
        level: 'warn',
        text: '긴급 중단 실행됨 — 리스 해제 및 실행 즉시 종료',
      }),
    };
    this.emitContinuousUpdate();
    return {
      ok: true,
      ...(runId ? { runId } : {}),
      message: '긴급 중단이 완료되었습니다.',
      snapshot: this.getContinuousSnapshot(),
    };
  }

  async resolveApproval(approvalId: string, approved: boolean, reason?: string): Promise<ContinuousCommandResult> {
    const id = typeof approvalId === 'string' ? approvalId.trim() : '';
    if (!id) {
      return { ok: false, error: 'invalid_approval_id', snapshot: this.getContinuousSnapshot() };
    }

    // 1. Continuous runner 1-time approval queue
    const continuousItem = this.pendingContinuousApprovals.get(id);
    if (continuousItem) {
      // Strictly 1-time: remove before sending control message.
      this.pendingContinuousApprovals.delete(id);
      const now = Date.now();
      const runId = this.continuous.runId || '';
      const sent = this.writeContinuousCommand(
        approved
          ? { type: 'approve', runId, approvalId: id, oneTime: true, ts: now }
          : { type: 'reject', runId, approvalId: id, reason: reason || 'user_rejected', ts: now }
      );

      const remaining = this.continuous.pendingApprovals.filter((item) => item.id !== id);
      const nextPhase = !remaining.some((item) => item.source === 'continuous') && this.continuous.phase === 'awaiting_approval'
        ? (this.continuousProc ? 'running' : 'idle')
        : this.continuous.phase;

      this.continuous = {
        ...this.continuous,
        phase: nextPhase,
        pendingApprovals: remaining,
        recentEvents: appendLogEntry(this.continuous.recentEvents, {
          at: now,
          level: approved ? 'info' : 'warn',
          text: approved
            ? `1회 승인 완료 [${continuousItem.category}]: ${continuousItem.reason}`
            : `위험 작업 거절됨 [${continuousItem.category}]: ${continuousItem.reason}`,
        }),
      };
      this.emitContinuousUpdate();
      if (!sent && this.continuousProc) {
        return {
          ok: false,
          error: 'stdin_unavailable',
          approvalId: id,
          approved,
          source: 'continuous',
          snapshot: this.getContinuousSnapshot(),
        };
      }
      return {
        ok: true,
        approvalId: id,
        approved,
        source: 'continuous',
        snapshot: this.getContinuousSnapshot(),
      };
    }

    // 2. Fallback to legacy hand-v2 daemon 1-time confirmation queue
    if (this.pendingConfirmations.has(id)) {
      const reply = await this.approvePending(id, approved);
      return {
        ok: approved ? Boolean(reply.ok) : true,
        approvalId: id,
        approved,
        source: 'daemon',
        ...(reply.error ? { error: String(reply.error) } : {}),
        snapshot: this.getContinuousSnapshot(),
      };
    }

    return {
      ok: false,
      error: 'unknown_approval_id',
      approvalId: id,
      snapshot: this.getContinuousSnapshot(),
    };
  }

  dismissPreemption(): ContinuousCommandResult {
    if (this.continuous.preemption) {
      const nextPhase = this.continuous.phase === 'preempted' && !this.continuousProc
        ? 'idle'
        : this.continuous.phase;
      this.continuous = {
        ...this.continuous,
        phase: nextPhase,
        preemption: { ...this.continuous.preemption, active: false },
      };
      this.emitContinuousUpdate();
    }
    return { ok: true, snapshot: this.getContinuousSnapshot() };
  }

  getContinuousSnapshot(): ContinuousSessionSnapshot {
    const localConnected = this.socket?.readyState === 'open';
    const daemonApprovals: PendingApproval[] = [...this.pendingConfirmations.values()].map((item) => ({
      id: item.id,
      source: 'daemon',
      category: /cmd\+q|quit|종료/i.test(`${item.command} ${item.reason}`) ? 'app-quit' : 'system',
      reason: redactSecrets(item.reason),
      actionSummary: sanitizeApprovalSummary(item.command, 'system'),
      createdAt: item.createdAt,
      oneTime: true,
    }));
    const continuousApprovals = [...this.pendingContinuousApprovals.values()];
    const tiers: ThreeTierStatus = {
      localMac: localConnected && this.continuous.tiers.localMac.status === 'idle'
        ? { ...this.continuous.tiers.localMac, status: 'connected' }
        : { ...this.continuous.tiers.localMac },
      externalL4: { ...this.continuous.tiers.externalL4 },
      cloudWs: { ...this.continuous.tiers.cloudWs },
    };

    return {
      ...this.continuous,
      tiers,
      telemetry: {
        ...this.continuous.telemetry,
        cacheHits: { ...this.continuous.telemetry.cacheHits },
      },
      preemption: this.continuous.preemption ? { ...this.continuous.preemption } : null,
      pendingApprovals: [...continuousApprovals, ...daemonApprovals],
      recentEvents: [...this.continuous.recentEvents],
    };
  }

  getStatus() {
    return {
      connected: this.socket?.readyState === 'open',
      daemonPid: this.daemon?.pid,
      pendingConfirmations: [...this.pendingConfirmations.values()],
      continuous: this.getContinuousSnapshot(),
    };
  }

  dispose() {
    this.lifetime.abort();
    if (this.socket) {
      this.socket.destroy();
      this.disconnect(this.socket, new Error('hand-v2 disposed'));
    }
    this.pendingConfirmations.clear();
    this.pendingContinuousApprovals.clear();
    this.removeAllListeners();

    const continuousChild = this.continuousProc;
    this.continuousProc = undefined;
    if (continuousChild) {
      this.terminateChildProcess(continuousChild, 500);
    }

    const child = this.daemon;
    this.daemon = undefined;
    if (child) {
      this.terminateChildProcess(child, 1500);
    }
  }
}
