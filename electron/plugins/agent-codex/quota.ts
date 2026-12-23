import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { CodexPluginConfig } from '../../../src/plugins/agent-codex/types';
import type {
  AccountQuotaSnapshot,
  QuotaAccountSummary,
  QuotaBucket,
  QuotaWindow,
} from '../../../src/shared/types';
import { loadCachedAdapterQuota, saveCachedAdapterQuota } from '../shared/quotaCache';
import { CodexAppServerClient, expandTilde, resolveCodexHome } from './rpcClient';

interface RawRateWindow {
  usedPercent?: number;
  resetsAt?: number | null; // epoch seconds
  windowDurationMins?: number | null;
}

export interface RawRateLimitSnapshot {
  limitId?: string | null;
  planType?: string | null;
  primary?: RawRateWindow | null;
  secondary?: RawRateWindow | null;
  individualLimit?: { remainingPercent: number; resetsAt: number } | null;
}

interface RawRateLimitsResponse {
  accountId?: string | null;
  ordinaryUsageAllowed?: boolean | null;
  rateLimits?: RawRateLimitSnapshot | null;
  rateLimitsByLimitId?: Record<string, RawRateLimitSnapshot> | null;
}

export interface CodexAuthMeta {
  authMode: string | null;
  email: string | null;
  planTier: string | null;
  chatgptAccountId: string | null;
}

export interface DiscoveredCodexAccount {
  id: string;
  label: string;
  homePath: string;
  isDefaultSingle: boolean;
  email: string | null;
  planTier: string | null;
  chatgptAccountId: string | null;
}

// t3code CodexProvider (MIT, © 2026 T3 Tools Inc.; see steerReceipts.ts).
const CODEX_STARTUP_WORK_GRACE = 1_500;
async function waitForStartupWork(pid?: number) {
  if (!pid || process.platform === 'win32') return;
  const deadline = Date.now() + CODEX_STARTUP_WORK_GRACE;
  while (Date.now() < deadline) {
    const busy = await new Promise<boolean>(resolve => {
      execFile('pgrep', ['-g', String(pid)], { timeout: Math.max(1, deadline - Date.now()) },
        (err, stdout) => resolve(!err && stdout.trim().split(/\s+/).some(line => !!line && Number(line) !== pid)));
    });
    if (!busy) return;
    await new Promise(resolve => setTimeout(resolve, Math.min(100, deadline - Date.now())));
  }
}

export interface CodexQuotaClientLike {
  readonly pid?: number;
  readonly isAlive: boolean;
  releaseProbe?: () => void;
  ensureStarted: () => Promise<unknown>;
  request: <T = unknown>(method: string, params?: unknown, timeoutMs?: number) => Promise<T>;
  dispose: () => void;
}

// History refresh and quota polling share a process budget even when they overlap.
let activeProbes = 0;
const waitingProbes: Array<() => void> = [];

export async function withProfileProbe<T>(run: () => Promise<T>): Promise<T> {
  if (activeProbes < 2) activeProbes++;
  else await new Promise<void>(resolve => waitingProbes.push(resolve));
  try {
    return await run();
  } finally {
    const next = waitingProbes.shift();
    if (next) next();
    else activeProbes--;
  }
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(1, n));
}

function classifyWindow(mins: number | null | undefined, fallback: QuotaWindow): QuotaWindow {
  if (typeof mins === 'number' && Number.isFinite(mins) && mins > 0) {
    if (mins >= 43_200) return 'monthly';
    if (mins >= 10_080) return 'weekly';
    return '5h';
  }
  return fallback;
}

function isPaidPlan(plan: string | null | undefined): boolean {
  const norm = String(plan || '').trim().toLowerCase();
  return Boolean(norm && norm !== 'free' && norm !== 'none');
}

