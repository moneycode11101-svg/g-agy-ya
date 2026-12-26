import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { JagyaPathOptions } from './jagyaPaths.mjs';
import { assertNoSymlinkEscape, createScratchWorkspace, ensureJagyaDirs, getJagyaPaths, resolveJagyaHome } from './jagyaPaths.mjs';

export { createScratchWorkspace, ensureJagyaDirs, getJagyaPaths, resolveJagyaHome };

type MigrationOptions = JagyaPathOptions & { legacyAppDataDir?: string; force?: boolean };

function executable(file: string): boolean {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

export function ensureBundledRipgrepInJagyaBin(
  opts: JagyaPathOptions & { extraCandidates?: string[] } = {},
): string | undefined {
  try {
    const { root, binDir } = getJagyaPaths(opts);
    assertNoSymlinkEscape(root, binDir);
    const target = path.join(binDir, 'rg');
    if (executable(target)) return target;
    const existing = fs.lstatSync(target, { throwIfNoEntry: false });
    if (existing) {
      if (!existing.isSymbolicLink() || fs.statSync(target, { throwIfNoEntry: false })) return;
      if (!['rg', 'rg.exe'].includes(path.basename(fs.readlinkSync(target)))) return;
    }
    const home = opts.homeDir || os.homedir();
    const candidates = [
      ...(opts.extraCandidates ?? []),
      '/opt/homebrew/bin/rg',
      '/usr/local/bin/rg',
      path.join(home, '.local/bin/rg'),
      '/usr/bin/rg',
      '/Applications/ChatGPT.app/Contents/Resources/codex-cli/codex-path/rg',
      '/Applications/Orca.app/Contents/Resources/ripgrep/darwin-arm64/rg',
    ];
    const releases = path.join(home, '.codex/packages/app-server-daemon/releases');
    let source = candidates.find(executable);
    if (!source && fs.existsSync(releases)) {
      for (const version of fs.readdirSync(releases).sort().reverse()) {
        const candidate = path.join(releases, version, 'codex-path/rg');
        if (executable(candidate)) {
          source = candidate;
          break;
        }
      }
    }
    if (source) {
      fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
      if (existing) fs.unlinkSync(target);
      fs.symlinkSync(path.resolve(source), target, 'file');
      return target;
    }
  } catch {
    // Optional tool: never block startup or replace a user-owned file.
  }
}

function legacyProfile(home: string): string {
  if (process.platform === 'darwin') return path.join(home, 'Library/Application Support/agy-desk');
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(home, 'AppData/Roaming'), 'agy-desk');
  }
  return path.join(home, '.config/agy-desk');
}

const profileState = /^(Local Storage|Session Storage|Partitions|Cookies.*|Preferences|Secure Preferences|Local State|DIPS.*|Network Persistent State|SharedStorage.*|blob_storage|IndexedDB|File System|WebStorage|Network|Service Worker|TransportSecurity|Trust Tokens.*)$/;
const transient = /^(Singleton.*|RunningChromeVersion|DevToolsActivePort|.*Cache|CacheStorage|Dawn.*|Crashpad|LOCK|LOG(?:\.old)?|.*\.tmp)$/i;

// Resolve aliases even if the destination has not been created yet.
function canonical(file: string): string {
  const absolute = path.resolve(file);
  if (fs.lstatSync(absolute, { throwIfNoEntry: false })) return fs.realpathSync(absolute);
  const parent = path.dirname(absolute);
  if (parent === absolute) throw new Error('Missing filesystem root: ' + absolute);
  return path.join(canonical(parent), path.basename(absolute));
}

function within(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
}

function assertDisjoint(src: string, root: string): void {
  const real = canonical(src);
  if (within(real, root) || within(root, real)) {
    throw new Error('Overlapping migration paths: ' + src + ' and ' + root);
  }
}

function snapshotDatabase(root: string, src: string, dest: string): boolean {
  if (!fs.lstatSync(src, { throwIfNoEntry: false })?.isFile()) return false;
  const occupied = (file: string) => {
    assertNoSymlinkEscape(root, file);
    if (fs.lstatSync(file, { throwIfNoEntry: false })) return true;
    for (const suffix of ['-wal', '-shm', '-journal']) {
      if (fs.lstatSync(file + suffix, { throwIfNoEntry: false })) {
        throw new Error('Orphan SQLite sidecar: ' + file + suffix);
      }
    }
    return false;
  };
  if (occupied(dest)) return false;
  const tmp = dest + '.tmp.' + process.pid;
  if (occupied(tmp)) throw new Error('Snapshot path already occupied: ' + tmp);
  fs.closeSync(fs.openSync(tmp, 'wx', 0o600));
  try {
    const source = new DatabaseSync(src, { readOnly: true });
    try {
      source.prepare('VACUUM INTO ?').run(tmp);
    } finally {
      source.close();
    }
    const snapshot = new DatabaseSync(tmp, { readOnly: true });
    try {
      if (snapshot.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok') {
        throw new Error('Invalid trajectory snapshot');
      }
    } finally {
      snapshot.close();
    }
    if (occupied(dest)) return false;
    fs.renameSync(tmp, dest);
    return true;
  } finally {
    for (const suffix of ['', '-wal', '-shm', '-journal']) fs.rmSync(tmp + suffix, { force: true });
  }
}

