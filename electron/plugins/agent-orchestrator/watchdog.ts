import { execFile } from 'node:child_process';
import { stripAnsi, type AgentAdapterId } from '../../../src/shared/agentProtocol';
import type { AgentErrorClass, ChatMode } from '../../../src/shared/types';
import type {
  LivenessState,
  OrchestratorRole,
  RunBrakeState,
  SlotPriority,
  WatchdogStage,
} from '../../../src/plugins/agent-orchestrator/types';

// ============================================================================
// 1. MultiClockWatchdog (`mixdog/watchdog.rs` + `progress.rs` pure TS port)
// ============================================================================

export const WATCHDOG_DEFAULTS = {
  firstTransportMs: 60_000,
  firstSemanticMs: 180_000,
  firstSemanticKeepaliveMaxMultiplier: 4,
  toolRunningMaxMs: 30 * 60_000,
  keepaliveMaxIdleMultiplier: 3,
  sweepIntervalMs: 5_000,
} as const;

export interface WatchdogPolicy {
  readonly firstTransportMs: number;
  readonly firstSemanticMs: number;
  readonly idleStaleMs: number;
  readonly toolRunningMaxMs: number;
}

export function resolveRoleWatchdogPolicy(
  role: OrchestratorRole,
  overrides?: Partial<WatchdogPolicy>
): WatchdogPolicy {
  let idleStaleMs: number;
  switch (role) {
    case 'coder':
    case 'reviewer':
    case 'fast':
      idleStaleMs = 300_000;
      break;
    case 'planner':
    case 'researcher':
      idleStaleMs = 420_000;
      break;
    default:
      idleStaleMs = 600_000;
      break;
  }
  return {
    firstTransportMs: overrides?.firstTransportMs ?? WATCHDOG_DEFAULTS.firstTransportMs,
    firstSemanticMs: overrides?.firstSemanticMs ?? WATCHDOG_DEFAULTS.firstSemanticMs,
    idleStaleMs: overrides?.idleStaleMs ?? idleStaleMs,
    toolRunningMaxMs: overrides?.toolRunningMaxMs ?? WATCHDOG_DEFAULTS.toolRunningMaxMs,
  };
}

export function formatWatchdogStallBanner(reason: string, partialOutput?: string): string {
  const banner = `[워치독 중단: ${reason}. 아래 출력은 부분 결과입니다.]`;
  if (partialOutput && partialOutput.trim().length > 0) {
    return `${banner}\n\n${partialOutput}`;
  }
  return banner;
}

/**
 * Parses `ps -o cputime=` output (formats: `MM:SS.cc`, `HH:MM:SS`, `D-HH:MM:SS`) into milliseconds.
 */
export function parsePsCpuTimeMs(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let days = 0;
  let rest = trimmed;
  const dashIdx = rest.indexOf('-');
  if (dashIdx !== -1) {
    days = Number(rest.slice(0, dashIdx));
    if (!Number.isFinite(days) || days < 0) return null;
    rest = rest.slice(dashIdx + 1);
  }
  const parts = rest.split(':');
  if (parts.length === 2) {
    const mins = Number(parts[0]);
    const secs = Number(parts[1]);
    if (!Number.isFinite(mins) || !Number.isFinite(secs)) return null;
    return Math.round((days * 86_400 + mins * 60 + secs) * 1000);
  }
  if (parts.length === 3) {
    const hrs = Number(parts[0]);
    const mins = Number(parts[1]);
    const secs = Number(parts[2]);
    if (!Number.isFinite(hrs) || !Number.isFinite(mins) || !Number.isFinite(secs)) return null;
    return Math.round((days * 86_400 + hrs * 3600 + mins * 60 + secs) * 1000);
  }
  return null;
}

export function sampleProcessCpuTime(pid: number): Promise<number | null> {
  if (!Number.isInteger(pid) || pid <= 0) return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile('/bin/ps', ['-o', 'cputime=', '-p', String(pid)], { timeout: 2_000 }, (err, stdout) => {
      if (err) {
        resolve(null);
        return;
      }
      resolve(parsePsCpuTimeMs(stdout));
    });
  });
}

export interface WatchdogClockSnapshot {
  readonly taskId: string;
  readonly role: OrchestratorRole;
  readonly isUnattended: boolean;
  readonly stage: WatchdogStage;
  readonly policy: WatchdogPolicy;
  readonly startedAtMs: number;
  readonly requestStartedAtMs: number;
  readonly firstTransportAtMs: number;
  readonly firstSemanticAtMs: number;
  readonly lastProgressAtMs: number;
  readonly lastKeepaliveAtMs: number;
  readonly toolStartedAtMs: number;
  readonly retryAtMs: number;
  readonly stalled: boolean;
}

/**
 * Pure stale-verdict evaluator for a single task snapshot at `nowMs`.
 * Returns a human-readable stall reason string, or `null` if healthy / exempt.
 */
