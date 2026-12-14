import type { AgentErrorClass } from '../../../src/shared/types';

/**
 * Pure TypeScript port of `agent-orchestrator/backend/internal/adapters/chatdriver/codexappserver/usage_limit.go`
 * and `capacityAutoResumeReset` from `capacity.go`.
 *
 * Responsibilities:
 * 1. Capture live `account/rateLimits/updated` observations strictly scoped to the active turn
 *    (never leaking a prior turn's cached bucket, and refusing ambiguous non-`codex` buckets).
 * 2. Preserve terminal `usageLimitExceeded` errors emitted via `error` notifications even when
 *    Codex subsequently omits `turn.error` on `turn/completed`.
 * 3. Mask Codex `systemError` thread status as `idle` when the thread's latest error is only
 *    a quota refusal (not a broken thread), and restore `systemError` if a non-quota error occurs.
 * 4. Compute deterministic `AutoResumeResetsAt` ISO timestamps for quota-exhausted windows.
 */

export interface CodexWireRateWindow {
  usedPercent?: number | null;
  windowDurationMins?: number | null;
  resetsAt?: number | null; // epoch seconds (or epoch ms if > 1e12)
}

export interface CodexWireRateLimits {
  limitId?: string | null;
  limitName?: string | null;
  planType?: string | null;
  primary?: CodexWireRateWindow | null;
  secondary?: CodexWireRateWindow | null;
  rateLimitReachedType?: string | null;
  spendControlReached?: boolean | null;
}

export interface CodexRateLimitsEnvelope {
  rateLimits?: CodexWireRateLimits | null;
  rateLimitsByLimitId?: Record<string, CodexWireRateLimits> | null;
}

export interface CodexTurnErrorResolution {
  readonly isUsageLimit: boolean;
  readonly usageLimitResetAt: string | null;
  readonly threadStatusCorrection: 'idle' | 'systemError' | null;
}

export interface CodexTurnCompletedResolution {
  readonly isUsageLimit: boolean;
  readonly errorClass?: AgentErrorClass;
  readonly errorMessage?: string;
  readonly usageLimitResetAt: string | null;
  readonly threadStatusCorrection: 'idle' | 'systemError' | null;
}

export interface CodexThreadStatusResult {
  readonly effectiveStatus: string;
  readonly masked: boolean;
}

const USAGE_LIMIT_MESSAGE_RE =
  /usage[ _-]?limit|rate[ _-]?limit|quota[ _-]?exceeded|too many requests|hit your usage limit/i;

function normalizeResetsAtMs(raw: number | null | undefined): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return null;
  return raw > 1e12 ? Math.trunc(raw) : Math.trunc(raw * 1000);
}

/**
 * Extracts the latest future reset timestamp (ms) among exhausted (`usedPercent >= 100`)
 * `primary`/`secondary` windows for the canonical `"codex"` bucket.
 * Returns `null` if non-codex, spend-control/non-rolling cap, invalid window, or no future reset.
 */
export function extractCodexUsageLimitResetAtMs(
  raw: CodexWireRateLimits | null | undefined,
  nowMs = Date.now()
): number | null {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.limitId !== 'codex') return null;
  if (raw.spendControlReached === true) return null;
  if (
    typeof raw.rateLimitReachedType === 'string' &&
    raw.rateLimitReachedType !== '' &&
    raw.rateLimitReachedType !== 'rate_limit_reached'
  ) {
    return null;
  }

  let latestMs: number | null = null;
  const windows: Array<CodexWireRateWindow | null | undefined> = [raw.primary, raw.secondary];
  for (const w of windows) {
    if (w == null) continue;
    if (
      typeof w.usedPercent !== 'number' ||
      !Number.isFinite(w.usedPercent) ||
      w.usedPercent < 0 ||
      w.usedPercent > 100
    ) {
      return null;
    }
    if (w.usedPercent < 100) continue;
    const resetMs = normalizeResetsAtMs(w.resetsAt);
    if (resetMs === null || resetMs <= nowMs) {
      return null;
    }
    if (latestMs === null || resetMs > latestMs) {
      latestMs = resetMs;
    }
  }
  return latestMs;
}

