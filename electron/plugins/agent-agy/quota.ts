import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Disposer } from '../../../src/kernel/shared/types';
import type { AccountQuotaSnapshot, QuotaBucket, QuotaGroupKey, QuotaWindow } from '../../../src/shared/types';
import { buildAugmentedPath } from '../shared/shellPath';

const HOME = os.homedir();
export const LIVE_QUOTA_PATH = path.join(HOME, '.gemini', 'antigravity', 'token-band', 'live-quota.json');
const MIN_REFRESH_GAP_MS = 300_000;

export function resolveAgyBinary(): string {
  const candidates = [
    path.join(HOME, '.local', 'bin', 'agy'),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy',
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return 'agy';
}

export function buildAgySpawnEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: buildAugmentedPath(process.env.PATH || ''),
    // Prevent background CLI self-update from swapping binaries under a live ACP daemon / one-shot run.
    AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
  };
}

interface LiveQuotaFile {
  updatedAt?: string;
  email?: string | null;
  planTier?: string | null;
  quota?: Record<
    string,
    {
      remaining_fraction?: number | null;
      reset_in_seconds?: number | null;
      reset_time?: string | null;
      window?: string;
      group?: string;
      group_name?: string;
      disabled?: boolean;
    }
  > | null;
}

function quotaSignature(file: LiveQuotaFile): string {
  const quota = file.quota || {};
  return JSON.stringify([file.email, file.planTier, Object.keys(quota).sort().map((id) => {
    const b = quota[id];
    return [id, b.remaining_fraction, b.reset_time, b.window, b.group, b.group_name, !!b.disabled];
  })]);
}

interface RawUsageJson {
  email?: string;
  planTier?: string;
  status?: string;
  error?: string;
  command?: {
    name?: string;
    data?: {
      groups?: Array<{
        name?: string;
        buckets?: Array<{
          id?: string;
          name?: string;
          window?: string;
          remaining_fraction?: number;
          reset_time?: string;
        }>;
      }>;
    };
  };
}

function inferGroup(id: string, groupName?: string): QuotaGroupKey {
  const s = `${id} ${groupName || ''}`.toLowerCase();
  if (s.includes('gemini')) return 'gemini';
  return 'claude';
}

function inferWindow(id: string, rawWindow?: string): QuotaWindow | undefined {
  const s = `${rawWindow || ''} ${id}`.toLowerCase();
  if (s.includes('5h') || s.includes('five')) return '5h';
  if (s.includes('week')) return 'weekly';
  return undefined;
}

function sortBuckets(buckets: QuotaBucket[]): QuotaBucket[] {
  return [...buckets].sort((a, b) => {
    const gRank = (x: QuotaBucket) => (x.group === 'gemini' ? 0 : 1);
    const wRank = (x: QuotaBucket) => (x.window === '5h' ? 0 : x.window === 'weekly' ? 1 : 2);
    return gRank(a) - gRank(b) || wRank(a) - wRank(b);
  });
}

function computeResetInSeconds(resetTime: string | null): number | null {
  if (!resetTime) return null;
  const ts = Date.parse(resetTime);
  if (Number.isNaN(ts)) return null;
  return Math.max(0, Math.floor((ts - Date.now()) / 1000));
}

/**
 * Single Source of Truth for `~/.gemini/antigravity/token-band/live-quota.json`
 * and `agy usage --json` sync (eliminates legacy 3x duplicate parsing).
 */