export function evaluateWatchdogStale(snapshot: WatchdogClockSnapshot, nowMs: number): string | null {
  if (!snapshot.isUnattended || snapshot.stalled) return null;
  if (snapshot.stage === 'settled' || snapshot.stage === 'idle') return null;

  // Waiting on user/parent approval or question is never stalled.
  if (snapshot.stage === 'awaiting_user') return null;

  // Scheduled provider retry backoff is exempt until retryAtMs passes.
  if (snapshot.retryAtMs > nowMs) return null;

  // Running tool owns its own execution clock up to the 30-minute hard ceiling.
  if (snapshot.stage === 'tool_running') {
    if (
      snapshot.policy.toolRunningMaxMs > 0 &&
      snapshot.toolStartedAtMs > 0 &&
      nowMs - snapshot.toolStartedAtMs > snapshot.policy.toolRunningMaxMs
    ) {
      return `agent tool_running stale (${snapshot.policy.toolRunningMaxMs}ms cap exceeded)`;
    }
    return null;
  }

  // Waiting for first transport signal after request dispatch.
  if (snapshot.firstTransportAtMs === 0) {
    if (
      snapshot.policy.firstTransportMs > 0 &&
      snapshot.requestStartedAtMs > 0 &&
      nowMs - snapshot.requestStartedAtMs > snapshot.policy.firstTransportMs
    ) {
      return `agent first transport stale (${snapshot.policy.firstTransportMs}ms)`;
    }
    return null;
  }

  // Transport opened; waiting for first semantic event (text / tool).
  if (snapshot.firstSemanticAtMs === 0) {
    if (
      snapshot.policy.firstSemanticMs > 0 &&
      snapshot.requestStartedAtMs > 0 &&
      nowMs - snapshot.requestStartedAtMs > snapshot.policy.firstSemanticMs
    ) {
      const keepalive = snapshot.lastKeepaliveAtMs;
      const withinKeepaliveGrace =
        keepalive > snapshot.requestStartedAtMs &&
        nowMs - keepalive <= snapshot.policy.firstSemanticMs &&
        nowMs - snapshot.requestStartedAtMs <=
          snapshot.policy.firstSemanticMs * WATCHDOG_DEFAULTS.firstSemanticKeepaliveMaxMultiplier;
      if (withinKeepaliveGrace) {
        return null;
      }
      return `agent first semantic response stale (${snapshot.policy.firstSemanticMs}ms)`;
    }
    return null;
  }

  // Active streaming / idle stale check with 3x keepalive ceiling.
  const lastProgress = snapshot.lastProgressAtMs || snapshot.firstSemanticAtMs || snapshot.requestStartedAtMs;
  if (snapshot.policy.idleStaleMs > 0 && lastProgress > 0 && nowMs - lastProgress > snapshot.policy.idleStaleMs) {
    const keepalive = snapshot.lastKeepaliveAtMs;
    const withinKeepaliveWindow =
      keepalive > lastProgress &&
      nowMs - keepalive <= snapshot.policy.idleStaleMs &&
      nowMs - lastProgress <= snapshot.policy.idleStaleMs * WATCHDOG_DEFAULTS.keepaliveMaxIdleMultiplier;
    if (withinKeepaliveWindow) {
      return null;
    }
    return `agent task stale (${snapshot.policy.idleStaleMs}ms without stream/tool progress)`;
  }

  return null;
}

export interface WatchdogRegistration {
  readonly taskId: string;
  readonly role: OrchestratorRole;
  readonly isUnattended: boolean;
  readonly policyOverrides?: Partial<WatchdogPolicy>;
  readonly getPid?: () => number | null;
  readonly getPartialOutput?: () => string;
}

export interface MultiClockWatchdogOptions {
  readonly now?: () => number;
  readonly sweepIntervalMs?: number;
  readonly sampleCpuTime?: (pid: number) => Promise<number | null>;
  readonly onStall: (taskId: string, reason: string, bannerText: string) => void | Promise<void>;
}

interface TrackedWatchdogEntry {
  readonly taskId: string;
  readonly role: OrchestratorRole;
  readonly isUnattended: boolean;
  readonly policy: WatchdogPolicy;
  readonly getPid?: () => number | null;
  readonly getPartialOutput?: () => string;
  stage: WatchdogStage;
  startedAtMs: number;
  requestStartedAtMs: number;
  firstTransportAtMs: number;
  firstSemanticAtMs: number;
  lastProgressAtMs: number;
  lastKeepaliveAtMs: number;
  toolStartedAtMs: number;
  retryAtMs: number;
  lastCpuTimeMs: number | null;
  stalled: boolean;
}

