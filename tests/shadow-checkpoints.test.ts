import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  captureCheckpoint, deleteScopeCheckpoints, diffCheckpoints, inspectUntrackedBudget,
  listAuthoredPaths, listScopeCheckpoints, resolveCleanHead, resolveGitRepoInfo, SCRATCH_INDEX_DIR_NAME,
} from '../electron/plugins/pane-git-diff/checkpoints';
import {
  assertCheckoutIdle, createWorktree, listDetailedWorktrees, removeWorktreeAsync,
} from '../electron/plugins/pane-git-diff/worktrees';

function fixture(t: TestContext, unborn = false) {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-shadow-')));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  const file = (...parts: string[]) => path.join(cwd, ...parts);
  const write = (name: string, content: string) => fs.writeFileSync(file(name), content);
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  if (!unborn) {
    write('tracked', 'original\n');
    write('remove', 'gone\n');
    write('run.sh', '#!/bin/sh\necho old\n');
    fs.chmodSync(file('run.sh'), 0o755);
    git('add', 'tracked', 'remove', 'run.sh');
    git('commit', '-qm', 'initial');
  }
  const capture = (ordinal: number, opts = {}) => captureCheckpoint({ cwd, scopeId: 'turn', ordinal, ...opts });
  return { cwd, git, file, write, capture };
}

test('clean HEAD is reused; staged bytes, HEAD and working files survive dirty capture', async t => {
  const { cwd, git, file, write, capture } = fixture(t);
  const head = git('rev-parse', 'HEAD').trim();
  assert.equal(await resolveCleanHead(cwd), head);
  const first = await capture(0);
  assert.deepEqual(first, { ok: true, ref: 'refs/agy/checkpoints/turn/0', commit: head, cleanHeadFastPath: true, skippedUntracked: false });
  write('tracked', 'staged\n');
  git('add', 'tracked');
  write('tracked', 'working\n');
  write('new file', '한글\n');
  write('run.sh', '#!/bin/sh\necho new\n');
  fs.unlinkSync(file('remove'));
  const index = fs.readFileSync(file('.git', 'index'));
  const second = await capture(1);
  assert.equal(second.cleanHeadFastPath, false);
  assert.deepEqual(fs.readFileSync(file('.git', 'index')), index);
  assert.equal(git('rev-parse', 'HEAD').trim(), head);
  assert.equal(git('show', ':tracked'), 'staged\n');
  assert.equal(fs.readFileSync(file('tracked'), 'utf8'), 'working\n');
  assert.equal(fs.existsSync(file('remove')), false);
  assert.equal(fs.readFileSync(file('new file'), 'utf8'), '한글\n');
  const range = { cwd, fromRef: first.ref, toRef: second.ref };
  const patch = await diffCheckpoints(range);
  assert.equal(patch.truncated, false);
  assert.equal(patch.diff, git('diff', head, second.commit));
  assert.match(patch.diff, /\+working/);
  assert.match(patch.diff, /\+echo new/);
  assert.match(patch.diff, /\+한글/);
  assert.equal((await diffCheckpoints({ ...range, format: 'numstat' })).diff,
    '1\t0\tnew file\n0\t1\tremove\n1\t1\trun.sh\n1\t1\ttracked\n');
  const start = patch.diff.indexOf('한글');
  const cut = await diffCheckpoints({ ...range, maxOutputBytes: Buffer.byteLength(patch.diff.slice(0, start)) + 1 });
  assert.deepEqual(cut, { diff: patch.diff.slice(0, start), truncated: true });
  assert.deepEqual(await listAuthoredPaths(range), {
    headChanged: false, paths: ['new file', 'remove', 'run.sh', 'tracked'], externalPaths: [],
  });
});

