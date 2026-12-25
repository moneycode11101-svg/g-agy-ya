import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, rm, unlink, utimes } from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

export const CHECKPOINT_REF_PREFIX = 'refs/agy/checkpoints';
export const SCRATCH_INDEX_DIR_NAME = 'agy-checkpoint-indexes';
export const MAX_UNTRACKED_FILES = 5_000;
export const MAX_UNTRACKED_BYTES = 256 * 1024 * 1024;
export const DEFAULT_MAX_DIFF_BYTES = 4 * 1024 * 1024;
export const MAX_SCRATCH_INDEXES = 32;
export const SCRATCH_INDEX_IDLE_MS = 14 * 24 * 60 * 60 * 1000;

function git(cwd: string, args: string[], index?: string, limit?: number, stdin?: Buffer) {
  if (!cwd || !path.isAbsolute(cwd)) throw new Error('Absolute repository path required');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  return new Promise<Buffer>((resolve, reject) => {
    const child = execFile('git', [
      '--literal-pathspecs', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
      '-c', 'submodule.recurse=false', '-c', 'core.splitIndex=false',
      '-c', 'user.name=agy', '-c', 'user.email=agy@localhost', ...args,
    ], {
      cwd, shell: false, timeout: 120_000, encoding: 'buffer',
      maxBuffer: limit === undefined ? 64 * 1024 * 1024 : limit + 1,
      env: {
        ...env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1',
        GIT_ALLOW_PROTOCOL: '', ...(index && { GIT_INDEX_FILE: index }),
      },
    }, (error, stdout) => {
      if (error && !(limit !== undefined && error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && stdout.length > limit)) {
        reject(error);
      } else resolve(stdout);
    });
    child.stdin?.on('error', reject);
    child.stdin?.end(stdin);
  });
}

async function line(cwd: string, args: string[], index?: string) {
  return (await git(cwd, args, index)).toString().replace(/\r?\n$/, '');
}

export async function resolveGitRepoInfo(cwd: string) {
  const topLevel = await line(cwd, ['rev-parse', '--show-toplevel']).catch(() => null);
  if (!topLevel) return null;
  const gitCommonDir = await line(topLevel, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const headCommit = await line(topLevel, ['rev-parse', '--verify', '--quiet', '--end-of-options', 'HEAD^{commit}'])
    .catch(error => { if (error.code === 1) return null; throw error; });
  return { topLevel, gitCommonDir, headCommit };
}

async function repo(cwd: string) {
  const info = await resolveGitRepoInfo(cwd);
  if (!info) throw new Error('Not a Git worktree');
  return info;
}

export async function resolveCleanHead(cwd: string) {
  const info = await resolveGitRepoInfo(cwd);
  return info && cleanHead(info);
}

async function cleanHead(info: { topLevel: string; headCommit: string | null }) {
  if (!info.headCommit) return null;
  const status = await git(info.topLevel, ['status', '--porcelain=v1', '-z', '--untracked-files=normal', '--ignore-submodules=none']);
  return status.length ? null : info.headCommit;
}

function budget(value: number | undefined, fallback: number) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('Invalid budget');
  return value;
}

type Budget = { maxFiles?: number; maxBytes?: number; stopOnExceeded?: boolean };

export async function inspectUntrackedBudget(cwd: string, opts: Budget = {}) {
  const root = await line(cwd, ['rev-parse', '--show-toplevel']);
  return inspect(root, opts);
}

async function inspect(root: string, opts: Budget, index?: string) {
  const maxFiles = budget(opts.maxFiles, MAX_UNTRACKED_FILES);
  const maxBytes = budget(opts.maxBytes, MAX_UNTRACKED_BYTES);
  const files = (await line(root, ['ls-files', '--others', '--exclude-standard', '-z'], index)).split('\0').filter(Boolean);
  let totalBytes = 0;
  // Bound outstanding filesystem requests; the public inspection reports exact totals.
  for (let i = 0; i < files.length; i += 32) {
    if (opts.stopOnExceeded && (files.length > maxFiles || totalBytes > maxBytes)) break;
    const stats = await Promise.all(files.slice(i, i + 32).map(file => lstat(path.join(root, file))));
    for (const stat of stats) totalBytes += stat.size;
  }
  return { exceeded: files.length > maxFiles || totalBytes > maxBytes, fileCount: files.length, totalBytes };
}

function scope(value: string) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{1,120}$/.test(value) ||
      value.startsWith('.') || value.endsWith('.') || value.includes('..') || value.endsWith('.lock')) {
    throw new Error('Invalid checkpoint scope');
  }
  return value;
}

