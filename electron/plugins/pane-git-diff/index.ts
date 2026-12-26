import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ensureJagyaDirs } from '../shared/jagyaPaths.mjs';
import { BrowserWindow, dialog } from 'electron';
import {
  captureCheckpoint, deleteScopeCheckpoints, diffCheckpoints, inspectUntrackedBudget,
  listAuthoredPaths, listScopeCheckpoints,
} from './checkpoints';
import {
  assertCheckoutIdle, createWorktree, listDetailedWorktrees, listWorktrees,
  removeWorktree, removeWorktreeAsync, worktreePath,
} from './worktrees';
import {
  BUILTIN_PLUGIN_IDS,
  type BuiltinPluginPackage,
  type ConfigFieldSchema,
  type HostPluginModule,
  type PluginManifest,
} from '../../../src/kernel/shared/types';

export interface GitDiffFile {
  status: string;
  path: string;
}

export interface GitDiffSnapshot {
  ok: boolean;
  cwd: string;
  branch: string;
  files: GitDiffFile[];
  diffText: string;
  error?: string;
}

export const paneGitDiffConfigSchema: readonly ConfigFieldSchema[] = [
  {
    key: 'gitDiffBase',
    label: 'Git Diff 비교 기준',
    description: '워킹 트리 변경분만 볼지 HEAD 대비 전체 변경을 볼지 선택합니다.',
    group: 'Git Diff',
    type: 'segmented',
    defaultValue: 'working',
    options: [
      { value: 'working', label: '워킹 트리' },
      { value: 'head', label: 'HEAD 전체' },
    ],
    keywords: ['git', 'diff', 'head', '워킹 트리', '비교'],
  },
];

export const paneGitDiffManifest: PluginManifest = {
  id: BUILTIN_PLUGIN_IDS.PANE_GIT_DIFF,
  name: 'Git Diff 뷰어',
  version: '1.0.0',
  apiVersion: '^1.0.0',
  description: '로컬 Git 저장소의 변경 파일 목록과 Unified Diff를 표시하는 독립 패인',
  layer: 'app',
  category: 'pane',
  icon: 'GitCompareArrows',
  impactClass: 'instant',
  defaultEnabled: true,
  entry: {
    host: './electron/plugins/pane-git-diff/index.ts',
    client: './src/plugins/pane-git-diff/index.tsx',
  },
  capabilities: ['process:spawn', 'fs:read', 'fs:write'],
  configSchema: paneGitDiffConfigSchema,
  contributes: {
    slots: ['pane.type', 'settings.section'],
    paneTypes: [{ type: 'diff', label: 'Git Diff', icon: 'GitCompareArrows' }],
    commands: [{ id: 'pane-git-diff:new-tab', title: 'Git Diff 탭 열기', defaultShortcut: 'Mod+Shift+G' }],
  },
};

async function runGitDiffSnapshot(cwd: string, diffBase: 'working' | 'head', filePath?: string): Promise<GitDiffSnapshot> {
  const dir = cwd && fs.existsSync(cwd) ? cwd : ensureJagyaDirs().scratchDir;
  const skipUntracked = await inspectUntrackedBudget(dir, { stopOnExceeded: true })
    .then(result => result.exceeded, () => true);
  return new Promise((resolve) => {
    execFile('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir }, (branchErr, branchOut) => {
      if (branchErr) {
        resolve({
          ok: false,
          cwd: dir,
          branch: '',
          files: [],
          diffText: '',
          error: 'Git 저장소가 아닌 폴더입니다.',
        });
        return;
      }
      const branch = branchOut.trim();
      execFile('git', ['--no-optional-locks', '-c', 'core.quotePath=false', 'status', '--short', '--no-renames', ...(skipUntracked ? ['-uno'] : [])], { cwd: dir }, (_stErr, statusOut) => {
        const files: GitDiffFile[] = (statusOut || '')
          .split('\n')
          .map((l) => l.trimEnd())
          .filter(Boolean)
          .map((line) => ({
            status: line.slice(0, 2).trim() || 'M',
            path: line.slice(3),
          }));

        const diffArgs = ['-c', 'core.quotePath=false', '--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/'];
        if (diffBase === 'head') diffArgs.push('HEAD');
        if (filePath) diffArgs.push('--', filePath);
        execFile('git', diffArgs, { cwd: dir, maxBuffer: 2 * 1024 * 1024 }, (_dErr, diffOut) => {
          resolve({
            ok: true,
            cwd: dir,
            branch,
            files,
            diffText: diffOut || '',
          });
        });
      });
    });
  });
}