/**
 * Computes `AutoResumeResetsAt` from a full `account/rateLimits/read` envelope
 * (ported from `capacityAutoResumeReset` in `capacity.go`).
 * Rejects partial snapshots or disagreeing secondary buckets.
 */
export function computeAutoResumeResetsAt(
  envelope: CodexRateLimitsEnvelope | null | undefined,
  nowMs = Date.now(),
  partial = false
): string | null {
  if (partial || !envelope?.rateLimits) return null;
  const canonical = (wire: CodexWireRateLimits): CodexWireRateLimits =>
    wire.limitId == null ? { ...wire, limitId: 'codex' } : wire;

  const resetMs = extractCodexUsageLimitResetAtMs(canonical(envelope.rateLimits), nowMs);
  if (resetMs === null) return null;

  if (envelope.rateLimitsByLimitId && typeof envelope.rateLimitsByLimitId === 'object') {
    for (const [id, wire] of Object.entries(envelope.rateLimitsByLimitId)) {
      if (id !== 'codex') return null;
      const otherMs = extractCodexUsageLimitResetAtMs(canonical(wire), nowMs);
      if (otherMs !== resetMs) return null;
    }
  }
  return new Date(resetMs).toISOString();
}

/** A sparse update never authorizes a new resume; it can only invalidate an existing one. */
export function invalidatesCodexResume(wire: CodexWireRateLimits, resetMs?: number, nowMs = Date.now()): boolean {
  if (wire.spendControlReached || (wire.rateLimitReachedType && wire.rateLimitReachedType !== 'rate_limit_reached')) {
    return true;
  }
  const exhausted = [wire.primary, wire.secondary].filter(w => w?.usedPercent === 100);
  if (!exhausted.length) return false;
  return exhausted.length !== 1 || exhausted[0]?.windowDurationMins !== 300 ||
    extractCodexUsageLimitResetAtMs(wire, nowMs) !== resetMs;
}

/** Returns true when a Codex turn error indicates a usage/rate limit refusal. */
export function isCodexUsageLimitError(
  errorMessage?: string | null,
  codexErrorInfo?: unknown
): boolean {
  if (typeof codexErrorInfo === 'string') {
    const lower = codexErrorInfo.toLowerCase();
    if (lower === 'usagelimitexceeded' || lower === 'usage_limit_exceeded' || lower === 'ratelimited') {
      return true;
    }
  } else if (codexErrorInfo && typeof codexErrorInfo === 'object') {
    const obj = codexErrorInfo as Record<string, unknown>;
    if ('usageLimitExceeded' in obj || 'rateLimitExceeded' in obj) {
      return true;
    }
  }
  if (typeof errorMessage === 'string' && USAGE_LIMIT_MESSAGE_RE.test(errorMessage)) {
    return true;
  }
  return false;
}

export class CodexUsageLimitTracker {
  private threadId: string | null = null;
  private turnId: string | null = null;
  private resetAtMs: number | null = null;
  private fiveHourOnly = false;
  private ambiguous = false;

  private failureTurnId: string | null = null;
  private failureMessage: string | null = null;
  private failureResetAtIso: string | null = null;

  private quotaRefused = false;
  private systemErrorSent = false;
  private systemErrorHidden = false;

  get activeThreadId(): string | null {
    return this.threadId;
  }

  get activeTurnId(): string | null {
    return this.turnId;
  }

  /** Stricter than the general HUD reset: never infer a 5h window from time remaining. */
  get fiveHourResetAtMs(): number | null {
    return this.turnId && !this.ambiguous && this.fiveHourOnly ? this.resetAtMs : null;
  }

  get isAmbiguous(): boolean {
    return this.ambiguous;
  }

  get isQuotaRefused(): boolean {
    return this.quotaRefused;
  }

  get isSystemErrorHidden(): boolean {
    return this.systemErrorHidden;
  }

