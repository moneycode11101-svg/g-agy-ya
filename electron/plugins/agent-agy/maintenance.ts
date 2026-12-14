import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AccountQuotaSnapshot } from '../../../src/shared/types';
import type { AgyPluginConfig } from '../../../src/plugins/agent-agy/types';
import type { LimitRejection } from '../agent-core/limitAutoResume';

export function resolveAgyIdleSettings(config: Partial<AgyPluginConfig>) {
  const min = Number(config.idleCompactionMinTokens);
  const minutes = Number(config.idleCompactionMinutes);
  return {
    minTokens: Number.isFinite(min) ? Math.max(100_000, min) : 200_000,
    delayMs: (Number.isFinite(minutes) && minutes > 0 ? Math.min(minutes, 60) : 54) * 60_000,
  };
}

export function isAgyAppOnlySession(sessionId: string, home = os.homedir()): boolean {
  if (!/^[a-zA-Z0-9_-]{1,240}$/.test(sessionId)) return false;
  const db = (app: string) => path.join(home, '.gemini', app, 'conversations', sessionId + '.db');
  try {
    return fs.lstatSync(db('antigravity'), { throwIfNoEntry: false })?.isFile() === true &&
      fs.lstatSync(db('antigravity-cli'), { throwIfNoEntry: false }) === undefined;
  } catch {
    return false;
  }
}

export function isTransientResumeError(error: unknown): boolean {
  const data = asObject(error);
  const message = [data.code, data.message, asObject(data.data).code, asObject(data.data).message,
    typeof error === 'string' ? error : ''].join(' ');
  return /\b(?:SQLITE_(?:BUSY|LOCKED)\w*|EBUSY|EAGAIN|(?:database|session|conversation|resource)(?: is)? (?:locked|busy|closing|shutting down)|lock timeout)\b/i.test(message);
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

function dateMs(value: unknown): number {
  if (typeof value === 'number') return value < 1e12 ? value * 1000 : value;
  return typeof value === 'string' ? Date.parse(value) : NaN;
}

/**
 * Only provider rejections qualify. Never infer a reset from model prose, a generic
 * 429 or a different model's bucket. A stricter Retry-After always wins.
 */
export function agyLimitRejection(
  model: string,
  snapshot: AccountQuotaSnapshot,
  rpcData?: unknown,
  now = Date.now()
): LimitRejection | null {
  const data = asObject(rpcData);
  const info = asObject(data.rateLimitInfo ?? data.rate_limit_info ?? data);
  const group = /gemini/i.test(model) ? 'gemini' : /claude|gpt-oss/i.test(model) ? 'claude' : null;
  const exhausted = snapshot.buckets.filter(b => group && b.group === group && b.remainingFraction === 0);
  const future = exhausted.filter(b => !b.resetTime || Date.parse(b.resetTime) > now);
  if (future.some(b => b.window !== '5h' || !b.resetTime)) return null;

  let resetMs: number;
  const type = info.rateLimitType ?? info.rate_limit_type;
  if (type !== undefined) {
    if (type !== 'five_hour' || info.status !== 'rejected') return null;
    resetMs = dateMs(info.resetMs ?? info.resetsAt ?? info.resets_at ?? info.resetTime);
  } else {
    if (future.length !== 1 || !future[0].resetTime || snapshot.error) return null;
    // AGY has no guaranteed structured rate-limit event. Pair a real quota
    // rejection with a fresh, unambiguous, exhausted 5h bucket.
    const age = now - Date.parse(snapshot.updatedAt ?? '');
    if (!(age >= 0 && age <= 5 * 60_000)) return null;
    resetMs = Date.parse(future[0].resetTime);
  }
  if (!Number.isFinite(resetMs) || resetMs < now) return null;
  for (const b of future) resetMs = Math.max(resetMs, Date.parse(b.resetTime!));
  let retryAtMs: number | undefined;
  const retry = data.retryAfter ?? data.retry_after ?? asObject(data.headers)['retry-after'];
  if (retry !== undefined) {
    const retryMs = Number.isFinite(Number(retry)) ? now + Number(retry) * 1000 : dateMs(retry);
    if (!Number.isFinite(retryMs)) return null;
    retryAtMs = retryMs;
  }
  return { status: 'rejected', rateLimitType: 'five_hour', resetMs, retryAtMs };
}

export function agyHasOutstandingQuota(model: string, snapshot: AccountQuotaSnapshot): boolean {
  const group = /gemini/i.test(model) ? 'gemini' : 'claude';
  return snapshot.buckets.some(b => b.group === group && b.remainingFraction === 0 &&
    (!b.resetTime || !(Date.parse(b.resetTime) <= Date.now())));
}