export class AgyQuotaService {
  private cachedSnapshot: AccountQuotaSnapshot | null = null;
  private cachedAccount: { email: string | null; planTier: string | null } = { email: null, planTier: null };
  private lastFetchMs = -Infinity;
  private lastAttemptMs = -Infinity;
  private nextAllowedAttemptMs = 0;
  private failureDelayMs = 0;
  private lastSelfWriteMs = 0;
  private inFlight: Promise<AccountQuotaSnapshot> | null = null;
  private listeners = new Set<(snap: AccountQuotaSnapshot) => void>();
  private watcher: fs.FSWatcher | null = null;
  private watchTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  onChange(cb: (snap: AccountQuotaSnapshot) => void): Disposer {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  getAccountMeta(): { email: string | null; planTier: string | null } {
    if (!this.cachedSnapshot) {
      this.readFromDisk();
    }
    return this.cachedAccount;
  }

  getCachedSnapshot(): AccountQuotaSnapshot {
    if (!this.cachedSnapshot) {
      this.cachedSnapshot = this.readFromDisk();
    }
    return this.cachedSnapshot;
  }

  startWatcher(): Disposer {
    if (this.watcher || this.disposed) return () => {};
    const dir = path.dirname(LIVE_QUOTA_PATH);
    try {
      fs.mkdirSync(dir, { recursive: true });
      this.watcher = fs.watch(dir, (_evType, filename) => {
        if (this.disposed) return;
        if (filename && !filename.includes('live-quota')) return;
        if (Date.now() - this.lastSelfWriteMs < 600) return;
        if (this.watchTimer) clearTimeout(this.watchTimer);
        this.watchTimer = setTimeout(() => {
          if (this.disposed) return;
          const prevUpdated = this.cachedSnapshot?.updatedAt;
          const disk = this.readFromDisk();
          if (disk.buckets.length > 0 && disk.updatedAt !== prevUpdated) {
            this.cachedSnapshot = disk;
            this.notify(disk);
          }
        }, 120);
      });
    } catch {
      this.watcher = null;
    }

    return () => {
      if (this.watchTimer) {
        clearTimeout(this.watchTimer);
        this.watchTimer = null;
      }
      try {
        this.watcher?.close();
      } catch {
        // ignore
      }
      this.watcher = null;
    };
  }

  fetchLiveQuota(force = false): Promise<AccountQuotaSnapshot> {
    if (this.disposed) return Promise.resolve(this.getCachedSnapshot());
    const now = Date.now();
    if (this.inFlight) return this.inFlight;
    if (now - this.lastFetchMs < MIN_REFRESH_GAP_MS) {
      // Refresh the displayed countdown without unpacking agy. Keep the original sample
      // timestamp in cachedSnapshot: the recovery engine checks its actual age.
      const sample = this.getCachedSnapshot();
      const buckets = sample.buckets.map(bucket => ({
        ...bucket,
        resetInSeconds: computeResetInSeconds(bucket.resetTime ?? null),
      }));
      return Promise.resolve({ ...sample, buckets, updatedAt: new Date(now).toISOString() });
    }
    if (!force && now < this.nextAllowedAttemptMs) return Promise.resolve(this.getCachedSnapshot());
    this.lastAttemptMs = now;
    const agyBin = resolveAgyBinary();
    this.inFlight = new Promise<AccountQuotaSnapshot>((resolve) => {
      const fail = (error: string) => {
        this.failureDelayMs = Math.min(300_000, this.failureDelayMs * 2 || 30_000);
        this.nextAllowedAttemptMs = Math.max(Date.now(), this.lastAttemptMs) + this.failureDelayMs;
        resolve({ ...this.getCachedSnapshot(), error });
      };
      execFile(
        agyBin,
        ['usage', '--json'],
        {
          cwd: HOME,
          timeout: 15_000,
          maxBuffer: 512 * 1024,
          env: buildAgySpawnEnv(),
        },
        (err, stdout) => {
          this.inFlight = null;
          if (this.disposed) {
            resolve(this.getCachedSnapshot());
            return;
          }
          if (err && !stdout) {
            fail(err.message);
            return;
          }
          try {
            const trimmed = (stdout || '').trim();
            const jsonStart = trimmed.indexOf('{');
            const parsed = JSON.parse(jsonStart >= 0 ? trimmed.slice(jsonStart) : trimmed) as RawUsageJson;
            const groups = parsed.command?.data?.groups;
            if (!Array.isArray(groups) || groups.length === 0) {
              fail(parsed.error || '사용 한도 데이터를 찾지 못했습니다.');
              return;
            }

            const buckets: QuotaBucket[] = [];
            for (const g of groups) {
              const gName = g.name || '';
              for (const b of g.buckets || []) {
                const id = b.id || `${inferGroup('', gName)}-${b.window || 'limit'}`;
                const resetTime = b.reset_time && Date.parse(b.reset_time) > 0 ? b.reset_time : null;
                buckets.push({
                  id,
                  group: inferGroup(id, gName),
                  groupName: gName,
                  window: inferWindow(id, b.window),
                  remainingFraction: typeof b.remaining_fraction === 'number' ? b.remaining_fraction : null,
                  resetInSeconds: computeResetInSeconds(resetTime),
                  resetTime,
                });
              }
            }

            if (!buckets.length) return fail(parsed.error || '사용 한도 버킷이 비어 있습니다.');
            const sorted = sortBuckets(buckets);
            const updatedAt = new Date().toISOString();
            const snap: AccountQuotaSnapshot = { buckets: sorted, updatedAt };
            this.cachedSnapshot = snap;
            this.lastFetchMs = Date.now();
            this.failureDelayMs = 0;
            this.nextAllowedAttemptMs = 0;
            this.persistToDisk(sorted, updatedAt, parsed);
            this.notify(snap);
            resolve(snap);
          } catch (parseErr) {
            fail(parseErr instanceof Error ? parseErr.message : String(parseErr));
          }
        }
      );
    });

    return this.inFlight;
  }

  dispose(): void {
    this.disposed = true;
    if (this.watchTimer) {
      clearTimeout(this.watchTimer);
      this.watchTimer = null;
    }
    try {
      this.watcher?.close();
    } catch {
      // ignore
    }
    this.watcher = null;
    this.listeners.clear();
  }

  private readFromDisk(): AccountQuotaSnapshot {
    try {
      const raw = fs.readFileSync(LIVE_QUOTA_PATH, 'utf8');
      const data = JSON.parse(raw) as LiveQuotaFile;
      this.cachedAccount = {
        email: data.email || null,
        planTier: data.planTier || null,
      };
      if (!data?.quota || typeof data.quota !== 'object') {
        return { buckets: [], updatedAt: data?.updatedAt || null };
      }
      const buckets: QuotaBucket[] = Object.entries(data.quota)
        .filter(([, v]) => v && typeof v === 'object' && !v.disabled)
        .map(([id, v]) => {
          const resetTime = v.reset_time && Date.parse(v.reset_time) > 0 ? v.reset_time : null;
          return {
            id,
            group: v.group === 'gemini' || v.group === 'claude' ? v.group : inferGroup(id, v.group_name),
            groupName: v.group_name,
            window: inferWindow(id, v.window),
            remainingFraction: typeof v.remaining_fraction === 'number' ? v.remaining_fraction : null,
            resetInSeconds:
              v.reset_time && !resetTime ? null : typeof v.reset_in_seconds === 'number' ? v.reset_in_seconds : computeResetInSeconds(resetTime),
            resetTime,
          };
        });
      return { buckets: sortBuckets(buckets), updatedAt: data.updatedAt || null };
    } catch {
      return { buckets: [], updatedAt: null };
    }
  }

  private persistToDisk(buckets: QuotaBucket[], updatedAt: string, usage: RawUsageJson): void {
    try {
      let existing: LiveQuotaFile = {};
      if (fs.existsSync(LIVE_QUOTA_PATH)) {
        try {
          existing = JSON.parse(fs.readFileSync(LIVE_QUOTA_PATH, 'utf8')) as LiveQuotaFile;
        } catch {
          existing = {};
        }
      }
      const quotaMap: NonNullable<LiveQuotaFile['quota']> = {};
      for (const b of buckets) {
        quotaMap[b.id] = {
          remaining_fraction: b.remainingFraction,
          reset_in_seconds: b.resetInSeconds,
          reset_time: b.resetTime,
          window: b.window,
          group: b.group,
          group_name: b.groupName,
        };
      }
      const next = {
        ...existing,
        email: usage.email ?? existing.email,
        planTier: usage.planTier ?? existing.planTier,
        source: 'antigravity-cli',
        updatedAt,
        quota: quotaMap,
      };
      this.cachedAccount = { email: next.email || null, planTier: next.planTier || null };
      const age = Date.now() - Date.parse(existing.updatedAt || '');
      if (age >= 0 && age < 300_000 && quotaSignature(existing) === quotaSignature(next)) return;
      fs.mkdirSync(path.dirname(LIVE_QUOTA_PATH), { recursive: true });
      this.lastSelfWriteMs = Date.now();
      const tmp = `${LIVE_QUOTA_PATH}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8');
      fs.renameSync(tmp, LIVE_QUOTA_PATH);
    } catch {
      // non-fatal
    }
  }

  private notify(snap: AccountQuotaSnapshot): void {
    for (const cb of this.listeners) {
      try {
        cb(snap);
      } catch {
        // isolate listener error
      }
    }
  }
}
