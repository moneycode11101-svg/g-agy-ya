import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_ADMIN_POLICY,
  isAlwaysAllowBlockedByPolicy,
  type AdminPolicySnapshot,
} from '../../../src/shared/adminPolicy';

export { DEFAULT_ADMIN_POLICY, isAlwaysAllowBlockedByPolicy, type AdminPolicySnapshot };

const DEFAULT_POLICY_PATHS: readonly string[] = [
  ...(process.platform === 'darwin'
    ? ['/Library/Application Support/Antigravity/admin_settings.json']
    : process.platform === 'win32'
      ? [path.join(process.env.ProgramData || 'C:\\ProgramData', 'Antigravity', 'admin_settings.json')]
      : ['/etc/antigravity/admin_settings.json']),
  path.join(os.homedir(), '.gemini', 'config', 'admin_settings.json'),
];

interface CachedPolicyEntry {
  sourcePath: string | null;
  mtimeMs: number;
  size: number;
  checkedAtMs: number;
  snapshot: AdminPolicySnapshot;
}

const STAT_RECHECK_INTERVAL_MS = 1_500;
let cachedPolicy: CachedPolicyEntry | null = null;

function extractStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim());
}

/**
 * Parses a raw `admin_settings.json` object into a normalized `AdminPolicySnapshot`.
 * Supports both flat keys (`disableMarketplace`, `disableAlwaysAllow`, `blockedAlwaysAllowRules`)
 * and nested Antigravity policy sections (`marketplace`, `plugins`, `permissions`).
 */
export function parseAdminPolicyObject(
  raw: unknown,
  sourcePath: string | null = null,
  nowMs: number = Date.now()
): AdminPolicySnapshot {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_ADMIN_POLICY, sourcePath, loadedAtMs: nowMs };
  }
  const obj = raw as Record<string, unknown>;
  const marketplaceObj =
    obj.marketplace && typeof obj.marketplace === 'object' && !Array.isArray(obj.marketplace)
      ? (obj.marketplace as Record<string, unknown>)
      : null;
  const pluginsObj =
    obj.plugins && typeof obj.plugins === 'object' && !Array.isArray(obj.plugins)
      ? (obj.plugins as Record<string, unknown>)
      : null;
  const permissionsObj =
    obj.permissions && typeof obj.permissions === 'object' && !Array.isArray(obj.permissions)
      ? (obj.permissions as Record<string, unknown>)
      : null;

  const marketplaceDisabled =
    obj.disableMarketplace === true ||
    obj.marketplaceDisabled === true ||
    obj.allowMarketplace === false ||
    marketplaceObj?.enabled === false ||
    marketplaceObj?.disabled === true ||
    pluginsObj?.marketplaceEnabled === false ||
    pluginsObj?.disableMarketplace === true;

  const reasonCandidate =
    (typeof obj.marketplaceDisabledReason === 'string' && obj.marketplaceDisabledReason.trim()) ||
    (typeof marketplaceObj?.disabledReason === 'string' && marketplaceObj.disabledReason.trim()) ||
    (typeof pluginsObj?.disabledReason === 'string' && pluginsObj.disabledReason.trim()) ||
    null;

  const alwaysAllowDisabled =
    obj.disableAlwaysAllow === true ||
    obj.blockAlwaysAllow === true ||
    obj.allowAlwaysAllow === false ||
    permissionsObj?.disableAlwaysAllow === true ||
    permissionsObj?.allowAlwaysAllow === false ||
    permissionsObj?.blockAlwaysAllow === true;

  const blockedAlwaysAllowRules = Array.from(
    new Set([
      ...extractStringList(obj.blockedAlwaysAllowRules),
      ...extractStringList(obj.blocked_always_allow_rules),
      ...extractStringList(permissionsObj?.blockedAlwaysAllowRules),
      ...extractStringList(permissionsObj?.blocked_always_allow_rules),
      ...extractStringList(permissionsObj?.blockedAlwaysAllow),
      ...extractStringList(permissionsObj?.deniedAlwaysAllow),
    ])
  );

  return {
    sourcePath,
    marketplaceDisabled,
    marketplaceDisabledReason: marketplaceDisabled
      ? reasonCandidate || '조직 관리자가 Marketplace 사용을 비활성화했습니다.'
      : null,
    alwaysAllowDisabled,
    blockedAlwaysAllowRules,
    loadedAtMs: nowMs,
  };
}

function getCandidatePolicyPaths(overridePaths?: readonly string[]): string[] {
  if (overridePaths && overridePaths.length > 0) {
    return [...overridePaths];
  }
  const envPath = (process.env.AGY_ADMIN_SETTINGS_PATH || '').trim();
  if (envPath) {
    return [envPath];
  }
  return [...DEFAULT_POLICY_PATHS];
}

/**
 * Reads the active organization `admin_settings.json` policy with lightweight `mtimeMs` caching
 * so per-turn security checks never stall the main thread.
 */
export function loadAdminPolicy(opts?: {
  paths?: readonly string[];
  force?: boolean;
}): AdminPolicySnapshot {
  const now = Date.now();
  const candidates = getCandidatePolicyPaths(opts?.paths);
  const usingDefaultCache = !opts?.paths;

  if (
    usingDefaultCache &&
    !opts?.force &&
    cachedPolicy &&
    now - cachedPolicy.checkedAtMs < STAT_RECHECK_INTERVAL_MS
  ) {
    return cachedPolicy.snapshot;
  }

  for (const candidate of candidates) {
    try {
      const st = fs.statSync(candidate);
      if (!st.isFile()) continue;
      if (
        usingDefaultCache &&
        !opts?.force &&
        cachedPolicy &&
        cachedPolicy.sourcePath === candidate &&
        cachedPolicy.mtimeMs === st.mtimeMs &&
        cachedPolicy.size === st.size
      ) {
        cachedPolicy.checkedAtMs = now;
        return cachedPolicy.snapshot;
      }
      const raw = JSON.parse(fs.readFileSync(candidate, 'utf8')) as unknown;
      const snapshot = parseAdminPolicyObject(raw, candidate, now);
      if (usingDefaultCache) {
        cachedPolicy = {
          sourcePath: candidate,
          mtimeMs: st.mtimeMs,
          size: st.size,
          checkedAtMs: now,
          snapshot,
        };
      }
      return snapshot;
    } catch {
      // missing or unreadable file -> try next candidate
    }
  }

  const fallback: AdminPolicySnapshot = { ...DEFAULT_ADMIN_POLICY, loadedAtMs: now };
  if (usingDefaultCache) {
    cachedPolicy = {
      sourcePath: null,
      mtimeMs: 0,
      size: 0,
      checkedAtMs: now,
      snapshot: fallback,
    };
  }
  return fallback;
}

export function clearAdminPolicyCache(): void {
  cachedPolicy = null;
}
