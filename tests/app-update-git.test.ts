import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { strict as assert } from 'node:assert';
import { test, type TestContext } from 'node:test';
import { applyPatch, planPatch, type Git } from '../electron/plugins/app-updater/gitPatch';
import { canPrepareAutomatically, manualUpdateReason } from '../src/plugins/app-updater/types';

function history(t: TestContext, file = 'README.md', local?: string) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'desk-patch-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const exec = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'] });
  const git: Git = async args => {
    try { return { ok: true, stdout: exec(...args) }; }
    catch { return { ok: false, stdout: '' }; }
  };
  exec('init', '-b', 'main');
  exec('config', 'user.name', 'Fixture');
  exec('config', 'user.email', 'test@example.invalid');
  const sha = () => exec('rev-parse', 'HEAD').trim();
  const commit = (name: string, message: string) => {
    writeFileSync(path.join(cwd, name), message);
    exec('add', '--', name);
    exec('commit', '-m', message);
    return sha();
  };
  commit('base', 'base');
  exec('switch', '-c', 'remote');
  const target = commit(file, 'patch');
  exec('remote', 'add', 'origin', 'https://github.com/example/test.git');
  exec('update-ref', 'refs/remotes/origin/main', target);
  exec('switch', 'main');
  exec('branch', '--set-upstream-to=origin/main');
  const base = local ? commit(local, 'local') : sha();
  const plan = () => planPatch(git, 'main', base, target, !!local, 'example/test');
  return { git, exec, base, target, plan, sha, cwd };
}

test('prepare a pinned fast-forward only on tracked, clean and consistent branches', async t => {
  const state = { mode: 'git', status: 'update-available', updateSource: 'remote', currentBranch: 'main',
    targetBranch: 'main', localOnlyCount: 0, dirtyWorkingTree: false } as const;
  assert.ok(canPrepareAutomatically(state, true));
  assert.equal(canPrepareAutomatically(state, false), false);
  assert.equal(canPrepareAutomatically({ ...state, dirtyWorkingTree: true }, true), false);
  assert.equal(canPrepareAutomatically({ ...state, localOnlyCount: 1, canMerge: true }, true), false);
  assert.match(manualUpdateReason({ ...state, currentBranch: 'feature' })!, /feature/);
  const repo = history(t);
  const patch = await repo.plan();
  assert.ok(patch.canAutoPrepare && patch.docsOnly);
  await applyPatch(repo.git, patch, false);
  assert.equal(repo.sha(), repo.target);
  assert.equal((await history(t, 'package.json').plan()).canAutoPrepare, false);
});

test('manual merge is opt-in and preserves both histories, collisions leave the index alone', async t => {
  const repo = history(t, 'README.md', 'local');
  const patch = await repo.plan();
  assert.ok(patch.merge && !patch.canAutoPrepare);
  await assert.rejects(applyPatch(repo.git, patch, false), /동의/);
  await applyPatch(repo.git, patch, true);
  assert.equal(repo.exec('log', '-1', '--format=%P').trim(), repo.base + ' ' + repo.target);
  const conflict = history(t, 'README.md', 'README.md');
  const preview = await conflict.plan();
  assert.match(preview.manualReason!, /충돌/);
  await assert.rejects(applyPatch(conflict.git, preview, true), /충돌/);
  assert.equal(conflict.sha(), conflict.base);
  assert.equal(conflict.exec('status', '--porcelain'), '');
});

test('abort on file or ref changes after check, mismatched origin cannot auto-prepare', async t => {
  const repo = history(t);
  const patch = await repo.plan();
  repo.exec('remote', 'set-url', 'origin', 'https://example.invalid/example/test.git');
  assert.equal((await repo.plan()).canAutoPrepare, false);
  repo.exec('update-ref', 'refs/remotes/origin/main', repo.base);
  await assert.rejects(applyPatch(repo.git, patch, false), /바뀌었습니다/);
  writeFileSync(path.join(repo.cwd, 'draft'), 'do not overwrite');
  await assert.rejects(applyPatch(repo.git, patch, false), /변경 사항/);
  assert.equal(repo.sha(), repo.base);
});
