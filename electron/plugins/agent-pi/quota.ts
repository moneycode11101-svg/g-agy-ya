import type { AccountQuotaSnapshot, QuotaBucket } from '../../../src/shared/types';
// @ts-expect-error Node's strip-only ESM worker requires an explicit TS extension.
import { loadCachedAdapterQuota, saveCachedAdapterQuota } from '../shared/quotaCache.ts';
import type { PiBridge } from './bridge';
import type { Subscription } from './accounts';

type Window = { used_percent: number; reset_at?: number; reset_after_seconds?: number; limit_window_seconds?: number };
type Usage = { rate_limit?: { primary_window?: Window; secondary_window?: Window } };

export function normalizePiQuota(data: Usage): QuotaBucket[] {
  const rate = data?.rate_limit;
  const buckets: QuotaBucket[] = [];
  for (const [index, item] of [rate?.primary_window, rate?.secondary_window].entries()) {
    if (!item || !Number.isFinite(item.used_percent)) continue;
    const window = (item.limit_window_seconds ?? (index ? 604800 : 18000)) > 86400 ? 'weekly' : '5h';
    const now = Date.now();
    const reset = item.reset_at != null ? item.reset_at * 1000 :
      item.reset_after_seconds != null ? now + item.reset_after_seconds * 1000 : null;
    buckets.push({
      id: 'codex-' + window, group: 'codex', window,
      remainingFraction: Math.min(1, Math.max(0, (100 - item.used_percent) / 100)),
      resetTime: reset == null ? null : new Date(reset).toISOString(),
      resetInSeconds: reset == null ? null : Math.max(0, Math.round((reset - now) / 1000)),
    });
  }
  return buckets;
}

export async function fetchPiQuota(current: Subscription) {
  if (!current?.accountId || !current.access) throw Error('subscription');
  const response = await fetch('https://chatgpt.com/backend-api/wham/usage', {
    signal: AbortSignal.timeout(8000), redirect: 'error',
    headers: {
      accept: 'application/json', originator: 'pi',
      authorization: 'Bearer ' + current.access, 'chatgpt-account-id': current.accountId,
    },
  });
  if (!response.ok) throw Error('quota');
  return normalizePiQuota(await response.json());
}

export class PiQuotaService {
  private readonly bridge: PiBridge;
  private readonly publish: (snapshot: AccountQuotaSnapshot) => void;

  constructor(bridge: PiBridge, publish: (snapshot: AccountQuotaSnapshot) => void) {
    this.bridge = bridge;
    this.publish = publish;
  }

  async getQuota(force = false): Promise<AccountQuotaSnapshot> {
    const adapterId = 'agent-pi';
    const cached = loadCachedAdapterQuota(adapterId)?.snapshot;
    if (force !== true) return cached ?? { adapterId, buckets: [], updatedAt: null };
    const accounts = await Promise.all(this.bridge.listProfiles().map(async ({ id, label }) => {
      try {
        const buckets = await this.bridge.profileQuota(id);
        if (!buckets.length) throw Error('quota');
        return { id, label, updatedAt: new Date().toISOString(),
          buckets: buckets.map(b => ({ ...b, accountId: id, accountLabel: label })) };
      } catch {
        const old = cached?.accounts?.find(a => a.id === id);
        return { id, label, buckets: old?.buckets ?? [], updatedAt: old?.updatedAt ?? null, error: '구독 한도 조회 실패' };
      }
    }));
    const snapshot = {
      adapterId, accounts, buckets: accounts.flatMap(a => a.buckets),
      updatedAt: accounts.map(a => a.updatedAt).filter(Boolean).sort().at(-1) ?? null,
      error: accounts.find(a => a.error)?.error,
    };
    saveCachedAdapterQuota(adapterId, snapshot);
    this.publish(snapshot);
    return snapshot;
  }
}
