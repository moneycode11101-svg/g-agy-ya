import { execFile } from 'node:child_process';
import { lstat, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const runFile = promisify(execFile);
const scope = '.agy-worktrees';
const validSlug = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function worktreePath(root: string, slug: string): string {
  if (typeof root !== 'string' || !path.isAbsolute(root) || path.resolve(root) !== root || root === path.parse(root).root || /[\0\r\n]/.test(root) ||
      typeof slug !== 'string' || !validSlug.test(slug)) {
    throw new Error('작업 폴더 이름은 영문 또는 숫자로 시작하는 영문·숫자·_·- 1~64자여야 합니다.');
  }
  return path.join(root, scope, slug);
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  const running = runFile('git', [
    '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'submodule.recurse=false',
    ...args,
  ], {
    cwd, shell: false, encoding: 'utf8', env: {
      ...env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1',
      GIT_ALLOW_PROTOCOL: '', GIT_LFS_SKIP_SMUDGE: '1',
    },
    maxBuffer: 4 * 1024 * 1024, timeout: 120000,
  });
  running.child.stdin?.end();
  return (await running).stdout;
}

async function repository(cwd: string) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || cwd.includes('\0')) throw new Error('저장소 경로가 필요합니다.');
  if (!(await lstat(cwd)).isDirectory()) throw new Error('심볼릭 링크가 아닌 폴더를 선택해 주세요.');
  const requested = await realpath(cwd);
  const root = (await git(requested, 'rev-parse', '--show-toplevel')).replace(/\r?\n$/, '');
  if (root !== requested) throw new Error('저장소 최상위 폴더를 직접 선택해 주세요.');
  if (!path.isAbsolute(root) || await realpath(root) !== root) throw new Error('저장소 경로를 확인할 수 없습니다.');
  return root;
}

async function statOrMissing(file: string) {
  return lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
}

async function requireDirectory(dir: string, optional = false) {
  const entry = await statOrMissing(dir);
  if (optional && !entry) return;
  if (!entry?.isDirectory() || await realpath(dir) !== dir) throw new Error('실제 저장소 내부 폴더만 허용합니다.');
}

async function requirePrimary(root: string) {
  const meta = path.join(root, '.git');
  await requireDirectory(meta);
  const dirs = (await git(root, 'rev-parse', '--path-format=absolute', '--git-dir', '--git-common-dir')).split('\n');
  if (dirs[0] !== meta || dirs[1] !== meta) throw new Error('기본 저장소에서만 워크트리를 변경할 수 있습니다.');
  for (const dir of ['worktrees', 'refs', 'refs/heads', 'refs/heads/agy', 'logs', 'logs/refs', 'logs/refs/heads', 'logs/refs/heads/agy']) {
    await requireDirectory(path.join(meta, dir), true);
  }
  await requireDirectory(path.join(root, scope), true);
}

async function worktreeFields(root: string) {
  const data = await git(root, 'worktree', 'list', '--porcelain', '-z');
  return data.split('\0\0').filter(Boolean).map(block => block.split('\0'));
}