type TreeRequest = { cwd: string; slug: string };

function requester(id: number) {
  const win = BrowserWindow.getAllWindows().find(w => !w.isDestroyed() && w.webContents.id === id);
  if (!win) throw new Error('앱 창에서만 요청할 수 있습니다.');
  return win;
}

async function changeTree({ cwd, slug }: TreeRequest, callerId: number, remove: boolean, targetPath?: string) {
  const win = requester(callerId);
  worktreePath(cwd, slug);
  if (!(await fs.promises.lstat(cwd)).isDirectory()) throw new Error('실제 저장소 폴더를 선택해 주세요.');
  const root = await fs.promises.realpath(cwd);
  const target = worktreePath(root, slug);
  if (targetPath !== undefined && targetPath !== target) throw new Error('워크트리 경로가 일치하지 않습니다.');
  const { response } = await dialog.showMessageBox(win, {
    type: remove ? 'warning' : 'question',
    message: remove ? '격리 워크트리 폴더를 정리할까요?' : '현재 HEAD에서 새 워크트리를 만들까요?',
    detail: target + '\n' + (remove ? '브랜치는 보존됩니다. 미커밋 또는 미추적 파일이 있으면 중단합니다.' : '새 브랜치: agy/' + slug),
    buttons: ['취소', remove ? '폴더 삭제' : '생성'], defaultId: 0, cancelId: 0,
  });
  if (response !== 1 || win.isDestroyed() || await fs.promises.realpath(cwd) !== root) throw new Error('워크트리 변경을 취소했습니다.');
  if (targetPath) return removeWorktreeAsync(root, targetPath);
  return remove ? removeWorktree(root, slug) : createWorktree(root, slug);
}

export const paneGitDiffHost: HostPluginModule = {
  activate(ctx) {
    type ScopeRequest = { cwd: string; scopeId: string };
    function register<T, R>(channel: string, handler: (req: T) => Promise<R>) {
      ctx.rpc.handle<T, R>(channel, (req, caller) => {
        requester(caller.webContentsId);
        return handler(req);
      });
    }
    register('pane-git-diff:checkpoint:capture', captureCheckpoint);
    register('pane-git-diff:checkpoint:diff', diffCheckpoints);
    register('pane-git-diff:checkpoint:authored', listAuthoredPaths);
    register('pane-git-diff:checkpoint:list', ({ cwd, scopeId }: ScopeRequest) => listScopeCheckpoints(cwd, scopeId));
    register('pane-git-diff:checkpoint:delete', ({ cwd, scopeId }: ScopeRequest) => deleteScopeCheckpoints(cwd, scopeId));
    register('pane-git-diff:worktree:list-detailed', ({ cwd }: { cwd: string }) => listDetailedWorktrees(cwd));
    register('pane-git-diff:worktree:assert-idle', ({ cwd }: { cwd: string }) => assertCheckoutIdle(cwd));
    ctx.rpc.handle('pane-git-diff:worktree:remove-async', ({ cwd, targetPath }: { cwd: string; targetPath: string }, caller) =>
      changeTree({ cwd, slug: path.basename(targetPath) }, caller.webContentsId, true, targetPath));
    ctx.rpc.handle('pane-git-diff:worktree-list', ({ cwd }: { cwd: string }, caller) => {
      requester(caller.webContentsId);
      return listWorktrees(cwd);
    });
    ctx.rpc.handle('pane-git-diff:worktree-create', (req: TreeRequest, caller) => changeTree(req, caller.webContentsId, false));
    ctx.rpc.handle('pane-git-diff:worktree-remove', (req: TreeRequest, caller) => changeTree(req, caller.webContentsId, true));
    ctx.rpc.handle<{ cwd: string; filePath?: string }, GitDiffSnapshot>(
      'pane-git-diff:snapshot',
      async ({ cwd, filePath }) => {
        const diffBase = ctx.config.getKey('gitDiffBase') === 'head' ? 'head' : 'working';
        return runGitDiffSnapshot(cwd, diffBase, filePath);
      }
    );
  },
};

export const paneGitDiffHostPackage: BuiltinPluginPackage = {
  manifest: paneGitDiffManifest,
  host: paneGitDiffHost,
};