function decodeJwtClaims(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split('.');
    if (parts.length < 2 || !parts[1]) return null;
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
    const decoded = Buffer.from(b64 + pad, 'base64').toString('utf8');
    const parsed = JSON.parse(decoded);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function readCodexAuthMeta(homePath: string): CodexAuthMeta {
  const empty: CodexAuthMeta = {
    authMode: null,
    email: null,
    planTier: null,
    chatgptAccountId: null,
  };
  try {
    const authPath = path.join(homePath, 'auth.json');
    if (!fs.existsSync(authPath)) return empty;
    const parsed = JSON.parse(fs.readFileSync(authPath, 'utf8')) as {
      auth_mode?: string;
      tokens?: { id_token?: string; access_token?: string; account_id?: string };
    };
    const authMode = typeof parsed?.auth_mode === 'string' ? parsed.auth_mode : null;
    const idToken = parsed?.tokens?.id_token;
    const accessToken = parsed?.tokens?.access_token;
    const claims =
      (typeof idToken === 'string' ? decodeJwtClaims(idToken) : null) ??
      (typeof accessToken === 'string' ? decodeJwtClaims(accessToken) : null);

    const authClaim =
      claims && typeof claims['https://api.openai.com/auth'] === 'object' && claims['https://api.openai.com/auth']
        ? (claims['https://api.openai.com/auth'] as Record<string, unknown>)
        : null;

    const email = typeof claims?.email === 'string' && claims.email.trim() ? claims.email.trim() : null;
    const planTier =
      typeof authClaim?.chatgpt_plan_type === 'string' && authClaim.chatgpt_plan_type.trim()
        ? authClaim.chatgpt_plan_type.trim()
        : null;
    const chatgptAccountId =
      (typeof authClaim?.chatgpt_account_id === 'string' && authClaim.chatgpt_account_id.trim()) ||
      (typeof parsed?.tokens?.account_id === 'string' && parsed.tokens.account_id.trim()) ||
      null;

    return { authMode, email, planTier, chatgptAccountId };
  } catch {
    return empty;
  }
}

export function isCodexWorkerHome(folder: string): boolean {
  try {
    if (!fs.lstatSync(folder).isDirectory()) return false;
    const auth = fs.lstatSync(path.join(folder, 'auth.json'));
    if (!auth.isFile() || auth.nlink !== 1) return false;
    const paths = ['sessions', 'archived_sessions', 'config.toml', 'state_5.sqlite'];
    return !paths.some(p => fs.lstatSync(path.join(folder, p), { throwIfNoEntry: false })?.isSymbolicLink());
  } catch {
    return false;
  }
}

function parseTrailingNumber(name: string): number | null {
  const m = /(\d+)$/.exec(name);
  return m ? Number(m[1]) : null;
}

function sameIdentity(a: { homePath: string; email: string | null; chatgptAccountId: string | null }, b: { homePath: string; email: string | null; chatgptAccountId: string | null }): boolean {
  if (path.resolve(a.homePath) === path.resolve(b.homePath)) return true;
  if (a.email && b.email && a.email.toLowerCase() === b.email.toLowerCase()) {
    if (a.chatgptAccountId && b.chatgptAccountId) {
      return a.chatgptAccountId === b.chatgptAccountId;
    }
  }
  return false;
}

/**
 * Discovers Codex account profiles to probe for subscription quotas.
 *
 * Priority & rules:
 * 1. Scans `~/.codex-workers/*` (sorted by trailing account number: `acct1`, `acct2`, ...).
 *    Every directory containing `auth.json` becomes an explicit tracked account (`계정 1 (acct1)`, `계정 2 (acct2)`).
 * 2. If the user explicitly configured `codexHome`, includes it unless it duplicates a worker account.
 * 3. When worker accounts exist, skips the default `~/.codex` if it is a duplicate or a free personal
 *    workspace while paid worker accounts exist (avoiding misleading "월간 0%" noise).
 * 4. If no worker accounts exist, falls back cleanly to the single resolved `CODEX_HOME` (`~/.codex`).
 */
export function discoverCodexQuotaAccounts(opts?: {
  configuredCodexHome?: string;
  workersDir?: string;
  defaultCodexHome?: string;
}): DiscoveredCodexAccount[] {
  const workersDir = opts?.workersDir ?? path.join(os.homedir(), '.codex-workers');
  const configuredRaw = String(opts?.configuredCodexHome || '').trim();
  const configuredPath = configuredRaw ? path.resolve(expandTilde(configuredRaw)) : '';
  const defaultPath = opts?.defaultCodexHome
    ? path.resolve(opts.defaultCodexHome)
    : resolveCodexHome(configuredRaw || undefined);

  const workerAccounts: DiscoveredCodexAccount[] = [];
  try {
    if (fs.lstatSync(workersDir, { throwIfNoEntry: false })?.isDirectory()) {
      const entries = fs.readdirSync(workersDir, { withFileTypes: true });
      const dirNames: string[] = [];
      for (const ent of entries) {
        if (ent.name.startsWith('.')) continue;
        const full = path.join(workersDir, ent.name);
        if (isCodexWorkerHome(full)) dirNames.push(ent.name);
      }

      dirNames.sort((a, b) => {
        const na = parseTrailingNumber(a);
        const nb = parseTrailingNumber(b);
        if (na !== null && nb !== null && na !== nb) return na - nb;
        if (na !== null && nb === null) return -1;
        if (na === null && nb !== null) return 1;
        return a.localeCompare(b);
      });

      dirNames.forEach((name, idx) => {
        const homePath = path.resolve(path.join(workersDir, name));
        const meta = readCodexAuthMeta(homePath);
        const slot = parseTrailingNumber(name) ?? idx + 1;
        workerAccounts.push({
          id: name,
          label: `계정 ${slot} (${name})`,
          homePath,
          isDefaultSingle: false,
          email: meta.email,
          planTier: meta.planTier,
          chatgptAccountId: meta.chatgptAccountId,
        });
      });
    }
  } catch {
    // ignore unreadable workers dir
  }

  if (workerAccounts.length === 0) {
    const meta = readCodexAuthMeta(defaultPath);
    return [
      {
        id: 'default',
        label: 'Codex (GPT)',
        homePath: defaultPath,
        isDefaultSingle: true,
        email: meta.email,
        planTier: meta.planTier,
        chatgptAccountId: meta.chatgptAccountId,
      },
    ];
  }

  const accounts = [...workerAccounts];
  const hasPaidWorker = workerAccounts.some((a) => isPaidPlan(a.planTier));

  if (configuredPath) {
    const meta = readCodexAuthMeta(configuredPath);
    const candidate = {
      homePath: configuredPath,
      email: meta.email,
      chatgptAccountId: meta.chatgptAccountId,
    };
    if (
      fs.existsSync(path.join(configuredPath, 'auth.json')) &&
      !accounts.some((a) => sameIdentity(a, candidate))
    ) {
      const base = path.basename(configuredPath) || 'custom';
      accounts.push({
        id: base,
        label: `계정 ${accounts.length + 1} (${base})`,
        homePath: configuredPath,
        isDefaultSingle: false,
        email: meta.email,
        planTier: meta.planTier,
        chatgptAccountId: meta.chatgptAccountId,
      });
    }
  } else if (fs.existsSync(path.join(defaultPath, 'auth.json'))) {
    const meta = readCodexAuthMeta(defaultPath);
    const candidate = {
      homePath: defaultPath,
      email: meta.email,
      chatgptAccountId: meta.chatgptAccountId,
    };
    const isDuplicate = accounts.some((a) => sameIdentity(a, candidate));
    const skipFreeNoise = hasPaidWorker && !isPaidPlan(meta.planTier);
    if (!isDuplicate && !skipFreeNoise) {
      accounts.push({
        id: 'default',
        label: `계정 ${accounts.length + 1} (기본)`,
        homePath: defaultPath,
        isDefaultSingle: false,
        email: meta.email,
        planTier: meta.planTier,
        chatgptAccountId: meta.chatgptAccountId,
      });
    }
  }

  return accounts;
}

function toBucket(
  id: string,
  groupName: string,
  window: QuotaWindow,
  usedPercent: number,
  resetsAtSec: number | null | undefined,
  accountMeta?: {
    accountId?: string;
    accountLabel?: string;
    accountEmail?: string | null;
    accountPlan?: string | null;
    accountHome?: string;
  }
): QuotaBucket {
  const remainingFraction = clamp01(1 - usedPercent / 100);
  const resetMs = typeof resetsAtSec === 'number' && resetsAtSec > 0 ? resetsAtSec * 1000 : null;
  return {
    id,
    group: 'codex',
    groupName,
    window,
    remainingFraction,
    resetInSeconds: resetMs ? Math.max(0, Math.round((resetMs - Date.now()) / 1000)) : null,
    resetTime: resetMs ? new Date(resetMs).toISOString() : null,
    ...(accountMeta?.accountId ? { accountId: accountMeta.accountId } : {}),
    ...(accountMeta?.accountLabel ? { accountLabel: accountMeta.accountLabel } : {}),
    ...(accountMeta?.accountEmail !== undefined ? { accountEmail: accountMeta.accountEmail } : {}),
    ...(accountMeta?.accountPlan !== undefined ? { accountPlan: accountMeta.accountPlan } : {}),
    ...(accountMeta?.accountHome ? { accountHome: accountMeta.accountHome } : {}),
  };
}

function buildBucketsFromRaw(
  raw: RawRateLimitSnapshot,
  account: DiscoveredCodexAccount,
  multiAccountMode: boolean,
  email: string | null,
  planTier: string | null
): QuotaBucket[] {
  const plan = String(raw.planType || planTier || '').toLowerCase();
  const isFreeOrGo = plan === 'free' || plan === 'go';
  const buckets: QuotaBucket[] = [];
  const prefix = multiAccountMode ? `codex-${account.id}` : 'codex';
  const groupName = multiAccountMode ? account.label : 'Codex (GPT)';
  const meta = multiAccountMode
    ? {
        accountId: account.id,
        accountLabel: account.label,
        accountEmail: email,
        accountPlan: planTier || raw.planType || null,
        accountHome: account.homePath,
      }
    : {
        accountEmail: email,
        accountPlan: planTier || raw.planType || null,
        accountHome: account.homePath,
      };

  if (raw.primary && typeof raw.primary.usedPercent === 'number') {
    const win = classifyWindow(raw.primary.windowDurationMins, isFreeOrGo ? 'monthly' : '5h');
    buckets.push(toBucket(`${prefix}-${win}`, groupName, win, raw.primary.usedPercent, raw.primary.resetsAt, meta));
  }
  if (raw.secondary && typeof raw.secondary.usedPercent === 'number') {
    const win = classifyWindow(raw.secondary.windowDurationMins, 'weekly');
    buckets.push(toBucket(`${prefix}-${win}`, groupName, win, raw.secondary.usedPercent, raw.secondary.resetsAt, meta));
  }
  if (raw.individualLimit && typeof raw.individualLimit.remainingPercent === 'number') {
    const used = Math.max(0, Math.min(100, 100 - raw.individualLimit.remainingPercent));
    buckets.push(
      toBucket(
        `${prefix}-credits`,
        multiAccountMode ? `${account.label} 크레딧` : 'Codex 크레딧',
        'monthly',
        used,
        raw.individualLimit.resetsAt,
        meta
      )
    );
  }
  return buckets;
}

function isCachedSnapshotCompatible(
  cached: AccountQuotaSnapshot,
  discovered: readonly DiscoveredCodexAccount[]
): boolean {
  const multiMode = discovered.length > 1 || discovered.some((a) => !a.isDefaultSingle);
  if (!multiMode) {
    return cached.buckets.length > 0;
  }
  if (!Array.isArray(cached.accounts) || cached.accounts.length !== discovered.length) {
    return false;
  }
  const expectedIds = discovered.map((a) => a.id);
  const cachedIds = cached.accounts.map((a) => a.id);
  for (let i = 0; i < expectedIds.length; i++) {
    if (expectedIds[i] !== cachedIds[i]) return false;
  }
  return cached.buckets.length > 0;
}

/**
 * Multi-account Codex quota tracker.
 * Automatically discovers `~/.codex-workers/*` accounts (e.g. `acct1`, `acct2`) and probes each
 * account in bounded batches via `codex app-server` (`account/read` + `account/rateLimits/read`),
 * while preserving full single-account compatibility when no worker profiles exist.
 */
export class CodexQuotaService {
  private snapshot: AccountQuotaSnapshot = { adapterId: 'agent-codex', buckets: [], updatedAt: null };
  private mergedRawByAccount = new Map<string, RawRateLimitSnapshot>();
  private accountSummaries = new Map<string, QuotaAccountSummary>();
  private accountOrder: string[] = [];
  private accountEmail: string | null = null;
  private accountPlanType: string | null = null;
  private listeners = new Set<(snap: AccountQuotaSnapshot) => void>();
  private inflight: Promise<AccountQuotaSnapshot> | null = null;
  private lastFetchAt = 0;
  private disposed = false;
  private ephemeralReleaseTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly getClient: () => CodexQuotaClientLike;
  private readonly liveClient?: (home: string) => CodexQuotaClientLike | null;
  private readonly getConfig?: () => Readonly<Partial<CodexPluginConfig>>;
  private readonly onEphemeralProbeFinished?: () => void;
  private readonly discoverAccountsFn: () => DiscoveredCodexAccount[];
  private readonly createProbeClient: (opts: {
    cliPath?: string;
    codexHome: string;
    cwd: string;
  }) => CodexQuotaClientLike;
  private readonly persistCache: boolean;

  constructor(opts: {
    getClient: () => CodexQuotaClientLike;
    getConfig?: () => Readonly<Partial<CodexPluginConfig>>;
    liveClient?: (home: string) => CodexQuotaClientLike | null;
    onEphemeralProbeFinished?: () => void;
    discoverAccounts?: () => DiscoveredCodexAccount[];
    createProbeClient?: (clientOpts: {
      cliPath?: string;
      codexHome: string;
      cwd: string;
    }) => CodexQuotaClientLike;
    /** Set false in unit tests to avoid reading/writing ~/.gemini/.../quota-cache.json */
    persistCache?: boolean;
  }) {
    this.getClient = opts.getClient;
    this.getConfig = opts.getConfig;
    this.liveClient = opts.liveClient;
    this.onEphemeralProbeFinished = opts.onEphemeralProbeFinished;
    this.persistCache = opts.persistCache !== false;
    this.discoverAccountsFn =
      opts.discoverAccounts ??
      (() =>
        discoverCodexQuotaAccounts({
          configuredCodexHome: String(this.getConfig?.().codexHome || ''),
        }));
    this.createProbeClient =
      opts.createProbeClient ??
      ((clientOpts) =>
        new CodexAppServerClient({
          cliPath: clientOpts.cliPath,
          codexHome: clientOpts.codexHome,
          cwd: clientOpts.cwd,
          onNotification: () => {},
          onServerRequest: async () => ({}),
        }));

    if (this.persistCache) {
      const discovered = this.discoverAccountsFn();
      const persisted = loadCachedAdapterQuota('agent-codex');
      if (persisted && isCachedSnapshotCompatible(persisted.snapshot, discovered)) {
        this.snapshot = persisted.snapshot;
        if (persisted.email) this.accountEmail = persisted.email;
        if (persisted.planTier) this.accountPlanType = persisted.planTier;
        if (Array.isArray(persisted.snapshot.accounts)) {
          this.accountOrder = persisted.snapshot.accounts.map((a) => a.id);
          for (const acct of persisted.snapshot.accounts) {
            this.accountSummaries.set(acct.id, acct);
          }
        }
      }
    }
  }

  getCachedSnapshot(): AccountQuotaSnapshot {
    return this.snapshot;
  }

  getAccountMeta(): { email: string | null; planTier: string | null } {
    return { email: this.accountEmail, planTier: this.accountPlanType };
  }

  onChange(cb: (snap: AccountQuotaSnapshot) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private emitChange(): void {
    for (const cb of this.listeners) {
      try {
        cb(this.snapshot);
      } catch {
        // isolate
      }
    }
  }

  private resolveActiveBridgeCodexHome(): string {
    return resolveCodexHome(String(this.getConfig?.().codexHome || ''));
  }

  /**
   * Merges sparse `account/rateLimits/updated` notifications from the active chat bridge
   * into the matching account only, without clobbering sibling accounts or overwriting
   * paid multi-account snapshots with an untracked free `~/.codex` profile.
   */
  applySparseUpdate(raw: RawRateLimitSnapshot | null | undefined, sourceCodexHome?: string): void {
    if (!raw || typeof raw !== 'object') return;
    if (raw.limitId && raw.limitId !== 'codex') return;

    const discovered = this.discoverAccountsFn();
    const multiMode = discovered.length > 1 || discovered.some((a) => !a.isDefaultSingle);
    const activeHome = path.resolve(sourceCodexHome || this.resolveActiveBridgeCodexHome());

    let target: DiscoveredCodexAccount | undefined;
    if (!multiMode) {
      if (sourceCodexHome && discovered[0]?.homePath !== activeHome) return;
      target = discovered[0];
    } else {
      target = discovered.find((a) => path.resolve(a.homePath) === activeHome);
      if (!target) {
        // Active chat bridge is running on an untracked profile (e.g. free ~/.codex);
        // do NOT clobber tracked worker accounts (acct1 / acct2).
        return;
      }
    }
    if (!target) return;

    const prevRaw = this.mergedRawByAccount.get(target.id) || {};
    const nextRaw: RawRateLimitSnapshot = {
      ...prevRaw,
      ...(raw.limitId !== undefined ? { limitId: raw.limitId } : {}),
      ...(raw.planType !== undefined ? { planType: raw.planType } : {}),
      ...(raw.primary !== undefined ? { primary: raw.primary } : {}),
      ...(raw.secondary !== undefined ? { secondary: raw.secondary } : {}),
      ...(raw.individualLimit !== undefined ? { individualLimit: raw.individualLimit } : {}),
    };
    this.mergedRawByAccount.set(target.id, nextRaw);

    const prevSummary = this.accountSummaries.get(target.id);
    const email = prevSummary?.email ?? target.email;
    const planTier = nextRaw.planType ?? prevSummary?.planTier ?? target.planTier;
    const buckets = buildBucketsFromRaw(nextRaw, target, multiMode, email, planTier);
    if (buckets.length === 0) return;

    if (!this.accountOrder.includes(target.id)) {
      this.accountOrder = discovered.map((a) => a.id);
    }
    for (const acct of discovered) {
      if (!this.accountSummaries.has(acct.id)) {
        this.accountSummaries.set(acct.id, {
          id: acct.id,
          label: acct.label,
          email: acct.email,
          planTier: acct.planTier,
          homePath: acct.homePath,
          buckets: [],
          updatedAt: null,
        });
      }
    }

    this.accountSummaries.set(target.id, {
      id: target.id,
      label: target.label,
      email,
      planTier,
      homePath: target.homePath,
      buckets,
      updatedAt: new Date().toISOString(),
    });

    this.rebuildCombinedSnapshot(discovered, multiMode);
  }

  private rebuildCombinedSnapshot(
    discovered: readonly DiscoveredCodexAccount[],
    multiMode: boolean,
    fallbackError?: string
  ): void {
    const accounts: QuotaAccountSummary[] = discovered.map((acct) => {
      const existing = this.accountSummaries.get(acct.id);
      if (existing) return existing;
      return {
        id: acct.id,
        label: acct.label,
        email: acct.email,
        planTier: acct.planTier,
        homePath: acct.homePath,
        buckets: [],
        updatedAt: null,
      };
    });

    const allBuckets = accounts.flatMap((a) => a.buckets);
    const latestUpdated =
      accounts
        .map((a) => a.updatedAt)
        .filter((u): u is string => Boolean(u))
        .sort()
        .at(-1) ?? null;

    const emails = accounts
      .map((a) => (multiMode && a.email ? `${a.id}:${a.email}` : a.email))
      .filter((e): e is string => Boolean(e));
    if (emails.length > 0) {
      this.accountEmail = emails.join(', ');
    }
    const plans = Array.from(
      new Set(accounts.map((a) => a.planTier).filter((p): p is string => Boolean(p)))
    );
    if (plans.length > 0) {
      this.accountPlanType = plans.join('/');
    }

    const firstAccountError = accounts.find((a) => a.error)?.error;
    const topError = allBuckets.length === 0 ? fallbackError || firstAccountError : undefined;

    this.snapshot = {
      adapterId: 'agent-codex',
      buckets: allBuckets,
      ...(multiMode ? { accounts } : {}),
      updatedAt: latestUpdated ?? (allBuckets.length > 0 ? new Date().toISOString() : null),
      ...(topError ? { error: topError } : {}),
    };

    if (this.persistCache && allBuckets.length > 0) {
      saveCachedAdapterQuota('agent-codex', this.snapshot, {
        email: this.accountEmail,
        planTier: this.accountPlanType,
      });
    }
    this.emitChange();
  }

  private async probeAccount(
    account: DiscoveredCodexAccount,
    multiMode: boolean,
    opts: { cliPath?: string; reuseBridgeClient?: CodexQuotaClientLike | null }
  ): Promise<QuotaAccountSummary> {
    const prev = this.accountSummaries.get(account.id);
    let email = account.email ?? prev?.email ?? null;
    let planTier = account.planTier ?? prev?.planTier ?? null;

    const useBridge = Boolean(opts.reuseBridgeClient);
    const client =
      opts.reuseBridgeClient ??
      this.createProbeClient({
        cliPath: opts.cliPath,
        codexHome: account.homePath,
        cwd: fs.existsSync(account.homePath) ? account.homePath : os.homedir(),
      });

    try {
      await client.ensureStarted();

      try {
        const acct = (await client.request('account/read', {}, 10_000)) as {
          account?: { type?: string; email?: string; planType?: string } | null;
        };
        if (acct?.account) {
          if (acct.account.email) email = acct.account.email;
          if (acct.account.planType) planTier = acct.account.planType;
          if (acct.account.type === 'apiKey') {
            return {
              id: account.id,
              label: account.label,
              email,
              planTier: 'apiKey',
              homePath: account.homePath,
              buckets: [],
              updatedAt: new Date().toISOString(),
              error: 'API 키 모드는 5시간/주간 구독 한도가 없습니다.',
            };
          }
        }
      } catch {
        // continue to rateLimits/read
      }

      // CRITICAL: params must be `null` for `account/rateLimits/read`
      const resp = (await client.request('account/rateLimits/read', null, 12_000)) as RawRateLimitsResponse;
      const primarySnap = resp?.rateLimitsByLimitId?.codex ?? resp?.rateLimits ?? null;

      if (!primarySnap) {
        return {
          id: account.id,
          label: account.label,
          email,
          planTier,
          homePath: account.homePath,
          buckets: prev?.buckets ?? [],
          updatedAt: prev?.updatedAt ?? null,
          error: 'Codex 한도 응답이 비어 있습니다.',
        };
      }

      this.mergedRawByAccount.set(account.id, primarySnap);
      if (primarySnap.planType) planTier = primarySnap.planType;
      const buckets = buildBucketsFromRaw(primarySnap, account, multiMode, email, planTier);

      return {
        id: account.id,
        label: account.label,
        email,
        planTier,
        homePath: account.homePath,
        buckets,
        updatedAt: new Date().toISOString(),
        ...(buckets.length === 0 ? { error: '측정 가능한 5시간/주간 한도 창이 없습니다.' } : {}),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        id: account.id,
        label: account.label,
        email,
        planTier,
        homePath: account.homePath,
        buckets: prev?.buckets ?? [],
        updatedAt: prev?.updatedAt ?? null,
        error: msg,
      };
    } finally {
      if (useBridge) client.releaseProbe?.();
      else {
        try {
          await waitForStartupWork(client.pid);
          client.dispose();
        } catch {
          // ignore probe cleanup errors
        }
      }
    }
  }

  async fetchLiveQuota(force = false): Promise<AccountQuotaSnapshot> {
    const now = Date.now();
    const discovered = this.discoverAccountsFn();
    const multiMode = discovered.length > 1 || discovered.some((a) => !a.isDefaultSingle);
    const cacheMatchesAccounts = isCachedSnapshotCompatible(this.snapshot, discovered);

    if (!force && cacheMatchesAccounts && this.snapshot.buckets.length > 0 && now - this.lastFetchAt < 45_000) {
      return this.snapshot;
    }
    if (this.inflight) return this.inflight;

    this.inflight = (async () => {
      if (this.ephemeralReleaseTimer) {
        clearTimeout(this.ephemeralReleaseTimer);
        this.ephemeralReleaseTimer = null;
      }

      const cliPath = this.getConfig?.().cliPath ? String(this.getConfig().cliPath) : undefined;
      const activeBridgeHome = path.resolve(this.resolveActiveBridgeCodexHome());
      let spawnedBridgeForProbe: CodexQuotaClientLike | undefined;

      try {
        // Single default account: keep exact legacy bridge client reuse + idle release behavior
        if (!multiMode && discovered.length === 1) {
          const only = discovered[0]!;
          const bridgeClient = this.getClient();
          if (!bridgeClient.isAlive) spawnedBridgeForProbe = bridgeClient;
          const summary = await this.probeAccount(only, false, {
            cliPath,
            reuseBridgeClient: bridgeClient,
          });
          this.accountOrder = [only.id];
          this.accountSummaries.clear();
          this.accountSummaries.set(only.id, summary);
          this.rebuildCombinedSnapshot(discovered, false, summary.error);
          this.lastFetchAt = Date.now();
          return this.snapshot;
        }

        // Multi-account mode (e.g. acct1 + acct2): share the history probe budget.
        // Only reuse bridge client if it is ALREADY alive AND pointing at that exact account home.
        let liveBridgeClient: CodexQuotaClientLike | null = null;
        try {
          const candidate = this.getClient();
          if (candidate.isAlive) {
            liveBridgeClient = candidate;
          }
        } catch {
          liveBridgeClient = null;
        }

        const results = await Promise.all(
          discovered.map((acct) => withProfileProbe(() => {
            if (this.disposed) throw new Error('Codex quota service disposed');
            return this.probeAccount(acct, true, {
              cliPath,
              reuseBridgeClient: this.liveClient?.(acct.homePath) ?? (
                liveBridgeClient?.isAlive && path.resolve(acct.homePath) === activeBridgeHome
                  ? liveBridgeClient
                  : null),
            });
          }))
        );

        this.accountOrder = discovered.map((a) => a.id);
        this.accountSummaries.clear();
        for (const res of results) {
          this.accountSummaries.set(res.id, res);
        }
        this.rebuildCombinedSnapshot(discovered, true);
        this.lastFetchAt = Date.now();
        return this.snapshot;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!this.snapshot.buckets.length) {
          this.snapshot = { adapterId: 'agent-codex', buckets: [], updatedAt: null, error: msg };
        }
        return this.snapshot;
      } finally {
        this.inflight = null;
        if (spawnedBridgeForProbe && this.onEphemeralProbeFinished) {
          this.ephemeralReleaseTimer = setTimeout(async () => {
            this.ephemeralReleaseTimer = null;
            try {
              await waitForStartupWork(spawnedBridgeForProbe?.pid);
              if (!this.disposed) this.onEphemeralProbeFinished?.();
            } catch {
              // ignore cleanup errors
            }
          }, 3_000);
          this.ephemeralReleaseTimer.unref?.();
        }
      }
    })();

    return this.inflight;
  }

  dispose(): void {
    this.disposed = true;
    if (this.ephemeralReleaseTimer) {
      clearTimeout(this.ephemeralReleaseTimer);
      this.ephemeralReleaseTimer = null;
    }
    this.listeners.clear();
  }
}
