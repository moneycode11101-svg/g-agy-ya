import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadGlobalToolGates } from '../electron/plugins/agent-core/toolGate.mjs';
import { getDefaultDbPath, TrajectoryStore } from '../electron/plugins/agent-core/trajectoryStore';
import { getModelCachePath, saveCachedAdapterModels } from '../electron/plugins/shared/modelCache';
import { getQuotaCachePath, saveCachedAdapterQuota } from '../electron/plugins/shared/quotaCache';
import { getDefaultProjectsDir } from '../electron/plugins/shared/projectStore';
import test, { type TestContext } from 'node:test';
import {
  bootstrapJagyaHome,
  createScratchWorkspace,
  ensureBundledRipgrepInJagyaBin,
  ensureJagyaDirs,
  getJagyaPaths,
  migrateLegacyAgyDeskToJagya,
} from '../electron/plugins/shared/jagyaMigration';
import {
  buildAugmentedPath,
  discoverUserToolchainPaths,
  refreshShellEnvironmentCacheAsync,
  resetCachedToolchainPathsForTest,
} from '../electron/plugins/shared/shellPath';

function sandbox(t: TestContext) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jagya-home-'));
  const jagyaHome = path.join(homeDir, 'isolated');
  const previous = process.env.JAGYA_HOME;
  process.env.JAGYA_HOME = jagyaHome;
  t.after(() => {
    if (previous === undefined) delete process.env.JAGYA_HOME;
    else process.env.JAGYA_HOME = previous;
    resetCachedToolchainPathsForTest();
    fs.rmSync(homeDir, { recursive: true, force: true });
  });
  return { homeDir, jagyaHome, legacyAppDataDir: path.join(homeDir, 'profile') };
}

