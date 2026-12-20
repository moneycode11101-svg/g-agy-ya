import { READONLY_ORCHESTRATOR_FAMILY_ID } from '../agent-agy/readonlyOrchestrator';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  ArrowUpRight,
  BarChart3,
  Check,
  ChevronLeft,
  ChevronRight,
  History,
  Lock,
  RefreshCw,
  Sparkles,
} from 'lucide-react';
import type { QuotaBucket } from '../../shared/types';
import { PI_HARNESS_MODES, piHarnessMode, type PiHarnessMode } from '../../shared/piHarness';
import { fmtAgo, fmtReset, quotaBucketTitle } from '../../utils/formatKo';
import {
  TIER_KO,
  isLowRemainingQuota,
  resolvePlanUpgradeInfo,
  type ModelFamilyGroup,
} from './modelCatalog';

export interface ModelPickerPopoverProps {
  open: boolean;
  anchorRef: React.RefObject<HTMLElement | null>;
  onClose: () => void;
  adapterId?: string;
  planTier?: string | null;
  availableModelsCount: number;
  modelFamilies: ModelFamilyGroup[];
  currentModel: string;
  currentEffort?: string;
  piHarness?: PiHarnessMode;
  onSelectPiHarness?: (mode: PiHarnessMode) => void;
  running?: boolean;
  refreshingModels: boolean;
  modelNotice?: string;
  onRefreshModels: () => void;
  onSelectModel: (modelValue: string, effort?: string) => void;
  onOpenUsage: () => void;
  quotaBuckets?: readonly QuotaBucket[];
  quotaTitle?: string;
  quotaUpdatedAt?: string | null;
  loadingQuota?: boolean;
  onRefreshQuota?: () => void;
  onUpgradePlan?: (url: string) => void;
}

export function PiHarnessPicker({
  adapterId, piHarness, onSelectPiHarness, running, onInteract,
}: Pick<ModelPickerPopoverProps, 'adapterId' | 'piHarness' | 'onSelectPiHarness' | 'running'> & { onInteract?: () => void }) {
  const harnessHintId = React.useId();
  if (adapterId !== 'agent-pi' || !onSelectPiHarness) return null;
  const harness = PI_HARNESS_MODES.find(option => option.id === piHarness) ?? PI_HARNESS_MODES[0];
  return (
    <div
      className="mx-1 px-1.5 pt-0.5 pb-2 mb-1.5 border-b border-[var(--border)]"
      onMouseEnter={onInteract}
      onFocus={onInteract}
    >
      <label className="flex items-center justify-between gap-2 text-[12.5px] font-medium text-[var(--fg)]">
        Pi 작업 모드
        <select
          className="min-w-0 rounded-lg px-2 py-1 text-[12px] bg-[var(--surface)] cursor-pointer"
          aria-describedby={harnessHintId}
          value={harness.id}
          onChange={event => onSelectPiHarness(piHarnessMode(event.currentTarget.value))}
        >
          {PI_HARNESS_MODES.map(option => (
            <option key={option.id} value={option.id}>
              {option.label}{option.id === 'efficiency' ? ' (기본)' : ''}
            </option>
          ))}
        </select>
      </label>
      <p id={harnessHintId} className="mt-1 text-[11.5px] leading-snug text-[var(--muted)] break-keep">
        {harness.description}
        {running && ' 진행 중인 답변과 조정에는 기존 모드가 유지됩니다.'}
      </p>
    </div>
  );
}

const MAIN_WIDTH = 300;
const SUB_WIDTH = 184;
const SUB_GAP = 6;
const VIEWPORT_PAD = 10;

interface MainPos {
  left: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
  maxListHeight: number;
}

export function modelMenuPosition(r: Pick<DOMRect, 'left' | 'top' | 'bottom'>, vw: number, vh: number,
  chromeHeight: number): MainPos {
  const width = Math.min(MAIN_WIDTH, vw - VIEWPORT_PAD * 2);
  const left = Math.max(VIEWPORT_PAD, Math.min(r.left, vw - width - VIEWPORT_PAD));
  const above = r.top - 8 - VIEWPORT_PAD;
  const below = vh - r.bottom - 8 - VIEWPORT_PAD;
  const openBelow = above < chromeHeight + 150 && below > above;
  const maxHeight = Math.max(0, openBelow ? below : above);
  const maxListHeight = Math.min(440, Math.max(80, maxHeight - chromeHeight));
  return {
    left, maxHeight, maxListHeight,
    ...(openBelow ? { top: r.bottom + 8 } : { bottom: vh - r.top + 8 }),
  };
}

interface SubPos {
  left: number;
  top: number;
  side: 'right' | 'left';
  inlineMode: boolean;
}

