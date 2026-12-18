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

export function manualUpdateReason(state: Pick<AppUpdaterStateSnapshot, 'mode' | 'status' | 'updateSource' | 'localOnlyCount' | 'dirtyWorkingTree'> | null) {
  if (state?.mode !== 'git' || state.status !== 'update-available' || state.updateSource !== 'remote') return;
  if (state.localOnlyCount) return `로컬에만 있는 커밋이 ${state.localOnlyCount}개입니다. 원격 변경 사항을 적용하려면 직접 병합해야 합니다.`;
  if (state.dirtyWorkingTree) return '수정 중인 파일이 있습니다. 로컬 변경 사항을 정리한 뒤 업데이트를 다시 확인하세요.';
}

export interface AppUpdaterConfig extends Record<string, unknown> {
  autoCheckOnStart: boolean;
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