test('both untracked limits skip new files but preserve tracked edits on reused index', async t => {
  const { cwd, git, write, capture } = fixture(t);
  write('extra', '12345');
  write('tracked', 'changed');
  assert.deepEqual(await inspectUntrackedBudget(cwd), { fileCount: 1, totalBytes: 5, exceeded: false });
  await capture(0);
  for (const opts of [{ maxUntrackedFiles: 0 }, { maxUntrackedBytes: 4 }]) {
    const result = await capture(1, opts);
    assert.equal(result.skippedUntracked, true);
    assert.equal(git('diff', '--name-only', 'HEAD', result.commit), 'tracked\n');
  }
});

test('intervening commit is external; exclusions are restored only in scratch index', async t => {
  const { cwd, git, write, capture } = fixture(t);
  write('tracked', 'first');
  const first = await capture(0);
  write('outside', 'external');
  git('add', 'outside');
  git('commit', '-qm', 'external');
  write('tracked', 'second');
  write('exclude', 'private');
  const second = await capture(1, { excludePaths: ['exclude'] });
  assert.deepEqual(await listAuthoredPaths({ cwd, fromRef: first.ref, toRef: second.ref }), {
    headChanged: true, paths: ['tracked'], externalPaths: ['outside'],
  });
});

test('unborn repository, isolated scopes, deletion and input guards', async t => {
  const { cwd, file, write, capture } = fixture(t, true);
  assert.equal((await resolveGitRepoInfo(cwd))?.headCommit, null);
  write('new', 'first');
  const a = await capture(0);
  const b = await capture(1);
  const other = await capture(1, { scopeId: 'turn2' });
  assert.equal(fs.existsSync(file('.git', 'index')), false);
  assert.deepEqual(await listScopeCheckpoints(cwd, 'turn'), [a.ref, b.ref]);
  const root = file('.git', SCRATCH_INDEX_DIR_NAME);
  assert.equal(fs.readdirSync(root).length, 2);
  await deleteScopeCheckpoints(cwd, 'turn');
  assert.deepEqual(await listScopeCheckpoints(cwd, 'turn'), []);
  assert.deepEqual(await listScopeCheckpoints(cwd, 'turn2'), [other.ref]);
  assert.equal(fs.readdirSync(root).length, 1);
  await deleteScopeCheckpoints(cwd, 'turn2');
  assert.deepEqual(fs.readdirSync(root), []);
  await assert.rejects(capture(1, { scopeId: '../bad' }), /Invalid checkpoint scope/);
  for (const fromRef of ['--output=bad', a.ref + '^1', 'refs/heads/main']) {
    await assert.rejects(diffCheckpoints({ cwd, fromRef, toRef: 'HEAD' }), /Invalid checkpoint ref/);
  }
});

