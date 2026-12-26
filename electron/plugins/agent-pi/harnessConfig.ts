import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { TrajectoryStore } from '../agent-core/trajectoryStore';
import { getJagyaPaths } from '../shared/jagyaPaths.mjs';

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

const configPath = () => path.join(getJagyaPaths().userdataDir, 'harness.json');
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
    recentEvents: [] as ReturnType<TrajectoryStore['getRecentEvents']>,
  };
  try {
    const file = getJagyaPaths().trajectoriesDbPath;
    if (!existsSync(file)) return empty;
    const db = new TrajectoryStore(file);
    try {
      const { groups } = db.getSummary({ sinceMs: Date.now() - 7 * 86400000 });
      const stats = { ...empty.stats };
      for (const row of groups) {
        stats.totalTurns += Number(row.turns);
        stats.totalToolCalls += Number(row.tool_calls);
        stats.toolErrors += Number(row.tool_errors);
        stats.gateBlocks += Number(row.gate_blocks);
        stats.editFailures += Number(row.edit_failures);
      }
      return { config, sdkVersion, stats, recentEvents: db.getRecentEvents() };
    } finally { db.close(); }
  } catch { return empty; }
}