export class MultiClockWatchdog {
  private readonly now: () => number;
  private readonly sweepIntervalMs: number;
  private readonly sampleCpuTime: (pid: number) => Promise<number | null>;
  private readonly onStall: MultiClockWatchdogOptions['onStall'];
  private readonly entries = new Map<string, TrackedWatchdogEntry>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  constructor(opts: MultiClockWatchdogOptions) {
    this.now = opts.now ?? (() => Date.now());
    this.sweepIntervalMs = Math.max(0, opts.sweepIntervalMs ?? WATCHDOG_DEFAULTS.sweepIntervalMs);
    this.sampleCpuTime = opts.sampleCpuTime ?? sampleProcessCpuTime;
    this.onStall = opts.onStall;
  }

  register(reg: WatchdogRegistration): void {
    const t = this.now();
    const policy = resolveRoleWatchdogPolicy(reg.role, reg.policyOverrides);
    const entry: TrackedWatchdogEntry = {
      taskId: reg.taskId,
      role: reg.role,
      isUnattended: reg.isUnattended,
      policy,
      getPid: reg.getPid,
      getPartialOutput: reg.getPartialOutput,
      stage: 'connecting',
      startedAtMs: t,
      requestStartedAtMs: t,
      firstTransportAtMs: 0,
      firstSemanticAtMs: 0,
      lastProgressAtMs: 0,
      lastKeepaliveAtMs: 0,
      toolStartedAtMs: 0,
      retryAtMs: 0,
      lastCpuTimeMs: null,
      stalled: false,
    };
    this.entries.set(reg.taskId, entry);
    // Only unattended tasks arm the sweep timer; attended (human) sessions are observed only.
    if (reg.isUnattended) {
      this.ensureTimer();
    }
  }

  unregister(taskId: string): void {
    this.entries.delete(taskId);
    if (!this.hasUnattendedActive()) {
      this.stopTimer();
    }
  }

  getSnapshot(taskId: string): WatchdogClockSnapshot | null {
    const entry = this.entries.get(taskId);
    if (!entry) return null;
    return {
      taskId: entry.taskId,
      role: entry.role,
      isUnattended: entry.isUnattended,
      stage: entry.stage,
      policy: entry.policy,
      startedAtMs: entry.startedAtMs,
      requestStartedAtMs: entry.requestStartedAtMs,
      firstTransportAtMs: entry.firstTransportAtMs,
      firstSemanticAtMs: entry.firstSemanticAtMs,
      lastProgressAtMs: entry.lastProgressAtMs,
      lastKeepaliveAtMs: entry.lastKeepaliveAtMs,
      toolStartedAtMs: entry.toolStartedAtMs,
      retryAtMs: entry.retryAtMs,
      stalled: entry.stalled,
    };
  }

  recordTransport(taskId: string, nowMs = this.now()): void {
    const entry = this.entries.get(taskId);
    if (!entry || entry.stalled) return;
    if (entry.firstTransportAtMs === 0) entry.firstTransportAtMs = nowMs;
    if (entry.stage === 'connecting') entry.stage = 'requesting';
  }

  recordProgress(taskId: string, stage: WatchdogStage = 'streaming', nowMs = this.now()): void {
    const entry = this.entries.get(taskId);
    if (!entry || entry.stalled) return;
    if (entry.firstTransportAtMs === 0) entry.firstTransportAtMs = nowMs;
    if (entry.firstSemanticAtMs === 0) entry.firstSemanticAtMs = nowMs;
    entry.lastProgressAtMs = nowMs;
    entry.retryAtMs = 0;
    if (stage === 'tool_running' && entry.stage !== 'tool_running') {
      entry.toolStartedAtMs = nowMs;
    } else if (stage !== 'tool_running') {
      entry.toolStartedAtMs = 0;
    }
    entry.stage = stage;
  }

  /**
   * Records non-semantic liveness keepalive (thinking_delta, focus_update, CPU delta).
   * Advances `lastKeepaliveAtMs` ONLY — never resets `lastProgressAtMs` so the 3x ceiling holds.
   */
  recordKeepalive(taskId: string, nowMs = this.now()): void {
    const entry = this.entries.get(taskId);
    if (!entry || entry.stalled) return;
    if (entry.firstTransportAtMs === 0) entry.firstTransportAtMs = nowMs;
    entry.lastKeepaliveAtMs = nowMs;
  }

  setStage(taskId: string, stage: WatchdogStage, opts?: { retryAtMs?: number; nowMs?: number }): void {
    const entry = this.entries.get(taskId);
    if (!entry || entry.stalled) return;
    const t = opts?.nowMs ?? this.now();
    entry.stage = stage;
    if (stage === 'tool_running') {
      if (entry.firstTransportAtMs === 0) entry.firstTransportAtMs = t;
      if (entry.firstSemanticAtMs === 0) entry.firstSemanticAtMs = t;
      entry.toolStartedAtMs = t;
      entry.lastProgressAtMs = t;
    } else {
      entry.toolStartedAtMs = 0;
    }
    if (stage === 'retrying' && opts?.retryAtMs) {
      entry.retryAtMs = opts.retryAtMs;
    } else if (stage !== 'retrying') {
      entry.retryAtMs = 0;
    }
    if (stage === 'requesting') {
      entry.requestStartedAtMs = t;
    }
  }

