import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpCircle,
  CheckCircle2,
  ChevronDown,
  Download,
  RotateCw,
  ExternalLink,
  GitCommitHorizontal,
  Loader2,
  RefreshCw,
  X,
} from 'lucide-react';
import { create } from 'zustand';
import {
  getDeskKernelBridge,
  useIntrospectionStore,
  type BuiltinPluginPackage,
  type ClientPluginModule,
  type DeskClientContext,
} from '../../kernel/client';
import { fmtAgo } from '../../utils/formatKo';
import { appUpdaterManifest } from './manifest';
import {
  APP_UPDATER_BUS,
  APP_UPDATER_RPC,
  manualUpdateReason,
  type AppUpdaterConfig,
  type AppUpdaterStateSnapshot,
} from './types';

interface AppUpdaterUiStore {
  snapshot: AppUpdaterStateSnapshot | null;
  popoverOpen: boolean;
  failure?: string;
  setSnapshot: (snap: AppUpdaterStateSnapshot) => void;
  setPopoverOpen: (open: boolean) => void;
  togglePopover: () => void;
}

const useAppUpdaterStore = create<AppUpdaterUiStore>((set) => ({
  snapshot: null,
  popoverOpen: false,
  setSnapshot: (snapshot) => set({ snapshot, failure: undefined }),
  setPopoverOpen: (popoverOpen) => set({ popoverOpen }),
  togglePopover: () => set((s) => ({ popoverOpen: !s.popoverOpen })),
}));

function failed(message = '업데이트 서비스에 연결할 수 없습니다. 다시 확인하세요.') {
  useAppUpdaterStore.setState({ failure: message, popoverOpen: true });
}

async function invokeCheck(manual = true) {
  const bridge = getDeskKernelBridge();
  if (!bridge) return failed();
  try {
    const snap = await bridge.rpc.invoke<AppUpdaterStateSnapshot>(APP_UPDATER_RPC.CHECK, { manual });
    if (snap) useAppUpdaterStore.getState().setSnapshot(snap);
  } catch { failed(); }
}

async function invokeApply(snapshot: AppUpdaterStateSnapshot) {
  const bridge = getDeskKernelBridge();
  if (!bridge) return failed();
  if (snapshot.canMerge && !window.confirm(
    '로컬 커밋 ' + snapshot.localOnlyCount + '개를 보존하고 ' + snapshot.remoteSha + ' 패치를 병합할까요? 원격으로 전송하지 않습니다.'
  )) return;
  try {
    const result = await bridge.rpc.invoke<{ ok: boolean; error?: string }>(APP_UPDATER_RPC.APPLY, {
      expectedKey: snapshot.updateKey, confirmedMerge: !!snapshot.canMerge,
    });
    if (!result.ok && useAppUpdaterStore.getState().snapshot?.status !== 'error') failed(result.error);
  } catch { failed(); }
}

async function invokeRelaunch() {
  const bridge = getDeskKernelBridge();
  if (!bridge) return failed();
  if (!window.confirm('제제이야를 지금 다시 시작할까요? 실행 중인 작업, 대기열과 저장하지 않은 초안은 종료됩니다.')) return;
  try {
    const result = await bridge.rpc.invoke<{ ok: boolean }>(APP_UPDATER_RPC.RELAUNCH);
    if (!result.ok) failed('빌드 상태가 바뀌었습니다. 다시 확인하세요.');
  } catch { failed(); }
}

async function invokeDismiss(): Promise<void> {
  const bridge = getDeskKernelBridge();
  if (!bridge) return;
  try {
    const snap = await bridge.rpc.invoke<AppUpdaterStateSnapshot>(APP_UPDATER_RPC.DISMISS);
    if (snap) useAppUpdaterStore.getState().setSnapshot(snap);
    useAppUpdaterStore.getState().setPopoverOpen(false);
  } catch {
    // ignore
  }
}

async function invokeOpenExternal(url?: string): Promise<void> {
  const bridge = getDeskKernelBridge();
  if (!bridge) return;
  try {
    await bridge.rpc.invoke(APP_UPDATER_RPC.OPEN_EXTERNAL, { url });
  } catch {
    // ignore
  }
}

