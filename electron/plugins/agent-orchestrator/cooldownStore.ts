import type { CooldownRecord, QuotaScopeKey } from '../../../src/plugins/agent-orchestrator/types';
import type { AgentAdapterId } from '../../../src/shared/agentProtocol';
import type { AgentErrorClass } from '../../../src/shared/types';

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH_NAMES =
  'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
const MAX_DATED_RESET_AHEAD_MS = 45 * 24 * 60 * 60_000;
const MAX_OVERDUE_ARM_MS = 24 * 60 * 60_000;
const MAX_TIMER_MS = 2_147_483_647;
const MAX_FIRED_ID_HISTORY = 2_000;

const DEFAULT_RATE_LIMITED_BACKOFF_MS = 60_000;
const DEFAULT_USAGE_LIMIT_BACKOFF_MS = 300_000;

const ISO_RESET_PATTERN =
  /(?:try again at|resets?(?:\s+(?:at|on))?)\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))/i;

const RESET_PATTERN = new RegExp(
  '(?:try again at|resets?(?:\\s+(?:at|on))?)\\s+' +
    // Optional calendar date, as in "resets Nov 12, 6pm (UTC)" for a weekly limit.
    `(?:(${MONTH_NAMES})\\b\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?,?\\s+(?:at\\s+)?)?` +
    '(\\d{1,2})(?::(\\d{2}))?\\s*(?:([ap])\\.?\\s*m\\.?)?(?![\\d:])(?:\\s*\\(([^)]+)\\)|\\s+([A-Z]{2,5}))?',
  'i'
);

const RELATIVE_RESET_PATTERN =
  /(?:try again|resets?)\s+in\s+(?:(\d+)\s*d(?:ays?)?)?\s*(?:(\d+)\s*h(?:ours?|rs?)?)?\s*(?:(\d+)\s*m(?:in(?:ute)?s?)?)?\s*(?:(\d+)\s*s(?:ec(?:ond)?s?)?)?/i;

const TZ_ABBREV_FALLBACK: Readonly<Record<string, string>> = {
  UTC: 'UTC',
  GMT: 'GMT',
  EST: 'America/New_York',
  EDT: 'America/New_York',
  CST: 'America/Chicago',
  CDT: 'America/Chicago',
  MST: 'America/Denver',
  MDT: 'America/Denver',
  PST: 'America/Los_Angeles',
  PDT: 'America/Los_Angeles',
  KST: 'Asia/Seoul',
  JST: 'Asia/Tokyo',
  CET: 'Europe/Paris',
  CEST: 'Europe/Paris',
  BST: 'Europe/London',
};