  async sweep(nowMs = this.now()): Promise<Array<{ taskId: string; reason: string; bannerText: string }>> {
    const stalledList: Array<{ taskId: string; reason: string; bannerText: string }> = [];

    for (const entry of [...this.entries.values()]) {
      if (!entry.isUnattended || entry.stalled) continue;
      if (entry.stage === 'settled' || entry.stage === 'idle') continue;

      // Sample OS CPU time for silent-build protection before evaluating staleness.
      const pid = entry.getPid?.() ?? null;
      if (pid && pid > 0) {
        try {
          const cpuMs = await this.sampleCpuTime(pid);
          if (cpuMs !== null) {
            if (entry.lastCpuTimeMs !== null && cpuMs > entry.lastCpuTimeMs) {
              entry.lastKeepaliveAtMs = Math.max(entry.lastKeepaliveAtMs, nowMs);
            }
            entry.lastCpuTimeMs = cpuMs;
          }
        } catch {
          // Best-effort CPU probe
        }
      }

      const snap = this.getSnapshot(entry.taskId);
      if (!snap) continue;
      const reason = evaluateWatchdogStale(snap, nowMs);
      if (!reason) continue;

      entry.stalled = true;
      entry.stage = 'settled';
      const partial = entry.getPartialOutput?.() ?? '';
      const bannerText = formatWatchdogStallBanner(reason, partial);
      stalledList.push({ taskId: entry.taskId, reason, bannerText });
      try {
        await this.onStall(entry.taskId, reason, bannerText);
      } catch {
        // Stall handler errors must not abort the sweep loop
      }
    }

    if (!this.hasUnattendedActive()) {
      this.stopTimer();
    }
    return stalledList;
  }

  dispose(): void {
    this.disposed = true;
    this.stopTimer();
    this.entries.clear();
  }

  private hasUnattendedActive(): boolean {
    for (const e of this.entries.values()) {
      if (e.isUnattended && !e.stalled && e.stage !== 'settled' && e.stage !== 'idle') {
        return true;
      }
    }
    return false;
  }

  private ensureTimer(): void {
    if (this.disposed || this.timer || this.sweepIntervalMs <= 0) return;
    this.timer = setInterval(() => {
      void this.sweep();
    }, this.sweepIntervalMs);
    this.timer.unref?.();
  }