export async function listDetailedWorktrees(cwd: string) {
  return (await worktreeFields(cwd)).map((fields, i) => ({
    path: fields[0].slice('worktree '.length),
    head: fields.find(f => f.startsWith('HEAD '))?.slice(5) ?? '',
    branch: fields.find(f => f.startsWith('branch '))?.slice(7).replace(/^refs\/heads\//, '') ?? '',
    isMain: i === 0,
    isDetached: fields.includes('detached'),
    isBare: fields.includes('bare'),
  }));
}

export async function assertCheckoutIdle(cwd: string): Promise<{ idle: boolean; busyReason?: string }> {
  const dir = (await git(cwd, 'rev-parse', '--absolute-git-dir')).replace(/\r?\n$/, '');
  for (const marker of ['MERGE_HEAD', 'REBASE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'index.lock']) {
    if (await statOrMissing(path.join(dir, marker))) return { idle: false, busyReason: marker };
  }
  return { idle: true };
}

async function entries(root: string) {
  return (await worktreeFields(root)).map(fields => {
    const file = fields[0].slice('worktree '.length);
    const branch = fields.find((f) => f.startsWith('branch refs/heads/'))?.slice('branch refs/heads/'.length) || '';
    const name = path.basename(file);
    const slug = validSlug.test(name) && file === worktreePath(root, name) && branch === 'agy/' + name ? name : null;
    const locked = fields.some((f) => /^(locked|prunable)( |$)/.test(f));
    return { path: file, branch, locked, slug };
  });
}

async function readLinkFile(file: string): Promise<string> {
  const entry = await lstat(file);
  if (!entry.isFile() || entry.nlink !== 1 || entry.size > 8192) throw new Error('워크트리 기록 오류');
  return (await readFile(file, 'utf8')).replace(/\r?\n$/, '');
}

// A matching slug and branch alone do NOT prove ownership. Pin both directories and
// the forward/back pointers. Keep the marker in Git's local worktree metadata, not HEAD.
async function ownership(root: string, target: string) {
  await requireDirectory(target);
  const pointer = path.join(target, '.git');
  const contents = await readLinkFile(pointer);
  const meta = contents.startsWith('gitdir: ') ? contents.slice(8) : '';
  if (path.resolve(meta) !== meta || path.dirname(meta) !== path.join(root, '.git', 'worktrees')) {
    throw new Error('워크트리 메타데이터가 이 프로젝트 안에 없습니다.');
  }
  await requireDirectory(meta);
  if (await readLinkFile(path.join(meta, 'gitdir')) !== pointer ||
      path.resolve(meta, await readLinkFile(path.join(meta, 'commondir'))) !== path.join(root, '.git')) {
    throw new Error('워크트리 연결 정보가 일치하지 않습니다.');
  }
  const dir = await lstat(target);
  const gitdir = await lstat(meta);
  const stamp = JSON.stringify([target, dir.dev, dir.ino, meta, gitdir.dev, gitdir.ino]);
  return { file: path.join(meta, 'agy-desk-owner-v1'), stamp };
}

async function isOwned(root: string, target: string) {
  try {
    const { file, stamp } = await ownership(root, target);
    return await readLinkFile(file) === stamp;
  } catch {
    return false;
  }
}

export async function listWorktrees(cwd: string) {
  const root = await repository(cwd);
  const primary = await requirePrimary(root).then(() => true, () => false);
  const items = await entries(root);
  for (const item of items) {
    if (item.slug && (!primary || !(await isOwned(root, item.path)))) item.slug = null;
  }
  return { root, primary, items };
}

export async function createWorktree(cwd: string, slug: string): Promise<string> {
  const root = await repository(cwd);
  const target = worktreePath(root, slug);
  await requirePrimary(root);
  const parent = path.dirname(target);
  await mkdir(parent, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EEXIST') throw error;
  });
  await requireDirectory(parent);
  if (await statOrMissing(target)) throw new Error('이미 같은 이름의 작업 폴더가 있습니다.');
  await git(root, 'worktree', 'add', '-b', 'agy/' + slug, '--', target, 'HEAD');
  const { file, stamp } = await ownership(root, target);
  await writeFile(file, stamp, { flag: 'wx', mode: 0o600 });
  return target;
}

export async function removeWorktree(cwd: string, slug: string): Promise<void> {
  const root = await repository(cwd);
  const target = worktreePath(root, slug);
  await requirePrimary(root);
  await requireDirectory(target);
  const item = (await entries(root)).find((w) => w.path === target && w.slug === slug);
  if (!item || item.locked || !(await isOwned(root, target)) || await repository(target) !== target) {
    throw new Error('이 앱에서 만든 잠기지 않은 워크트리만 정리할 수 있습니다.');
  }
  // git status can omit local edits for assume-unchanged/skip-worktree files.
  const tracked = await git(target, 'ls-files', '-v', '-z');
  if (tracked.split('\0').some(entry => entry && !entry.startsWith('H '))) {
    throw new Error('변경 확인이 생략된 파일이 있어 정리할 수 없습니다.');
  }
  const dirty = await git(target, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored', '--ignore-submodules=none');
  if (dirty) throw new Error('미커밋 변경·미추적·무시된 파일이 있어 정리할 수 없습니다.');
  await requirePrimary(root);
  if (!(await isOwned(root, target))) throw new Error('워크트리 소유 정보가 변경되었습니다.');
  await git(root, 'worktree', 'remove', '--', target);
}

export async function removeWorktreeAsync(repoDir: string, targetPath: string, opts?: { force?: boolean }) {
  const root = await repository(repoDir);
  const slug = path.basename(targetPath);
  if (opts?.force || worktreePath(root, slug) !== targetPath) throw new Error('안전한 앱 워크트리 정리만 허용합니다.');
  const state = await assertCheckoutIdle(targetPath);
  if (!state.idle) throw new Error('워크트리 작업 중: ' + state.busyReason);
  await removeWorktree(root, slug);
}