function resolveFormatter(timeZone: string): Intl.DateTimeFormat | null {
  try {
    return new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    const mapped = TZ_ABBREV_FALLBACK[timeZone.toUpperCase()];
    if (!mapped || mapped === timeZone) return null;
    try {
      return new Intl.DateTimeFormat('en-US', {
        timeZone: mapped,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return null;
    }
  }
}

/**
 * Parses natural-language provider quota reset phrasing into a concrete `Date`:
 * - `"resets 2am (UTC)"` -> next matching 02:00 UTC instant after `now`
 * - `"try again at 4:30 PM (America/Chicago)"` -> next matching wall-clock instant in that IANA TZ
 * - `"resets Nov 12, 6pm (UTC)"` -> occurrence nearest `now` (past if already passed; null if >45d ahead)
 * - ISO timestamps (`"resets at 2026-12-01T18:00:00Z"`) and relative offsets (`"resets in 2h 30m"`).
 * Ported from `paperclip/server/src/services/provider-quota-reset.ts`.
 */
export function parseQuotaResetTime(errorText: string, now?: Date): Date | null {
  if (!errorText || typeof errorText !== 'string') return null;
  const baseNow = now ?? new Date();
  if (!Number.isFinite(baseNow.getTime())) return null;

  const isoMatch = errorText.match(ISO_RESET_PATTERN);
  if (isoMatch?.[1]) {
    const parsedIso = new Date(isoMatch[1]);
    if (Number.isFinite(parsedIso.getTime())) {
      return parsedIso;
    }
  }

  const match = errorText.match(RESET_PATTERN);
  if (match) {
    const monthIndex = match[1] ? MONTHS.indexOf(match[1].slice(0, 3).toLowerCase()) : null;
    const dayOfMonth = match[2] ? Number.parseInt(match[2], 10) : null;
    const statedYear = match[3] ? Number.parseInt(match[3], 10) : null;
    if (
      monthIndex !== null &&
      (monthIndex < 0 || !dayOfMonth || dayOfMonth < 1 || dayOfMonth > 31)
    ) {
      return null;
    }

    const hourValue = Number.parseInt(match[4] ?? '', 10);
    const minute = Number.parseInt(match[5] ?? '0', 10);
    const meridiem = (match[6] ?? '').toLowerCase();
    if (!Number.isInteger(hourValue)) return null;
    if (meridiem ? hourValue < 1 || hourValue > 12 : hourValue < 0 || hourValue > 23) {
      return null;
    }
    if (!Number.isInteger(minute) || minute < 0 || minute > 59) return null;

    let hour = meridiem ? hourValue % 12 : hourValue;
    if (meridiem === 'p') hour += 12;
    const rawTimeZone = (match[7] ?? match[8])?.trim() || 'UTC';
    const formatter = resolveFormatter(rawTimeZone);
    if (!formatter) return null;

    try {
      const wallClock = (date: Date) =>
        Object.fromEntries(formatter.formatToParts(date).map((part) => [part.type, part.value]));

      const nowParts = wallClock(baseNow);
      const instant = (year: number, month: number, day: number): Date | null => {
        const target = new Date(Date.UTC(year, month, day, hour, minute));
        // Reject calendar overflows such as Nov 31 when a calendar date was explicitly stated.
        if (monthIndex !== null && target.getUTCDate() !== day) return null;
        let candidate = target;
        const targetMs = target.getTime();
        for (let attempt = 0; attempt < 4; attempt += 1) {
          const actual = wallClock(candidate);
          const actualMs = Date.UTC(
            Number(actual.year),
            Number(actual.month) - 1,
            Number(actual.day),
            Number(actual.hour),
            Number(actual.minute)
          );
          const adjustment = targetMs - actualMs;
          if (adjustment === 0) break;
          candidate = new Date(candidate.getTime() + adjustment);
        }
        return candidate;
      };

      const year = Number(nowParts.year);
      if (monthIndex !== null && dayOfMonth !== null) {
        const candidates = (statedYear === null ? [year - 1, year, year + 1] : [statedYear])
          .map((candidateYear) => instant(candidateYear, monthIndex, dayOfMonth))
          .filter((candidate): candidate is Date => candidate !== null);
        if (candidates.length === 0) return null;
        const nearest = candidates.reduce((best, candidate) =>
          Math.abs(candidate.getTime() - baseNow.getTime()) <
          Math.abs(best.getTime() - baseNow.getTime())
            ? candidate
            : best
        );
        return nearest.getTime() > baseNow.getTime() + MAX_DATED_RESET_AHEAD_MS ? null : nearest;
      }

      const month = Number(nowParts.month) - 1;
      const day = Number(nowParts.day);
      const sameDay = instant(year, month, day);
      if (!sameDay) return null;
      return sameDay.getTime() > baseNow.getTime() ? sameDay : instant(year, month, day + 1);
    } catch {
      return null;
    }
  }

  const relMatch = errorText.match(RELATIVE_RESET_PATTERN);
  if (relMatch && (relMatch[1] || relMatch[2] || relMatch[3] || relMatch[4])) {
    const days = relMatch[1] ? Number.parseInt(relMatch[1], 10) : 0;
    const hours = relMatch[2] ? Number.parseInt(relMatch[2], 10) : 0;
    const mins = relMatch[3] ? Number.parseInt(relMatch[3], 10) : 0;
    const secs = relMatch[4] ? Number.parseInt(relMatch[4], 10) : 0;
    const deltaMs = ((days * 24 + hours) * 3600 + mins * 60 + secs) * 1000;
    if (deltaMs > 0) {
      return new Date(baseNow.getTime() + deltaMs);
    }
  }

  return null;
}

export interface LimitResumeCandidate {
  readonly id: string;
  readonly taskId: string;
  readonly adapterId: AgentAdapterId;
  readonly quotaScope: QuotaScopeKey;
  readonly resetAtMs: number;
  readonly failedAtMs: number;
  readonly onResume: () => void | Promise<void>;
}

interface PendingResumeEntry {
  readonly candidate: LimitResumeCandidate;
  timer: ReturnType<typeof setTimeout>;
}

function makeCooldownKey(adapterId: AgentAdapterId, quotaScope: QuotaScopeKey): string {
  return `${adapterId}::${quotaScope}`;
}

/**
 * In-memory `(adapterId, quotaScope)` cooldown registry + idempotent `limit-resume` scheduler.
 * Guards against already-expired reset timestamps (`resetAtMs <= failedAtMs`) and stale
 * windows (`nowMs - resetAtMs > 24h`) to prevent infinite retry loops (`t3code` pattern).
 */
export class QuotaCooldownStore {
  private readonly now: () => number;
  private readonly onChange?: () => void;
  private readonly cooldowns = new Map<string, CooldownRecord>();
  private readonly pendingResumes = new Map<string, PendingResumeEntry>();
  private readonly firedResumeIds = new Set<string>();
  private disposed = false;

  constructor(opts?: { now?: () => number; onChange?: () => void }) {
    this.now = opts?.now ?? (() => Date.now());
    this.onChange = opts?.onChange;
  }

  markCooldown(params: {
    adapterId: AgentAdapterId;
    quotaScope: QuotaScopeKey;
    errorClass: AgentErrorClass;
    reason: string;
    resetAtMs?: number | null;
    errorText?: string;
    defaultBackoffMs?: number;
  }): CooldownRecord {
    const nowMs = this.now();
    let expiresAtMs: number | null = null;
    let resetSource: CooldownRecord['resetSource'] = 'backoff';

    if (
      typeof params.resetAtMs === 'number' &&
      Number.isFinite(params.resetAtMs) &&
      params.resetAtMs > nowMs
    ) {
      expiresAtMs = params.resetAtMs;
      resetSource = 'quota_bucket';
    } else {
      const parseTarget = params.errorText ?? params.reason;
      const parsed = parseTarget ? parseQuotaResetTime(parseTarget, new Date(nowMs)) : null;
      if (parsed && parsed.getTime() > nowMs) {
        expiresAtMs = parsed.getTime();
        resetSource = 'parsed_clock';
      }
    }

    if (expiresAtMs === null) {
      const fallbackDefault =
        params.errorClass === 'usage_limit'
          ? DEFAULT_USAGE_LIMIT_BACKOFF_MS
          : DEFAULT_RATE_LIMITED_BACKOFF_MS;
      const backoffMs =
        typeof params.defaultBackoffMs === 'number' &&
        Number.isFinite(params.defaultBackoffMs) &&
        params.defaultBackoffMs > 0
          ? params.defaultBackoffMs
          : fallbackDefault;
      expiresAtMs = nowMs + Math.max(1, Math.trunc(backoffMs));
      resetSource = 'backoff';
    }

    const record: CooldownRecord = {
      adapterId: params.adapterId,
      quotaScope: params.quotaScope,
      reason: params.reason,
      errorClass: params.errorClass,
      enteredAtMs: nowMs,
      expiresAtMs,
      resetSource,
    };

    this.cooldowns.set(makeCooldownKey(params.adapterId, params.quotaScope), record);
    this.notifyChange();
    return record;
  }

  getActiveCooldown(adapterId: AgentAdapterId, quotaScope: QuotaScopeKey): CooldownRecord | null {
    const key = makeCooldownKey(adapterId, quotaScope);
    const existing = this.cooldowns.get(key);
    if (!existing) return null;
    if (existing.expiresAtMs <= this.now()) {
      this.cooldowns.delete(key);
      return null;
    }
    return existing;
  }

  isInCooldown(adapterId: AgentAdapterId, quotaScope: QuotaScopeKey): boolean {
    return this.getActiveCooldown(adapterId, quotaScope) !== null;
  }

  listActiveCooldowns(): CooldownRecord[] {
    const nowMs = this.now();
    const active: CooldownRecord[] = [];
    for (const [key, rec] of this.cooldowns.entries()) {
      if (rec.expiresAtMs <= nowMs) {
        this.cooldowns.delete(key);
      } else {
        active.push(rec);
      }
    }
    return active;
  }

  clearCooldown(adapterId?: AgentAdapterId, quotaScope?: QuotaScopeKey): void {
    let changed = false;
    if (!adapterId && !quotaScope) {
      if (this.cooldowns.size > 0) {
        this.cooldowns.clear();
        changed = true;
      }
    } else if (adapterId && quotaScope) {
      changed = this.cooldowns.delete(makeCooldownKey(adapterId, quotaScope));
    } else {
      for (const [key, rec] of this.cooldowns.entries()) {
        if (
          (adapterId && rec.adapterId === adapterId) ||
          (quotaScope && rec.quotaScope === quotaScope)
        ) {
          this.cooldowns.delete(key);
          changed = true;
        }
      }
    }

    if (changed) {
      this.notifyChange();
    }
  }

  /**
   * Idempotently schedules an automatic resume when a usage-limit window resets.
   * Rejects already-expired windows (`resetAtMs <= failedAtMs`) and windows overdue by >24h
   * to prevent retry loops.
   */
  scheduleLimitResume(candidate: LimitResumeCandidate): boolean {
    if (this.disposed) return false;
    if (!candidate.id || typeof candidate.id !== 'string') return false;
    if (!Number.isFinite(candidate.resetAtMs) || !Number.isFinite(candidate.failedAtMs)) {
      return false;
    }
    // An already-expired window reported with a fresh failure cannot start a retry loop.
    if (candidate.resetAtMs <= candidate.failedAtMs) {
      return false;
    }
    const nowMs = this.now();
    if (nowMs - candidate.resetAtMs > MAX_OVERDUE_ARM_MS) {
      return false;
    }
    if (this.pendingResumes.has(candidate.id) || this.firedResumeIds.has(candidate.id)) {
      return false;
    }

    const totalDelayMs = Math.max(0, Math.ceil(candidate.resetAtMs - nowMs));
    this.armResumeTimer(candidate, totalDelayMs);
    return true;
  }

  cancelLimitResume(id: string): void {
    const entry = this.pendingResumes.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.pendingResumes.delete(id);
  }

  dispose(): void {
    this.disposed = true;
    for (const entry of this.pendingResumes.values()) {
      clearTimeout(entry.timer);
    }
    this.pendingResumes.clear();
    this.cooldowns.clear();
  }

  private armResumeTimer(candidate: LimitResumeCandidate, remainingMs: number): void {
    const chunkMs = Math.min(remainingMs, MAX_TIMER_MS);
    const leftoverMs = remainingMs - chunkMs;

    const timer = setTimeout(() => {
      if (this.disposed) {
        this.pendingResumes.delete(candidate.id);
        return;
      }
      if (!this.pendingResumes.has(candidate.id)) return;

      if (leftoverMs > 0) {
        this.armResumeTimer(candidate, leftoverMs);
        return;
      }

      this.pendingResumes.delete(candidate.id);
      this.recordFiredId(candidate.id);
      try {
        const res = candidate.onResume();
        if (res && typeof (res as Promise<void>).catch === 'function') {
          void (res as Promise<void>).catch(() => {
            // Isolate async resume callback rejection
          });
        }
      } catch {
        // Isolate sync resume callback error
      }
    }, chunkMs);

    this.pendingResumes.set(candidate.id, { candidate, timer });
  }

  private recordFiredId(id: string): void {
    this.firedResumeIds.add(id);
    if (this.firedResumeIds.size > MAX_FIRED_ID_HISTORY) {
      const oldest = this.firedResumeIds.values().next().value;
      if (oldest !== undefined) {
        this.firedResumeIds.delete(oldest);
      }
    }
  }

  private notifyChange(): void {
    if (!this.onChange) return;
    try {
      this.onChange();
    } catch {
      // Isolate listener error
    }
  }
}
