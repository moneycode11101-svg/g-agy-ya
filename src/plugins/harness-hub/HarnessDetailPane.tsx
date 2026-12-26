import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Cpu, RefreshCw } from 'lucide-react';
import { useHarness, useHarnessStore } from './harnessStore';
import { active, badgeColors, chips, colors, isModule, nodes, tools, type HarnessSnapshot, type NodeId } from './types';

type Config = HarnessSnapshot['config'];
type Column = [string, readonly NodeId[]];
const rawColumns: Column[] = [['Input', ['prompt']], ['Core Engine', ['core']], ['Built-in Tools (4)', tools]];
const customColumns: Column[] = [
  ['Core', ['prompt', 'core']], ['Routing', ['router', 'mcpProxy']], ['Pre-Gate', ['toolGate']],
  ['Built-in Tools', tools], ['Post · Observe', ['oppiPlumbing', 'resultPages', 'trajectoryStore']],
];
type Edge = [NodeId, NodeId];
function connections(raw: boolean) {
  const edges: Edge[] = [['prompt', 'core']];
  if (!raw) edges.push(['core', 'router'], ['core', 'mcpProxy'], ['router', 'toolGate'], ['mcpProxy', 'toolGate']);
  for (const id of tools) {
    edges.push([raw ? 'core' : 'toolGate', id]);
    if (!raw) for (const layer of nodes[id].wrappers) {
      if (layer !== 'toolGate') edges.push([id, layer]);
    }
  }
  return edges;
}

function Graph({ config }: { config: Config }) {
  const { selected, selectNode } = useHarnessStore();
  const board = useRef<HTMLDivElement>(null);
  const raw = config.mode === 'raw';
  const columns = raw ? rawColumns : customColumns;
  const [paths, setPaths] = useState<{ from: NodeId; to: NodeId; d: string }[]>([]);
  const flags = JSON.stringify(config.modules);
  useLayoutEffect(() => {
    const root = board.current!;
    let frame = 0;
    function draw() {
      const origin = root.getBoundingClientRect();
      const rect = (id: NodeId) => root.querySelector<HTMLElement>('[data-node="' + id + '"]')!.getBoundingClientRect();
      setPaths(connections(raw).map(([from, to]) => {
        const a = rect(from), b = rect(to);
        const x = a.right - origin.left, y = a.top - origin.top + a.height / 2;
        const end = b.left - origin.left, bottom = b.top - origin.top + b.height / 2;
        const mid = (x + end) / 2;
        const d = !raw && from === 'prompt'
          ? 'M ' + (x - a.width / 2) + ' ' + (a.bottom - origin.top) + ' V ' + (b.top - origin.top)
          : `M ${x} ${y} C ${mid} ${y}, ${mid} ${bottom}, ${end} ${bottom}`;
        return { from, to, d };
      }));
    }
    function schedule() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(draw);
    }
    const observer = new ResizeObserver(schedule);
    observer.observe(root);
    root.querySelectorAll('[data-node]').forEach(node => observer.observe(node));
    schedule();
    return () => { observer.disconnect(); cancelAnimationFrame(frame); };
  }, [raw, flags]);

  return <div className="flex min-h-0 flex-1 overflow-auto bg-[var(--surface)]"
    style={{ backgroundImage: 'radial-gradient(var(--border) 1px, transparent 1px)', backgroundSize: '20px 20px' }}>
    <div ref={board} className="relative m-auto flex shrink-0 items-center p-7" style={{ gap: raw ? 76 : 'clamp(34px, 4vw, 58px)' }}>
      <svg aria-hidden className="pointer-events-none absolute inset-0 h-full w-full" fill="none">
        {paths.map(({ from, to, d }) => {
          const on = active(from, config) && active(to, config);
          const focus = selected === from || selected === to;
          return <path key={from + to} d={d} stroke={on ? colors[nodes[to].kind] : 'var(--muted)'}
            strokeDasharray={on ? undefined : '4 4'} strokeWidth={focus ? 2.4 : 1.5} opacity={focus ? 1 : on ? .6 : .4} />;
        })}
      </svg>
      {columns.map(([label, ids], index) => <section key={label} className="relative flex flex-col gap-3">
        <h3 className="mb-1 text-center text-[10.5px] font-bold uppercase tracking-wider text-[var(--muted)]">{index + 1} · {label}</h3>
        {ids.map(id => {
          const node = nodes[id];
          const on = active(id, config);
          const color = on ? colors[node.kind] : 'var(--muted)';
          const focus = selected === id;
          const tint = (percent: number) => `color-mix(in srgb, ${color} ${percent}%, var(--card))`;
          const layers = 'wrappers' in node ? node.wrappers.filter(layer => active(layer, config)) : [];
          return <button key={id} data-node={id} onClick={() => selectNode(id)} aria-pressed={focus}
            className="relative w-[174px] rounded-xl border p-2.5 text-left shadow-sm transition-shadow hover:shadow-md"
            style={{ background: tint(on && isModule(id) ? 4 : 0), borderStyle: on ? 'solid' : 'dashed',
              borderColor: focus ? color : tint(isModule(id) ? 42 : 26), opacity: on || focus ? 1 : .65,
              boxShadow: focus ? '0 0 0 3px ' + tint(18) : undefined }}>
            {[index > 0 && '-left-1', index < columns.length - 1 && '-right-1'].map(side => side &&
              <span key={side} className={'absolute top-1/2 size-2 -translate-y-1/2 rounded-full border bg-[var(--card)] ' + side}
                style={{ borderColor: color }} />)}
            <span className="flex items-center gap-1.5">
              <span className="rounded-md p-1" style={{ color, background: tint(11) }}><node.icon size={15} /></span>
              <strong className="text-[13px] tracking-tight">{node.name}</strong>
              {on && <span className="ml-auto rounded px-1 font-mono text-[10px] font-semibold" style={{ color: badgeColors[node.kind], background: tint(10) }}>{node.badge}</span>}
            </span>
            <span className="mt-1 block pl-7 text-[11px] text-[var(--muted)]">{on ? node.sub : 'BYPASS'}</span>
            {layers.length > 0 && <span className="mt-1.5 flex gap-1">
              {layers.map(layer => <span key={layer} className="rounded px-1 font-mono text-[10px] font-semibold"
                style={{ color: badgeColors[nodes[layer].kind], background: `color-mix(in srgb, ${colors[nodes[layer].kind]} 10%, transparent)` }}>
                {chips[layer]}
              </span>)}
            </span>}
          </button>;
        })}
      </section>)}
    </div>
  </div>;
}

