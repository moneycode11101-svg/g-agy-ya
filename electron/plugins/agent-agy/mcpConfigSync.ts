import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Safe shared-entry manager for `~/.gemini/config/mcp_config.json` (ported from
 * `cli-agent-orchestrator`'s `antigravity_cli.py`).
 *
 * Used when headless `agy -p` workers need MCP servers registered in Antigravity's fixed
 * global MCP file without clobbering user entries or racing concurrent workers:
 * - Content-hashed shared key (`${serverName}-${sha256[:8]}`) so identical server configs share
 *   one entry while distinct configs never collide.
 * - Reference-counted `agyDeskOwners: string[]` ownership array so an entry is deleted only when
 *   its last live owner unregisters (or is pruned after a crash).
 * - Atomic temp-file + rename writes preserving existing file permissions.
 * - In-process per-path async serialization lock preventing concurrent read-modify-write races.
 */

export const DEFAULT_AGY_MCP_CONFIG_PATH = path.join(
  os.homedir(),
  '.gemini',
  'config',
  'mcp_config.json'
);

export const AGY_DESK_OWNERS_FIELD = 'agyDeskOwners' as const;

export interface AgyMcpServerEntry {
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface RegisterMcpServersOptions {
  ownerId: string;
  servers: Record<string, AgyMcpServerEntry>;
  configPath?: string;
  /** Optional liveness predicate to prune crashed owners while holding the write lock. */
  isOwnerAlive?: (ownerId: string) => boolean;
  /** Env keys stripped from shared entries so per-session identity is never pinned globally. */
  stripEnvKeys?: readonly string[];
}

export interface UnregisterMcpServersOptions {
  ownerId: string;
  keys?: readonly string[];
  configPath?: string;
}

export interface PruneMcpEntriesOptions {
  configPath?: string;
  isOwnerAlive: (ownerId: string) => boolean;
}

const pathLocks = new Map<string, Promise<void>>();

async function withConfigLock<T>(configPath: string, fn: () => Promise<T> | T): Promise<T> {
  const resolved = path.resolve(configPath);
  const prev = pathLocks.get(resolved) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const chained = prev.then(() => current);
  pathLocks.set(resolved, chained);

  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (pathLocks.get(resolved) === chained) {
      pathLocks.delete(resolved);
    }
  }
}

/** Deterministic canonical JSON stringification with recursively sorted object keys. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  const pairs: string[] = [];
  for (const key of keys) {
    if (rec[key] === undefined) continue;
    pairs.push(`${JSON.stringify(key)}:${canonicalJson(rec[key])}`);
  }
  return `{${pairs.join(',')}}`;
}

function normalizeServerEntry(
  raw: AgyMcpServerEntry,
  stripEnvKeys?: readonly string[]
): Record<string, unknown> {
  const entry: Record<string, unknown> = {
    command: String(raw.command || ''),
    args: Array.isArray(raw.args) ? raw.args.map(String) : [],
  };
  if (raw.env && typeof raw.env === 'object') {
    const stripSet = stripEnvKeys ? new Set(stripEnvKeys) : null;
    const cleanedEnv: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw.env)) {
      if (stripSet?.has(k)) continue;
      if (typeof v === 'string') cleanedEnv[k] = v;
    }
    if (Object.keys(cleanedEnv).length > 0) {
      entry.env = cleanedEnv;
    }
  }
  if (typeof raw.cwd === 'string' && raw.cwd.trim()) {
    entry.cwd = raw.cwd;
  }
  return entry;
}

/**
 * Computes a deterministic shared key `${serverName}-${sha256[:8]}` from the canonical server config.
 */
export function computeSharedMcpEntryKey(
  serverName: string,
  entry: AgyMcpServerEntry,
  stripEnvKeys?: readonly string[]
): string {
  const normalized = normalizeServerEntry(entry, stripEnvKeys);
  const digest = crypto
    .createHash('sha256')
    .update(canonicalJson(normalized), 'utf8')
    .digest('hex')
    .slice(0, 8);
  return `${serverName}-${digest}`;
}

/**
 * Returns the owner list of an agy-desk-managed entry, or `null` for user-owned entries.
 */
export function getMcpEntryOwners(entry: unknown): string[] | null {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const rec = entry as Record<string, unknown>;
  if (!(AGY_DESK_OWNERS_FIELD in rec)) return null;
  const raw = rec[AGY_DESK_OWNERS_FIELD];
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
}

/** Atomically writes JSON config via sibling temp file + rename, preserving existing permissions. */
export function writeMcpConfigAtomically(
  configPath: string,
  config: Record<string, unknown>
): void {
  const dir = path.dirname(configPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${configPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(config, null, 2) + '\n', 'utf8');
    if (fs.existsSync(configPath)) {
      try {
        const mode = fs.statSync(configPath).mode & 0o777;
        fs.chmodSync(tmpPath, mode);
      } catch {
        // non-fatal
      }
    }
    fs.renameSync(tmpPath, configPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function readConfigSafe(configPath: string): Record<string, unknown> {
  try {
    if (!fs.existsSync(configPath)) return {};
    const stat = fs.statSync(configPath);
    if (stat.size === 0) return {};
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

function pruneServersInPlace(
  servers: Record<string, unknown>,
  isOwnerAlive: (ownerId: string) => boolean
): { prunedKeys: string[]; updatedKeys: string[] } {
  const prunedKeys: string[] = [];
  const updatedKeys: string[] = [];
  const aliveCache = new Map<string, boolean>();

  const checkAlive = (ownerId: string): boolean => {
    let cached = aliveCache.get(ownerId);
    if (cached === undefined) {
      cached = Boolean(isOwnerAlive(ownerId));
      aliveCache.set(ownerId, cached);
    }
    return cached;
  };

  for (const [key, entry] of Object.entries(servers)) {
    const owners = getMcpEntryOwners(entry);
    if (owners === null) continue; // User-owned entry: never touch.
    const live = owners.filter(checkAlive);
    if (live.length === 0) {
      prunedKeys.push(key);
    } else if (live.length !== owners.length) {
      (entry as Record<string, unknown>)[AGY_DESK_OWNERS_FIELD] = live;
      updatedKeys.push(key);
    }
  }

  for (const key of prunedKeys) {
    delete servers[key];
  }

  return { prunedKeys, updatedKeys };
}

/**
 * Registers shared MCP server entries under `ownerId` with content-hashed keys and refcounts.
 * Preserves existing user entries and user-added fields on shared entries.
 */
export async function registerSharedMcpServers(
  opts: RegisterMcpServersOptions
): Promise<string[]> {
  const configPath = opts.configPath ?? DEFAULT_AGY_MCP_CONFIG_PATH;
  return withConfigLock(configPath, () => {
    const config = readConfigSafe(configPath);
    let servers = config.mcpServers;
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
      servers = {};
      config.mcpServers = servers;
    }
    const serverMap = servers as Record<string, unknown>;

    if (opts.isOwnerAlive) {
      pruneServersInPlace(serverMap, opts.isOwnerAlive);
    }

    const registeredKeys: string[] = [];
    for (const [serverName, rawEntry] of Object.entries(opts.servers)) {
      const normalized = normalizeServerEntry(rawEntry, opts.stripEnvKeys);
      const key = computeSharedMcpEntryKey(serverName, rawEntry, opts.stripEnvKeys);
      const existing = serverMap[key];
      const existingObj =
        existing && typeof existing === 'object' && !Array.isArray(existing)
          ? (existing as Record<string, unknown>)
          : {};
      const owners = getMcpEntryOwners(existing) ?? [];
      if (!owners.includes(opts.ownerId)) {
        owners.push(opts.ownerId);
      }

      const merged: Record<string, unknown> = {
        ...existingObj,
        ...normalized,
        [AGY_DESK_OWNERS_FIELD]: owners,
      };
      if (opts.stripEnvKeys && merged.env && typeof merged.env === 'object' && !Array.isArray(merged.env)) {
        const envCopy = { ...(merged.env as Record<string, unknown>) };
        for (const stripKey of opts.stripEnvKeys) {
          delete envCopy[stripKey];
        }
        if (Object.keys(envCopy).length > 0) {
          merged.env = envCopy;
        } else {
          delete merged.env;
        }
      }

      serverMap[key] = merged;
      registeredKeys.push(key);
    }

    writeMcpConfigAtomically(configPath, config);
    return registeredKeys;
  });
}

/**
 * Decrements `ownerId` from managed MCP entries and deletes an entry only when its owner list
 * becomes empty. User entries without `agyDeskOwners` are never touched.
 */
export async function unregisterSharedMcpServers(
  opts: UnregisterMcpServersOptions
): Promise<{ removedKeys: string[]; retainedKeys: string[] }> {
  const configPath = opts.configPath ?? DEFAULT_AGY_MCP_CONFIG_PATH;
  return withConfigLock(configPath, () => {
    const removedKeys: string[] = [];
    const retainedKeys: string[] = [];
    if (!fs.existsSync(configPath)) {
      return { removedKeys, retainedKeys };
    }

    const config = readConfigSafe(configPath);
    const servers = config.mcpServers;
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
      return { removedKeys, retainedKeys };
    }
    const serverMap = servers as Record<string, unknown>;
    const targetKeys = opts.keys ? [...opts.keys] : Object.keys(serverMap);
    let changed = false;

    for (const key of targetKeys) {
      const entry = serverMap[key];
      const owners = getMcpEntryOwners(entry);
      if (owners === null || !owners.includes(opts.ownerId)) {
        continue;
      }
      const remaining = owners.filter((id) => id !== opts.ownerId);
      if (remaining.length > 0) {
        (entry as Record<string, unknown>)[AGY_DESK_OWNERS_FIELD] = remaining;
        retainedKeys.push(key);
      } else {
        delete serverMap[key];
        removedKeys.push(key);
      }
      changed = true;
    }

    if (changed) {
      writeMcpConfigAtomically(configPath, config);
    }
    return { removedKeys, retainedKeys };
  });
}

/**
 * Prunes crashed/dead owners from managed MCP entries without touching user-owned entries.
 */
export async function pruneStaleMcpEntries(
  opts: PruneMcpEntriesOptions
): Promise<{ prunedKeys: string[]; updatedKeys: string[] }> {
  const configPath = opts.configPath ?? DEFAULT_AGY_MCP_CONFIG_PATH;
  return withConfigLock(configPath, () => {
    if (!fs.existsSync(configPath)) {
      return { prunedKeys: [], updatedKeys: [] };
    }
    const config = readConfigSafe(configPath);
    const servers = config.mcpServers;
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
      return { prunedKeys: [], updatedKeys: [] };
    }
    const serverMap = servers as Record<string, unknown>;
    const result = pruneServersInPlace(serverMap, opts.isOwnerAlive);
    if (result.prunedKeys.length > 0 || result.updatedKeys.length > 0) {
      writeMcpConfigAtomically(configPath, config);
    }
    return result;
  });
}
