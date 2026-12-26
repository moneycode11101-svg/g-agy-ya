import { openHarnessPane, useHarness } from './harnessStore';
import { active, colors, nodes, tools } from './types';

const groups = [
  ['순정 Pi 1.10 코어', ['core', ...tools]],
  ['Pi 커스텀 레이어', ['router', 'oppiPlumbing', 'resultPages', 'mcpProxy']],
  ['공용 안전 · 관측 (4엔진)', ['toolGate', 'trajectoryStore']],
] as const;
const legend = [['core', '순정'], ['pi', 'Pi 커스텀'], ['sec', '안전 게이트'], ['obs', '로컬 관측']] as const;

export function HarnessSidebarPanel() {
  const { snapshot, selected, selectNode, setMode, saving, error, refresh } = useHarness();
  const config = snapshot?.config;
  return <div className="flex h-full min-h-0 flex-col bg-[var(--sidebar)] text-[var(--fg)]">
    <div className="flex items-center gap-2 px-1 py-3">
      <strong className="text-base">하네스</strong>
      <span className="rounded bg-[var(--surface)] px-1.5 font-mono text-[10px] text-[var(--muted)]">DEV</span>
      <div className="ml-auto flex rounded-lg bg-[var(--surface)] p-0.5">
        {(['raw', 'custom'] as const).map(mode => <button key={mode} disabled={!config || saving}
          aria-pressed={config?.mode === mode} onClick={() => setMode(mode)}
          title={mode === 'raw' ? '다음 턴부터 Pi 안전 게이트와 커스텀 래핑을 건너뜁니다' : '커스텀 레이어 사용'}
          className="rounded-md px-2 py-1 text-xs font-semibold text-[var(--fg-soft)] aria-pressed:bg-[var(--fg)] aria-pressed:text-[var(--bg)]">
          {mode === 'raw' ? '순정' : '커스텀'}
        </button>)}
      </div>
    </div>
    <div className="flex flex-1 flex-col overflow-auto px-3 pb-3">
      {config && !active('toolGate', config) && <p className="mb-2 rounded-lg bg-[var(--surface)] p-2 text-xs text-[var(--danger)]">
        다음 Pi 턴부터 안전 게이트 검사를 건너뜁니다.
      </p>}
      {error && <button className="text-xs text-[var(--danger)]" onClick={refresh}>{error} · 재시도</button>}
      {groups.map(([title, ids]) => <section className="mb-4" key={title}>
        <h3 className="px-2 py-1 text-[11px] font-semibold text-[var(--muted)]">{title}</h3>
        {ids.map(id => {
          const node = nodes[id];
          const on = config && active(id, config);
          const pill = id === 'core' ? '고정' : node.kind === 'core' ? '기본' : !config || on ? '' : config.mode === 'raw' ? '우회 중' : '꺼짐';
          return <button key={id} disabled={saving} aria-current={selected === id}
            onClick={() => { selectNode(id); openHarnessPane(); }}
            className="flex w-full items-center gap-2 rounded-lg px-2 py-2 text-[13px] hover:bg-[var(--surface)] aria-[current=true]:bg-[var(--surface)] aria-[current=true]:font-semibold"
            style={{ color: on ? 'var(--fg)' : 'var(--muted)' }}>
            <span className="size-2 rounded-full" style={{ background: on ? colors[node.kind] : 'var(--border)' }} />
            {node.name}
            {pill && <span className="ml-auto rounded bg-[var(--surface)] px-1.5 text-[11px] text-[var(--muted)]">{pill}</span>}
          </button>;
        })}
      </section>)}
      <footer className="mt-auto grid gap-1.5 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3 text-xs text-[var(--fg-soft)]">
        {legend.map(([key, label]) => <span key={key} className="flex items-center gap-2">
          <span className="size-2 rounded-full" style={{ background: colors[key] }} />{label}
        </span>)}
      </footer>
    </div>
  </div>;
}
