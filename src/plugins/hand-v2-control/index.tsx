import React, { useCallback, useEffect, useState } from 'react';
import { ChevronDown, ChevronUp, MousePointerClick, X } from 'lucide-react';
import {
  SchemaSettingsForm,
  type BuiltinPluginPackage,
  type ClientPluginModule,
  type DeskClientContext,
} from '../../kernel/client';
import {
  ApprovalCardList,
  GoalRunBar,
  PreemptionBanner,
  RecentActivityFeed,
  RunPhaseBadge,
  SteeringAndPlaybackBar,
  TelemetryMetricsGrid,
  ThreeTierStatusPills,
} from './ContinuousHudParts';
import {
  handV2ControlConfigSchema,
  handV2ControlManifest,
  type PendingConfirmation,
} from './manifest';
import {
  isRunActivePhase,
  normalizeBrainMode,
  parseWindowOptions,
  phaseMeta,
  shouldShowFloatingHud,
  type ContinuousCommandResult,
  type ContinuousRunStartRequest,
  type ContinuousSessionSnapshot,
} from './protocol';
import { useHandControlStore } from './store';

const button =
  'rounded-lg border border-[var(--border-strong)] px-3 py-1.5 text-xs hover:bg-[var(--surface-active)] disabled:opacity-50 cursor-pointer';

interface StatusReply {
  connected: boolean;
  daemonPid?: number;
  pendingConfirmations: PendingConfirmation[];
  continuous?: ContinuousSessionSnapshot;
}

function useHandControlActions(ctx: DeskClientContext) {
  const setSnapshot = useHandControlStore((s) => s.setSnapshot);
  const setWindows = useHandControlStore((s) => s.setWindows);
  const setBusyAction = useHandControlStore((s) => s.setBusyAction);
  const setLastError = useHandControlStore((s) => s.setLastError);

  const invokeContinuous = useCallback(
    async (actionName: string, method: string, payload?: unknown) => {
      setBusyAction(actionName);
      setLastError(null);
      try {
        const res = await ctx.rpc.invoke<ContinuousCommandResult>(method, payload);
        if (res?.snapshot) setSnapshot(res.snapshot);
        if (res && !res.ok && res.message) {
          setLastError(res.message);
        }
        return res;
      } catch (error) {
        setLastError(error instanceof Error ? error.message : String(error));
        return null;
      } finally {
        setBusyAction(null);
      }
    },
    [ctx, setBusyAction, setLastError, setSnapshot]
  );

  const refreshWindows = useCallback(async () => {
    setBusyAction('windows');
    setLastError(null);
    try {
      const reply = await ctx.rpc.invoke('hand-v2:windows');
      setWindows(parseWindowOptions(reply));
      return reply;
    } catch (error) {
      setLastError(error instanceof Error ? error.message : String(error));
      return null;
    } finally {
      setBusyAction(null);
    }
  }, [ctx, setBusyAction, setLastError, setWindows]);

  return {
    startRun: useCallback(
      (req: ContinuousRunStartRequest) => invokeContinuous('start', 'hand-v2:continuous-start', req),
      [invokeContinuous]
    ),
    steer: useCallback(
      (text: string, source: 'text' | 'voice') =>
        invokeContinuous('steer', 'hand-v2:continuous-steer', { text, source }),
      [invokeContinuous]
    ),
    pause: useCallback(() => invokeContinuous('pause', 'hand-v2:continuous-pause'), [invokeContinuous]),
    resume: useCallback(() => invokeContinuous('resume', 'hand-v2:continuous-resume'), [invokeContinuous]),
    emergencyStop: useCallback(
      () => invokeContinuous('emergency-stop', 'hand-v2:continuous-emergency-stop', { reason: 'user_emergency_stop' }),
      [invokeContinuous]
    ),
    resolveApproval: useCallback(
      (approvalId: string, approved: boolean) =>
        invokeContinuous('approve', 'hand-v2:continuous-approve', { approvalId, approved }),
      [invokeContinuous]
    ),
    dismissPreemption: useCallback(
      () => invokeContinuous('dismiss', 'hand-v2:dismiss-preemption'),
      [invokeContinuous]
    ),
    refreshWindows,
  };
}