  get autoResumeResetsAt(): string | null {
    if (this.failureResetAtIso) return this.failureResetAtIso;
    if (!this.ambiguous && this.resetAtMs !== null) {
      return new Date(this.resetAtMs).toISOString();
    }
    return null;
  }

  /** Resets per-turn and systemError tracking when a new turn begins on the thread. */
  onTurnStarted(threadId: string, turnId: string): void {
    this.threadId = threadId;
    this.turnId = turnId;
    this.resetAtMs = null;
    this.ambiguous = false;
    this.failureTurnId = null;
    this.failureMessage = null;
    this.failureResetAtIso = null;
    this.quotaRefused = false;
    this.systemErrorSent = false;
    this.systemErrorHidden = false;
  }

  /**
   * Observes an `account/rateLimits/updated` payload during an active turn.
   * Any non-`codex` `limitId` marks the turn ambiguous so no misleading reset time is emitted.
   */
  onRateLimitsUpdated(rawRateLimits: Record<string, unknown> | CodexWireRateLimits | null | undefined, nowMs = Date.now()): void {
    if (!this.turnId) return;
    if (!rawRateLimits || typeof rawRateLimits !== 'object') return;

    this.resetAtMs = null;

    // Support both raw rateLimits object and wrapped `{ rateLimits: ... }`
    const wire = (
      'rateLimits' in rawRateLimits &&
      rawRateLimits.rateLimits &&
      typeof rawRateLimits.rateLimits === 'object'
        ? rawRateLimits.rateLimits
        : rawRateLimits
    ) as CodexWireRateLimits;

    const limitId = typeof wire.limitId === 'string' ? wire.limitId.trim() : '';
    if (limitId && limitId !== 'codex') {
      this.ambiguous = true;
      return;
    }
    if (this.ambiguous) {
      return;
    }
    if (limitId !== 'codex') {
      return;
    }

    this.resetAtMs = extractCodexUsageLimitResetAtMs({ ...wire, limitId: 'codex' }, nowMs);
    const exhausted = [wire.primary, wire.secondary].filter((w) => w?.usedPercent === 100);
    this.fiveHourOnly = exhausted.length === 1 && exhausted[0]?.windowDurationMins === 300;
  }

  /**
   * Records a non-retrying `error` notification for a turn.
   * Preserves `usage_limit` metadata so `turn/completed` can restore it even if Codex omits `turn.error`.
   */
  onTurnError(
    turnId: string | null | undefined,
    errorMessage?: string | null,
    codexErrorInfo?: unknown,
    nowMs = Date.now()
  ): CodexTurnErrorResolution {
    this.failureTurnId = null;
    this.failureMessage = null;
    this.failureResetAtIso = null;

    const isLimit = isCodexUsageLimitError(errorMessage, codexErrorInfo);
    let usageLimitResetAt: string | null = null;

    if (isLimit) {
      const effectiveTurnId = turnId || this.turnId;
      const matchesActiveTurn = !effectiveTurnId || !this.turnId || effectiveTurnId === this.turnId;
      if (matchesActiveTurn && !this.ambiguous && this.resetAtMs !== null && this.resetAtMs > nowMs) {
        usageLimitResetAt = new Date(this.resetAtMs).toISOString();
      }
      this.failureTurnId = effectiveTurnId || null;
      this.failureMessage = (typeof errorMessage === 'string' && errorMessage.trim()) || 'Usage limit exceeded';
      this.failureResetAtIso = usageLimitResetAt;
    }

    const threadStatusCorrection = this.updateQuotaRefusalStatus(isLimit);
    return {
      isUsageLimit: isLimit,
      usageLimitResetAt,
      threadStatusCorrection,
    };
  }

  /**
   * Filters `thread/status/changed` updates so a quota refusal does not leave the thread
   * marked `systemError` when the thread itself is healthy and idle.
   */
  onThreadStatusChanged(rawStatus: string): CodexThreadStatusResult {
    this.systemErrorSent = false;
    this.systemErrorHidden = false;
    if (rawStatus !== 'systemError') {
      return { effectiveStatus: rawStatus, masked: false };
    }
    if (!this.quotaRefused) {
      this.systemErrorSent = true;
      return { effectiveStatus: 'systemError', masked: false };
    }
    this.systemErrorHidden = true;
    return { effectiveStatus: 'idle', masked: true };
  }

