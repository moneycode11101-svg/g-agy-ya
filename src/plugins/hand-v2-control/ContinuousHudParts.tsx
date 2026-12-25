import React, { useState } from 'react';
import {
  AlertTriangle,
  Check,
  Cloud,
  Cpu,
  Hand,
  Laptop,
  Mic,
  MicOff,
  OctagonX,
  Pause,
  Play,
  RefreshCw,
  Send,
  ShieldAlert,
  Sparkles,
  X,
} from 'lucide-react';
import {
  approvalCategoryMeta,
  BRAIN_MODE_OPTIONS,
  formatMs,
  formatPct,
  isRunActivePhase,
  phaseMeta,
  tierStatusMeta,
  type BrainMode,
  type CacheHitRates,
  type ContinuousLogEntry,
  type ContinuousRunStartRequest,
  type ContinuousSessionSnapshot,
  type ContinuousTelemetry,
  type PendingApproval,
  type PreemptionState,
  type TargetWindowOption,
  type ThreeTierStatus,
  type TierPillState,
} from './protocol';
import { useVoiceSteer } from './voiceSteer';

const btnBase =
  'inline-flex items-center justify-center gap-1.5 rounded-lg border border-[var(--border-strong)] px-2.5 py-1.5 text-xs font-medium transition-colors hover:bg-[var(--surface-active)] disabled:opacity-45 disabled:cursor-not-allowed cursor-pointer';

const inputBase =
  'w-full rounded-lg border border-[var(--border-strong)] bg-[var(--bg)] px-2.5 py-1.5 text-xs text-[var(--fg)] focus:outline-none focus:border-[var(--accent)]';

// ============================================================================
// 1. 3-Tier Brain / Engine Status Pills
// ============================================================================

const TIER_DEFS: Array<{
  key: keyof ThreeTierStatus;
  title: string;
  shortTitle: string;
  Icon: React.ComponentType<{ size?: number }>;
}> = [
  { key: 'localMac', title: 'Local Mac Engine', shortTitle: 'Local Mac', Icon: Laptop },
  { key: 'externalL4', title: 'External L4 GPU', shortTitle: 'L4 GPU', Icon: Cpu },
  { key: 'cloudWs', title: 'Cloud WS Brain', shortTitle: 'Cloud WS', Icon: Cloud },
];

export const ThreeTierStatusPills: React.FC<{
  tiers: ThreeTierStatus;
  compact?: boolean;
}> = ({ tiers, compact = false }) => {
  return (
    <div className={compact ? 'grid grid-cols-3 gap-1.5' : 'grid grid-cols-1 sm:grid-cols-3 gap-2'}>
      {TIER_DEFS.map(({ key, title, shortTitle, Icon }) => {
        const pill: TierPillState = tiers[key];
        const meta = tierStatusMeta(pill.status);
        return (
          <div
            key={key}
            className="rounded-lg border px-2.5 py-2 flex items-center justify-between gap-2"
            style={{
              background: 'var(--surface)',
              borderColor: pill.status === 'active' || pill.status === 'fallback' ? meta.color : 'var(--border)',
            }}
          >
            <div className="flex items-center gap-2 min-w-0">
              <span
                className={`inline-block w-2 h-2 rounded-full shrink-0 ${meta.pulse ? 'animate-pulse' : ''}`}
                style={{ background: meta.color }}
                aria-hidden="true"
              />
              <div className="min-w-0">
                <div className="flex items-center gap-1 text-[11px] font-medium truncate" style={{ color: 'var(--fg)' }}>
                  <Icon size={12} />
                  <span className="truncate">{compact ? shortTitle : title}</span>
                </div>
                {!compact && (pill.label || pill.latencyMs !== undefined) && (
                  <div className="text-[10px] truncate" style={{ color: 'var(--muted)' }}>
                    {[pill.label, pill.latencyMs !== undefined ? formatMs(pill.latencyMs) : null]
                      .filter(Boolean)
                      .join(' · ')}
                  </div>
                )}
              </div>
            </div>
            <span
              className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium"
              style={{
                background: 'var(--pill-bg)',
                color: meta.color,
              }}
            >
              {meta.label}
            </span>
          </div>
        );
      })}
    </div>
  );
};