function Inspector({ snapshot }: { snapshot: HarnessSnapshot }) {
  const { selected, selectNode, toggleModule, setMode, saving } = useHarnessStore();
  const { config, recentEvents, sdkVersion } = snapshot;
  const node = nodes[selected];
  const on = active(selected, config);
  const layers = 'wrappers' in node ? node.wrappers.filter(id => active(id, config)) : [];
  return <div className="grid h-[196px] max-h-[42%] shrink-0 grid-cols-[1.15fr_1fr] gap-6 border-t border-[var(--border)] px-6 py-4 text-xs">
    <section className="min-w-0 overflow-auto">
      <div className="flex flex-wrap items-center gap-2">
        <strong className="text-base">{node.name}</strong>
        <code className="rounded bg-[var(--surface)] px-2 py-1 text-[11px] text-[var(--muted)]">{node.file}</code>
        {isModule(selected) && config.mode === 'custom' && <button role="switch" aria-label={node.name + ' 활성화'} aria-checked={on} disabled={saving}
          className="ml-auto flex h-6 w-11 items-center rounded-full px-1 transition-colors"
          style={{ background: on ? colors[node.kind] : 'var(--muted)' }} onClick={() => toggleModule(selected)}>
          <span className={'size-4 rounded-full bg-white shadow transition-transform ' + (on ? 'translate-x-5' : '')} />
        </button>}
      </div>
      <p className="my-2 text-[13px] leading-relaxed text-[var(--fg-soft)]">{node.desc}</p>
      <div className="flex flex-wrap gap-1.5 text-[var(--muted)]">
        {selected === 'core' && sdkVersion && <code>Pi SDK {sdkVersion}</code>}
        {'wrappers' in node && (config.mode === 'raw' ? '래핑 없음 (Raw Pi)' : layers.length ?
          layers.map(id => <button key={id} onClick={() => selectNode(id)} style={{ color: badgeColors[nodes[id].kind] }}
            className="rounded-md border border-current px-2 py-1 font-mono text-[11px]">{nodes[id].name}</button>) : '활성 레이어 없음')}
        {isModule(selected) && (config.mode === 'raw' ? <div className="flex flex-wrap items-center gap-2">
          <span>Raw 모드에서 우회 중</span>
          <button disabled={saving} onClick={() => setMode('custom')}
            className="rounded-md bg-[var(--fg)] px-2 py-1 text-[var(--bg)]">커스텀 모드로 전환</button>
        </div> : selected !== 'trajectoryStore' && <span>{on ? 'ON' : 'OFF'} · 변경은 다음 Pi 턴부터 적용됩니다.</span>)}
      </div>
    </section>
    <section className="flex min-h-0 min-w-0 flex-col gap-2">
      <h3 className="font-bold text-[var(--muted)]">최근 실행 · 개입 로그</h3>
      <div className="space-y-1.5 overflow-auto">
        {!config.modules.trajectoryStore ? '로그 표시 꺼짐' : !recentEvents.length ? '아직 기록된 개입 로그가 없습니다' :
          recentEvents.map(event => <div key={event.id} title={event.errorSnippet ?? event.model ?? ''}
            className="flex items-center gap-2 rounded-lg bg-[var(--surface)] px-2.5 py-2">
            <time className="font-mono text-[11px] text-[var(--muted)]">{new Date(event.createdAt).toLocaleTimeString('ko-KR', { hour12: false })}</time>
            <span className="flex-1 truncate">{event.adapter} · {event.toolName} {event.errorSnippet}</span>
            {event.durationMs != null && <span className="text-[var(--muted)]">{event.durationMs}ms</span>}
            <code style={{ color: event.status === 'success' ? 'var(--fg-soft)' : badgeColors.sec }}>{event.failureClass ?? event.status}</code>
          </div>)}
      </div>
    </section>
  </div>;
}

