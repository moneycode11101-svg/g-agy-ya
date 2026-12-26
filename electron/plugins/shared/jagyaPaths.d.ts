export interface JagyaPathOptions {
  readonly homeDir?: string;
  readonly jagyaHome?: string;
}

export interface JagyaPaths {
  readonly root: string;
  readonly userdataDir: string;
  readonly electronUserDataDir: string;
  readonly cachesDir: string;
  readonly scratchDir: string;
  readonly worktreesDir: string;
  readonly binDir: string;
  readonly pluginsConfigPath: string;
  readonly legacySettingsPath: string;
  readonly workspaceBackupPath: string;
  readonly sessionsPath: string;
  readonly bundledPluginsMarkerPath: string;
  readonly bootSentinelPath: string;
  readonly trajectoriesDbPath: string;
  readonly shellEnvCachePath: string;
  readonly projectsDir: string;
  readonly gatesDir: string;
  readonly pluginDataDir: string;
  readonly quotaCachePath: string;
  readonly modelCachePath: string;
  readonly pasteCacheDir: string;
  readonly migrationMarkerPath: string;
}

export function resolveJagyaHome(opts?: JagyaPathOptions): string;
export function getJagyaPaths(opts?: JagyaPathOptions): JagyaPaths;
export function assertNoSymlinkEscape(root: string, target: string): void;
export function ensureJagyaDirs(opts?: JagyaPathOptions): JagyaPaths;
export function createScratchWorkspace(slugHint?: string, opts?: JagyaPathOptions): string;