  /**
   * Resolves `turn/completed`: restores preserved `usage_limit` error + `usageLimitResetAt`
   * when Codex omits `turn.error` on a failed turn, and clears active turn tracking while
   * keeping `systemError -> idle` masking state until the next turn starts.
   */
  resolveTurnCompleted(
    turnId: string | null | undefined,
    status: string,
    errObj?: Record<string, unknown> | null,
    nowMs = Date.now()
  ): CodexTurnCompletedResolution {
    const effectiveTurnId = turnId || this.turnId;
    const rawMsg = typeof errObj?.message === 'string' ? errObj.message.trim() : '';
    const codexErrorInfo = errObj?.codexErrorInfo;
    const hasExplicitError = Boolean(rawMsg || codexErrorInfo !== undefined);

    let isUsageLimit = false;
    let errorClass: AgentErrorClass | undefined;
    let errorMessage: string | undefined = rawMsg || undefined;
    let usageLimitResetAt: string | null = null;
    let threadStatusCorrection: 'idle' | 'systemError' | null = null;

    if (hasExplicitError && isCodexUsageLimitError(rawMsg, codexErrorInfo)) {
      isUsageLimit = true;
      errorClass = 'usage_limit';
      errorMessage = rawMsg || this.failureMessage || 'Usage limit exceeded';
      if (
        (!effectiveTurnId || !this.turnId || effectiveTurnId === this.turnId) &&
        !this.ambiguous &&
        this.resetAtMs !== null &&
        this.resetAtMs > nowMs
      ) {
        usageLimitResetAt = new Date(this.resetAtMs).toISOString();
      } else if (this.failureTurnId && effectiveTurnId === this.failureTurnId) {
        usageLimitResetAt = this.failureResetAtIso;
      }
      threadStatusCorrection = this.updateQuotaRefusalStatus(true);
    } else if (
      !hasExplicitError &&
      status === 'failed' &&
      this.failureTurnId &&
      (!effectiveTurnId || effectiveTurnId === this.failureTurnId)
    ) {
      // Restore preserved usage-limit refusal omitted by Codex on `turn/completed`.
      isUsageLimit = true;
      errorClass = 'usage_limit';
      errorMessage = this.failureMessage || 'Usage limit exceeded';
      usageLimitResetAt = this.failureResetAtIso;
      threadStatusCorrection = this.updateQuotaRefusalStatus(true);
    } else if (hasExplicitError || status === 'failed') {
      threadStatusCorrection = this.updateQuotaRefusalStatus(false);
    }

    // Clear per-turn state while preserving thread-level quotaRefused / systemError masking
    if (!effectiveTurnId || effectiveTurnId === this.turnId) {
      this.turnId = null;
      this.resetAtMs = null;
      this.ambiguous = false;
      this.failureTurnId = null;
      this.failureMessage = null;
      this.failureResetAtIso = null;
    } else if (effectiveTurnId === this.failureTurnId) {
      this.failureTurnId = null;
      this.failureMessage = null;
      this.failureResetAtIso = null;
    }

    return {
      isUsageLimit,
      ...(errorClass ? { errorClass } : {}),
      ...(errorMessage ? { errorMessage } : {}),
      usageLimitResetAt,
      threadStatusCorrection,
    };
  }

  private updateQuotaRefusalStatus(isUsageLimit: boolean): 'idle' | 'systemError' | null {
    this.quotaRefused = isUsageLimit;
    if (this.quotaRefused && this.systemErrorSent) {
      this.systemErrorSent = false;
      this.systemErrorHidden = true;
      return 'idle';
    }
    if (!this.quotaRefused && this.systemErrorHidden) {
      this.systemErrorSent = true;
      this.systemErrorHidden = false;
      return 'systemError';
    }
    return null;
  }
}