export default function HarnessDetailPane() {
  const { snapshot, refresh, error } = useHarness();
  useEffect(() => {
    const timer = window.setInterval(() => { if (!document.hidden) void refresh(); }, 15000);
    return () => window.clearInterval(timer);
  }, [refresh]);
  const raw = snapshot?.config.mode === 'raw';
  const count = !snapshot || raw ? 0 : Object.values(snapshot.config.modules).filter(Boolean).length;
  return <main className="flex h-full min-h-0 flex-col bg-[var(--bg)] text-[var(--fg)]">
    <header className="flex min-h-[52px] flex-wrap items-center gap-3 border-b border-[var(--border)] px-5 py-2 text-xs">
      {snapshot && <>
        <Cpu size={16} /><strong className="text-[14px]">{raw ? '순정 Pi 1.10 파이프라인' : '커스텀 하네스 파이프라인'}</strong>
        <span className="rounded-full bg-[var(--surface)] px-2 py-1 font-mono" style={{ color: raw ? badgeColors.core : badgeColors.pi }}>
          {raw ? 'RAW' : 'CUSTOM · +' + count + ' 레이어'}
        </span>
        <span>활성 노드 <b>{6 + count}</b></span>
        <span className="ml-auto text-[var(--fg-soft)]">최근 7일 · 턴 <b>{snapshot.stats.totalTurns}</b> · 도구 호출 <b>{snapshot.stats.totalToolCalls}</b> · 게이트 차단 <b>{snapshot.stats.gateBlocks}</b></span>
      </>}
      {error && <span role="alert" className="text-[var(--danger)]">{error}</span>}
      <button aria-label="새로고침" className="rounded p-1.5 hover:bg-[var(--surface)]" onClick={refresh}><RefreshCw size={15} /></button>
    </header>
    {snapshot && <><Graph config={snapshot.config} /><Inspector snapshot={snapshot} /></>}
  </main>;
}
