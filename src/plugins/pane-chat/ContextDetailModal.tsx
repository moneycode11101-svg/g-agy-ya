import React, { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import type { SessionMetrics } from '../../shared/types';
import { fmtKo } from '../../utils/formatKo';

export interface ContextCategoryItem {
  readonly label: string;
  readonly meta?: string;
}

export interface ContextCategory {
  readonly id: string;
  readonly name: string;
  readonly count: number;
  readonly color: string;
  readonly estTokens: number;
  readonly pct: number;
  readonly items: readonly ContextCategoryItem[];
}

export interface ContextDetailModalProps {
  metrics?: SessionMetrics;
  categories: readonly ContextCategory[];
  turnsCount: number;
  onClose: () => void;
}

export const ContextDetailModal: React.FC<ContextDetailModalProps> = ({
  metrics,
  categories,
  turnsCount,
  onClose,
}) => {
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [onClose]);

  const currentContext = metrics?.currentContext ?? 0;
  const contextWindow = metrics?.contextWindow ?? 0;
  const usedPct =
    currentContext > 0 && contextWindow > 0
      ? Math.min(100, (currentContext / contextWindow) * 100)
      : metrics?.usedPct ?? 0;

  // Build 16x8 = 128 waffle cells proportional to category percentages
  const waffleCells = useMemo(() => {
    const cells: Array<{ catId: string | null; color: string; name: string }> = [];
    for (const cat of categories) {
      if (cat.count <= 0 && cat.estTokens <= 0) continue;
      const cellCount =
        cat.pct > 0
          ? Math.max(1, Math.round((cat.pct / 100) * 128))
          : cat.count > 0
            ? 1
            : 0;
      for (let i = 0; i < cellCount && cells.length < 128; i++) {
        cells.push({ catId: cat.id, color: cat.color, name: cat.name });
      }
    }
    while (cells.length < 128) {
      cells.push({ catId: null, color: 'color-mix(in srgb, var(--fg) 10%, transparent)', name: '여유 공간' });
    }
    return cells;
  }, [categories]);

  const selectedCategory = categories.find((c) => c.id === selectedId) ?? null;

  const cacheHitPct =
    metrics?.overallCacheHitPct && metrics.overallCacheHitPct > 0
      ? metrics.overallCacheHitPct
      : metrics?.lastCacheHitPct ?? 0;

  return createPortal(
    <div
      className="fixed inset-0 z-[1250] flex items-center justify-center p-4"
      style={{ background: 'rgba(0, 0, 0, 0.56)', backdropFilter: 'blur(2px)' }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="context-detail-title"
        className="w-full max-w-[820px] max-h-[82vh] flex flex-col rounded-2xl border shadow-2xl overflow-hidden text-[12px]"
        style={{
          background: 'var(--card)',
          borderColor: 'var(--border)',
          color: 'var(--fg)',
        }}
        onMouseDown={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 pt-4 pb-3 flex items-center justify-between gap-3 shrink-0">
          <h2 id="context-detail-title" className="text-[15px] font-semibold">
            컨텍스트
          </h2>
          <div className="flex items-center gap-3 font-mono tabular-nums" style={{ color: 'var(--muted)' }}>
            <span>
              컨텍스트 사용량{' '}
              <strong style={{ color: 'var(--fg)' }}>
                {currentContext > 0 ? fmtKo(currentContext) : '0'}
              </strong>
              {contextWindow > 0 ? ` / ${fmtKo(contextWindow)}` : ''}
              {` · ${usedPct.toFixed(1)}%`}
            </span>
            <button
              type="button"
              aria-label="컨텍스트 닫기"
              onClick={onClose}
              className="w-6 h-6 rounded-md flex items-center justify-center cursor-pointer hover:bg-[var(--surface-active)]"
              style={{ color: 'var(--muted)' }}
            >
              <X size={15} />
            </button>
          </div>
        </div>

        {/* 4px Segmented Bar */}
        <div className="px-5 pb-3.5 shrink-0">
          <div
            className="w-full h-[5px] rounded-full overflow-hidden flex"
            style={{ background: 'color-mix(in srgb, var(--fg) 9%, transparent)' }}
          >
            {categories.map((cat) =>
              cat.pct > 0 ? (
                <div
                  key={cat.id}
                  style={{
                    width: `${Math.max(0.6, cat.pct)}%`,
                    background: cat.color,
                  }}
                  title={`${cat.name} ${cat.pct.toFixed(1)}%`}
                />
              ) : null
            )}
          </div>
        </div>

        {/* Body: Left Waffle + Categories / Right Master-Detail */}
        <div
          className="flex-1 min-h-0 grid grid-cols-1 md:grid-cols-12 border-t"
          style={{ borderColor: 'var(--border)' }}
        >
          <div
            className="md:col-span-5 p-4 border-b md:border-b-0 md:border-r space-y-4 overflow-y-auto"
            style={{ borderColor: 'var(--border)' }}
          >
            {/* 16x8 Waffle Grid */}
            <div
              className="grid gap-[3px]"
              style={{ gridTemplateColumns: 'repeat(16, minmax(0, 1fr))' }}
              aria-label="컨텍스트 분포 그리드"
            >
              {waffleCells.map((cell, i) => {
                const dimmed = selectedId && cell.catId && cell.catId !== selectedId;
                return (
                  <div
                    key={i}
                    title={cell.name}
                    className="aspect-square rounded-[2px] transition-opacity"
                    style={{
                      background: cell.color,
                      opacity: dimmed ? 0.25 : 1,
                    }}
                  />
                );
              })}
            </div>

            {/* Category Rows */}
            <div className="space-y-1 font-mono tabular-nums">
              {categories.map((cat) => {
                const active = selectedId === cat.id;
                return (
                  <button
                    key={cat.id}
                    type="button"
                    onClick={() => setSelectedId(active ? null : cat.id)}
                    className="w-full flex items-center justify-between px-2 py-1.5 rounded-md cursor-pointer transition-colors hover:bg-[var(--surface-active)]"
                    style={{
                      background: active ? 'var(--surface-active)' : undefined,
                    }}
                  >
                    <span className="flex items-center gap-2 font-sans min-w-0">
                      <span
                        className="w-2 h-2 rounded-[2px] shrink-0"
                        style={{ background: cat.color }}
                      />
                      <span className="truncate" style={{ color: 'var(--fg)' }}>
                        {cat.name}
                      </span>
                      <span className="shrink-0" style={{ color: 'var(--muted)' }}>
                        {cat.count}개
                      </span>
                    </span>
                    <span className="shrink-0 ml-2">
                      <span style={{ color: 'var(--muted)' }} className="mr-2">
                        {cat.pct.toFixed(1)}%
                      </span>
                      <span style={{ color: 'var(--fg)' }}>
                        {cat.estTokens > 0 ? `≈${fmtKo(cat.estTokens)}` : '—'}
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Right Item Inspector */}
          <div className="md:col-span-7 p-4 overflow-y-auto">
            {!selectedCategory ? (
              <div
                className="h-full min-h-[220px] flex items-center justify-center text-[12px]"
                style={{ color: 'var(--muted)' }}
              >
                카테고리를 선택하면 여기에 항목이 표시됩니다.
              </div>
            ) : (
              <div className="space-y-3">
                <div
                  className="flex items-center justify-between pb-2 border-b"
                  style={{ borderColor: 'var(--border)' }}
                >
                  <span className="font-semibold flex items-center gap-2">
                    <span
                      className="w-2.5 h-2.5 rounded-[2px]"
                      style={{ background: selectedCategory.color }}
                    />
                    {selectedCategory.name} ({selectedCategory.count}개)
                  </span>
                  <span className="font-mono" style={{ color: 'var(--muted)' }}>
                    {selectedCategory.estTokens > 0 ? `≈${fmtKo(selectedCategory.estTokens)}` : ''}
                  </span>
                </div>

                {selectedCategory.items.length === 0 ? (
                  <div className="py-6 text-center" style={{ color: 'var(--muted)' }}>
                    표시할 세부 항목이 없습니다.
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {selectedCategory.items.map((item, idx) => (
                      <div
                        key={`${item.label}-${idx}`}
                        className="flex items-center justify-between gap-3 px-2.5 py-1.5 rounded-md border"
                        style={{
                          borderColor: 'var(--border)',
                          background: 'var(--surface)',
                        }}
                      >
                        <span className="font-mono truncate" style={{ color: 'var(--fg)' }}>
                          {item.label}
                        </span>
                        {item.meta && (
                          <span
                            className="font-mono shrink-0 text-[11px]"
                            style={{ color: 'var(--muted)' }}
                          >
                            {item.meta}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Footer 1-Line Summary Strip (Mixdog exact tone) */}
        <div
          className="px-5 py-2.5 border-t flex flex-wrap items-center gap-x-5 gap-y-1 font-mono tabular-nums shrink-0"
          style={{
            borderColor: 'var(--border)',
            background: 'var(--sidebar)',
            color: 'var(--muted)',
          }}
        >
          <span>
            캐시 히트율 <strong style={{ color: 'var(--fg)' }}>{cacheHitPct.toFixed(1)}%</strong>
          </span>
          <span>
            입력 <strong style={{ color: 'var(--fg)' }}>{fmtKo(metrics?.lastInputTokens ?? 0)}</strong>
          </span>
          <span>
            출력 <strong style={{ color: 'var(--fg)' }}>{fmtKo(metrics?.lastTurnOutput ?? 0)}</strong>
          </span>
          <span>
            캐시 읽기 <strong style={{ color: 'var(--fg)' }}>{fmtKo(metrics?.lastCacheRead ?? 0)}</strong>
          </span>
          <span>
            누적 <strong style={{ color: 'var(--fg)' }}>{fmtKo(metrics?.sessionCumulative ?? 0)}</strong>
          </span>
          <span>
            속도{' '}
            <strong style={{ color: 'var(--fg)' }}>
              {metrics?.tokPerSec ? `${metrics.tokPerSec.toFixed(1)} tok/s` : '—'}
            </strong>
          </span>
          <span>
            턴 <strong style={{ color: 'var(--fg)' }}>{turnsCount}</strong>
          </span>
        </div>
      </div>
    </div>,
    document.body
  );
};
