import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readRecentEvents } from '../agent-core/trajectoryStore';
import { assertNoSymlinkEscape, getJagyaPaths } from '../shared/jagyaPaths.mjs';

export type HarnessMode = 'custom' | 'raw';
export interface HarnessModuleFlags {
  router: boolean;
  mcpProxy: boolean;
  toolGate: boolean;
  oppiPlumbing: boolean;
  resultPages: boolean;
  trajectoryStore: boolean;
}
export interface HarnessConfig {
  mode: HarnessMode;
  modules: HarnessModuleFlags;
}
export type HarnessPatch = { mode?: HarnessMode; modules?: Partial<HarnessModuleFlags> };

function configPath() {
  const { userdataDir } = getJagyaPaths();
  const file = path.join(userdataDir, 'harness.json');
  assertNoSymlinkEscape(userdataDir, file);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if (stat && (stat.isSymbolicLink() || !stat.isFile())) throw Error('Unsafe harness config');
  return file;
}

function defaults(): HarnessConfig {
  return { mode: 'custom', modules: {
    router: true, mcpProxy: true, toolGate: true, oppiPlumbing: true, resultPages: true, trajectoryStore: true,
  } };
}

function merge(config: HarnessConfig, patch: HarnessPatch) {
  if (patch?.mode === 'raw' || patch?.mode === 'custom') config.mode = patch.mode;
  for (const key of Object.keys(config.modules) as (keyof HarnessModuleFlags)[]) {
    const value = patch?.modules?.[key];
    if (typeof value === 'boolean') config.modules[key] = value;
  }
  return config;
}

export function loadHarnessConfig(): HarnessConfig {
  try { return merge(defaults(), JSON.parse(readFileSync(configPath(), 'utf8'))); }
  catch { return defaults(); }
}

export function saveHarnessConfig(patch: HarnessPatch): HarnessConfig {
  const config = merge(loadHarnessConfig(), patch);
  const file = configPath();
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(tmp, JSON.stringify(config, null, 2), { mode: 0o600, flag: 'wx' });
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
  return config;
}

export function buildHarnessSnapshot(sdkVersion?: string) {
  const config = loadHarnessConfig();
  const empty = {
    config, sdkVersion,
    stats: { totalTurns: 0, totalToolCalls: 0, toolErrors: 0, gateBlocks: 0, editFailures: 0 },
    recentEvents: [] as ReturnType<typeof readRecentEvents>,
  };
  try {
    const file = getJagyaPaths().trajectoriesDbPath;
    if (!existsSync(file)) return empty;
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const stats = db.prepare(`SELECT COUNT(*) AS totalTurns,
        COALESCE(SUM(tool_calls), 0) AS totalToolCalls, COALESCE(SUM(tool_errors), 0) AS toolErrors,
        COALESCE(SUM(gate_blocks), 0) AS gateBlocks, COALESCE(SUM(edit_failures), 0) AS editFailures
        FROM turns WHERE started_at >= ?`).get(Date.now() - 7 * 86400000) as typeof empty.stats;
      return { config, sdkVersion, stats: { ...stats }, recentEvents: readRecentEvents(db) };
    } finally { db.close(); }
  } catch { return empty; }
}