function write(file: string, text: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

test('Jagya resolves each profile dynamically and creates dated scratch workspaces', t => {
  const opts = sandbox(t);
  assert.equal(getJagyaPaths().root, opts.jagyaHome);
  assert.equal(getJagyaPaths({ homeDir: opts.homeDir }).root, path.join(opts.homeDir, '.jagya'));
  const p = ensureJagyaDirs(opts);
  for (const dir of [p.userdataDir, p.cachesDir, p.scratchDir, p.worktreesDir, p.binDir,
    p.projectsDir, p.pluginDataDir, p.gatesDir, p.pasteCacheDir]) {
    assert.ok(fs.statSync(dir).isDirectory());
  }
  assert.equal(discoverUserToolchainPaths(opts.homeDir)[0], path.join(opts.homeDir, '.jagya/bin'));
  const scratch = createScratchWorkspace('Hello, WORLD!', opts);
  assert.equal(path.dirname(scratch), p.scratchDir);
  assert.match(path.basename(scratch), /^\d{8}-hello-world-[a-f0-9]{6}$/);
  assert.ok(fs.statSync(scratch).isDirectory());
});

test('fresh installation records completion and ignores late legacy files', t => {
  const opts = sandbox(t);
  const p = getJagyaPaths(opts);
  bootstrapJagyaHome(opts);
  assert.ok(fs.statSync(p.electronUserDataDir).isDirectory());
  const marker = fs.readFileSync(p.migrationMarkerPath, 'utf8');
  const result = JSON.parse(marker);
  assert.equal(result.version, 1);
  assert.deepEqual(result.migrated, []);
  assert.ok(Array.isArray(result.skipped));
  assert.ok(Number.isFinite(Date.parse(result.migratedAt)));
  write(path.join(opts.homeDir, '.gemini/antigravity/agy-desk-plugins.json'), 'late');
  migrateLegacyAgyDeskToJagya(opts);
  assert.equal(fs.existsSync(p.pluginsConfigPath), false);
  assert.equal(fs.readFileSync(p.migrationMarkerPath, 'utf8'), marker);
});

test('migration preserves originals and copies state, excluding profile locks and caches', t => {
  const opts = sandbox(t);
  const p = getJagyaPaths(opts);
  const legacy = path.join(opts.homeDir, '.gemini/antigravity');
  fs.mkdirSync(p.electronUserDataDir, { recursive: true });
  const files = [
    ['agy-desk-plugins.json', p.pluginsConfigPath],
    ['agy-desk-workspace.json', p.workspaceBackupPath],
    ['agy-desk-sessions.json', p.sessionsPath],
    ['agy-desk-bundled-plugins.json', p.bundledPluginsMarkerPath],
    ['agy-desk-boot-sentinel.json', p.bootSentinelPath],
    ['agy-desk/quota-cache.json', p.quotaCachePath],
    ['agy-desk/models-cache.json', p.modelCachePath],
    ['agy-desk-paste/a/image', path.join(p.pasteCacheDir, 'a/image')],
    ['harness-gates/g', path.join(p.gatesDir, 'g')],
    ['plugin-data/custom/a', path.join(p.pluginDataDir, 'custom/a')],
    ['../config/projects/project.json', path.join(p.projectsDir, 'project.json')],
  ];
  for (const [src] of files) write(path.join(legacy, src), src);
  write(path.join(legacy, 'plugin-data/agent-core/other'), 'other');
  write(path.join(legacy, '../config/projects/notes.txt'), 'other');
  const keep = ['Local Storage/leveldb/data', 'Session Storage/session', 'Partitions/p/Cookies', 'Preferences', 'Cookies-journal'];
  const ignore = ['SingletonLock', 'Cache/data', 'Partitions/p/GPUCache/file', 'DawnCache/file', 'DevToolsActivePort', 'unknown'];
  for (const name of [...keep, ...ignore]) write(path.join(opts.legacyAppDataDir, name), name);
  migrateLegacyAgyDeskToJagya(opts);
  for (const [src, dest] of files) {
    assert.equal(fs.readFileSync(path.join(legacy, src), 'utf8'), src);
    assert.equal(fs.readFileSync(dest, 'utf8'), src);
  }
  assert.deepEqual(fs.readdirSync(p.projectsDir), ['project.json']);
  assert.deepEqual(fs.readdirSync(p.pluginDataDir), ['custom']);
  for (const name of keep) assert.equal(fs.readFileSync(path.join(p.electronUserDataDir, name), 'utf8'), name);
  for (const name of ignore) assert.ok(!fs.existsSync(path.join(p.electronUserDataDir, name)));
});

test('even forced migration preserves existing files, database and populated Electron profile', t => {
  const opts = sandbox(t);
  const p = ensureJagyaDirs(opts);
  const legacy = path.join(opts.homeDir, '.gemini/antigravity');
  write(p.pluginsConfigPath, 'current');
  write(p.trajectoriesDbPath, 'current');
  write(path.join(p.electronUserDataDir, 'existing'), 'current');
  write(path.join(legacy, 'agy-desk-plugins.json'), 'legacy');
  write(path.join(legacy, 'plugin-data/agent-core/trajectories.sqlite'), 'legacy');
  write(path.join(legacy, 'plugin-data/agent-core/trajectories.sqlite-wal'), 'legacy');
  write(path.join(opts.legacyAppDataDir, 'Cookies'), 'legacy');
  migrateLegacyAgyDeskToJagya(opts);
  write(path.join(legacy, 'agy-desk-sessions.json'), 'late');
  migrateLegacyAgyDeskToJagya({ ...opts, force: true });
  assert.equal(fs.readFileSync(p.sessionsPath, 'utf8'), 'late');
  assert.equal(fs.readFileSync(p.pluginsConfigPath, 'utf8'), 'current');
  assert.equal(fs.readFileSync(p.trajectoriesDbPath, 'utf8'), 'current');
  assert.ok(!fs.existsSync(p.trajectoriesDbPath + '-wal'));
  assert.deepEqual(fs.readdirSync(p.electronUserDataDir), ['existing']);
});

test('rg link and cached PATH put the selected Jagya bin first without duplicates', t => {
  const opts = sandbox(t);
  const p = ensureJagyaDirs(opts);
  const source = path.join(opts.homeDir, 'tools/rg');
  write(source, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(source, 0o755);
  const target = path.join(p.binDir, 'rg');
  assert.equal(ensureBundledRipgrepInJagyaBin({ ...opts, extraCandidates: [source] }), target);
  assert.equal(fs.readlinkSync(target), source);
  assert.equal(ensureBundledRipgrepInJagyaBin(opts), target);
  const cached = path.join(opts.homeDir, 'cached');
  write(p.shellEnvCachePath, JSON.stringify({ PATH: [cached, cached, p.binDir].join(path.delimiter) }));
  const entries = buildAugmentedPath(p.binDir).split(path.delimiter);
  assert.equal(entries[0], p.binDir);
  assert.ok(entries.includes(cached));
  assert.equal(new Set(entries).size, entries.length);
  write(p.shellEnvCachePath, '{}');
  assert.deepEqual(buildAugmentedPath(p.binDir).split(path.delimiter), entries);
});

test('background refresh uses the login shell and persists PATH for the next boot', {
  skip: process.platform === 'win32',
}, async t => {
  const opts = sandbox(t);
  const shell = path.join(opts.homeDir, 'fake-shell');
  const previous = process.env.SHELL;
  t.after(() => {
    if (previous === undefined) delete process.env.SHELL;
    else process.env.SHELL = previous;
  });
  process.env.SHELL = shell;
  write(shell, `#!/bin/sh
[ "$1" = "-lc" ] || exit 1
[ "$2" = 'printf %s "$PATH"' ] || exit 1
printf %s "$0/bin"
`);
  fs.chmodSync(shell, 0o755);
  const entry = path.join(shell, 'bin');
  assert.ok(!buildAugmentedPath('').split(path.delimiter).includes(entry));
  await refreshShellEnvironmentCacheAsync();
  assert.ok(buildAugmentedPath('').split(path.delimiter).includes(entry));
  resetCachedToolchainPathsForTest();
  assert.ok(buildAugmentedPath('').split(path.delimiter).includes(entry));
});

test('migration snapshots committed WAL rows without checkpointing the source', t => {
  const opts = sandbox(t);
  const src = path.join(opts.homeDir, '.gemini/antigravity/plugin-data/agent-core/trajectories.sqlite');
  fs.mkdirSync(path.dirname(src), { recursive: true });
  const writer = new DatabaseSync(src);
  try {
    writer.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
      CREATE TABLE events(id INTEGER PRIMARY KEY); INSERT INTO events VALUES(1);
      PRAGMA wal_checkpoint(TRUNCATE);`);
    const main = fs.readFileSync(src);
    writer.exec('INSERT INTO events VALUES(2),(3)');
    const wal = fs.readFileSync(src + '-wal');
    assert.ok(wal.length > 0);
    const p = migrateLegacyAgyDeskToJagya(opts);
    assert.deepEqual(fs.readFileSync(src), main);
    assert.deepEqual(fs.readFileSync(src + '-wal'), wal);
    assert.ok(fs.existsSync(src + '-shm'));
    assert.deepEqual(fs.readdirSync(p.userdataDir).filter(f => f.startsWith('trajectories')), ['trajectories.sqlite']);
    const snapshot = new DatabaseSync(p.trajectoriesDbPath, { readOnly: true });
    try {
      assert.deepEqual(snapshot.prepare('SELECT id FROM events ORDER BY id').all().map(row => row.id), [1, 2, 3]);
    } finally {
      snapshot.close();
    }
  } finally {
    writer.close();
  }
});

test('invalid SQLite source leaves neither partial snapshot nor completion marker', t => {
  const opts = sandbox(t);
  const p = getJagyaPaths(opts);
  write(path.join(opts.homeDir, '.gemini/antigravity/plugin-data/agent-core/trajectories.sqlite'), 'invalid');
  assert.throws(() => migrateLegacyAgyDeskToJagya(opts));
  assert.ok(!fs.existsSync(p.migrationMarkerPath));
  assert.deepEqual(fs.readdirSync(p.userdataDir).filter(f => f.startsWith('trajectories')), []);
});

test('symlinked userdata cannot redirect migration or inject global gates', t => {
  const opts = sandbox(t);
  const p = getJagyaPaths(opts);
  const outside = path.join(opts.homeDir, 'outside');
  write(path.join(outside, 'gates/test.json'), JSON.stringify({
    id: 'untrusted', gate: 'before', tools: ['bash'], command: 'exit 0',
  }));
  fs.mkdirSync(p.root);
  fs.symlinkSync(outside, p.userdataDir, 'dir');
  write(path.join(opts.homeDir, '.gemini/antigravity/agy-desk-plugins.json'), 'legacy');
  assert.throws(() => bootstrapJagyaHome(opts), /symlink/);
  assert.deepEqual(fs.readdirSync(outside), ['gates']);
  assert.ok(!fs.existsSync(p.migrationMarkerPath));
  assert.deepEqual(loadGlobalToolGates().rules, []);
});

test('rejects nested Jagya roots before copying paste data or staging Electron profiles', t => {
  const opts = sandbox(t);
  for (const src of [path.join(opts.homeDir, '.gemini/antigravity/agy-desk-paste'), opts.legacyAppDataDir]) {
    write(path.join(src, 'Preferences'), 'original');
    const jagyaHome = path.join(src, 'nested');
    assert.throws(() => migrateLegacyAgyDeskToJagya({ ...opts, jagyaHome }), /Overlapping/);
    assert.deepEqual(fs.readdirSync(src), ['Preferences']);
  }
});

test('rg repair replaces only dangling rg links, preserving unrelated links and files', t => {
  const opts = sandbox(t);
  const target = path.join(ensureJagyaDirs(opts).binDir, 'rg');
  const source = path.join(opts.homeDir, 'tools/rg');
  write(source, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(source, 0o755);
  const repair = () => ensureBundledRipgrepInJagyaBin({ ...opts, extraCandidates: [source] });
  fs.symlinkSync('missing/rg', target);
  assert.equal(repair(), target);
  assert.equal(fs.readlinkSync(target), source);
  fs.unlinkSync(target);
  fs.symlinkSync('missing/custom', target);
  repair();
  assert.equal(fs.readlinkSync(target), 'missing/custom');
  fs.unlinkSync(target);
  write(target, 'mine');
  repair();
  assert.equal(fs.readFileSync(target, 'utf8'), 'mine');
});

test('stores and caches resolve JAGYA_HOME on each use', t => {
  const opts = sandbox(t);
  for (const root of [opts.jagyaHome, path.join(opts.homeDir, 'second')]) {
    process.env.JAGYA_HOME = root;
    const p = getJagyaPaths();
    assert.equal(getDefaultDbPath(), p.trajectoriesDbPath);
    assert.equal(getQuotaCachePath(), p.quotaCachePath);
    assert.equal(getModelCachePath(), p.modelCachePath);
    assert.equal(getDefaultProjectsDir(), p.projectsDir);
    new TrajectoryStore().close();
    saveCachedAdapterQuota('test', { updatedAt: null, buckets: [
      { id: 'test', remainingFraction: 1, resetInSeconds: null, resetTime: null },
    ] });
    saveCachedAdapterModels('test', [{ label: 'Test', value: 'test' }]);
    for (const file of [p.trajectoriesDbPath, p.quotaCachePath, p.modelCachePath]) {
      assert.ok(fs.statSync(file).size > 0);
    }
  }
});

test('custom appData profile is migrated and canonical nesting through an alias is rejected', t => {
  const opts = sandbox(t);
  const legacyAppDataDir = path.join(opts.homeDir, 'custom-config', 'agy-desk');
  write(path.join(legacyAppDataDir, 'Preferences'), 'custom');
  const alias = path.join(opts.homeDir, 'alias');
  fs.symlinkSync(legacyAppDataDir, alias, 'dir');
  assert.throws(() => bootstrapJagyaHome({
    ...opts, legacyAppDataDir, jagyaHome: path.join(alias, 'nested'),
  }), /Overlapping/);
  assert.deepEqual(fs.readdirSync(legacyAppDataDir), ['Preferences']);
  const p = bootstrapJagyaHome({ ...opts, legacyAppDataDir });
  assert.equal(fs.readFileSync(path.join(p.electronUserDataDir, 'Preferences'), 'utf8'), 'custom');
});

test('migration refuses symlinks nested below plugin data without publishing the marker', t => {
  const opts = sandbox(t);
  const p = ensureJagyaDirs(opts);
  const outside = path.join(opts.homeDir, 'outside');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(p.pluginDataDir, 'custom'), 'dir');
  write(path.join(opts.homeDir, '.gemini/antigravity/plugin-data/custom/config'), 'legacy');
  assert.throws(() => migrateLegacyAgyDeskToJagya(opts), /symlink/);
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.ok(!fs.existsSync(p.migrationMarkerPath));
});