const TitlebarUpdateControl: React.FC = () => {
  const snap = useAppUpdaterStore((s) => s.snapshot);
  const failure = useAppUpdaterStore((s) => s.failure);
  const open = useAppUpdaterStore((s) => s.popoverOpen);
  const setOpen = useAppUpdaterStore((s) => s.setPopoverOpen);
  const toggleOpen = useAppUpdaterStore((s) => s.togglePopover);

  const anchorWrapRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ right: number; top: number }>({ right: 16, top: 48 });

  const effectiveKey = snap
    ? snap.updateKey ?? (snap.mode === 'git' ? snap.remoteSha : snap.latestVersion)
    : null;
  const isDismissed = Boolean(effectiveKey && snap?.dismissedRemoteKey === effectiveKey);
  const isUpdating = snap?.status === 'updating';
  const isReadyToRestart = snap?.status === 'ready-to-restart';
  const isUpdateAvailable = snap?.status === 'update-available';
  const isChecking = snap?.status === 'checking';

  const reason = manualUpdateReason(snap);

  useEffect(() => {
    if (!open) return;
    const syncPos = () => {
      const r = anchorWrapRef.current?.getBoundingClientRect();
      if (!r) return;
      const right = Math.max(12, Math.round(window.innerWidth - r.right));
      const top = Math.round(r.bottom + 6);
      setPos({ right, top });
    };
    syncPos();
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (anchorWrapRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('resize', syncPos);
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('resize', syncPos);
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [open, setOpen]);

  const handleTogglePopover = () => {
    const next = !open;
    toggleOpen();
    if (next && (!snap || snap.status === 'idle')) {
      void invokeCheck(true);
    }
  };

  if (!isUpdating && !open && (isDismissed || !(isReadyToRestart || isUpdateAvailable || snap?.status === 'error'))) return null;
  const label = isUpdating ? '준비 중' :
    reason || snap?.status === 'error' ? '업데이트 확인' : '새 패치';

  return (
    <>
      <div ref={anchorWrapRef} className="inline-flex items-center app-no-drag shrink-0">
        {isReadyToRestart ? (
          <div
            className="inline-flex items-center rounded-lg border text-[var(--accent)] overflow-hidden"
            style={{
              background: 'color-mix(in srgb, var(--accent) 9%, var(--card))',
              borderColor: 'color-mix(in srgb, var(--accent) 24%, var(--border))',
            }}
          >
            <button type="button" onClick={() => void invokeRelaunch()} title="다시 시작해서 업데이트 적용"
              className="flex h-[26px] items-center gap-1.5 px-2 text-[11.5px] font-semibold cursor-pointer transition-colors hover:bg-[color-mix(in_srgb,var(--accent)_14%,transparent)]">
              <RotateCw size={12.5} />
              다시 시작
            </button>
            <span className="h-3.5 w-px" style={{ background: 'color-mix(in srgb, var(--accent) 24%, var(--border))' }} />
            <button type="button" onClick={handleTogglePopover} aria-expanded={open} aria-haspopup="dialog"
              aria-label="업데이트 옵션" title="변경 내역 및 업데이트 옵션"
              className="grid size-[26px] place-items-center cursor-pointer transition-colors hover:bg-[color-mix(in_srgb,var(--accent)_14%,transparent)] aria-expanded:bg-[color-mix(in_srgb,var(--accent)_14%,transparent)]">
              <ChevronDown size={13} className={open ? 'rotate-180 transition-transform' : 'transition-transform'} />
            </button>
          </div>
        ) : (
          <button type="button" onClick={handleTogglePopover} aria-expanded={open} aria-label="앱 업데이트 확인"
            className="flex items-center px-2 h-7 gap-1.5 text-[11.5px] rounded-md cursor-pointer hover:bg-[var(--surface-active)]"
            style={{ color: reason || snap?.status === 'error' ? 'var(--warn)' : 'var(--accent)' }}
            title={reason || snap?.progressText || '제제이야 업데이트'}>
            {isChecking || isUpdating ? <Loader2 size={14} className="animate-spin" /> : <ArrowUpCircle size={15} />}
            <span className="hidden lg:block">{label}</span>
          </button>
        )}
      </div>

      {open &&
        createPortal(
          <div
            ref={popoverRef}
            role="dialog" aria-label="제제이야 업데이트"
            className="fixed z-[95] app-no-drag flex flex-col max-w-[calc(100vw-24px)] rounded-xl border overflow-hidden text-[12px]"
            style={{
              width: isReadyToRestart ? 320 : 390,
              right: `${pos.right}px`,
              top: `${pos.top}px`, maxHeight: `calc(100vh - ${pos.top + 12}px)`,
              background: 'var(--card)',
              borderColor: 'var(--border-strong)',
              boxShadow: 'var(--shadow-popover)',
              color: 'var(--fg)',
            }}
          >
            {/* Header */}
            <div
              className="px-3.5 py-2.5 border-b flex shrink-0 items-center justify-between gap-2"
              style={{ background: 'var(--sidebar)', borderColor: 'var(--border)' }}
            >
              {isReadyToRestart ? (
                <div className="flex items-center gap-2 min-w-0">
                  <CheckCircle2 size={15} className="text-[var(--ok)] shrink-0" />
                  <span className="text-[13px] font-semibold">업데이트 준비 완료</span>
                  <span className="truncate text-[11px] text-[var(--muted)]">v{snap.currentVersion}</span>
                </div>
              ) : (
                <div className="min-w-0">
                  <div className="text-[13px] font-semibold flex items-center gap-1.5">
                    <Download size={13} style={{ color: 'var(--accent)' }} />
                    <span>제제이야 업데이트</span>
                  </div>
                  <div className="text-[11px] font-mono truncate mt-0.5" style={{ color: 'var(--muted)' }}>
                    v{snap?.currentVersion || '0.1.0'}
                    {snap?.currentSha ? ` · ${snap.currentSha}` : ''}
                    {snap?.currentBranch ? ` (${snap.currentBranch})` : ''}
                  </div>
                </div>
              )}
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="p-1 rounded-lg hover:bg-[var(--surface)] cursor-pointer shrink-0"
                style={{ color: 'var(--muted)' }}
                title="닫기"
              >
                <X size={13} />
              </button>
            </div>

            {/* Body */}
            <div className="p-3.5 space-y-3 overflow-y-auto scroll-thin" aria-live="polite">
              {isChecking && (
                <div className="flex items-center gap-2 py-3 text-[12px]" style={{ color: 'var(--muted)' }}>
                  <Loader2 size={14} className="animate-spin" style={{ color: 'var(--accent)' }} />
                  <span>최신 패치를 확인하는 중…</span>
                </div>
              )}

              {isUpdating && (
                <div
                  className="rounded-xl border p-3 space-y-2"
                  style={{
                    background: 'color-mix(in srgb, var(--accent) 8%, var(--bg))',
                    borderColor: 'color-mix(in srgb, var(--accent) 30%, var(--border))',
                  }}
                >
                  <div className="flex items-center gap-2 font-medium" style={{ color: 'var(--accent)' }}>
                    <Loader2 size={14} className="animate-spin shrink-0" />
                    <span>{snap?.progressText || '업데이트를 적용하는 중…'}</span>
                  </div>
                  <div className="text-[11px]" style={{ color: 'var(--muted)' }}>
                    준비가 끝나면 직접 다시 시작할 수 있습니다.
                  </div>
                </div>
              )}

              {isReadyToRestart && (
                <details key={snap.updateKey ?? snap.currentSha} className="group">
                  <summary className="flex items-center gap-1.5 cursor-pointer list-none text-[var(--fg-soft)] hover:text-[var(--fg)]">
                    <ChevronDown size={14} className="-rotate-90 group-open:rotate-0" />
                    변경 내역 {snap.commits.length > 0 && `· ${snap.commits.length}건`}
                    <span className="ml-auto font-mono text-[11px] text-[var(--muted)]">{snap.currentSha}</span>
                  </summary>
                  {snap.currentBranch && <div className="mt-2 break-all text-[11px] text-[var(--muted)]">{snap.currentBranch}</div>}
                  {!snap.commits.length && <p className="mt-2 text-[var(--muted)]">표시할 변경 내역이 없습니다.</p>}
                  {snap.commits.map(c => (
                    <div key={c.sha} className="mt-2 border-t border-[var(--border)] pt-2 text-[11.5px] break-words">
                      {c.message}
                      <div className="mt-0.5 font-mono text-[10.5px] text-[var(--muted)]">
                        {c.sha}{c.relativeTime && ` · ${c.relativeTime}`}
                      </div>
                    </div>
                  ))}
                </details>
              )}

              {snap?.status === 'update-available' && (
                <>
                  <div
                    className="rounded-xl border p-3 space-y-1.5"
                    style={{
                      background: 'color-mix(in srgb, var(--accent) 8%, var(--bg))',
                      borderColor: 'color-mix(in srgb, var(--accent) 28%, var(--border))',
                    }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold" style={{ color: 'var(--accent)' }}>
                        {snap.updateSource === 'local-commit'
                          ? `새 로컬 커밋 ${snap.aheadCount}건 (빌드 필요)`
                          : snap.mode === 'git'
                            ? `새 패치 ${snap.aheadCount}개가 있습니다`
                            : `새 버전 ${snap.latestVersion} 출시`}
                      </span>
                      {snap.remoteSha && (
                        <span className="font-mono text-[10.5px]" style={{ color: 'var(--muted)' }}>
                          {snap.currentSha} → {snap.remoteSha}
                        </span>
                      )}
                    </div>
                    <p className="text-[11.5px] leading-snug" style={{ color: 'var(--fg-soft)' }}>
                      {reason || (snap.updateSource === 'local-commit' ? '최신 로컬 커밋을 빌드합니다. 실행 중인 앱은 유지됩니다.'
                        : snap.canMerge ? '로컬 커밋과 함께 병합할 수 있습니다. 기존 기록은 모두 유지됩니다.'
                        : snap.mode === 'git' ? '패치를 적용하고 준비가 끝나면 직접 다시 시작할 수 있습니다.'
                        : 'GitHub에서 최신 설치 파일을 받을 수 있습니다.')}
                    </p>
                  </div>

                  {snap.commits.length > 0 && (
                    <div className="space-y-1">
                      <div className="text-[11px] font-semibold" style={{ color: 'var(--muted)' }}>
                        변경된 패치
                      </div>
                      <div
                        className="max-h-[168px] overflow-y-auto scroll-thin rounded-xl border divide-y divide-[var(--border)]"
                        style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
                      >
                        {snap.commits.map((c) => (
                          <div
                            key={c.sha}
                            className="px-2.5 py-2 flex items-start gap-2 text-[11.5px]"
                            style={{ borderColor: 'var(--border)' }}
                          >
                            <GitCommitHorizontal size={13} className="shrink-0 mt-0.5" style={{ color: 'var(--accent)' }} />
                            <div className="min-w-0 flex-1">
                              <div className="leading-snug break-keep">{c.message}</div>
                              <div className="text-[10px] font-mono mt-0.5" style={{ color: 'var(--muted)' }}>
                                {c.sha}
                                {c.relativeTime ? ` · ${c.relativeTime}` : ''}
                              </div>
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {snap.mode === 'release' && snap.releaseNotes && (
                    <pre
                      className="max-h-[150px] overflow-y-auto scroll-thin rounded-xl border p-2.5 text-[11px] whitespace-pre-wrap font-sans"
                      style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--fg-soft)' }}
                    >
                      {snap.releaseNotes}
                    </pre>
                  )}

                </>
              )}

              {snap?.status === 'up-to-date' && (
                <div className="flex items-center gap-2 py-2 text-[12px]" style={{ color: 'var(--fg-soft)' }}>
                  <CheckCircle2 size={15} style={{ color: 'var(--ok)' }} className="shrink-0" />
                  <div>
                    <div className="font-medium">{snap.progressText || '최신 버전을 사용 중입니다.'}</div>
                    {snap.lastCheckedAt && (
                      <div className="text-[11px]" style={{ color: 'var(--muted)' }}>
                        마지막 확인: {fmtAgo(Date.parse(snap.lastCheckedAt)) || '방금 전'}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {snap?.status === 'error' && (
                <div
                  className="rounded-xl border p-2.5 flex items-start gap-2 text-[11.5px]"
                  style={{
                    background: 'color-mix(in srgb, var(--danger) 10%, var(--bg))',
                    borderColor: 'color-mix(in srgb, var(--danger) 35%, var(--border))',
                    color: 'var(--fg)',
                  }}
                >
                  <AlertTriangle size={14} className="shrink-0 mt-0.5" style={{ color: 'var(--danger)' }} />
                  <div className="leading-snug break-keep">{snap.error || '업데이트 확인 중 오류가 발생했습니다.'}</div>
                </div>
              )}

              {failure && <p role="alert" className="text-[var(--danger)] break-words">{failure}</p>}
            </div>
            <div className="px-3.5 pb-3.5 pt-1 shrink-0 flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  aria-label="다시 확인" title="다시 확인"
                  disabled={isChecking || isUpdating}
                  onClick={() => void invokeCheck(true)}
                  className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg border text-[11.5px] cursor-pointer hover:bg-[var(--surface)] disabled:opacity-50"
                  style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--fg-soft)' }}
                >
                  <RefreshCw size={11} className={isChecking ? 'animate-spin' : ''} />
                  {!isReadyToRestart && <span>다시 확인</span>}
                </button>
                <button
                  type="button"
                  onClick={() => void invokeOpenExternal(snap?.mode === 'release' ? snap.releaseUrl : snap?.repoUrl)}
                  className="inline-flex items-center gap-1 px-2 py-1.5 rounded-lg border text-[11.5px] cursor-pointer hover:bg-[var(--surface)]"
                  style={{ background: 'var(--bg)', borderColor: 'var(--border)', color: 'var(--muted)' }}
                  aria-label="GitHub 저장소 열기" title="GitHub 저장소 열기"
                >
                  <ExternalLink size={11} />
                  {!isReadyToRestart && <span>GitHub</span>}
                </button>
              </div>
              <div className="flex items-center gap-1.5">
                {(snap?.status === 'update-available' || isReadyToRestart) && (
                  <button
                    type="button"
                    onClick={() => void invokeDismiss()}
                    className="px-2 py-1.5 rounded-lg text-[11px] cursor-pointer hover:bg-[var(--surface)]"
                    style={{ color: 'var(--muted)' }}
                  >
                    나중에
                  </button>
                )}
                {snap?.status === 'update-available' && !reason && (
                  <button
                    type="button"
                    onClick={() => void invokeApply(snap)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11.5px] font-semibold cursor-pointer hover:brightness-95 disabled:opacity-45 disabled:cursor-not-allowed"
                    style={{ background: 'var(--accent)', color: '#fff' }}
                  >
                    <span>{snap.mode !== 'git' ? '다운로드' : snap.canMerge ? '병합하기' : snap.updateSource === 'local-commit' ? '빌드하기' : '적용하기'}</span>
                    <ArrowRight size={12} strokeWidth={2.3} />
                  </button>
                )}
                {isReadyToRestart && (
                  <button
                    type="button"
                    onClick={() => void invokeRelaunch()}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11.5px] font-semibold cursor-pointer hover:brightness-95"
                    style={{ background: 'var(--accent)', color: '#fff' }}
                  >
                    <RotateCw size={13} />
                    <span>다시 시작</span>
                  </button>
                )}
              </div>
            </div>
          </div>,
          document.body
        )}
    </>
  );
};

export const appUpdaterClient: ClientPluginModule<AppUpdaterConfig> = {
  activate(ctx: DeskClientContext<AppUpdaterConfig>) {
    // Hydrate initial state from host
    void ctx.rpc
      .invoke<AppUpdaterStateSnapshot>(APP_UPDATER_RPC.GET_STATE)
      .then((snap) => {
        if (snap) useAppUpdaterStore.getState().setSnapshot(snap);
      })
      .catch(() => {});

    // Subscribe to live update state changes
    let prevNotifiedKey: string | null = null;
    ctx.bus.subscribe<AppUpdaterStateSnapshot>(APP_UPDATER_BUS.STATE_UPDATED, (env) => {
      const snap = env?.payload;
      if (!snap) return;
      useAppUpdaterStore.getState().setSnapshot(snap);

      // Show a single unobtrusive toast when a new patch or local build is discovered
      const notifyKey = snap.updateKey ?? (snap.mode === 'git' ? snap.remoteSha : snap.latestVersion);
      if (
        (snap.status === 'update-available' || snap.status === 'ready-to-restart') &&
        notifyKey &&
        !manualUpdateReason(snap) &&
        notifyKey !== prevNotifiedKey &&
        notifyKey !== snap.dismissedRemoteKey
      ) {
        prevNotifiedKey = notifyKey;
        const msg =
          snap.status === 'ready-to-restart'
            ? '새 빌드가 준비되었습니다. 작업을 마치고 다시 시작하세요.'
            : snap.updateSource === 'local-commit'
              ? `새 로컬 커밋 ${snap.aheadCount}건이 있습니다. 업데이트에서 빌드할 수 있습니다.`
              : snap.mode === 'git'
                ? `새 패치 ${snap.aheadCount}개가 있습니다. 상단에서 확인할 수 있습니다.`
                : `새 버전 ${snap.latestVersion}이 출시되었습니다.`;
        useIntrospectionStore.getState().pushToast(msg, 'info');
      }
    });

    // Titlebar update badge & popover
    ctx.slots.register('titlebar.actions', {
      id: 'app-updater-badge',
      zone: 'right',
      order: 5,
      Component: TitlebarUpdateControl,
    });

    // Settings section
    ctx.slots.register('settings.section', {
      id: 'app-updater-settings',
      group: '시스템 · 알림',
      title: '앱 업데이트',
      description: '패치 확인과 자동 준비를 설정합니다.',
      icon: ArrowUpCircle,
      order: 75,
      schema: appUpdaterManifest.configSchema,
    });

    // Keep the command accessible when the title bar has no pending patch.
    ctx.commands.register({
      id: 'app-updater:check',
      title: '앱 업데이트 지금 확인',
      run: () => {
        useAppUpdaterStore.getState().setPopoverOpen(true);
        void invokeCheck(true);
      },
    });
  },
};

export const appUpdaterClientPackage: BuiltinPluginPackage = {
  manifest: appUpdaterManifest,
  client: appUpdaterClient,
};