export const ModelPickerPopover: React.FC<ModelPickerPopoverProps> = ({
  open,
  anchorRef,
  onClose,
  adapterId = 'agent-agy',
  planTier,
  availableModelsCount,
  modelFamilies,
  currentModel,
  currentEffort,
  piHarness,
  onSelectPiHarness,
  running,
  refreshingModels,
  modelNotice,
  onRefreshModels,
  onSelectModel,
  onOpenUsage,
  quotaBuckets = [],
  quotaTitle = '사용 한도',
  quotaUpdatedAt,
  loadingQuota = false,
  onRefreshQuota,
  onUpgradePlan,
}) => {
  const planInfo = useMemo(
    () => resolvePlanUpgradeInfo(adapterId, planTier),
    [adapterId, planTier]
  );

  const { latestFamilies, upgradeFamilies, legacyFamilies } = useMemo(() => {
    const latest: ModelFamilyGroup[] = [];
    const upgrade: ModelFamilyGroup[] = [];
    const legacy: ModelFamilyGroup[] = [];
    for (const fam of modelFamilies) {
      if (fam.requiresUpgrade) upgrade.push(fam);
      else if (fam.isLegacy) legacy.push(fam);
      else latest.push(fam);
    }
    if (latest.length === 0 && upgrade.length === 0) {
      return {
        latestFamilies: modelFamilies,
        upgradeFamilies: [] as ModelFamilyGroup[],
        legacyFamilies: [] as ModelFamilyGroup[],
      };
    }
    return { latestFamilies: latest, upgradeFamilies: upgrade, legacyFamilies: legacy };
  }, [modelFamilies]);

  const lowQuotaInfo = useMemo(() => {
    let minRemPct: number | null = null;
    let lowCount = 0;
    for (const b of quotaBuckets) {
      if (b.remainingFraction == null || !Number.isFinite(b.remainingFraction)) continue;
      const remPct = Math.min(100, Math.max(0, Math.round(b.remainingFraction * 100)));
      if (minRemPct == null || remPct < minRemPct) minRemPct = remPct;
      if (isLowRemainingQuota(b.remainingFraction)) lowCount += 1;
    }
    return { hasLow: lowCount > 0, lowCount, minRemPct };
  }, [quotaBuckets]);

  const hasLegacySection = legacyFamilies.length > 0;
  const pi = adapterId === 'agent-pi';
  const modeHint = (effort?: string) => {
    if (effort === 'persistent') return '장기 작업 · 시간 예산 자동 갱신';
    if (effort === 'ultra' && pi) return '독립 검토 최대 2회 · 추가 사용';
    if (effort === 'ultra' && adapterId === 'agent-codex') return '필요할 때 작업 자동 위임';
  };

  const activeModelFamily = useMemo(() => {
    if (currentModel && currentModel !== 'default') {
      const exact = modelFamilies.find((f) => f.variants.some((v) => v.value === currentModel));
      if (exact) return exact;
      const byResolved = modelFamilies.find((f) => f.resolvedModel === currentModel);
      if (byResolved) return byResolved;
      return null;
    }
    return modelFamilies.find((f) => f.isDefault) || modelFamilies[0] || null;
  }, [modelFamilies, currentModel]);

  const selectedLegacyFamily = useMemo(
    () =>
      activeModelFamily && legacyFamilies.some((f) => f.id === activeModelFamily.id)
        ? activeModelFamily
        : null,
    [activeModelFamily, legacyFamilies]
  );

  const resolveEffectiveEffort = useCallback(
    (fam: ModelFamilyGroup): string => {
      if (!fam.defaultVariantEffort) return '';
      const raw = currentEffort && currentEffort !== 'default' ? currentEffort.toLowerCase() : '';
      if (raw && (pi || fam.variants.some((v) => v.effort === raw))) return raw;
      return fam.defaultVariantEffort || fam.variants[0]?.effort || '';
    },
    [currentEffort, pi]
  );

  const [viewMode, setViewMode] = useState<'latest' | 'legacy' | 'usage'>('latest');
  const [slideDir, setSlideDir] = useState<'in' | 'back' | null>(null);
  const [activeFamilyId, setActiveFamilyId] = useState<string | null>(null);
  const [mainPos, setMainPos] = useState<MainPos | null>(null);
  const [subPos, setSubPos] = useState<SubPos | null>(null);

  const mainMenuRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const submenuRef = useRef<HTMLDivElement | null>(null);
  const rowRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const wasOpenRef = useRef(false);

  const isLegacyView = viewMode === 'legacy' && hasLegacySection;
  const isUsageView = viewMode === 'usage';
  const visibleFamilies = isLegacyView ? legacyFamilies : latestFamilies;

  const openUsageView = useCallback(() => {
    setViewMode('usage');
    setSlideDir('in');
    setActiveFamilyId(null);
  }, []);

  const openLegacyView = useCallback(() => {
    if (!hasLegacySection) return;
    setViewMode('legacy');
    setSlideDir('in');
    const nextFam =
      selectedLegacyFamily && selectedLegacyFamily.variants.length > 1
        ? selectedLegacyFamily.id
        : legacyFamilies.find((f) => f.variants.length > 1)?.id || null;
    setActiveFamilyId(nextFam);
  }, [hasLegacySection, legacyFamilies, selectedLegacyFamily]);

  const backToLatestView = useCallback(() => {
    setViewMode('latest');
    setSlideDir('back');
    const isActiveInLatest =
      activeModelFamily && latestFamilies.some((f) => f.id === activeModelFamily.id);
    const nextFam =
      isActiveInLatest && activeModelFamily.variants.length > 1
        ? activeModelFamily.id
        : latestFamilies.find((f) => f.variants.length > 1)?.id || null;
    setActiveFamilyId(nextFam);
  }, [activeModelFamily, latestFamilies]);

  // Initialize view & hovered/active family ONLY when popover transitions closed -> open
  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setViewMode('latest');
      setSlideDir(null);
      const isActiveInLatest =
        activeModelFamily && latestFamilies.some((f) => f.id === activeModelFamily.id);
      const defaultFam =
        isActiveInLatest && activeModelFamily.variants.length > 1
          ? activeModelFamily.id
          : latestFamilies.find((f) => f.variants.length > 1)?.id || null;
      setActiveFamilyId(defaultFam);
    }
    wasOpenRef.current = open;
  }, [open, activeModelFamily, latestFamilies]);

  const expandedFamily = useMemo(() => {
    if (!activeFamilyId || isUsageView) return null;
    const fam = visibleFamilies.find((f) => f.id === activeFamilyId) || visibleFamilies[0];
    return fam && fam.variants.length > 1 ? fam : null;
  }, [activeFamilyId, isUsageView, visibleFamilies]);

  const computeMainPosition = useCallback(() => {
    const anchor = anchorRef.current;
    if (!anchor) return;
    const r = anchor.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    // Reserve space for header, optional '이전 모델' row, plan footer & borders inside the popover
    const chromeHeight =
      (hasLegacySection && !isLegacyView && !isUsageView ? 148 : 104) +
      (planInfo.hasUpgrade && !isLegacyView && !isUsageView ? 42 : 0);
    setMainPos(modelMenuPosition(r, vw, vh, chromeHeight));
  }, [anchorRef, hasLegacySection, isLegacyView, isUsageView, planInfo.hasUpgrade]);

  const computeSubPosition = useCallback(() => {
    if (!open || !expandedFamily) {
      setSubPos(null);
      return;
    }
    const mainEl = mainMenuRef.current;
    if (!mainEl) return;

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const mainRect = mainEl.getBoundingClientRect();

    const canFitRight = mainRect.right + SUB_GAP + SUB_WIDTH <= vw - VIEWPORT_PAD;
    const canFitLeft = mainRect.left - SUB_GAP - SUB_WIDTH >= VIEWPORT_PAD;

    if (!canFitRight && !canFitLeft) {
      setSubPos({ left: 0, top: 0, side: 'right', inlineMode: true });
      return;
    }

    const side: 'right' | 'left' = canFitRight ? 'right' : 'left';
    const left = side === 'right' ? mainRect.right + SUB_GAP : mainRect.left - SUB_GAP - SUB_WIDTH;

    const rowEl = rowRefs.current.get(expandedFamily.id);
    const listEl = listRef.current;
    const rowRect = rowEl?.getBoundingClientRect();
    const listRect = listEl?.getBoundingClientRect();

    let anchorTop = mainRect.top + 36;
    if (rowRect) {
      if (listRect) {
        anchorTop = Math.max(listRect.top, Math.min(rowRect.top, listRect.bottom - rowRect.height));
      } else {
        anchorTop = rowRect.top;
      }
    }

    // Offset by -6px (p-1.5) so submenu's first block aligns flush with the hovered row
    const desiredTop = anchorTop - 6;
    const estimatedH = 48 + expandedFamily.variants.length * 32 + 12;
    const measuredH = submenuRef.current?.offsetHeight || estimatedH;
    const top = Math.max(VIEWPORT_PAD, Math.min(desiredTop, vh - measuredH - VIEWPORT_PAD));

    setSubPos({ left, top, side, inlineMode: false });
  }, [open, expandedFamily]);

  // Measure main menu synchronously before paint
  useLayoutEffect(() => {
    if (!open) {
      setMainPos(null);
      setSubPos(null);
      return;
    }
    computeMainPosition();
  }, [open, computeMainPosition, visibleFamilies.length, isLegacyView]);

  // Hovering a different row must not scroll a long catalog back to its first row.
  useLayoutEffect(() => {
    if (open && listRef.current) listRef.current.scrollTop = 0;
  }, [open, isLegacyView]);

  useLayoutEffect(() => {
    if (!open || !mainPos) return;
    computeSubPosition();
  }, [open, mainPos, expandedFamily, isLegacyView, computeSubPosition, modelNotice, piHarness, running]);

  // Clamp submenu top against its actual rendered height on initial mount
  useLayoutEffect(() => {
    if (!open || !subPos || subPos.inlineMode) return;
    const el = submenuRef.current;
    if (!el) return;
    const actualH = el.offsetHeight;
    const maxTop = Math.max(VIEWPORT_PAD, window.innerHeight - actualH - VIEWPORT_PAD);
    if (subPos.top > maxTop) {
      setSubPos((prev) => (prev && prev.top > maxTop ? { ...prev, top: maxTop } : prev));
    }
  }, [open, subPos, expandedFamily]);

  // Keep positions accurate on window resize and dismiss on outside mousedown / Escape
  useEffect(() => {
    if (!open) return;

    const onResize = () => {
      computeMainPosition();
      computeSubPosition();
    };
    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (mainMenuRef.current?.contains(target)) return;
      if (submenuRef.current?.contains(target)) return;
      if (anchorRef.current?.contains(target)) return;
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if ((isLegacyView || isUsageView) && (e.key === 'ArrowLeft' || e.key === 'Backspace')) {
        e.preventDefault();
        backToLatestView();
      }
    };

    window.addEventListener('resize', onResize);
    window.addEventListener('mousedown', onMouseDown, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('mousedown', onMouseDown, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open, anchorRef, onClose, isLegacyView, isUsageView, backToLatestView, computeMainPosition, computeSubPosition]);

  if (!open || !mainPos) return null;

  const isInlineMode = Boolean(subPos?.inlineMode);
  const slideAnimClass =
    slideDir === 'in'
      ? 'model-picker-slide-in'
      : slideDir === 'back'
        ? 'model-picker-slide-back'
        : '';
  const selectedLegacyChipLabel = selectedLegacyFamily
    ? selectedLegacyFamily.name.replace(/^Claude\s+/i, '').replace(/^Gemini\s+/i, '')
    : '';

  return createPortal(
    <>
      {/* 메인 모델 패밀리 목록 (최신 모델 / 이전 모델 드릴다운 전환) */}
      <div
        ref={mainMenuRef}
        onClick={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        className="fixed z-[120] rounded-2xl border p-1.5 select-none overflow-hidden"
        style={{
          left: mainPos.left,
          top: mainPos.top,
          bottom: mainPos.bottom,
          maxHeight: mainPos.maxHeight,
          overflowY: 'auto',
          width: Math.min(MAIN_WIDTH, window.innerWidth - VIEWPORT_PAD * 2),
          background: 'var(--card)',
          borderColor: 'var(--border)',
          boxShadow: 'var(--shadow-popover)',
        }}
      >
        <div key={isUsageView ? 'usage' : isLegacyView ? 'legacy' : 'latest'} className={slideAnimClass}>
          {isUsageView ? (
            <>
              <div
                className="px-1 py-1 mb-1.5 border-b flex items-center justify-between gap-2"
                style={{ borderColor: 'var(--border)' }}
              >
                <button
                  type="button"
                  onClick={backToLatestView}
                  className="inline-flex items-center gap-1 px-1.5 py-1 rounded-lg text-[12px] font-semibold cursor-pointer hover:bg-[var(--surface)] transition-colors"
                  style={{ color: 'var(--fg)' }}
                >
                  <ChevronLeft size={13} />
                  <span>사용량 보기</span>
                </button>
                <div className="flex items-center gap-1 pr-1">
                  {onRefreshQuota && (
                    <button
                      type="button"
                      onClick={onRefreshQuota}
                      className="p-1 rounded-md hover:bg-[var(--surface)] cursor-pointer"
                      style={{ color: 'var(--muted)' }}
                      title="사용량 새로고침"
                      aria-label="사용량 새로고침"
                    >
                      <RefreshCw size={11} className={loadingQuota ? 'animate-spin' : ''} />
                    </button>
                  )}
                </div>
              </div>

              <div className="px-1.5 py-1 space-y-2.5 overflow-y-auto scroll-thin" style={{ maxHeight: mainPos.maxListHeight }}>
                <div className="flex items-center justify-between px-1 text-[11px]" style={{ color: 'var(--muted)' }}>
                  <span className="font-medium" style={{ color: 'var(--fg-soft)' }}>
                    {quotaTitle}
                  </span>
                  <span>
                    {quotaUpdatedAt ? fmtAgo(Date.parse(quotaUpdatedAt)) || '방금' : '실시간'}
                  </span>
                </div>

                {quotaBuckets.length > 0 ? (
                  <div className="space-y-2">
                    {quotaBuckets.map((b) => {
                      const remPct =
                        b.remainingFraction != null && Number.isFinite(b.remainingFraction)
                          ? Math.min(100, Math.max(0, Math.round(b.remainingFraction * 100)))
                          : null;
                      const low = isLowRemainingQuota(b.remainingFraction);
                      const reset = fmtReset(b.resetInSeconds, b.resetTime);
                      return (
                        <div
                          key={b.id}
                          className="rounded-xl border px-2.5 py-2 space-y-1.5"
                          style={{
                            background: low
                              ? 'color-mix(in srgb, var(--danger) 8%, var(--surface))'
                              : 'var(--surface)',
                            borderColor: low
                              ? 'color-mix(in srgb, var(--danger) 36%, var(--border))'
                              : 'var(--border)',
                          }}
                        >
                          <div className="flex items-center justify-between gap-2 text-[11.5px]">
                            <span className="font-medium truncate" style={{ color: 'var(--fg)' }}>
                              {quotaBucketTitle(b)}
                            </span>
                            <span
                              className="inline-flex items-center gap-1 shrink-0 font-semibold num"
                              style={{ color: low ? 'var(--danger)' : 'var(--fg)' }}
                            >
                              {low && <AlertTriangle size={11} />}
                              <span>{remPct != null ? `${remPct}% 남음` : '미측정'}</span>
                            </span>
                          </div>
                          {remPct != null && (
                            <div className="track h-[6px]">
                              <div
                                className="track-fill"
                                style={{
                                  width: remPct === 0 ? '0%' : `${remPct}%`,
                                  minWidth: remPct > 0 ? '4px' : '0px',
                                  background: low ? 'var(--danger)' : 'var(--accent)',
                                }}
                              />
                            </div>
                          )}
                          <div className="flex items-center justify-between text-[10.5px]" style={{ color: 'var(--muted)' }}>
                            <span>
                              {low ? '잔여 20% 이하 · 한도 주의' : '여유'}
                            </span>
                            <span className="num">{reset ? `${reset} 초기화` : '대기'}</span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div
                    className="rounded-xl border border-dashed px-3 py-4 text-center text-[11.5px]"
                    style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}
                  >
                    {loadingQuota ? '사용량 정보를 불러오는 중…' : '표시할 사용량 데이터가 아직 없습니다.'}
                  </div>
                )}

                {lowQuotaInfo.hasLow && planInfo.hasUpgrade && planInfo.upgradeUrl && (
                  <div
                    className="rounded-xl border px-2.5 py-2 space-y-1.5"
                    style={{
                      background: 'color-mix(in srgb, var(--warn) 10%, var(--card))',
                      borderColor: 'color-mix(in srgb, var(--warn) 38%, var(--border))',
                    }}
                  >
                    <div className="text-[11.5px] font-semibold" style={{ color: 'var(--fg)' }}>
                      쿼타가 20% 이하로 남았습니다
                    </div>
                    <div className="text-[11px]" style={{ color: 'var(--muted)' }}>
                      현재 플랜({planInfo.planLabel})에서 상위 플랜으로 업그레이드하면 더 높은 한도를 사용할 수 있습니다.
                    </div>
                    <button
                      type="button"
                      onClick={() => onUpgradePlan?.(planInfo.upgradeUrl!)}
                      className="w-full mt-1 px-2.5 py-1.5 rounded-lg text-[11.5px] font-semibold cursor-pointer inline-flex items-center justify-center gap-1 hover:opacity-90"
                      style={{ background: 'var(--accent)', color: '#fff' }}
                    >
                      <Sparkles size={11} />
                      <span>{planInfo.upgradeLabel}</span>
                      <ArrowUpRight size={11} />
                    </button>
                  </div>
                )}
              </div>

              <div className="border-t mt-2 pt-1.5" style={{ borderColor: 'var(--border)' }}>
                <button
                  type="button"
                  onClick={onOpenUsage}
                  className="w-full text-left px-2.5 py-1.5 rounded-xl text-[12px] cursor-pointer hover:bg-[var(--surface)] flex items-center justify-between gap-2"
                  style={{ color: 'var(--accent)' }}
                >
                  <span className="inline-flex items-center gap-2 font-medium">
                    <BarChart3 size={13} />
                    <span>전체 토큰 밴드 보드 열기</span>
                  </span>
                  <ArrowUpRight size={13} />
                </button>
              </div>
            </>
          ) : isLegacyView ? (
            <div
              className="px-1 py-1 mb-1 border-b flex items-center justify-between gap-2"
              style={{ borderColor: 'var(--border)' }}
            >
              <button
                type="button"
                onClick={backToLatestView}
                className="inline-flex items-center gap-1 px-1.5 py-1 rounded-lg text-[12px] font-semibold cursor-pointer hover:bg-[var(--surface)] transition-colors"
                style={{ color: 'var(--fg)' }}
              >
                <ChevronLeft size={13} />
                <span>이전 모델</span>
              </button>
              <div className="flex items-center gap-1 pr-1">
                <span className="text-[10.5px] font-mono" style={{ color: 'var(--muted)' }}>
                  {legacyFamilies.length}개
                </span>
                <button
                  type="button"
                  onClick={onRefreshModels}
                  className="p-1 rounded-md hover:bg-[var(--surface)] cursor-pointer"
                  style={{ color: 'var(--muted)' }}
                  title="모델 목록 새로고침"
                  aria-label="모델 목록 새로고침"
                >
                  <RefreshCw size={11} className={refreshingModels ? 'animate-spin' : ''} />
                </button>
              </div>
            </div>
          ) : (
            <div className="px-2.5 py-1.5 flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold" style={{ color: 'var(--muted)' }}>
                {modelNotice || (pi && refreshingModels ? '구독 모델 확인 중…' : hasLegacySection ? '최신 모델' : '모델')}
              </span>
              <div className="flex items-center gap-1">
                <span className="text-[10px] font-mono" style={{ color: 'var(--muted)' }}>
                  {hasLegacySection
                    ? `${latestFamilies.length}/${modelFamilies.length}`
                    : `${availableModelsCount}개`}
                </span>
                <button
                  type="button"
                  onClick={onRefreshModels}
                  className="p-1 rounded-md hover:bg-[var(--surface)] cursor-pointer"
                  style={{ color: 'var(--muted)' }}
                  title="모델 목록 새로고침"
                  aria-label="모델 목록 새로고침"
                >
                  <RefreshCw size={11} className={refreshingModels ? 'animate-spin' : ''} />
                </button>
              </div>
            </div>
          )}

          {!isUsageView && (
            <div
              ref={listRef}
              onScroll={computeSubPosition}
              className="space-y-0.5 overflow-y-auto scroll-thin"
              style={{ maxHeight: mainPos.maxListHeight }}
            >
              {!isLegacyView && (
                <PiHarnessPicker adapterId={adapterId} piHarness={piHarness} running={running}
                  onSelectPiHarness={onSelectPiHarness} onInteract={isInlineMode ? undefined : () => setActiveFamilyId(null)} />
              )}
              {pi && !visibleFamilies.length && <p className="px-2.5 py-2 text-xs text-[var(--muted)]">
                이 계정에서 사용할 수 있는 Pi 모델이 없습니다.
              </p>}
              {visibleFamilies.map((fam) => {
              const isSelectedFamily = activeModelFamily?.id === fam.id;
              const effectiveEffort = resolveEffectiveEffort(fam);
              const activeVariant = isSelectedFamily
                ? fam.defaultVariantEffort
                  ? fam.variants.find((v) => v.effort === effectiveEffort) || fam.variants[0]
                  : fam.variants.find((v) => v.value === currentModel)
                : undefined;
              const isExpanded = expandedFamily?.id === fam.id;
              const hasMultiple = fam.variants.length > 1;
              const shownTier = fam.defaultVariantEffort
                ? isSelectedFamily && effectiveEffort
                  ? TIER_KO[effectiveEffort] || effectiveEffort
                  : ''
                : activeVariant?.tierLabel ||
                  fam.variants.find((v) => v.value === fam.defaultVariantValue)?.tierLabel ||
                  '';

              return (
                <div key={fam.id} className="space-y-1">
                  <button
                    ref={(el) => {
                      if (el) rowRefs.current.set(fam.id, el);
                      else rowRefs.current.delete(fam.id);
                    }}
                    type="button"
                    onMouseEnter={() => {
                      if (hasMultiple) setActiveFamilyId(fam.id);
                      else setActiveFamilyId(null);
                    }}
                    onClick={() => {
                      if (hasMultiple && fam.id === READONLY_ORCHESTRATOR_FAMILY_ID) {
                        setActiveFamilyId(fam.id);
                      } else if (!hasMultiple || !isInlineMode) {
                        const keep = isSelectedFamily && fam.variants.some(v => v.effort === effectiveEffort);
                        onSelectModel(fam.defaultVariantValue, keep ? effectiveEffort : fam.defaultVariantEffort);
                      } else {
                        setActiveFamilyId(isExpanded ? null : fam.id);
                      }
                    }}
                    title={fam.description || undefined}
                    className="w-full text-left px-2.5 py-1.5 rounded-xl text-[12.5px] cursor-pointer transition-colors flex items-center justify-between gap-2"
                    style={{
                      background: isExpanded
                        ? 'var(--surface-active)'
                        : isSelectedFamily
                          ? 'var(--surface)'
                          : undefined,
                      color: 'var(--fg)',
                    }}
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span
                        className="truncate"
                        style={{ fontWeight: isSelectedFamily ? 600 : 450 }}
                      >
                        {fam.name}
                      </span>
                      {shownTier && (
                        <span className="text-[11.5px] shrink-0" style={{ color: 'var(--muted)' }}>
                          {shownTier}
                        </span>
                      )}
                      {fam.badge && !(pi && fam.badge.label === '최신') && (
                        <span
                          className="text-[10px] px-1.5 py-[1px] rounded-full shrink-0"
                          style={{
                            background:
                              fam.badge.tone === 'warn'
                                ? 'color-mix(in srgb, var(--warn) 12%, var(--surface))'
                                : 'var(--surface)',
                            color: fam.badge.tone === 'warn' ? 'var(--warn)' : 'var(--muted)',
                          }}
                        >
                          {fam.badge.label}
                        </span>
                      )}
                    </div>
                    <span className="shrink-0 flex items-center gap-1" style={{ color: 'var(--muted)' }}>
                      {isSelectedFamily && <Check size={13} style={{ color: 'var(--fg)' }} />}
                      {hasMultiple && <ChevronRight size={13} />}
                    </span>
                  </button>

                  {/* 초소형 창(좌우 공간 모두 부족할 때)용 인라인 티어 선택 바 */}
                  {isInlineMode && hasMultiple && isExpanded && (
                    <div className="flex flex-wrap gap-1 px-2.5 pb-1.5">
                      {fam.variants.map((v) => {
                        const active =
                          isSelectedFamily &&
                          (fam.defaultVariantEffort
                            ? v.effort === effectiveEffort
                            : currentModel === v.value);
                        return (
                          <button
                            key={v.key}
                            type="button"
                            title={modeHint(v.effort)}
                            aria-pressed={active}
                            onClick={() => onSelectModel(v.value, v.effort)}
                            className="px-2 py-0.5 rounded-md text-[11px] cursor-pointer transition-colors"
                            style={{
                              background: active ? 'var(--fg)' : 'var(--surface)',
                              color: active ? 'var(--bg)' : 'var(--fg-soft)',
                              fontWeight: active ? 600 : 400,
                            }}
                          >
                            {v.tierLabel || v.rawLabel}
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
              })}

              {/* 현재 플랜에 포함되지 않은 모델 업그레이드 안내 그룹 */}
              {!isLegacyView && upgradeFamilies.length > 0 && (
                <div className="pt-2 mt-1.5 border-t space-y-1" style={{ borderColor: 'var(--border)' }}>
                  <div className="px-2.5 py-0.5 flex items-center justify-between gap-2 text-[10.5px]">
                    <span className="inline-flex items-center gap-1 font-semibold" style={{ color: 'var(--muted)' }}>
                      <Lock size={10} />
                      <span>업그레이드 시 사용 가능</span>
                    </span>
                    {planInfo.hasUpgrade && planInfo.upgradeUrl && (
                      <button
                        type="button"
                        onClick={() => onUpgradePlan?.(planInfo.upgradeUrl!)}
                        className="font-semibold cursor-pointer hover:underline"
                        style={{ color: 'var(--accent)' }}
                      >
                        {planInfo.upgradeLabel}
                      </button>
                    )}
                  </div>
                  {upgradeFamilies.map((fam) => (
                    <button
                      key={`upgrade:${fam.id}`}
                      type="button"
                      onMouseEnter={() => setActiveFamilyId(null)}
                      onClick={() => {
                        if (planInfo.hasUpgrade && planInfo.upgradeUrl) {
                          onUpgradePlan?.(planInfo.upgradeUrl);
                        }
                      }}
                      className="w-full text-left px-2.5 py-1.5 rounded-xl text-[12px] cursor-pointer hover:bg-[var(--surface)] flex items-center justify-between gap-2 opacity-75"
                      style={{ color: 'var(--fg-soft)' }}
                      title={
                        fam.requiredPlan
                          ? `${fam.requiredPlan} 이상 플랜에서 사용 가능`
                          : '플랜 업그레이드 시 사용 가능'
                      }
                    >
                      <span className="truncate">{fam.name}</span>
                      <span
                        className="text-[10px] px-1.5 py-[1px] rounded-full shrink-0"
                        style={{
                          background: 'color-mix(in srgb, var(--accent) 12%, var(--surface))',
                          color: 'var(--accent)',
                        }}
                      >
                        {fam.requiredPlan || '업그레이드'}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {!isUsageView && !isLegacyView && hasLegacySection && (
            <div className="border-t mt-1.5 pt-1.5" style={{ borderColor: 'var(--border)' }}>
              <button
                type="button"
                onMouseEnter={() => setActiveFamilyId(null)}
                onClick={openLegacyView}
                className="w-full text-left px-2.5 py-1.5 rounded-xl text-[12.5px] cursor-pointer hover:bg-[var(--surface)] transition-colors flex items-center justify-between gap-2"
                style={{
                  background: selectedLegacyFamily ? 'var(--surface)' : undefined,
                  color: 'var(--fg)',
                }}
              >
                <span className="inline-flex items-center gap-2 min-w-0">
                  <History size={13} className="shrink-0" style={{ color: 'var(--muted)' }} />
                  <span style={{ fontWeight: selectedLegacyFamily ? 600 : 500 }}>이전 모델</span>
                </span>
                <span className="inline-flex items-center gap-1.5 shrink-0" style={{ color: 'var(--muted)' }}>
                  {selectedLegacyFamily ? (
                    <span
                      className="text-[10.5px] px-1.5 py-[1px] rounded-full truncate max-w-[116px]"
                      style={{
                        background: 'color-mix(in srgb, var(--accent) 14%, transparent)',
                        color: 'var(--accent)',
                        fontWeight: 600,
                      }}
                    >
                      {selectedLegacyChipLabel}
                    </span>
                  ) : (
                    <span className="text-[11px] font-mono">{legacyFamilies.length}개</span>
                  )}
                  <ChevronRight size={13} />
                </span>
              </button>
            </div>
          )}

          {!isUsageView && !isLegacyView && pi && (
            <div className="border-t mt-1.5 pt-1.5" style={{ borderColor: 'var(--border)' }}>
              <button type="button" onClick={onOpenUsage} onMouseEnter={() => setActiveFamilyId(null)}
                className="w-full flex items-center gap-2 px-2.5 py-2 rounded-xl text-[12px] cursor-pointer hover:bg-[var(--surface)]"
                style={{ color: 'var(--fg-soft)' }}>
                <BarChart3 size={13} /><span>대화 사용량</span>
              </button>
            </div>
          )}
          {!isUsageView && !isLegacyView && !pi && (
            <div className="border-t mt-1.5 pt-1.5 space-y-1" style={{ borderColor: 'var(--border)' }}>
              <button
                type="button"
                onMouseEnter={() => setActiveFamilyId(null)}
                onClick={openUsageView}
                className="w-full text-left px-2.5 py-1.5 rounded-xl text-[12px] cursor-pointer hover:bg-[var(--surface)] flex items-center justify-between gap-2"
                style={{ color: lowQuotaInfo.hasLow ? 'var(--danger)' : 'var(--fg-soft)' }}
              >
                <span className="inline-flex items-center gap-2">
                  <BarChart3
                    size={13}
                    style={{ color: lowQuotaInfo.hasLow ? 'var(--danger)' : 'var(--muted)' }}
                  />
                  <span style={{ fontWeight: lowQuotaInfo.hasLow ? 600 : 400 }}>사용량 보기</span>
                </span>
                <span className="inline-flex items-center gap-1.5 shrink-0">
                  {lowQuotaInfo.hasLow && lowQuotaInfo.minRemPct != null && (
                    <span
                      className="text-[10px] px-1.5 py-[1px] rounded-full font-semibold num"
                      style={{
                        background: 'color-mix(in srgb, var(--danger) 14%, transparent)',
                        color: 'var(--danger)',
                      }}
                    >
                      남음 {lowQuotaInfo.minRemPct}%
                    </span>
                  )}
                  <ChevronRight size={13} style={{ color: 'var(--muted)' }} />
                </span>
              </button>

              {planInfo.hasUpgrade && planInfo.planLabel && planInfo.upgradeUrl && (
                <div
                  className="px-2.5 py-1.5 rounded-xl flex items-center justify-between gap-2 text-[11px]"
                  style={{ background: 'var(--surface)' }}
                >
                  <span className="truncate" style={{ color: 'var(--muted)' }}>
                    플랜 · <strong style={{ color: 'var(--fg)' }}>{planInfo.planLabel}</strong>
                  </span>
                  <button
                    type="button"
                    onClick={() => onUpgradePlan?.(planInfo.upgradeUrl!)}
                    className="inline-flex items-center gap-0.5 px-2 py-0.5 rounded-lg text-[11px] font-semibold cursor-pointer hover:opacity-90 shrink-0"
                    style={{ background: 'var(--accent)', color: '#fff' }}
                  >
                    <span>{planInfo.upgradeLabel}</span>
                    <ArrowUpRight size={10} />
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* 호버/선택된 행에 맞춰 정렬되는 플로팅 서브메뉴 (패인 overflow-hidden에 잘리지 않음) */}
      {expandedFamily && subPos && !subPos.inlineMode && (
        <div
          ref={submenuRef}
          onClick={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
          className="fixed z-[121] rounded-2xl border p-1.5 space-y-0.5 select-none"
          style={{
            left: subPos.left,
            top: subPos.top,
            width: SUB_WIDTH,
            background: 'var(--card)',
            borderColor: 'var(--border)',
            boxShadow: 'var(--shadow-popover)',
          }}
        >
          {/* 메인 메뉴와 서브메뉴 사이 간격 호버 브리지 */}
          <div
            aria-hidden="true"
            className="absolute top-0 bottom-0"
            style={
              subPos.side === 'right'
                ? { left: -SUB_GAP - 2, width: SUB_GAP + 4 }
                : { right: -SUB_GAP - 2, width: SUB_GAP + 4 }
            }
          />

          <div className="px-2.5 py-1">
            <div className="text-[11px] font-semibold truncate" style={{ color: 'var(--fg)' }}>
              {expandedFamily.name}
            </div>
            <div className="text-[10px]" style={{ color: 'var(--muted)' }}>
              {expandedFamily.id === READONLY_ORCHESTRATOR_FAMILY_ID ? '추론 강도 (읽기·위임 전담)' :
                expandedFamily.id === 'orchestrator' ? '백엔드 모델 선택' :
                expandedFamily.variants.some(v => modeHint(v.effort)) ? '추론 강도 및 모드' : '추론 강도 선택'}
            </div>
          </div>

          <div className="space-y-0.5 overflow-y-auto scroll-thin" style={{ maxHeight: 'calc(100vh - 80px)' }}>
          {expandedFamily.variants.map((v) => {
            const hint = modeHint(v.effort);
            const isExpandedSelected = activeModelFamily?.id === expandedFamily.id;
            const expandedEffectiveEffort = resolveEffectiveEffort(expandedFamily);
            const active =
              isExpandedSelected &&
              (expandedFamily.defaultVariantEffort
                ? v.effort === expandedEffectiveEffort
                : currentModel === v.value);
            return (
              <button
                key={v.key}
                type="button"
                aria-pressed={active}
                onClick={() => onSelectModel(v.value, v.effort)}
                className="w-full text-left px-2.5 py-1.5 rounded-xl text-xs cursor-pointer transition-colors hover:bg-[var(--surface)] flex items-center justify-between gap-2"
                style={{
                  background: active ? 'var(--surface-active)' : undefined,
                  fontWeight: active ? 600 : 400,
                  color: 'var(--fg)',
                }}
              >
                <span className="min-w-0">
                  <span className="block truncate">{v.tierLabel || v.rawLabel}</span>
                  {hint && <span className="block text-[10px] leading-4 font-normal text-[var(--muted)]">{hint}</span>}
                </span>
                {active && <Check size={12} className="shrink-0" />}
              </button>
            );
          })}
          </div>
        </div>
      )}
    </>,
    document.body
  );
};
