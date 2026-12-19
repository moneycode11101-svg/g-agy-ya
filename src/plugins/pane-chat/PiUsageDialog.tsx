import { useEffect, useId, useRef, useState } from 'react';
import { Activity, X } from 'lucide-react';
import type { SessionMetrics, TurnHistoryItem } from '../../shared/types';
import './piUsage.css';

const num = (value?: number) => value === undefined ? '—' : value.toLocaleString('ko-KR');
const clamp = (n: number) => Math.min(100, Math.max(0, n));
const track = (value: number) => ({ width: clamp(value) + '%' });
const elapsed = (ms: number) => ms < 1000 ? Math.round(ms) + 'ms' : (ms / 1000).toFixed(1) + '초';

function RequestChart({ metrics }: { metrics: SessionMetrics }) {
  const [pin, setPin] = useState<string>();
  const points = [...metrics.recentTurns].reverse();
  const id = (p: TurnHistoryItem) => p.invocation + (p.compacted ? '-compact' : '');
  const selected = points.find(p => id(p) === pin) ?? points.at(-1);
  const max = Math.max(1, ...points.map(p => p.contextAtCall + p.outputTokens));
  if (!selected) return null;
  return (
    <section className="pum-chart">
      <div className="pum-heading">
        <h3>요청별 토큰 <small>최근 {points.length}건</small></h3>
        <div className="pum-key"><span>캐시 읽기</span><span>신규 입력</span><span>출력</span></div>
      </div>
      <div className="pum-plot" role="group" aria-label="요청별 토큰 상세 선택">
        {points.map(p => {
          const height = (n: number) => ({ height: clamp(100 * n / max) + '%' });
          const line = (p.compacted ? '압축' : p.invocation + '번째 요청') + ' · 입력 ' +
            num(p.contextAtCall) + ' · 출력 ' + num(p.outputTokens) + ' · 캐시 적중 ' + p.cacheHitPct + '%';
          return (
            <button key={id(p)} type="button" aria-pressed={id(p) === id(selected)} title={line} aria-label={line}
              onClick={() => setPin(id(p) === pin ? undefined : id(p))}>
              <i style={height(p.cacheReadTokens ?? 0)} />
              <i style={height(p.contextAtCall - (p.cacheReadTokens ?? 0))} />
              <i style={height(p.outputTokens)} />
            </button>
          );
        })}
      </div>
      <div className="pum-selection">
        <strong>{selected.compacted ? '압축' : '요청 ' + selected.invocation}</strong>
        <span>캐시 읽기 {num(selected.cacheReadTokens)}</span>
        <span>신규 입력 {num(selected.contextAtCall - (selected.cacheReadTokens ?? 0))}</span>
        <span>출력 {num(selected.outputTokens)}</span>
        <span>적중 {selected.cacheHitPct}%</span>
      </div>
    </section>
  );
}

