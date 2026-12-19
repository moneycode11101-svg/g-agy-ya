import React, { useState } from 'react';
import type { DeskClientContext } from '../../kernel/client';
import { fmtKo } from '../../utils/formatKo';
import { resumeCancellation, type CompactionHud } from './compactionModel';
import type { HudTokenBarConfig } from './manifest';

export function CompactionTick({ hud }: { hud: CompactionHud }) {
  if (hud.thresholdPct == null || hud.threshold == null) return null;
  return (
    <span
      className="track-tick"
      style={{ left: `${hud.thresholdPct}%`, background: 'var(--accent)', transform: 'translateX(-50%)' }}
      title={`자동 압축 기준: ${hud.threshold.toLocaleString('ko-KR')}토큰`}
    />
  );
}

const flagLabel = (enabled?: boolean) => enabled == null ? '미확인' : enabled ? '켜짐' : '꺼짐';

export function CompactionDetails({ hud }: { hud: CompactionHud }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5 text-[10.5px]" style={{ color: 'var(--muted)' }}>
      <span className="inline-flex items-center gap-1 rounded-md bg-[var(--surface)] px-1.5 py-0.5 text-[var(--fg-soft)]">
        자동 압축 {flagLabel(hud.auto)}
        {hud.threshold != null && <span className="text-[var(--muted)]">· {fmtKo(hud.threshold)}</span>}
        {hud.remaining != null && <span className="text-[var(--muted)]">(잔여 {fmtKo(hud.remaining)})</span>}
      </span>
      {hud.precompute != null && (
        <span className="rounded-md bg-[var(--surface)] px-1.5 py-0.5 text-[var(--fg-soft)]">
          선제 압축 {flagLabel(hud.precompute)}
        </span>
      )}
      <span className="rounded-md bg-[var(--surface)] px-1.5 py-0.5 text-[var(--fg-soft)]">
        유휴 압축 {flagLabel(hud.idle)}
      </span>
    </div>
  );
}

function ResumeAction({ ctx, adapterId, sessionId, at }: {
  ctx: DeskClientContext<HudTokenBarConfig>; adapterId: string; sessionId: string; at: number;
}) {
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const time = new Date(at).toLocaleTimeString('ko-KR', { hourCycle: 'h23', hour: '2-digit', minute: '2-digit' });
  const cancel = async () => {
    if (pending || Date.now() >= at) return;
    setPending(true);
    setFailed(false);
    try {
      const { method, payload } = resumeCancellation(adapterId, sessionId, at);
      if (await ctx.rpc.invoke(method, payload) === false) setFailed(true);
    } catch {
      setFailed(true);
    } finally {
      setPending(false);
    }
  };
  return (
    <span className="inline-flex items-center gap-1.5" style={{ color: 'var(--muted)' }}>
      <span>{time} 자동 재개 예정</span>
      <button
        type="button"
        disabled={pending}
        className="rounded border px-1.5 cursor-pointer hover:bg-[var(--surface)] disabled:opacity-50"
        style={{ borderColor: 'var(--border)', color: 'var(--fg)' }}
        aria-label={`${time} 자동 재개 예약 취소`}
        onClick={() => void cancel()}
      >
        {pending ? '취소 중…' : '취소'}
      </button>
      {failed && <span role="alert" style={{ color: 'var(--danger)' }}>취소 실패</span>}
    </span>
  );
}

export function CompactionNotice({ hud, ctx, adapterId, sessionId, compacting }: {
  hud: CompactionHud; ctx: DeskClientContext<HudTokenBarConfig>; adapterId: string; sessionId: string; compacting?: boolean;
}) {
  const showBadge = hud.imminent && !compacting;
  if (!hud.activity && !showBadge && !hud.resumeAt) return null;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]" aria-live="polite">
      {hud.activity && <span style={{ color: 'var(--accent)' }}>{hud.activity}</span>}
      {showBadge && (
        <span
          className="rounded-full px-2 font-medium"
          style={{ color: 'var(--warn)', background: 'color-mix(in srgb, var(--warn) 12%, transparent)' }}
          title={`자동 압축까지 ${hud.remaining?.toLocaleString('ko-KR')}토큰`}
        >
          곧 자동 압축
        </span>
      )}
      {hud.resumeAt != null && (
        <ResumeAction key={`${adapterId}:${sessionId}:${hud.resumeAt}`} ctx={ctx} adapterId={adapterId} sessionId={sessionId} at={hud.resumeAt} />
      )}
    </div>
  );
}
