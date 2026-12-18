export type UpdaterMode = 'git' | 'release';

export type UpdateSource = 'remote' | 'local-build' | 'local-commit' | null;

export type UpdaterStatus =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'update-available'
  | 'updating'
  | 'ready-to-restart'
  | 'error';

export type UpdateApplyStage = 'fetching' | 'pulling' | 'installing' | 'building' | 'restarting' | 'done';

export interface UpdateCommitItem {
  readonly sha: string;
  readonly message: string;
  readonly relativeTime: string;
}

export interface AppUpdaterStateSnapshot {
  readonly mode: UpdaterMode;
  readonly status: UpdaterStatus;
  readonly updateSource: UpdateSource;
  readonly updateKey: string | null;
  readonly currentVersion: string;
  readonly targetBranch?: string;
  readonly canMerge?: boolean;
  readonly manualReason?: string;
  readonly currentBranch: string | null;
  readonly currentSha: string | null;
  readonly remoteSha: string | null;
  readonly latestVersion: string | null;
  readonly aheadCount: number;
  readonly localOnlyCount?: number;
  readonly commits: UpdateCommitItem[];
  readonly releaseNotes: string | null;
  readonly releaseUrl: string;
  readonly repoUrl: string;
  readonly dirtyWorkingTree: boolean;
  readonly applyStage: UpdateApplyStage | null;
  readonly progressText: string | null;
  readonly error: string | null;
  readonly lastCheckedAt: string | null;
  readonly dismissedRemoteKey: string | null;
}

export function compareCounts(text: string) {
  const match = /^(\d+)\s+(\d+)$/.exec(text.trim());
  if (!match) throw new Error('로컬과 원격의 변경 내역을 비교할 수 없습니다.');
  return { localOnlyCount: Number(match[1]), aheadCount: Number(match[2]) };
}

type UpdateCandidate = Pick<AppUpdaterStateSnapshot, 'mode' | 'status' | 'updateSource' |
  'localOnlyCount' | 'dirtyWorkingTree' | 'targetBranch' | 'manualReason' | 'canMerge'> & { currentBranch?: string | null };

export function manualUpdateReason(state: UpdateCandidate | null) {
  if (state?.mode !== 'git' || state.status !== 'update-available') return;
  if (state.dirtyWorkingTree) return '수정 중인 파일이 있습니다. 작업을 저장하고 커밋한 뒤 다시 확인하세요.';
  if (state.updateSource !== 'remote') return;
  if (state.targetBranch && state.currentBranch !== state.targetBranch) {
    return (state.currentBranch || '분리된 HEAD') + '에서 작업 중입니다. ' + state.targetBranch + ' 브랜치에서 업데이트를 확인하세요.';
  }
  if (state.manualReason) return state.manualReason;
  if (state.localOnlyCount && !state.canMerge) return '로컬에만 있는 커밋이 ' + state.localOnlyCount + '개입니다. 충돌을 확인하고 직접 병합하세요.';
}

export function canPrepareAutomatically(state: UpdateCandidate, enabled: boolean) {
  return enabled && state.mode === 'git' && state.status === 'update-available' &&
    state.updateSource === 'remote' && state.localOnlyCount === 0 && !state.canMerge &&
    !!state.targetBranch && state.targetBranch === state.currentBranch && !manualUpdateReason(state);
}

export interface AppUpdaterConfig extends Record<string, unknown> {
  autoCheckOnStart: boolean;
  autoPrepare: boolean;
  checkIntervalMinutes: number;
  repoSlug: string;
  branch: string;
}

export const APP_UPDATER_RPC = {
  GET_STATE: 'app-updater:get-state',
  CHECK: 'app-updater:check',
  APPLY: 'app-updater:apply',
  RELAUNCH: 'app-updater:relaunch',
  DISMISS: 'app-updater:dismiss',
  OPEN_EXTERNAL: 'app-updater:open-external',
} as const;

export const APP_UPDATER_BUS = {
  STATE_UPDATED: 'app-updater:state-updated',
} as const;