export const handV2ControlClient: ClientPluginModule = {
  activate(ctx) {
    let revision = 0;
    const syncStatus = () => {
      const current = ++revision;
      ctx.rpc
        .invoke<StatusReply>('hand-v2:status')
        .then((status) => {
          if (current !== revision) return;
          const store = useHandControlStore.getState();
          store.setDaemonConnected(Boolean(status.connected));
          if (status.continuous) store.setSnapshot(status.continuous);
        })
        .catch(() => {
          // Host bridge initializes lazily; keep UI responsive even before first RPC succeeds.
        });
    };

    const initialConfig = ctx.config.get();
    useHandControlStore
      .getState()
      .setDraftBrainMode(normalizeBrainMode(initialConfig.defaultBrainMode, 'auto'));

    const unsubContinuous = ctx.bus.subscribe<ContinuousSessionSnapshot>(
      'hand-v2:continuous-update',
      ({ payload }) => {
        if (!payload) return;
        useHandControlStore.getState().setSnapshot(payload);
      }
    );
    const unsubConfirm = ctx.bus.subscribe('hand-v2:confirmation-required', syncStatus);
    const unsubEvents = ctx.bus.subscribe<{ type: string }>('hand-v2:event', ({ payload }) => {
      if (payload?.type === 'decision' || payload?.type === 'reset' || payload?.type === 'preempted') {
        syncStatus();
      }
    });
    const unsubConfig = ctx.config.onChange((next) => {
      useHandControlStore.getState().setDraftBrainMode(normalizeBrainMode(next.defaultBrainMode, 'auto'));
    });

    ctx.scope.onDispose(() => {
      revision++;
      void unsubContinuous();
      void unsubConfirm();
      void unsubEvents();
      void unsubConfig();
      useHandControlStore.getState().reset();
    });

    syncStatus();

    // 1. Settings Section: Full Continuous Control Console + Live HUD + Daemon Tools
    const HandSettings: React.FC = () => {
      const values = ctx.config.useConfig();
      const snapshot = useHandControlStore((s) => s.snapshot);
      const windows = useHandControlStore((s) => s.windows);
      const busyAction = useHandControlStore((s) => s.busyAction);
      const lastError = useHandControlStore((s) => s.lastError);
      const draftGoal = useHandControlStore((s) => s.draftGoal);
      const draftTargetId = useHandControlStore((s) => s.draftTargetId);
      const draftCustomTarget = useHandControlStore((s) => s.draftCustomTarget);
      const draftBrainMode = useHandControlStore((s) => s.draftBrainMode);
      const setDraftGoal = useHandControlStore((s) => s.setDraftGoal);
      const setDraftTargetId = useHandControlStore((s) => s.setDraftTargetId);
      const setDraftCustomTarget = useHandControlStore((s) => s.setDraftCustomTarget);
      const setDraftBrainMode = useHandControlStore((s) => s.setDraftBrainMode);
      const toggleHudPinned = useHandControlStore((s) => s.toggleHudPinned);
      const hudPinned = useHandControlStore((s) => s.hudPinned);

      const actions = useHandControlActions(ctx);
      const [diagResult, setDiagResult] = useState('');
      const [diagBusy, setDiagBusy] = useState(false);

      useEffect(() => {
        syncStatus();
      }, []);

      const busy = Boolean(busyAction) || diagBusy;

      async function runDiag(method: string, payload?: unknown) {
        setDiagBusy(true);
        try {
          const reply = await ctx.rpc.invoke(method, payload);
          if (method === 'hand-v2:windows') {
            useHandControlStore.getState().setWindows(parseWindowOptions(reply));
          }
          setDiagResult(JSON.stringify(reply, null, 2));
        } catch (error) {
          setDiagResult(String(error));
        } finally {
          setDiagBusy(false);
        }
      }

      const canResumeFromPreempt = snapshot.phase === 'preempted' && Boolean(snapshot.pid);

      return (
        <div className="space-y-4">
          {/* Continuous Autonomous Control Card */}
          <div
            className="rounded-xl border border-[var(--border-strong)] p-3.5 space-y-3"
            style={{ background: 'var(--card)' }}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <span className="text-sm font-semibold" style={{ color: 'var(--fg)' }}>
                  hand-v3 연속 자율 실행 · Live HUD
                </span>
                <RunPhaseBadge snapshot={snapshot} />
              </div>
              <button
                type="button"
                className={button}
                onClick={toggleHudPinned}
              >
                {hudPinned ? '플로팅 HUD 고정 해제' : '플로팅 HUD 열기'}
              </button>
            </div>

            <GoalRunBar
              goal={draftGoal}
              targetId={draftTargetId}
              customTarget={draftCustomTarget}
              brainMode={draftBrainMode}
              windows={windows}
              snapshot={snapshot}
              busy={busy}
              onGoalChange={setDraftGoal}
              onTargetIdChange={setDraftTargetId}
              onCustomTargetChange={setDraftCustomTarget}
              onBrainModeChange={setDraftBrainMode}
              onRefreshWindows={() => void actions.refreshWindows()}
              onStartRun={(req) => void actions.startRun(req)}
            />

            {lastError && (
              <div className="text-xs px-2.5 py-1.5 rounded-lg border" style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}>
                {lastError}
              </div>
            )}

            <PreemptionBanner
              preemption={snapshot.preemption}
              canResume={canResumeFromPreempt}
              busy={busy}
              onResume={() => void actions.resume()}
              onDismiss={() => void actions.dismissPreemption()}
            />

            <ApprovalCardList
              approvals={snapshot.pendingApprovals}
              busy={busy}
              onResolve={(id, approved) => void actions.resolveApproval(id, approved)}
            />

            <ThreeTierStatusPills tiers={snapshot.tiers} />

            <TelemetryMetricsGrid telemetry={snapshot.telemetry} />

            <SteeringAndPlaybackBar
              snapshot={snapshot}
              busy={busy}
              onSteer={(text, source) => void actions.steer(text, source)}
              onPause={() => void actions.pause()}
              onResume={() => void actions.resume()}
              onEmergencyStop={() => void actions.emergencyStop()}
            />

            <RecentActivityFeed events={snapshot.recentEvents} />
          </div>

          {/* Existing hand-v2 Daemon Diagnostics & Configuration */}
          <div className="space-y-3">
            <h4 className="text-sm font-medium" style={{ color: 'var(--fg)' }}>
              hand-v2 데몬 설정 및 진단
            </h4>
            <SchemaSettingsForm
              schema={handV2ControlConfigSchema}
              values={values}
              onChange={(patch) => void ctx.config.set(patch)}
            />
            <div className="flex flex-wrap gap-2">
              <button type="button" className={button} disabled={busy} onClick={() => void runDiag('hand-v2:doctor')}>
                상태/권한 점검(doctor)
              </button>
              <button type="button" className={button} disabled={busy} onClick={() => void runDiag('hand-v2:windows')}>
                열린 창 조회
              </button>
              <button type="button" className={button} disabled={busy} onClick={() => void runDiag('hand-v2:unload-models')}>
                로컬 모델 메모리 해제
              </button>
            </div>
            {diagResult && (
              <pre
                className="max-h-48 overflow-auto rounded-lg border border-[var(--border)] bg-[var(--surface)] p-2.5 text-xs"
                aria-live="polite"
              >
                {diagResult}
              </pre>
            )}
          </div>
        </div>
      );
    };

    // 2. Titlebar Quick Status Pill (toggles Floating Continuous Control HUD)
    const HandTitlebarPill: React.FC = () => {
      const snapshot = useHandControlStore((s) => s.snapshot);
      const hudPinned = useHandControlStore((s) => s.hudPinned);
      const toggleHudPinned = useHandControlStore((s) => s.toggleHudPinned);

      const active = isRunActivePhase(snapshot.phase);
      const hasAlert = snapshot.pendingApprovals.length > 0 || Boolean(snapshot.preemption?.active);
      const meta = phaseMeta(snapshot.phase);

      return (
        <button
          type="button"
          onClick={toggleHudPinned}
          className="relative h-7 inline-flex items-center gap-1.5 rounded-lg px-2 text-[11px] font-medium hover:bg-[var(--surface-active)] cursor-pointer app-no-drag"
          style={{
            color: hasAlert ? 'var(--danger)' : active ? meta.color : hudPinned ? 'var(--accent)' : 'var(--muted)',
          }}
          title="hand-v3 연속 제어 HUD 열기/닫기"
          aria-label="hand-v3 연속 제어 HUD 열기/닫기"
        >
          <MousePointerClick size={14} />
          {(active || hasAlert) && (
            <span className="max-w-[96px] truncate">
              {snapshot.pendingApprovals.length > 0
                ? `승인 ${snapshot.pendingApprovals.length}`
                : snapshot.preemption?.active
                  ? '개입 중단'
                  : meta.label}
            </span>
          )}
          {(active || hasAlert) && (
            <span
              className="w-1.5 h-1.5 rounded-full animate-pulse"
              style={{ background: hasAlert ? 'var(--danger)' : meta.color }}
            />
          )}
        </button>
      );
    };

    // 3. Floating Live Status & Control HUD Overlay
    const HandFloatingHud: React.FC = () => {
      const config = ctx.config.useConfig();
      const snapshot = useHandControlStore((s) => s.snapshot);
      const windows = useHandControlStore((s) => s.windows);
      const hudPinned = useHandControlStore((s) => s.hudPinned);
      const hudCompact = useHandControlStore((s) => s.hudCompact);
      const busyAction = useHandControlStore((s) => s.busyAction);
      const lastError = useHandControlStore((s) => s.lastError);
      const draftGoal = useHandControlStore((s) => s.draftGoal);
      const draftTargetId = useHandControlStore((s) => s.draftTargetId);
      const draftCustomTarget = useHandControlStore((s) => s.draftCustomTarget);
      const draftBrainMode = useHandControlStore((s) => s.draftBrainMode);
      const setHudPinned = useHandControlStore((s) => s.setHudPinned);
      const setHudCompact = useHandControlStore((s) => s.setHudCompact);
      const setDraftGoal = useHandControlStore((s) => s.setDraftGoal);
      const setDraftTargetId = useHandControlStore((s) => s.setDraftTargetId);
      const setDraftCustomTarget = useHandControlStore((s) => s.setDraftCustomTarget);
      const setDraftBrainMode = useHandControlStore((s) => s.setDraftBrainMode);
      const actions = useHandControlActions(ctx);

      const visible = shouldShowFloatingHud(snapshot, {
        hudPinned,
        showFloatingHud: config.showFloatingHud !== false,
      });
      if (!visible) return null;

      const busy = Boolean(busyAction);
      const active = isRunActivePhase(snapshot.phase);
      const canResumeFromPreempt = snapshot.phase === 'preempted' && Boolean(snapshot.pid);

      return (
        <div
          className="pointer-events-auto fixed bottom-4 right-4 z-[92] w-[min(440px,calc(100vw-2rem))] rounded-2xl border overflow-hidden"
          style={{
            background: 'var(--card)',
            borderColor: snapshot.preemption?.active
              ? 'var(--danger)'
              : snapshot.pendingApprovals.length > 0
                ? 'var(--warn)'
                : 'var(--border-strong)',
            boxShadow: 'var(--shadow-popover)',
            color: 'var(--fg)',
          }}
        >
          {/* HUD Title Bar */}
          <div className="flex items-center justify-between gap-2 px-3 py-2 border-b border-[var(--border)] bg-[var(--surface)]">
            <div className="flex items-center gap-2 min-w-0">
              <MousePointerClick size={14} style={{ color: 'var(--accent)' }} />
              <span className="text-xs font-semibold truncate">hand-v3 Live HUD</span>
              <RunPhaseBadge snapshot={snapshot} />
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() => setHudCompact(!hudCompact)}
                className="p-1 rounded hover:bg-[var(--surface-active)] cursor-pointer"
                style={{ color: 'var(--muted)' }}
                aria-label={hudCompact ? 'HUD 펼치기' : 'HUD 접기'}
              >
                {hudCompact ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
              </button>
              {hudPinned && (
                <button
                  type="button"
                  onClick={() => setHudPinned(false)}
                  className="p-1 rounded hover:bg-[var(--surface-active)] cursor-pointer"
                  style={{ color: 'var(--muted)' }}
                  aria-label="플로팅 HUD 닫기"
                >
                  <X size={13} />
                </button>
              )}
            </div>
          </div>

          <div className="p-3 space-y-2.5 max-h-[75vh] overflow-y-auto">
            {snapshot.goal && active && (
              <div className="text-xs truncate" style={{ color: 'var(--fg-soft)' }}>
                <span className="font-medium" style={{ color: 'var(--fg)' }}>목표: </span>
                {snapshot.goal}
                <span className="ml-1.5 text-[10px]" style={{ color: 'var(--muted)' }}>
                  ({snapshot.targetLabel} · {snapshot.brainMode})
                </span>
              </div>
            )}

            <PreemptionBanner
              preemption={snapshot.preemption}
              canResume={canResumeFromPreempt}
              busy={busy}
              onResume={() => void actions.resume()}
              onDismiss={() => void actions.dismissPreemption()}
            />

            <ApprovalCardList
              approvals={snapshot.pendingApprovals}
              busy={busy}
              onResolve={(id, approved) => void actions.resolveApproval(id, approved)}
            />

            <ThreeTierStatusPills tiers={snapshot.tiers} compact />

            {!hudCompact && (
              <>
                <TelemetryMetricsGrid telemetry={snapshot.telemetry} compact />

                {!active && (
                  <GoalRunBar
                    goal={draftGoal}
                    targetId={draftTargetId}
                    customTarget={draftCustomTarget}
                    brainMode={draftBrainMode}
                    windows={windows}
                    snapshot={snapshot}
                    busy={busy}
                    compact
                    onGoalChange={setDraftGoal}
                    onTargetIdChange={setDraftTargetId}
                    onCustomTargetChange={setDraftCustomTarget}
                    onBrainModeChange={setDraftBrainMode}
                    onRefreshWindows={() => void actions.refreshWindows()}
                    onStartRun={(req) => void actions.startRun(req)}
                  />
                )}

                {lastError && (
                  <div className="text-[11px] px-2 py-1 rounded-lg border" style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}>
                    {lastError}
                  </div>
                )}

                <SteeringAndPlaybackBar
                  snapshot={snapshot}
                  busy={busy}
                  onSteer={(text, source) => void actions.steer(text, source)}
                  onPause={() => void actions.pause()}
                  onResume={() => void actions.resume()}
                  onEmergencyStop={() => void actions.emergencyStop()}
                />
              </>
            )}
          </div>
        </div>
      );
    };

    ctx.slots.register('settings.section', {
      id: handV2ControlManifest.id,
      group: '알림 · 시스템',
      title: 'hand-v2 로컬 제어 · v3 HUD',
      description: handV2ControlManifest.description,
      icon: MousePointerClick,
      order: 61,
      schema: handV2ControlConfigSchema,
      Component: HandSettings,
    });

    ctx.slots.register('titlebar.actions', {
      id: 'hand-v2-control:titlebar-hud',
      zone: 'right',
      order: 18,
      Component: HandTitlebarPill,
    });

    ctx.slots.register('overlay.layer', {
      id: 'hand-v2-control:floating-hud',
      zLayer: 'hud',
      order: 85,
      Component: HandFloatingHud,
    });

    ctx.commands.register({
      id: 'hand-v2-control:toggle-hud',
      title: 'hand-v3 연속 제어 HUD 열기/닫기',
      run: () => {
        useHandControlStore.getState().toggleHudPinned();
      },
    });

    ctx.commands.register({
      id: 'hand-v2-control:emergency-stop',
      title: 'hand-v3 연속 실행 긴급 중단 (Emergency Stop)',
      run: async () => {
        const res = await ctx.rpc.invoke<ContinuousCommandResult>('hand-v2:continuous-emergency-stop', {
          reason: 'command_palette_emergency_stop',
        });
        if (res?.snapshot) useHandControlStore.getState().setSnapshot(res.snapshot);
      },
    });
  },
};

export const handV2ControlClientPackage: BuiltinPluginPackage = {
  manifest: handV2ControlManifest,
  client: handV2ControlClient,
};