export function PiUsageDialog({ metrics, label, running, onDismiss }: {
  metrics?: SessionMetrics; label?: string; running: boolean; onDismiss: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const title = useId();
  useEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => el.close();
  }, []);
  const data = metrics?.piStats;
  const interrupted = data?.interruptions;
  const hasResponse = !!(metrics?.invocations || metrics?.currentContext);
  const hasPartialUsage = interrupted && interrupted.errors + interrupted.cancelled > interrupted.unmetered;
  const received = data ? data.input + data.cacheRead + data.cacheWrite : 0;
  return (
    <dialog className="pum" ref={ref} aria-labelledby={title}
      onCancel={e => { e.preventDefault(); onDismiss(); }}
      onClick={e => { if (e.target === e.currentTarget) onDismiss(); }}>
      <div className="pum-body">
        <header>
          <div>
            <h2 id={title}>대화 사용량</h2>
            <p>Pi{label && ' · ' + label}{metrics?.model && ' · ' + metrics.model}</p>
          </div>
          <div className="pum-status" data-running={running}><i />{running ? '응답 중' : '현재 대화'}</div>
          <button type="button" className="pum-close" aria-label="닫기" onClick={onDismiss}><X size={18} /></button>
        </header>
        {!metrics || !data ? (
          <div className="pum-empty"><Activity size={24} />
            <strong>아직 기록된 사용량이 없어요</strong>
            <p>이 대화에서 첫 응답을 받으면 토큰과 도구 사용량이 표시됩니다.</p>
          </div>
        ) : (
          <>
            {hasResponse && <section className="pum-summary">
              <div>
                <h3>{interrupted ? '완료 응답 캐시 적중률' : '전체 입력 캐시 적중률'}</h3>
                <strong>{received ? metrics.overallCacheHitPct.toFixed(3) + '%' : '—'}</strong>
                <div className="pum-meter"><i style={track(metrics.overallCacheHitPct)} /></div>
                <p>입력 {num(received)} 중 {num(data.cacheRead)} 재사용</p>
                {data.firstInput !== undefined && <p className="pum-initial">
                  <span>첫 입력 {num(data.firstInput)}</span>
                  {data.afterFirstCacheHitPct !== undefined && <span>이후 적중률 {data.afterFirstCacheHitPct.toFixed(3)}%</span>}
                </p>}
              </div>
              <div>
                <h3>현재 컨텍스트</h3>
                <strong>{metrics.contextEstimated && '약 '}{num(metrics.currentContext)}
                  <small> / {num(metrics.contextWindow || undefined)}</small>
                </strong>
                <div className="pum-meter"><i style={track(metrics.usedPct)} /></div>
                <p>{metrics.contextWindow ? metrics.usedPct + '% 사용' : '용량 미확인'} · 압축 {data.compactions}회 · 접힌 결과 {data.folded}개</p>
              </div>
            </section>}
            {hasResponse && <dl className="pum-totals">
              <div><dt>{interrupted ? '완료 응답' : '모델 요청'}</dt><dd>{num(metrics.invocations)}회</dd></div>
              <div><dt>신규 입력</dt><dd>{num(data.input + data.cacheWrite)}</dd></div>
              <div title="신규 입력에 포함됩니다. 별도 쓰기 수치가 없으면 — 로 표시합니다.">
                <dt>그중 캐시 쓰기</dt><dd>{num(data.cacheWrite || undefined)}</dd>
              </div>
              <div><dt>출력</dt><dd>{num(data.output)}</dd></div>
            </dl>}
            <RequestChart metrics={metrics} />
            {interrupted && <aside>
              <strong>오류 {num(interrupted.errors)}회 · 취소 {num(interrupted.cancelled)}회</strong>
              {hasPartialUsage && <p>중단된 응답에서 확인된 신규 입력 {num(interrupted.input)} · 출력 {num(interrupted.output)} · 캐시 읽기 {num(interrupted.cacheRead)}</p>}
              {hasResponse || hasPartialUsage ? <p>중단 포함 · 신규 입력과 출력 {interrupted.unmetered > 0 && '최소 '}
                {num(metrics.sessionCumulative + interrupted.input + interrupted.output)}토큰
                {interrupted.unmetered > 0 && ' · 사용량 미확인 ' + num(interrupted.unmetered) + '회'}</p>
                : <p>사용량 미확인 {num(interrupted.unmetered)}회 · 토큰 기록을 받기 전에 응답이 중단됐습니다.</p>}
              {interrupted.disconnects > 0 && <p>연결 중단 {num(interrupted.disconnects)}회 · 재시도 {num(interrupted.retries)}회 · 응답 복구 {num(interrupted.resumed)}회</p>}
              {interrupted.idleMs !== undefined && interrupted.quietMs !== undefined &&
                <p>최근 연결 중단 직전 · 수신 공백 {elapsed(interrupted.idleMs)} · 출력 공백 {elapsed(interrupted.quietMs)}</p>}
            </aside>}
            <section className="pum-tools">
              <div className="pum-heading"><h3>도구 호출 <small>{num(data.toolCalls)}회</small></h3>
                <span>실패·거절 {num(data.toolErrors)}회</span>
              </div>
              {data.tools.length ? data.tools.map(row => (
                <div key={row.name} className="pum-row">
                  <code title={row.name}>{row.name}</code>
                  <div className="pum-meter"><i style={track(100 * row.count / data.toolCalls)} /></div>
                  <span>{row.count}회</span>
                  <span>{row.errors > 0 && '실패 ' + row.errors}</span>
                  <span title="실행과 승인 대기를 포함한 평균 시간">{row.timed ? '평균 ' + elapsed(row.elapsedMs / row.timed) : '—'}</span>
                </div>
              )) : <p>호출한 도구가 없어요.</p>}
            </section>
            {data.video.files > 0 && <aside>
              <strong>Codex 영상 등록 · 별도 집계</strong>
              <p>등록 요청 {data.video.files}회 · 신규 입력 {num(data.video.input)} · 캐시 읽기 {num(data.video.cacheRead)} · 출력 {num(data.video.output)}</p>
            </aside>}
            <footer>이 대화의 응답과 도구가 끝날 때 갱신됩니다. 캐시 쓰기는 신규 입력에 포함되며, 별도 집계가 없으면 — 로 표시합니다.</footer>
          </>
        )}
      </div>
    </dialog>
  );
}