  private stopTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

// ============================================================================
// 2. Semantic `plan_only` Liveness Classifier (`paperclip/run-liveness.ts`)
// ============================================================================

const PLANNING_ONLY_EN_RE =
  /\b(?:i(?:'ll| will| am going to|'m going to)|let me|i need to|next(?:,| i will| i'll)?|my next step is|the next step is)\s+(?:first\s+)?(?:inspect|check|review|look|investigate|analy[sz]e|open|read|start|begin|work on|implement|fix|test|update|create|add)\b/i;

const NEXT_STEPS_EN_RE = /^\s*(?:next steps?|plan)\s*:/im;

const PLANNING_ONLY_KO_RE =
  /(?:먼저|이제|다음으로)\s+.{0,30}(?:확인하겠습니다|살펴보겠습니다|진행하겠습니다|수정하겠습니다|구현하겠습니다)|^\s*(?:다음 단계|작업 계획)\s*:/im;

const BLOCKER_EN_RE =
  /\b(?:blocked|can't proceed|cannot proceed|unable to proceed|waiting on|need(?:s|ed)? .{0,80}\b(?:approval|access|credential|credentials|secret|api key|token|input|clarification)|requires? .{0,80}\b(?:approval|access|credential|credentials|secret|api key|token|input|clarification))\b/i;

const BLOCKER_KO_RE =
  /(?:진행할 수 없|차단되었|승인이 필요|권한이 필요|확인이 필요|API 키가 필요|자격 증명이 필요|입력이 필요)/i;

const NEGATED_BLOCKER_RE = /\b(?:not blocked|no blocker|no blockers|unblocked)\b|블로커\s*없/i;

export interface RunLivenessInput {
  readonly exitCode: number;
  readonly output: string;
  readonly mode: ChatMode;
  readonly toolCallCount: number;
  readonly isUnattended: boolean;
  readonly continuationAttempt?: number;
  readonly maxContinuations?: number;
  readonly error?: string | null;
}

export interface RunLivenessResult {
  readonly state: LivenessState;
  readonly reason: string;
  readonly shouldAutoContinue: boolean;
  readonly continuationPrompt?: string;
}

export const PLAN_ONLY_CONTINUATION_PROMPT =
  '계획이나 다음 단계를 설명하는 대신, 지금 즉시 필요한 도구 호출과 실제 작업을 끝까지 수행하고 완료된 결과를 보고하세요.';

export function classifyRunLiveness(input: RunLivenessInput): RunLivenessResult {
  if (input.exitCode !== 0 || (input.error && input.error.trim().length > 0)) {
    return {
      state: 'failed',
      reason: input.error?.trim() || `Process exited with code ${input.exitCode}`,
      shouldAutoContinue: false,
    };
  }

  const trimmed = (input.output || '').trim();
  if (!trimmed && input.toolCallCount === 0) {
    return {
      state: 'empty_response',
      reason: 'Worker exited 0 with empty output and no tool calls',
      shouldAutoContinue: false,
    };
  }

  if (input.toolCallCount > 0) {
    return {
      state: 'advanced',
      reason: `Worker executed ${input.toolCallCount} tool call(s)`,
      shouldAutoContinue: false,
    };
  }

  // Attended runs or explicit `plan` mode are exempt from plan_only continuation.
  if (!input.isUnattended || input.mode === 'plan') {
    return {
      state: 'completed',
      reason: input.mode === 'plan' ? 'Explicit plan mode is exempt from plan_only detection' : 'Attended run completed',
      shouldAutoContinue: false,
    };
  }

  // Explicit blocker declarations must not trigger blind auto-continuation.
  const hasBlocker =
    !NEGATED_BLOCKER_RE.test(trimmed) && (BLOCKER_EN_RE.test(trimmed) || BLOCKER_KO_RE.test(trimmed));
  if (hasBlocker) {
    return {
      state: 'blocked',
      reason: 'Worker declared an external blocker or approval requirement',
      shouldAutoContinue: false,
    };
  }

  const looksPlanOnly =
    PLANNING_ONLY_EN_RE.test(trimmed) || NEXT_STEPS_EN_RE.test(trimmed) || PLANNING_ONLY_KO_RE.test(trimmed);

  if (looksPlanOnly) {
    const attempt = Math.max(0, Math.floor(input.continuationAttempt ?? 0));
    const maxCont = Math.max(0, Math.floor(input.maxContinuations ?? 2));
    if (attempt < maxCont) {
      return {
        state: 'plan_only',
        reason: `Unattended worker narrated future plan without tool calls (continuation ${attempt + 1}/${maxCont})`,
        shouldAutoContinue: true,
        continuationPrompt: PLAN_ONLY_CONTINUATION_PROMPT,
      };
    }
    return {
      state: 'needs_followup',
      reason: `Unattended worker remained plan_only after max ${maxCont} continuation(s)`,
      shouldAutoContinue: false,
    };
  }

  return {
    state: 'completed',
    reason: 'Worker produced a substantive completion response',
    shouldAutoContinue: false,
  };
}

// ============================================================================
// 3. 5-Guard In-Band Provider Error Classifier (`cao/provider_error_classifier.py`)
// ============================================================================

export const IN_BAND_PROVIDER_ERROR_MAX_CHARS = 1200;

interface InBandErrorSignature {
  readonly slug: string;
  readonly errorClass: AgentErrorClass;
  readonly pattern: RegExp;
  readonly adapters: readonly AgentAdapterId[] | null;
}

const IN_BAND_ERROR_SIGNATURES: readonly InBandErrorSignature[] = [
  // Usage limit / quota exhaustion
  {
    slug: 'agy_quota_exhausted',
    errorClass: 'usage_limit',
    pattern: /^(?:⚠\ufe0f?\s*)?(?:quota exhausted|usage limit(?:\s+reached|\s+exceeded)?|capacity exhausted)\s*[:.,-].+$/i,
    adapters: ['agent-agy'],
  },
  {
    slug: 'claude_usage_limit',
    errorClass: 'usage_limit',
    pattern: /^(?:You've hit your (?:usage )?limit|Claude usage limit reached)(?:\s*[,.:-].*)?$/i,
    adapters: ['agent-claude'],
  },
  {
    slug: 'generic_usage_limit',
    errorClass: 'usage_limit',
    pattern: /^(?:■\s*|⚠\ufe0f?\s*)?(?:insufficient_quota|usage_limit_exceeded|usage limit (?:exceeded|reached)|quota exceeded)\s*(?:[:=.,-]\s*\S.*)?$/i,
    adapters: ['agent-agy', 'agent-claude', 'agent-codex', 'agent-pi'],
  },
  // Rate limiting (429)
  {
    slug: 'rate_limited',
    errorClass: 'rate_limited',
    pattern:
      /^(?:■\s*|⚠\ufe0f?\s*)?(?:API ?Error(?:\s*\([^)\n]{1,80}\))?\s*:\s*429\b.*|Rate limit exceeded\s*[,.:]\s*(?:retry|try|please)\b.*|rate_limit(?:_error)?\s*[:=]\s*(?:rate limit|too many|exceeded|retry|try)\b.*|429\s*:\s*rate limit(?:ing|ed)?(?:\s+exceeded)?(?:\s*[,.:].*)?|429\s+Too Many Requests(?:\s*[,.:].*)?|(?:stream error\s*:\s*)?unexpected status\s+429\b.*)$/i,
    adapters: ['agent-agy', 'agent-claude', 'agent-codex', 'agent-pi'],
  },
  // Authentication failures
  {
    slug: 'agy_unauthenticated',
    errorClass: 'auth_required',
    pattern: /^(?:⚠\ufe0f?\s*)?(?:UNAUTHENTICATED\s*\(code 401\)|Authentication failed|Not authenticated|Sign in required)\s*[:=]\s*\S.+$/i,
    adapters: ['agent-agy'],
  },
  {
    slug: 'api_auth_error',
    errorClass: 'auth_required',
    pattern:
      /^(?:■\s*|⚠\ufe0f?\s*)?(?:API ?Error(?:\s*\([^)\n]{1,80}\))?\s*:\s*401\b.*|(?:Authentication failed|Not authenticated|Sign in required|Invalid API key|invalid_api_key)\s*[:=]\s*\S.+|(?:stream error\s*:\s*)?unexpected status\s+401\b.*)$/i,
    adapters: ['agent-claude', 'agent-codex', 'agent-pi'],
  },
  // Context overflow
  {
    slug: 'context_overflow',
    errorClass: 'context_overflow',
    pattern:
      /^(?:■\s*|⚠\ufe0f?\s*)?(?:context_length_exceeded|prompt is too long|maximum context length|context window exceeded)\s*(?:[:=.,(-]\s*\S.*)?$/i,
    adapters: ['agent-agy', 'agent-claude', 'agent-codex', 'agent-pi'],
  },
  // Overloaded / 503 / 529
  {
    slug: 'overloaded',
    errorClass: 'overloaded',
    pattern:
      /^(?:■\s*|⚠\ufe0f?\s*)?(?:API ?Error(?:\s*\([^)\n]{1,80}\))?\s*:\s*(?:503|529)\b.*|overloaded_error\s*[:=]\s*\S.+|service(?: is)? overloaded\s*[:.,-].*|(?:stream error\s*:\s*)?unexpected status\s+(?:503|529)\b.*)$/i,
    adapters: ['agent-agy', 'agent-claude', 'agent-codex', 'agent-pi'],
  },
  // Adapter-scoped provider errors (Claude/Codex HTTP 4xx/5xx, Codex model errors, AGY executor errors)
  {
    slug: 'api_error',
    errorClass: 'provider_error',
    pattern: /^(?:■\s*|⚠\ufe0f?\s*)?(?:API ?Error(?:\s*\([^)\n]{1,80}\))?\s*:\s*[45]\d{2}\b.*)$/i,
    adapters: ['agent-claude', 'agent-codex', 'agent-pi'],
  },
  {
    slug: 'codex_unexpected_status',
    errorClass: 'provider_error',
    pattern: /^(?:■|⚠\ufe0f?)\s*(?:stream error\s*:\s*)?unexpected status\s+[45]\d{2}\b.*$/i,
    adapters: ['agent-codex', 'agent-pi'],
  },
  {
    slug: 'codex_model_not_available',
    errorClass: 'provider_error',
    pattern:
      /^(?:(?:\d{3}\s+)?Invocation of model ID\s+.+?\s+(?:isn't supported|is not supported|not found|unavailable|is invalid)\s*[.!]?|(?:Unknown|Unsupported|Invalid|Undefined)\s+model\s*[:=]\s*\S.*|Model\s+(?=[A-Za-z0-9._/-]*[0-9._-])[A-Za-z0-9][A-Za-z0-9._/-]*\s+(?:isn't supported|is not supported|not found|unavailable)(?:\s+by this account)?\s*[.!]?)$/i,
    adapters: ['agent-codex', 'agent-pi'],
  },
  {
    slug: 'agy_executor_error',
    errorClass: 'provider_error',
    pattern: /^(?:⚠\ufe0f?\s*)?(?:agent executor error|failed to construct executor)\s*:\s*\S.+$/i,
    adapters: ['agent-agy'],
  },
];

export interface InBandProviderErrorMatch {
  readonly adapterId: AgentAdapterId;
  readonly errorClass: AgentErrorClass;
  readonly slug: string;
  readonly line: string;
}

/**
 * 5-guard in-band provider error classifier:
 * 1. Empty or > 1200 chars -> null (never misclassify long real answers)
 * 2. Inspect ONLY the first non-empty line (ANSI stripped)
 * 3. Scope each signature to adapters that actually emit that chrome
 * 4. Full-line anchored match (`^...$`)
 * 5. Exclude fenced code blocks, blockquotes, and quoted excerpts
 */
export function classifyInBandProviderError(
  adapterId: AgentAdapterId,
  output: string | null | undefined
): InBandProviderErrorMatch | null {
  // Guard 1: empty or length > 1200
  if (!output || output.length > IN_BAND_PROVIDER_ERROR_MAX_CHARS) {
    return null;
  }

  const cleaned = stripAnsi(output);
  // Guard 5 (whole-output fence check): fenced code block or markdown blockquote at start
  const trimmedAll = cleaned.trimStart();
  if (
    trimmedAll.startsWith('```') ||
    trimmedAll.startsWith('~~~') ||
    trimmedAll.startsWith('>')
  ) {
    return null;
  }

  // Guard 2: first non-empty line only
  let firstLine = '';
  for (const rawLine of cleaned.split(/\r?\n/)) {
    const t = rawLine.trim();
    if (t.length > 0) {
      firstLine = t;
      break;
    }
  }
  if (!firstLine) return null;

  // Guard 5 (line-level quote/code exclusion)
  if (
    firstLine.startsWith('```') ||
    firstLine.startsWith('~~~') ||
    firstLine.startsWith('>') ||
    firstLine.startsWith('`') ||
    (firstLine.startsWith('"') && firstLine.endsWith('"')) ||
    (firstLine.startsWith("'") && firstLine.endsWith("'"))
  ) {
    return null;
  }

  // Guard 3 & 4: adapter-scoped + full-line anchored match
  for (const sig of IN_BAND_ERROR_SIGNATURES) {
    if (sig.adapters !== null && !sig.adapters.includes(adapterId)) continue;
    if (sig.pattern.test(firstLine)) {
      return {
        adapterId,
        errorClass: sig.errorClass,
        slug: sig.slug,
        line: firstLine,
      };
    }
  }
  return null;
}

// ============================================================================
// 4. AutomaticRunBrake (3-state circuit breaker — `paperclip/automatic-run-brake.ts`)
// ============================================================================

export interface AutomaticRunBrakeOptions {
  readonly now?: () => number;
  readonly windowMs?: number; // default 10 min
  readonly minCounted?: number; // default 12
  readonly failureShare?: number; // default 0.8
  readonly consecutiveProviderRefusals?: number; // default 5
  readonly minOpenMs?: number; // default 2 min
  readonly probeIntervalMs?: number; // default 60s
  readonly probeSuccessesToClose?: number; // default 2
  readonly onChange?: (state: RunBrakeState, reason: string | null) => void;
}

export type BrakeRunOutcome = 'healthy' | 'failed_before_starting' | 'provider_refusal' | 'neutral';

export interface BrakeAdmitDecision {
  readonly allowed: boolean;
  readonly isProbe?: boolean;
  readonly reason?: string;
}

interface BrakeOutcomeRecord {
  readonly atMs: number;
  readonly outcome: Exclude<BrakeRunOutcome, 'neutral'>;
}

export class AutomaticRunBrake {
  private readonly now: () => number;
  private readonly windowMs: number;
  private readonly minCounted: number;
  private readonly failureShare: number;
  private readonly consecutiveRefusalLimit: number;
  private readonly minOpenMs: number;
  private readonly probeIntervalMs: number;
  private readonly probeSuccessesToClose: number;
  private readonly onChange?: (state: RunBrakeState, reason: string | null) => void;

  private state: RunBrakeState = 'closed';
  private reason: string | null = null;
  private openedAtMs: number | null = null;
  private stateChangedAtMs: number | null = null;
  private lastProbeAtMs: number | null = null;
  private probeInFlight = false;
  private probeSuccesses = 0;
  private consecutiveRefusals = 0;
  private history: BrakeOutcomeRecord[] = [];

  constructor(opts?: AutomaticRunBrakeOptions) {
    this.now = opts?.now ?? (() => Date.now());
    this.windowMs = opts?.windowMs ?? 10 * 60_000;
    this.minCounted = opts?.minCounted ?? 12;
    this.failureShare = opts?.failureShare ?? 0.8;
    this.consecutiveRefusalLimit = opts?.consecutiveProviderRefusals ?? 5;
    this.minOpenMs = opts?.minOpenMs ?? 2 * 60_000;
    this.probeIntervalMs = opts?.probeIntervalMs ?? 60_000;
    this.probeSuccessesToClose = opts?.probeSuccessesToClose ?? 2;
    this.onChange = opts?.onChange;
  }

  getState(): {
    state: RunBrakeState;
    reason: string | null;
    openedAtMs: number | null;
    probeSuccesses: number;
  } {
    return {
      state: this.state,
      reason: this.reason,
      openedAtMs: this.openedAtMs,
      probeSuccesses: this.probeSuccesses,
    };
  }

  canAdmit(priority: SlotPriority, nowMs = this.now()): BrakeAdmitDecision {
    // Person-initiated interactive runs are ALWAYS exempt from the automatic brake.
    if (priority === 'person') {
      return { allowed: true };
    }

    if (this.state === 'closed') {
      return { allowed: true };
    }

    if (this.state === 'open') {
      const openedAt = this.openedAtMs ?? nowMs;
      if (nowMs - openedAt < this.minOpenMs) {
        return {
          allowed: false,
          reason: this.reason || 'Automatic run brake is open',
        };
      }
      // minOpenMs elapsed -> transition open -> half_open and admit 1 probe.
      this.state = 'half_open';
      this.stateChangedAtMs = nowMs;
      this.probeSuccesses = 0;
      this.probeInFlight = true;
      this.lastProbeAtMs = nowMs;
      this.onChange?.(this.state, this.reason);
      return { allowed: true, isProbe: true };
    }

    // state === 'half_open'
    if (this.probeInFlight) {
      return {
        allowed: false,
        reason: 'Automatic run brake probe is currently in flight',
      };
    }
    if (this.lastProbeAtMs !== null && nowMs - this.lastProbeAtMs < this.probeIntervalMs) {
      return {
        allowed: false,
        reason: 'Automatic run brake waiting for next probe interval',
      };
    }
    this.probeInFlight = true;
    this.lastProbeAtMs = nowMs;
    return { allowed: true, isProbe: true };
  }

  /**
   * Releases an admitted half-open probe slot without counting it as a success or failure
   * (e.g. cancelled, aborted, or rejected before dispatch).
   */
  releaseProbe(): void {
    this.probeInFlight = false;
  }

  recordOutcome(params: {
    priority: SlotPriority;
    outcome: BrakeRunOutcome;
    isProbe?: boolean;
    nowMs?: number;
  }): RunBrakeState {
    if (params.priority === 'person' || params.outcome === 'neutral') {
      if (params.isProbe) {
        this.probeInFlight = false;
      }
      return this.state;
    }

    const nowMs = params.nowMs ?? this.now();
    this.pruneHistory(nowMs);
    this.history.push({ atMs: nowMs, outcome: params.outcome });

    if (this.state === 'half_open' || params.isProbe) {
      this.probeInFlight = false;
      if (params.outcome === 'healthy') {
        this.probeSuccesses += 1;
        if (this.probeSuccesses >= this.probeSuccessesToClose) {
          this.state = 'closed';
          this.reason = null;
          this.openedAtMs = null;
          this.stateChangedAtMs = nowMs;
          this.lastProbeAtMs = null;
          this.probeSuccesses = 0;
          this.consecutiveRefusals = 0;
          this.history = [];
          this.onChange?.(this.state, this.reason);
        }
      } else {
        this.state = 'open';
        this.openedAtMs = nowMs;
        this.stateChangedAtMs = nowMs;
        this.probeSuccesses = 0;
        this.reason = `Probe failed (${params.outcome}); automatic run brake reopened`;
        this.onChange?.(this.state, this.reason);
      }
      return this.state;
    }

    if (this.state === 'closed') {
      if (params.outcome === 'provider_refusal') {
        this.consecutiveRefusals += 1;
      } else {
        this.consecutiveRefusals = 0;
      }

      if (this.consecutiveRefusals >= this.consecutiveRefusalLimit) {
        this.tripOpen(nowMs, `${this.consecutiveRefusals} consecutive provider refusals`);
        return this.state;
      }

      const counted = this.history.length;
      if (counted >= this.minCounted) {
        const failed = this.history.filter(
          (r) => r.outcome === 'failed_before_starting' || r.outcome === 'provider_refusal'
        ).length;
        if (failed / counted >= this.failureShare) {
          this.tripOpen(nowMs, `${failed}/${counted} recent unattended runs failed before starting`);
        }
      }
    }

    return this.state;
  }

  reset(reason?: string): void {
    const prev = this.state;
    this.state = 'closed';
    this.reason = null;
    this.openedAtMs = null;
    this.stateChangedAtMs = this.now();
    this.lastProbeAtMs = null;
    this.probeInFlight = false;
    this.probeSuccesses = 0;
    this.consecutiveRefusals = 0;
    this.history = [];
    if (prev !== 'closed' || reason) {
      this.onChange?.(this.state, null);
    }
  }

  private tripOpen(nowMs: number, reason: string): void {
    this.state = 'open';
    this.reason = reason;
    this.openedAtMs = nowMs;
    this.stateChangedAtMs = nowMs;
    this.lastProbeAtMs = null;
    this.probeInFlight = false;
    this.probeSuccesses = 0;
    this.onChange?.(this.state, this.reason);
  }

  private pruneHistory(nowMs: number): void {
    const cutoff = nowMs - this.windowMs;
    if (this.history.length > 0 && this.history[0].atMs < cutoff) {
      this.history = this.history.filter((entry) => entry.atMs >= cutoff);
    }
  }
}
