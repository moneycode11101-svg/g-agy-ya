import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Resolves the root directory for 제제이야 (`~/.jagya` by default, overridable via `JAGYA_HOME`).
 * Dynamic at call time so tests and isolated profiles can override `process.env.JAGYA_HOME`.
 */
export function resolveJagyaHome(opts = {}) {
  const explicit = typeof opts.jagyaHome === 'string' ? opts.jagyaHome.trim() : '';
  if (explicit) return path.resolve(explicit);

  if (!opts.homeDir) {
    const envHome = typeof process.env.JAGYA_HOME === 'string' ? process.env.JAGYA_HOME.trim() : '';
    if (envHome) return path.resolve(envHome);
  }

  const baseHome = typeof opts.homeDir === 'string' && opts.homeDir.trim()
    ? path.resolve(opts.homeDir.trim())
    : os.homedir();
  return path.join(baseHome, '.jagya');
}

/**
 * Single Source of Truth for all 제제이야 (`~/.jagya`) persistent paths.
 * Follows the T3 Code 5-bucket layout: `userdata/`, `caches/`, `scratch/`, `worktrees/`, `bin/`.
 */
export function getJagyaPaths(opts = {}) {
  const homeDir = typeof opts.homeDir === 'string' && opts.homeDir.trim()
    ? path.resolve(opts.homeDir.trim())
    : os.homedir();
  const root = resolveJagyaHome(opts);
  const userdataDir = path.join(root, 'userdata');
  const cachesDir = path.join(root, 'caches');
  const scratchDir = path.join(root, 'scratch');
  const worktreesDir = path.join(root, 'worktrees');
  const binDir = path.join(root, 'bin');

  return {
    root,
    userdataDir,
    electronUserDataDir: path.join(userdataDir, 'electron'),
    cachesDir,
    scratchDir,
    worktreesDir,
    binDir,
    pluginsConfigPath: path.join(userdataDir, 'plugins.json'),
    legacySettingsPath: path.join(homeDir, '.gemini', 'antigravity', 'agy-desk-settings.json'),
    workspaceBackupPath: path.join(userdataDir, 'workspace.json'),
    sessionsPath: path.join(userdataDir, 'sessions.json'),
    bundledPluginsMarkerPath: path.join(userdataDir, 'bundled-plugins.json'),
    bootSentinelPath: path.join(userdataDir, 'boot-sentinel.json'),
    trajectoriesDbPath: path.join(userdataDir, 'trajectories.sqlite'),
    shellEnvCachePath: path.join(userdataDir, 'shell-environment-cache.json'),
    projectsDir: path.join(userdataDir, 'projects'),
    gatesDir: path.join(userdataDir, 'gates'),
    pluginDataDir: path.join(userdataDir, 'plugins'),
    quotaCachePath: path.join(cachesDir, 'quota.json'),
    modelCachePath: path.join(cachesDir, 'models.json'),
    pasteCacheDir: path.join(cachesDir, 'paste'),
    migrationMarkerPath: path.join(root, '.migrated-v1.json'),
  };
}

// Inspect the root itself and every existing component, including dangling links.
export function assertNoSymlinkEscape(root, target) {
  const relative = path.relative(root, target);
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error('Outside Jagya root: ' + target);
  }
  let current = path.resolve(root);
  for (const part of ['', ...relative.split(path.sep)]) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return;
    if (stat.isSymbolicLink()) throw new Error('Unsafe symlink: ' + current);
  }
}

/**
 * Ensures the core `~/.jagya` directory tree exists and returns resolved paths.
 */
export function ensureJagyaDirs(opts = {}) {
  const p = getJagyaPaths(opts);
  for (const dir of [
    p.root,
    p.userdataDir,
    p.cachesDir,
    p.scratchDir,
    p.worktreesDir,
    p.binDir,
    p.projectsDir,
    p.gatesDir,
    p.pluginDataDir,
    p.pasteCacheDir,
  ]) {
    assertNoSymlinkEscape(p.root, dir);
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (error) {
      if (error.code !== 'EEXIST' || !fs.lstatSync(dir).isDirectory()) throw error;
    }
  }
  return p;
}

/**
 * Creates a T3-style ephemeral per-thread scratch workspace under `~/.jagya/scratch/<date>-<slug>-<id>`.
 */
export function createScratchWorkspace(slugHint = 'session', opts = {}) {
  const p = ensureJagyaDirs(opts);
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const slug = String(slugHint || 'session')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24) || 'session';
  const id = crypto.randomBytes(3).toString('hex');
  const dir = path.join(p.scratchDir, `${y}${m}${d}-${slug}-${id}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