export function migrateLegacyAgyDeskToJagya(opts: MigrationOptions = {}) {
  const paths = getJagyaPaths(opts);
  const home = opts.homeDir || os.homedir();
  const legacy = path.join(home, '.gemini/antigravity');
  const plugins = path.join(legacy, 'plugin-data');
  const projects = path.join(home, '.gemini/config/projects');
  const profile = opts.legacyAppDataDir ?? legacyProfile(home);
  assertNoSymlinkEscape(paths.root, paths.migrationMarkerPath);
  assertNoSymlinkEscape(paths.root, paths.electronUserDataDir);
  const complete = !opts.force && fs.existsSync(paths.migrationMarkerPath);
  if (!complete) {
    const root = canonical(paths.root);
    for (const src of [plugins, projects, profile, path.join(legacy, 'agy-desk-paste'), path.join(legacy, 'harness-gates')]) {
      assertDisjoint(src, root);
    }
  }
  ensureJagyaDirs(opts);
  ensureBundledRipgrepInJagyaBin(opts);
  if (complete) return paths;

  const migrated: string[] = [];
  const skipped: string[] = [];

  function copy(src: string, dest: string, profile = false): void {
    assertNoSymlinkEscape(paths.root, dest);
    const stat = fs.lstatSync(src, { throwIfNoEntry: false });
    if (stat?.isDirectory()) {
      assertDisjoint(src, fs.realpathSync(paths.root));
      const existing = fs.lstatSync(dest, { throwIfNoEntry: false });
      if (existing && !existing.isDirectory()) {
        skipped.push(src);
        return;
      }
      fs.mkdirSync(dest, { recursive: true, mode: 0o700 });
      for (const name of fs.readdirSync(src)) {
        if (profile && transient.test(name)) continue;
        copy(path.join(src, name), path.join(dest, name), profile);
      }
    } else if (stat?.isFile()) {
      try {
        fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
        migrated.push(src);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        skipped.push(src);
      }
    } else {
      skipped.push(src);
    }
  }

  for (const [name, dest] of [
    ['agy-desk-plugins.json', paths.pluginsConfigPath],
    ['agy-desk-workspace.json', paths.workspaceBackupPath],
    ['agy-desk-sessions.json', paths.sessionsPath],
    ['agy-desk-bundled-plugins.json', paths.bundledPluginsMarkerPath],
    ['agy-desk-boot-sentinel.json', paths.bootSentinelPath],
    ['agy-desk/quota-cache.json', paths.quotaCachePath],
    ['agy-desk/models-cache.json', paths.modelCachePath],
    ['agy-desk-paste', paths.pasteCacheDir],
    ['harness-gates', paths.gatesDir],
  ]) copy(path.join(legacy, name), dest);

  const db = path.join(plugins, 'agent-core/trajectories.sqlite');
  if (snapshotDatabase(paths.root, db, paths.trajectoriesDbPath)) migrated.push(db);
  else skipped.push(db);
  if (fs.existsSync(plugins)) {
    for (const entry of fs.readdirSync(plugins, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name !== 'agent-core') {
        copy(path.join(plugins, entry.name), path.join(paths.pluginDataDir, entry.name));
      }
    }
  }
  if (fs.existsSync(projects)) {
    for (const entry of fs.readdirSync(projects, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.json')) {
        copy(path.join(projects, entry.name), path.join(paths.projectsDir, entry.name));
      }
    }
  }

  const dest = paths.electronUserDataDir;
  assertNoSymlinkEscape(paths.root, dest);
  if (fs.existsSync(profile) && (!fs.existsSync(dest) || !fs.readdirSync(dest).length)) {
    // An interrupted copy must not turn a partial profile into a nonempty destination.
    const stage = fs.mkdtempSync(path.join(paths.userdataDir, '.electron-'));
    try {
      for (const name of fs.readdirSync(profile)) {
        if (profileState.test(name)) copy(path.join(profile, name), path.join(stage, name), true);
      }
      if (process.platform === 'win32' && fs.existsSync(dest)) fs.rmdirSync(dest);
      fs.renameSync(stage, dest);
    } catch (error) {
      fs.rmSync(stage, { recursive: true, force: true });
      throw error;
    }
  } else {
    skipped.push(profile);
  }

  const marker = { version: 1, migratedAt: new Date().toISOString(), migrated, skipped };
  assertNoSymlinkEscape(paths.root, paths.migrationMarkerPath);
  const tmp = paths.migrationMarkerPath + '.tmp.' + process.pid + '.' + Date.now();
  fs.writeFileSync(tmp, JSON.stringify(marker, null, 2), { flag: 'wx', mode: 0o600 });
  fs.renameSync(tmp, paths.migrationMarkerPath);
  return paths;
}

export function bootstrapJagyaHome(opts: MigrationOptions = {}) {
  const paths = migrateLegacyAgyDeskToJagya(opts);
  assertNoSymlinkEscape(paths.root, paths.electronUserDataDir);
  fs.mkdirSync(paths.electronUserDataDir, { recursive: true, mode: 0o700 });
  return paths;
}