// ============================================================================
// 2. Live Telemetry Metrics & 4-Layer Cache Hit Rates
// ============================================================================

const CACHE_LAYERS: Array<{ key: keyof CacheHitRates; label: string; shortLabel: string }> = [
  { key: 'l1Frame', label: 'L1 Frame', shortLabel: 'L1 Frame' },
  { key: 'l2Visual', label: 'L2 Visual', shortLabel: 'L2 Visual' },
  { key: 'l3Kv', label: 'L3 KV', shortLabel: 'L3 KV' },
  { key: 'l4Action', label: 'L4 Action', shortLabel: 'L4 Action' },
];

export const TelemetryMetricsGrid: React.FC<{
  telemetry: ContinuousTelemetry;
  compact?: boolean;
}> = ({ telemetry, compact = false }) => {
  const aiWaitWidth = telemetry.aiWaitPct !== null ? Math.max(0, Math.min(100, telemetry.aiWaitPct)) : 0;

  return (
    <div className="space-y-2">
      <div className={compact ? 'grid grid-cols-2 gap-1.5' : 'grid grid-cols-2 sm:grid-cols-4 gap-2'}>
        <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5">
          <div className="text-[10px]" style={{ color: 'var(--muted)' }}>TTFT</div>
          <div className="text-xs font-semibold tabular-nums" style={{ color: 'var(--fg)' }}>
            {formatMs(telemetry.ttftMs)}
          </div>
        </div>
        <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5">
          <div className="text-[10px]" style={{ color: 'var(--muted)' }}>P50 추론 지연</div>
          <div className="text-xs font-semibold tabular-nums" style={{ color: 'var(--fg)' }}>
            {formatMs(telemetry.p50LatencyMs)}
          </div>
        </div>
        <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5">
          <div className="text-[10px]" style={{ color: 'var(--muted)' }}>액션 간격</div>
          <div className="text-xs font-semibold tabular-nums" style={{ color: 'var(--fg)' }}>
            {formatMs(telemetry.actionIntervalMs)}
          </div>
        </div>
        <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5">
          <div className="flex items-center justify-between text-[10px]" style={{ color: 'var(--muted)' }}>
            <span>AI 대기 %</span>
            <span className="tabular-nums font-semibold" style={{ color: 'var(--fg)' }}>
              {formatPct(telemetry.aiWaitPct)}
            </span>
          </div>
          <div className="mt-1 h-1.5 w-full rounded-full overflow-hidden" style={{ background: 'var(--pill-bg)' }}>
            <div
              className="h-full rounded-full transition-all duration-200"
              style={{
                width: `${aiWaitWidth}%`,
                background: aiWaitWidth >= 70 ? 'var(--warn)' : 'var(--accent)',
              }}
            />
          </div>
        </div>
      </div>

      {/* 4-Layer Cache Hit Rates */}
      <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2">
        <div className="flex items-center justify-between mb-1.5">
          <span className="text-[10px] font-medium" style={{ color: 'var(--muted)' }}>
            4-Layer 캐시 적중률 (Cache Hit Rate)
          </span>
          <span className="text-[10px] tabular-nums" style={{ color: 'var(--muted)' }}>
            Step #{telemetry.stepCount}
          </span>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
          {CACHE_LAYERS.map(({ key, label, shortLabel }) => {
            const pct = telemetry.cacheHits[key];
            const width = pct !== null ? Math.max(0, Math.min(100, pct)) : 0;
            return (
              <div key={key} className="space-y-1">
                <div className="flex items-center justify-between text-[10px]">
                  <span style={{ color: 'var(--fg-soft)' }}>{compact ? shortLabel : label}</span>
                  <span className="font-semibold tabular-nums" style={{ color: 'var(--fg)' }}>
                    {formatPct(pct)}
                  </span>
                </div>
                <div className="h-1.5 w-full rounded-full overflow-hidden" style={{ background: 'var(--pill-bg)' }}>
                  <div
                    className="h-full rounded-full transition-all duration-200"
                    style={{
                      width: `${width}%`,
                      background: width >= 70 ? 'var(--ok)' : width >= 40 ? 'var(--accent)' : 'var(--muted)',
                    }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};

// ============================================================================
// 3. Live Human-Preemption Banner
// ============================================================================

export const PreemptionBanner: React.FC<{
  preemption: PreemptionState | null;
  canResume: boolean;
  busy: boolean;
  onResume: () => void;
  onDismiss: () => void;
}> = ({ preemption, canResume, busy, onResume, onDismiss }) => {
  if (!preemption?.active) return null;

  return (
    <div
      role="alert"
      className="rounded-xl border px-3 py-2.5 flex flex-wrap items-center justify-between gap-2"
      style={{
        background: 'color-mix(in srgb, var(--danger) 10%, var(--card))',
        borderColor: 'var(--danger)',
      }}
    >
      <div className="flex items-start gap-2 min-w-0">
        <Hand size={15} className="shrink-0 mt-0.5" style={{ color: 'var(--danger)' }} />
        <div className="min-w-0">
          <div className="text-xs font-semibold" style={{ color: 'var(--danger)' }}>
            사용자 개입 감지 — 즉시 중단됨
          </div>
          <div className="flex flex-wrap items-center gap-1.5 mt-0.5 text-[11px]" style={{ color: 'var(--fg-soft)' }}>
            <span className="rounded px-1.5 py-0.5 text-[10px] font-medium tabular-nums" style={{ background: 'var(--pill-bg)' }}>
              Gen #{preemption.generation}
            </span>
            <span className="rounded px-1.5 py-0.5 text-[10px] font-medium tabular-nums" style={{ background: 'var(--pill-bg)' }}>
              감지 지연 {formatMs(preemption.detectionLatencyMs)}
            </span>
            {preemption.source && (
              <span className="rounded px-1.5 py-0.5 text-[10px]" style={{ background: 'var(--pill-bg)' }}>
                입력: {preemption.source}
              </span>
            )}
          </div>
        </div>
      </div>
      <div className="flex items-center gap-1.5 shrink-0">
        {canResume && (
          <button
            type="button"
            className={btnBase}
            disabled={busy}
            onClick={onResume}
            style={{ borderColor: 'var(--accent)', color: 'var(--accent)' }}
          >
            <Play size={12} />
            재개
          </button>
        )}
        <button
          type="button"
          className={btnBase}
          disabled={busy}
          onClick={onDismiss}
          aria-label="개입 알림 닫기"
        >
          <X size={12} />
          닫기
        </button>
      </div>
    </div>
  );
};

// ============================================================================
// 4. 1-Click Risky Action Approve / Reject Card
// ============================================================================

export const ApprovalCardList: React.FC<{
  approvals: PendingApproval[];
  busy: boolean;
  onResolve: (approvalId: string, approved: boolean) => void;
}> = ({ approvals, busy, onResolve }) => {
  if (approvals.length === 0) return null;

  return (
    <div className="space-y-2" aria-live="assertive">
      {approvals.map((item) => {
        const cat = approvalCategoryMeta(item.category);
        return (
          <div
            key={item.id}
            className="rounded-xl border p-3 space-y-2"
            style={{
              background: 'color-mix(in srgb, var(--warn) 8%, var(--card))',
              borderColor: 'var(--warn)',
            }}
          >
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-1.5 min-w-0">
                <ShieldAlert size={15} className="shrink-0" style={{ color: cat.color }} />
                <span className="text-xs font-semibold truncate" style={{ color: 'var(--fg)' }}>
                  위험 작업 실행 승인 필요
                </span>
              </div>
              <div className="flex items-center gap-1 shrink-0">
                <span
                  className="rounded-full px-2 py-0.5 text-[10px] font-semibold"
                  style={{ background: 'var(--pill-bg)', color: cat.color }}
                >
                  {cat.label}
                </span>
                <span
                  className="rounded-full px-1.5 py-0.5 text-[10px]"
                  style={{ background: 'var(--pill-bg)', color: 'var(--muted)' }}
                >
                  1회 승인
                </span>
              </div>
            </div>

            <div className="text-xs leading-snug" style={{ color: 'var(--fg)' }}>
              {item.reason}
            </div>

            <div
              className="rounded-lg border border-[var(--border)] px-2.5 py-1.5 text-[11px] font-mono break-all"
              style={{ background: 'var(--surface)', color: 'var(--fg-soft)' }}
            >
              {item.actionSummary}
            </div>

            {(item.target || item.step !== undefined) && (
              <div className="flex items-center gap-2 text-[10px]" style={{ color: 'var(--muted)' }}>
                {item.target && <span>대상: {item.target}</span>}
                {item.step !== undefined && <span>Step #{item.step}</span>}
                <span>출처: {item.source === 'continuous' ? 'hand-v3 연속 엔진' : 'hand-v2 데몬'}</span>
              </div>
            )}

            <div className="flex items-center gap-2 pt-0.5">
              <button
                type="button"
                disabled={busy}
                onClick={() => onResolve(item.id, true)}
                className="inline-flex items-center gap-1 rounded-lg px-3 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-45 cursor-pointer"
                style={{ background: 'var(--ok)' }}
              >
                <Check size={13} />
                승인 (1회)
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => onResolve(item.id, false)}
                className="inline-flex items-center gap-1 rounded-lg border px-3 py-1.5 text-xs font-semibold transition-colors hover:bg-[var(--surface-active)] disabled:opacity-45 cursor-pointer"
                style={{ borderColor: 'var(--danger)', color: 'var(--danger)' }}
              >
                <X size={13} />
                거절
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
};

// ============================================================================
// 5. 1-Line Goal Continuous Autonomous Run Bar
// ============================================================================

export const GoalRunBar: React.FC<{
  goal: string;
  targetId: string;
  customTarget: string;
  brainMode: BrainMode;
  windows: TargetWindowOption[];
  snapshot: ContinuousSessionSnapshot;
  busy: boolean;
  onGoalChange: (goal: string) => void;
  onTargetIdChange: (targetId: string) => void;
  onCustomTargetChange: (custom: string) => void;
  onBrainModeChange: (mode: BrainMode) => void;
  onRefreshWindows: () => void;
  onStartRun: (req: ContinuousRunStartRequest) => void;
  compact?: boolean;
}> = ({
  goal,
  targetId,
  customTarget,
  brainMode,
  windows,
  snapshot,
  busy,
  onGoalChange,
  onTargetIdChange,
  onCustomTargetChange,
  onBrainModeChange,
  onRefreshWindows,
  onStartRun,
  compact = false,
}) => {
  const active = isRunActivePhase(snapshot.phase);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmedGoal = goal.trim();
    if (!trimmedGoal || active || busy) return;

    const req: ContinuousRunStartRequest = {
      goal: trimmedGoal,
      brainMode,
    };

    if (targetId === '__custom__') {
      const custom = customTarget.trim();
      if (custom) req.targetApp = custom;
    } else if (targetId !== '__auto__') {
      const picked = windows.find((w) => w.id === targetId);
      if (picked) {
        if (picked.app) req.targetApp = picked.app;
        req.targetWindowId = picked.id;
        if (picked.title) req.targetWindowTitle = picked.title;
      }
    }
    onStartRun(req);
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-2">
      <div className="flex items-center gap-2">
        <input
          type="text"
          value={goal}
          onChange={(e) => onGoalChange(e.target.value)}
          disabled={active || busy}
          placeholder="1줄 자율 목표 입력 (예: Chrome에서 새 메일 초안 작성)"
          aria-label="연속 자율 실행 목표"
          className={inputBase}
        />
        <button
          type="submit"
          disabled={active || busy || !goal.trim()}
          className="shrink-0 inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-45 cursor-pointer"
          style={{ background: 'var(--accent)' }}
        >
          <Sparkles size={13} />
          실행
        </button>
      </div>

      <div className={compact ? 'grid grid-cols-1 gap-1.5' : 'grid grid-cols-1 sm:grid-cols-2 gap-2'}>
        <div className="flex items-center gap-1.5">
          <select
            value={targetId}
            onChange={(e) => onTargetIdChange(e.target.value)}
            disabled={active || busy}
            aria-label="대상 앱 또는 창 선택"
            className={inputBase}
          >
            <option value="__auto__">대상: 현재 활성 창 (Auto)</option>
            {windows.map((w) => (
              <option key={w.id} value={w.id}>
                {w.label}
              </option>
            ))}
            <option value="__custom__">직접 앱/창 이름 입력...</option>
          </select>
          <button
            type="button"
            onClick={onRefreshWindows}
            disabled={busy}
            className={btnBase}
            title="열린 창 목록 새로고침"
            aria-label="열린 창 목록 새로고침"
          >
            <RefreshCw size={12} />
          </button>
        </div>

        <select
          value={brainMode}
          onChange={(e) => onBrainModeChange(e.target.value as BrainMode)}
          disabled={active || busy}
          aria-label="브레인 모드 선택"
          className={inputBase}
        >
          {BRAIN_MODE_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label} — {opt.description}
            </option>
          ))}
        </select>
      </div>

      {targetId === '__custom__' && (
        <input
          type="text"
          value={customTarget}
          onChange={(e) => onCustomTargetChange(e.target.value)}
          disabled={active || busy}
          placeholder="대상 앱 또는 창 이름 (예: Google Chrome, Safari, Slack)"
          aria-label="대상 앱 직접 입력"
          className={inputBase}
        />
      )}

      {snapshot.phase === 'unavailable' && (
        <div
          className="rounded-lg border px-2.5 py-2 text-[11px] flex items-start gap-2"
          style={{
            background: 'color-mix(in srgb, var(--warn) 10%, var(--card))',
            borderColor: 'var(--warn)',
            color: 'var(--fg)',
          }}
        >
          <AlertTriangle size={14} className="shrink-0 mt-0.5" style={{ color: 'var(--warn)' }} />
          <div className="leading-snug">
            <div className="font-medium">hand-v3 연속 실행 엔진 경로가 아직 설정되지 않았습니다</div>
            <div style={{ color: 'var(--muted)' }}>
              아래 설정의 <code>continuousEnginePath</code>에 <code>bench/v3/continuous-engine.mjs</code> 또는{' '}
              <code>hand-v2-run</code> 경로를 지정하면 바로 실행할 수 있습니다.
            </div>
          </div>
        </div>
      )}
    </form>
  );
};

// ============================================================================
// 6. Mid-Task Voice/Text Steering & Playback Controls
// ============================================================================

export const SteeringAndPlaybackBar: React.FC<{
  snapshot: ContinuousSessionSnapshot;
  busy: boolean;
  onSteer: (text: string, source: 'text' | 'voice') => void;
  onPause: () => void;
  onResume: () => void;
  onEmergencyStop: () => void;
}> = ({ snapshot, busy, onSteer, onPause, onResume, onEmergencyStop }) => {
  const [steerInput, setSteerInput] = useState('');
  const active = isRunActivePhase(snapshot.phase);
  const canPause = snapshot.phase === 'running' || snapshot.phase === 'starting' || snapshot.phase === 'awaiting_approval';
  const canResume = snapshot.phase === 'paused' || snapshot.phase === 'preempted';

  const voice = useVoiceSteer({
    onFinalTranscript: (transcript) => {
      const cleaned = transcript.trim();
      if (!cleaned) return;
      if (active) {
        onSteer(cleaned, 'voice');
      } else {
        setSteerInput(cleaned);
      }
    },
  });

  const handleSteerSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const text = steerInput.trim();
    if (!text || !active || busy) return;
    onSteer(text, 'text');
    setSteerInput('');
  };

  return (
    <div className="space-y-2">
      {/* Live Mid-Task Steer Bar */}
      <form onSubmit={handleSteerSubmit} className="flex items-center gap-1.5">
        <input
          type="text"
          value={voice.isListening && voice.interimTranscript ? voice.interimTranscript : steerInput}
          onChange={(e) => setSteerInput(e.target.value)}
          disabled={!active || busy}
          placeholder={
            active
              ? '실행 중 방향 수정 (세션 재시작 없이 즉시 반영)...'
              : '연속 실행 중에 실시간 방향 수정(Steer) 입력 가능'
          }
          aria-label="실행 중 방향 수정 입력"
          className={inputBase}
        />

        <button
          type="button"
          disabled={!active || busy || !voice.isSupported}
          onClick={voice.toggleListening}
          className={btnBase}
          title={
            voice.isSupported
              ? voice.isListening
                ? '음성 스티어링 중지'
                : '음성 스티어링 (Push-to-Talk)'
              : 'Web Speech API 미지원 — 텍스트로 입력하세요'
          }
          aria-label={voice.isListening ? '음성 스티어링 중지' : '음성 스티어링 시작'}
          style={
            voice.isListening
              ? { borderColor: 'var(--danger)', color: 'var(--danger)', background: 'color-mix(in srgb, var(--danger) 12%, transparent)' }
              : undefined
          }
        >
          {voice.isListening ? <MicOff size={13} /> : <Mic size={13} />}
          <span className="hidden sm:inline">{voice.isListening ? '듣는 중' : '음성'}</span>
        </button>

        <button
          type="submit"
          disabled={!active || busy || !steerInput.trim()}
          className={btnBase}
          style={{ borderColor: 'var(--accent)', color: 'var(--accent)' }}
        >
          <Send size={12} />
          Steer
        </button>
      </form>

      {voice.notice && active && (
        <div className="text-[11px] flex items-center justify-between gap-2 px-1" style={{ color: 'var(--muted)' }}>
          <span>{voice.notice}</span>
          <button
            type="button"
            onClick={voice.clearNotice}
            className="underline cursor-pointer shrink-0"
            style={{ color: 'var(--fg-soft)' }}
          >
            닫기
          </button>
        </div>
      )}

      {/* Playback Controls: Pause / Resume / Emergency Stop */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          {canResume ? (
            <button
              type="button"
              disabled={busy}
              onClick={onResume}
              className={btnBase}
              style={{ borderColor: 'var(--ok)', color: 'var(--ok)' }}
            >
              <Play size={12} />
              재개 (Resume)
            </button>
          ) : (
            <button
              type="button"
              disabled={busy || !canPause}
              onClick={onPause}
              className={btnBase}
            >
              <Pause size={12} />
              일시정지 (Pause)
            </button>
          )}
        </div>

        <button
          type="button"
          disabled={busy && !active}
          onClick={onEmergencyStop}
          className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-45 cursor-pointer"
          style={{ background: 'var(--danger)' }}
          title="리스 즉시 해제 및 연속 실행 프로세스 강제 종료"
        >
          <OctagonX size={13} />
          긴급 중단 (Emergency Stop)
        </button>
      </div>
    </div>
  );
};

// ============================================================================
// 7. Compact Header Status Badge & Sanitized Activity Feed
// ============================================================================

export const RunPhaseBadge: React.FC<{ snapshot: ContinuousSessionSnapshot }> = ({ snapshot }) => {
  const meta = phaseMeta(snapshot.phase);
  const active = isRunActivePhase(snapshot.phase);
  return (
    <span
      className="inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium"
      style={{ background: 'var(--pill-bg)', color: meta.color }}
    >
      <span
        className={`inline-block w-1.5 h-1.5 rounded-full ${active ? 'animate-pulse' : ''}`}
        style={{ background: meta.color }}
      />
      {meta.label}
    </span>
  );
};

export const RecentActivityFeed: React.FC<{ events: ContinuousLogEntry[]; maxItems?: number }> = ({
  events,
  maxItems = 8,
}) => {
  if (events.length === 0) return null;
  const visible = events.slice(-maxItems).reverse();

  return (
    <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 space-y-1">
      <div className="text-[10px] font-medium" style={{ color: 'var(--muted)' }}>
        최근 실행 로그 (시크릿 자동 마스킹)
      </div>
      <div className="max-h-32 overflow-y-auto space-y-1">
        {visible.map((ev) => {
          const color =
            ev.level === 'error'
              ? 'var(--danger)'
              : ev.level === 'warn'
                ? 'var(--warn)'
                : ev.level === 'steer'
                  ? 'var(--accent)'
                  : 'var(--fg-soft)';
          return (
            <div key={ev.id} className="text-[11px] leading-snug flex items-baseline gap-2">
              <span className="text-[10px] tabular-nums shrink-0" style={{ color: 'var(--muted)' }}>
                {new Date(ev.at).toLocaleTimeString('ko-KR', { hour12: false })}
              </span>
              <span className="break-words" style={{ color }}>
                {ev.text}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
};