test('linked checkout details, per-worktree idle state and guarded asynchronous removal', async t => {
  const { cwd, git, file } = fixture(t);
  const target = await createWorktree(cwd, 'one');
  const head = git('rev-parse', 'HEAD').trim();
  const common = { head, isDetached: false, isBare: false };
  assert.deepEqual(await listDetailedWorktrees(target), [
    { ...common, path: cwd, branch: 'main', isMain: true },
    { ...common, path: target, branch: 'agy/one', isMain: false },
  ]);
  const dir = git('-C', target, 'rev-parse', '--absolute-git-dir').trim();
  for (const marker of ['MERGE_HEAD', 'REBASE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'index.lock']) {
    const entry = path.join(dir, marker);
    fs.writeFileSync(entry, '');
    assert.deepEqual(await assertCheckoutIdle(target), { idle: false, busyReason: marker });
    fs.unlinkSync(entry);
  }
  assert.deepEqual(await assertCheckoutIdle(target), { idle: true });
  await assert.rejects(removeWorktreeAsync(cwd, file('tracked')));
  await removeWorktreeAsync(cwd, target);
  assert.equal(fs.existsSync(target), false);
  assert.equal((await listDetailedWorktrees(cwd)).length, 1);
});

test('pruning respects age and count while concurrent captures share one scope index', async t => {
  const { file, write, capture, git } = fixture(t);
  const root = file('.git', SCRATCH_INDEX_DIR_NAME);
  const dirs = Array.from({ length: 34 }, (_, i) => path.join(root, i.toString(16).padStart(16, '0')));
  for (const dir of dirs) fs.mkdirSync(dir, { recursive: true });
  fs.utimesSync(dirs[33], new Date(0), new Date(0));
  write('tracked', 'a b\n');
  const [a, b] = await Promise.all([capture(0), capture(1, { excludePaths: ['tracked'] })]);
  assert.equal(git('show', a.ref + ':tracked'), 'a b\n');
  assert.equal(git('show', b.ref + ':tracked'), 'original\n');
  assert.equal(fs.existsSync(dirs[33]), false);
  assert.equal(fs.readdirSync(root).length, 32);
  assert.equal(fs.readdirSync(root).filter(dir => fs.existsSync(path.join(root, dir, 'index'))).length, 1);
});

test('clean status cannot refresh the real index; diff paths are literal and whitespace is optional', async t => {
  const { cwd, file, write, capture } = fixture(t);
  const index = fs.readFileSync(file('.git', 'index'));
  fs.utimesSync(file('tracked'), new Date(0), new Date(0));
  const before = await capture(0);
  assert.equal(before.cleanHeadFastPath, true);
  assert.deepEqual(fs.readFileSync(file('.git', 'index')), index);
  write('tracked', '  original\n');
  write('new', 'new\n');
  const after = await capture(1);
  const range = { cwd, fromRef: before.commit, toRef: after.ref, filePaths: ['tracked'] };
  assert.equal((await diffCheckpoints({ ...range, format: 'numstat' })).diff, '1\t1\ttracked\n');
  assert.equal((await diffCheckpoints({ ...range, ignoreWhitespace: true })).diff, '');
  assert.equal((await diffCheckpoints({ ...range, filePaths: ['*'] })).diff, '');
});

test('checkpoint ranges reject blobs and trees even through checkpoint refs', async t => {
  const { cwd, git } = fixture(t);
  for (const spec of ['HEAD:tracked', 'HEAD^{tree}']) {
    const sha = git('rev-parse', spec).trim();
    const ref = 'refs/agy/checkpoints/turn/1';
    git('update-ref', ref, sha);
    await assert.rejects(diffCheckpoints({ cwd, fromRef: sha, toRef: 'HEAD' }), /commit/);
    await assert.rejects(listAuthoredPaths({ cwd, fromRef: 'HEAD', toRef: sha }), /commit/);
    await assert.rejects(diffCheckpoints({ cwd, fromRef: 'HEAD', toRef: ref, filePaths: [] }), /commit/);
  }
});

test('scratch index links are replaced without changing the real index', async t => {
  const { file, git, write, capture } = fixture(t);
  write('tracked', 'staged');
  git('add', 'tracked');
  write('tracked', 'working');
  await capture(0);
  const root = file('.git', SCRATCH_INDEX_DIR_NAME);
  const scratch = path.join(root, fs.readdirSync(root)[0], 'index');
  const real = file('.git', 'index');
  const bytes = fs.readFileSync(real);
  for (const link of [fs.symlinkSync, fs.linkSync]) {
    fs.unlinkSync(scratch);
    link(real, scratch);
    const snapshot = await capture(1);
    assert.equal(git('show', snapshot.ref + ':tracked'), 'working');
    assert.deepEqual(fs.readFileSync(real), bytes);
    assert.ok(fs.lstatSync(scratch).isFile());
    assert.notEqual(fs.statSync(scratch).ino, fs.statSync(real).ino);
  }
});

test('staged additions remain tracked when untracked budget is exhausted', async t => {
  const { git, write, capture } = fixture(t);
  write('new file', 'staged');
  git('add', 'new file');
  write('new file', 'working');
  write('extra', 'skip');
  const result = await capture(0, { maxUntrackedFiles: 0 });
  assert.equal(result.skippedUntracked, true);
  assert.equal(git('diff', '--name-only', 'HEAD', result.commit), 'new file\n');
  assert.equal(git('show', result.commit + ':new file'), 'working');
  assert.equal(git('show', ':new file'), 'staged');
});