function scratchName(id: string) {
  return createHash('sha256').update(id).digest('hex').slice(0, 16);
}

async function directory(dir: string, create: boolean) {
  if (create) await mkdir(dir, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
  const stat = await lstat(dir).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
  if (stat && !stat.isDirectory()) throw new Error('Invalid scratch directory');
  return stat;
}

async function pruneScratchIndexes(root: string, current: string) {
  const entries = [];
  for (const name of await readdir(root)) {
    if (!/^[a-f0-9]{16}$/.test(name) || name === current) continue;
    const dir = path.join(root, name);
    const stat = await directory(dir, false);
    if (stat) entries.push({ dir, time: stat.mtimeMs });
  }
  entries.sort((a, b) => b.time - a.time);
  for (const [i, entry] of entries.entries()) {
    if (i >= MAX_SCRATCH_INDEXES - 1 || Date.now() - entry.time > SCRATCH_INDEX_IDLE_MS) {
      await rm(entry.dir, { recursive: true, force: true });
    }
  }
}

// Linked worktrees share the index cache. Don't prune or delete an active capture.
const pending = new Map<string, Promise<void>>();
async function exclusive<T>(key: string, action: () => Promise<T>) {
  const task = (pending.get(key) ?? Promise.resolve()).then(action);
  const done = task.then(() => {}, () => {});
  pending.set(key, done);
  try { return await task; }
  finally { if (pending.get(key) === done) pending.delete(key); }
}

export async function captureCheckpoint(input: {
  cwd: string; scopeId: string; ordinal: number; excludePaths?: string[];
  maxUntrackedFiles?: number; maxUntrackedBytes?: number;
}) {
  const id = scope(input.scopeId);
  if (!Number.isSafeInteger(input.ordinal) || input.ordinal < 0) throw new Error('Invalid ordinal');
  if (input.excludePaths !== undefined && (!Array.isArray(input.excludePaths) ||
      input.excludePaths.some(p => typeof p !== 'string' || !p))) throw new Error('Invalid exclusions');
  const ref = `${CHECKPOINT_REF_PREFIX}/${id}/${input.ordinal}`;
  const gitCommonDir = await line(input.cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  return exclusive(gitCommonDir, async () => {
    const info = await repo(input.cwd);
    if (info.gitCommonDir !== gitCommonDir) throw new Error('Repository changed');
    const { topLevel: cwd, headCommit } = info;
    const clean = await cleanHead(info);
    const publish = async (commit: string, skippedUntracked: boolean) => {
      await git(cwd, ['update-ref', '--no-deref', ref, commit]);
      return { ok: true as const, ref, commit, cleanHeadFastPath: !!clean, skippedUntracked };
    };
    if (clean) return publish(clean, false);

    const root = path.join(gitCommonDir, SCRATCH_INDEX_DIR_NAME);
    const name = scratchName(id);
    const dir = path.join(root, name);
    const index = path.join(dir, 'index');
    await directory(root, true);
    await directory(dir, true);
    const existing = await lstat(index).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (existing && (existing.isSymbolicLink() || !existing.isFile() || existing.nlink > 1)) {
      await unlink(index);
    }
    // Seed from HEAD even on reuse; never let old untracked entries become tracked.
    await git(cwd, ['read-tree', headCommit ?? '--empty'], index);
    // Seed staged additions from the worktree before counting truly untracked files.
    // NUL-delimited stdin avoids pathspec expansion and command-line size limits.
    const added = await git(cwd, [...diffArgs, '--cached', '--no-renames', '--name-only', '--diff-filter=A', '-z']);
    if (added.length) {
      await git(cwd, ['update-index', '--add', '--remove', '-z', '--stdin'], index, undefined, added);
    }
    const { exceeded } = await inspect(cwd, {
      maxFiles: input.maxUntrackedFiles, maxBytes: input.maxUntrackedBytes, stopOnExceeded: true,
    }, index);
    await git(cwd, ['add', exceeded ? '-u' : '-A'], index);
    if (input.excludePaths?.length) {
      await git(cwd, ['reset', ...(headCommit ? [headCommit] : []), '--', ...input.excludePaths], index);
    }
    const tree = await line(cwd, ['write-tree'], index);
    const commit = await line(cwd, [
      'commit-tree', tree, ...(headCommit ? ['-p', headCommit] : []), '-m', `agy-checkpoint:${id}:${input.ordinal}`,
    ], index);
    const now = new Date();
    await utimes(dir, now, now);
    await pruneScratchIndexes(root, name);
    return publish(commit, exceeded);
  });
}

type Range = { cwd: string; fromRef: string; toRef: string };

function validateRef(ref: string) {
  if (typeof ref !== 'string') throw new Error('Invalid checkpoint ref');
  if (ref === 'HEAD' || /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(ref)) return;
  const parts = ref.split('/');
  if (parts.length !== 5 || parts.slice(0, 3).join('/') !== CHECKPOINT_REF_PREFIX || !/^\d+$/.test(parts[4])) {
    throw new Error('Invalid checkpoint ref');
  }
  scope(parts[3]);
}

const objectId = /^[0-9a-f]{40,64}$/;

async function verifiedCommit(cwd: string, ref: string) {
  validateRef(ref);
  const commit = await line(cwd, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'])
    .catch(cause => { throw new Error('Invalid checkpoint commit: ' + ref, { cause }); });
  if (!objectId.test(commit)) throw new Error('Invalid commit SHA');
  return commit;
}

const diffArgs = ['diff', '--no-ext-diff', '--no-textconv', '--no-color'];

export async function diffCheckpoints(input: Range & {
  format?: 'patch' | 'numstat'; filePaths?: string[]; ignoreWhitespace?: boolean; maxOutputBytes?: number;
}) {
  const { cwd, fromRef, toRef, filePaths } = input;
  const from = await verifiedCommit(cwd, fromRef);
  const to = await verifiedCommit(cwd, toRef);
  const limit = budget(input.maxOutputBytes, DEFAULT_MAX_DIFF_BYTES);
  if (filePaths?.length === 0) return { diff: '', truncated: false };
  const args = [...diffArgs];
  if (input.format === 'numstat') args.push('--numstat');
  if (input.ignoreWhitespace) args.push('-w');
  const bytes = await git(cwd, [...args, from, to, '--', ...(filePaths ?? [])], undefined, limit);
  return { diff: new StringDecoder('utf8').write(bytes.subarray(0, limit)), truncated: bytes.length > limit };
}

async function endpoint(cwd: string, ref: string) {
  const commit = await verifiedCommit(cwd, ref);
  // A fast-path ref points directly to HEAD, not to a synthetic child.
  const [parents, subject] = (await line(cwd, ['show', '--no-show-signature', '-s', '--format=%P%n%s', commit, '--'])).split('\n');
  let head = commit;
  if (/^agy-checkpoint:[A-Za-z0-9._-]+:\d+$/.test(subject)) {
    const parent = parents.split(' ')[0];
    if (parent && !objectId.test(parent)) throw new Error('Invalid checkpoint parent SHA');
    head = parent && await verifiedCommit(cwd, parent);
  }
  return { commit, head };
}

export async function listAuthoredPaths({ cwd, fromRef, toRef }: Range) {
  const from = await endpoint(cwd, fromRef);
  const to = await endpoint(cwd, toRef);
  const names = async (a: string, b: string) =>
    (await line(cwd, [...diffArgs, '--no-renames', '--name-only', '-z', a, b, '--'])).split('\0').filter(Boolean);
  const headChanged = from.head !== to.head;
  const all = await names(from.commit, to.commit);
  let externalPaths: string[] = [];
  if (headChanged) {
    // For the first commit after an unborn snapshot the old HEAD is an empty tree.
    externalPaths = from.head && to.head ? await names(from.head, to.head)
      : (await line(cwd, ['ls-tree', '-r', '--name-only', '-z', from.head || to.head])).split('\0').filter(Boolean);
  }
  const external = new Set(externalPaths);
  return { headChanged, paths: all.filter(p => !external.has(p)), externalPaths };
}

export async function listScopeCheckpoints(cwd: string, scopeId: string) {
  const prefix = `${CHECKPOINT_REF_PREFIX}/${scope(scopeId)}/`;
  const refs = await line(cwd, ['for-each-ref', '--format=%(refname)', prefix]);
  return refs.split('\n').filter(ref => ref.startsWith(prefix));
}

export async function deleteScopeCheckpoints(cwd: string, scopeId: string) {
  const id = scope(scopeId);
  const { gitCommonDir } = await repo(cwd);
  return exclusive(gitCommonDir, async () => {
    const refs = await listScopeCheckpoints(cwd, id);
    for (const ref of refs) await git(cwd, ['update-ref', '--no-deref', '-d', ref]);
    const root = path.join(gitCommonDir, SCRATCH_INDEX_DIR_NAME);
    if (await directory(root, false)) await rm(path.join(root, scratchName(id)), { recursive: true, force: true });
    return { deleted: refs.length };
  });
}
