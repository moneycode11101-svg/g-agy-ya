import React, { useContext, useEffect, useState } from 'react';
import { Activity, Layers } from 'lucide-react';
import {
  getDeskKernelBridge, useLayoutStore, usePluginConfigStore, type PaneComponentProps,
} from '../../kernel/client';
import { PI_HARNESS_MODES } from '../../shared/piHarness';
import { useShellNavStore } from '../../store/shellNavStore';
import {
  AGY_RPC, type AgyAgentProfile, type AgyAgentSaveRequest, type AgyAgentSaveResult,
  type AgyAgentDeleteResult,
} from '../agent-agy/types';
import { openOrchestratorPane } from '../agent-orchestrator/client';
import { DEFAULT_DELEGATION_PROMPTS } from '../agent-orchestrator/defaults';
import { CORE_ORCHESTRATOR_SCHEMA } from '../agent-orchestrator/manifest';
import {
  ORCHESTRATOR_BUS, ORCHESTRATOR_RPC, type OrchestrationMode, type OrchestratorPluginConfig,
  type OrchestratorRole, type OrchestratorStatusSnapshot, type RouteResolutionDecision,
} from '../agent-orchestrator/types';

type Config = Partial<OrchestratorPluginConfig>;
type Role = Exclude<OrchestratorRole, 'general'>;
type Patch = (patch: Config) => void;

// Use the plugin's config setter so global mode changes also sync unpinned chats.
export const WorkflowConfigContext = React.createContext<((patch: Config) => Promise<unknown>) | null>(null);

const button = 'rounded-lg border border-[var(--border)] px-3 py-2 font-medium hover:bg-[var(--surface-active)] disabled:opacity-50 cursor-pointer';
const primary = button + ' bg-[var(--fg)] text-[var(--bg)] hover:opacity-80 hover:!bg-[var(--fg)]';
const field = 'block w-full mt-2 rounded-lg border border-[var(--border)] bg-[var(--surface)] px-3 py-2 outline-[var(--accent)]';
const row = 'flex flex-wrap gap-2 items-center';
const card = 'space-y-4 rounded-xl border border-[var(--border)] p-4';
const muted = 'text-[var(--muted)] text-xs leading-relaxed';
const title = 'font-semibold text-lg';
const chip = (on: boolean) => button + (on ? ' bg-[var(--surface-active)] text-[var(--accent)]' : '');
const modes = { solo: '단독', efficiency: '효율', performance: '성능' } as const;

async function invoke<T>(method: string, payload?: unknown) {
  const bridge = getDeskKernelBridge();
  if (!bridge) throw new Error('커널에 연결할 수 없습니다.');
  return bridge.rpc.invoke<T>(method, payload);
}

function useAction() {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  async function run(action: () => Promise<unknown>, success = '저장했습니다.') {
    setBusy(true);
    setMessage('');
    try {
      await action();
      setMessage(success);
    } catch (error) {
      setMessage(String(error));
    } finally {
      setBusy(false);
    }
  }
  return { busy, run, message };
}

function PromptEditor({ mode, config, patch }: { mode: OrchestrationMode; config: Config; patch: Patch }) {
  const original = DEFAULT_DELEGATION_PROMPTS[mode];
  const saved = config.delegationPrompts?.[mode] || original;
  const [draft, setDraft] = useState(saved);
  useEffect(() => setDraft(saved), [saved]);
  function save(text: string) {
    const delegationPrompts = { ...config.delegationPrompts };
    if (text === original) delete delegationPrompts[mode];
    else delegationPrompts[mode] = text;
    setDraft(text);
    patch({ delegationPrompts });
  }
  return <>
    <textarea className={field + ' font-mono text-xs leading-6'} rows={10} spellCheck={false}
      aria-label={modes[mode] + ' 위임 프롬프트'} value={draft} onChange={e => setDraft(e.target.value)} />
    <div className={row}>
      <button className={primary} disabled={!draft.trim()} onClick={() => save(draft.trim())}>저장</button>
      <button className={button} onClick={() => save(original)}>기본값으로 재설정</button>
    </div>
  </>;
}

function Rules({ config, patch, mode }: { config: Config; patch: Patch; mode: OrchestrationMode }) {
  const promptsOnly = useShellNavStore(s => s.selectedWorkflow?.kind === 'rule' && s.selectedWorkflow.id === 'prompts');
  const [editing, setEditing] = useState<OrchestrationMode>(mode);
  const options = Object.keys(modes) as OrchestrationMode[];
  return <>
    <h2 className={title}>작업 규칙</h2>
    {!promptsOnly && <section className={card}>
      <div className="grid grid-cols-3 gap-2">
        {options.map(id => <button key={id} className={chip(mode === id)} aria-pressed={mode === id}
          onClick={() => {
            setEditing(id);
            patch({ enabled: true, orchestrationMode: id, recipePreset: 'auto' });
          }}>{modes[id]}</button>)}
      </div>
      <label className={row + ' justify-between'}>한도 85% 자동 우회
        <select className={button} value={config.usageReservePolicy ?? 'auto'}
          onChange={e => patch({ usageReservePolicy: e.target.value as Config['usageReservePolicy'] })}>
          <option value="auto">자동 우회</option><option value="confirm">확인 후 우회</option>
          <option value="fail-closed">우회 없이 중단</option>
        </select>
      </label>
      <label className={row + ' justify-between'}>문샷 별동대
        <input type="checkbox" role="switch" disabled={mode === 'solo'} checked={mode !== 'solo' && !!config.moonshotBoost}
          onChange={e => patch({ moonshotBoost: e.target.checked })} />
      </label>
      <p className={muted}>효율·성능 모드에서 기존 접근과 다른 해법을 찾는 워커를 추가합니다.</p>
    </section>}
    <section className={card}>
      <div className={row + ' justify-between'}>
        <h3 className="font-semibold">위임 프롬프트</h3>
        <select className={button} aria-label="편집할 규칙" value={editing}
          onChange={e => setEditing(e.target.value as OrchestrationMode)}>
          {options.map(id => <option key={id} value={id}>{modes[id]}</option>)}
        </select>
      </div>
      <p className={muted}>문샷은 별도 모드가 아닙니다. 선택한 모드의 규칙에 문샷 지시가 자동으로 추가됩니다.</p>
      <PromptEditor key={editing} mode={editing} config={config} patch={patch} />
    </section>
  </>;
}

function RoleView({ role, config, patch, mode }: { role: Role; config: Config; patch: Patch; mode: OrchestrationMode }) {
  const key = `${role}Adapter` as const;
  const schema = CORE_ORCHESTRATOR_SCHEMA.find(item => item.key === key)!;
  // quotaRouter treats the manifest primary as automatic, not a pinned adapter.
  const automatic = String(schema.defaultValue);
  const [decision, setDecision] = useState<RouteResolutionDecision>();
  const [chain, setChain] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    let sequence = 0;
    function refresh() {
      const current = ++sequence;
      invoke<RouteResolutionDecision>(ORCHESTRATOR_RPC.ROUTING_PREVIEW, { role, orchestrationMode: mode })
        .then(result => {
          if (current !== sequence) return;
          setDecision(result);
          setError('');
        }).catch(reason => { if (current === sequence) setError(String(reason)); });
      invoke<OrchestratorStatusSnapshot>(ORCHESTRATOR_RPC.STATUS_GET).then(status => {
        const plan = status.optimalPlansByMode?.[mode] ?? status.optimalPlan;
        if (current === sequence) setChain(plan?.fallbackChain ?? '');
      }).catch(() => { if (current === sequence) setChain(''); });
    }
    refresh();
    const unsubscribe = getDeskKernelBridge()?.bus.subscribe(ORCHESTRATOR_BUS.STATE_UPDATED, refresh);
    return () => { sequence++; unsubscribe?.(); };
  }, [role, mode, config]);

  const selected = decision?.selected;
  return <>
    <h2 className={title}>역할 라우팅 · {role}</h2>
    <section className={card}>
      <h3 className="font-semibold">{modes[mode]} · 실시간 배정</h3>
      {error ? <p role="alert">{error}</p> : !decision ? '확인 중…' : <>
        <p>{selected ? [selected.adapterId, selected.model, selected.effort || '기본 강도'].join(' · ') : decision.error || '배정 불가'}</p>
        <p>배정 근거 · {decision.provenance ?? '—'}</p>
        <p>시도 순서 · {decision.attempted.join(' → ') || '없음'}</p>
        <p>모드 우회 경로 · {chain || '없음'}</p>
        {decision.skippedReasons.map(({ candidate, reason }, i) =>
          <p key={i} className={muted}>{candidate} 제외 · {reason}</p>)}
      </>}
    </section>
    <section className={card}>
      <label className="block">우선 어댑터
        <select className={field} value={config[key] ?? automatic} onChange={e => patch({ [key]: e.target.value })}>
          {schema.options?.map(option => <option key={String(option.value)} value={String(option.value)}>
            {option.label}{option.value === automatic ? ' · 자동' : ''}
          </option>)}
        </select>
      </label>
      <button className={button} onClick={() => patch({ [key]: automatic })}>자동으로 되돌리기</button>
    </section>
  </>;
}

const tools = ['read_file', 'edit_file', 'write_file', 'run_command', 'ask_question',
  'invoke_subagent', 'send_message', 'list_dir', 'grep_search', 'find_by_name'];
const policies: Record<string, string> = { '': '기본', eager: '자동 실행', off: '명령 차단' };

function startChat(id: string) {
  useLayoutStore.getState().openTab('chat', { adapterId: 'agent-agy', agentProfile: id === 'default' ? undefined : id });
}

async function setLead(id: string) {
  const result = await invoke<{ ok: boolean; defaultAgentProfile: string }>(
    AGY_RPC.AGENTS_SET_DEFAULT, { agentProfile: id }
  );
  const store = usePluginConfigStore.getState();
  store.setPluginConfig('agent-agy', {
    ...store.configsByPlugin['agent-agy'], defaultAgentProfile: result.defaultAgentProfile,
  });
  if (!result.ok) throw new Error('리드 프로필을 찾을 수 없습니다.');
}

function AgentEditor({ profile, profiles, lead }: {
  profile?: AgyAgentProfile; profiles: AgyAgentProfile[]; lead: string;
}) {
  const [id, setId] = useState(profile?.id ?? '');
  const [description, setDescription] = useState(profile?.description ?? '');
  const [body, setBody] = useState(profile?.body ?? profile?.bodyPreview ?? '');
  const [policy, setPolicy] = useState(profile?.commandExecutionPolicy ?? '');
  const [exclude, setExclude] = useState(!!profile?.excludeDefaultComponents);
  const [selected, setSelected] = useState<readonly string[]>(profile?.tools ?? []);
  const { run, message, busy } = useAction();
  const select = useShellNavStore(s => s.selectWorkflow);
  const duplicate = !profile && profiles.some(p => p.id === id);
  const valid = /^[a-z0-9][a-z0-9_-]*$/.test(id) && id !== 'default' && !duplicate;

  async function save() {
    const request: AgyAgentSaveRequest = {
      id, description, body, commandExecutionPolicy: policy, excludeDefaultComponents: exclude, tools: selected,
    };
    const result = await invoke<AgyAgentSaveResult>(AGY_RPC.AGENTS_SAVE, request);
    if (!result.ok) throw new Error(result.error || '저장 실패');
    if (!profile) select({ kind: 'agent', profileId: id });
  }
  async function remove() {
    const result = await invoke<AgyAgentDeleteResult>(AGY_RPC.AGENTS_DELETE, { id });
    if (!result.ok) throw new Error(result.error || '삭제 실패');
    select({ kind: 'lead' });
  }

  return <fieldset className="space-y-4 min-w-0" disabled={busy}>
    <h2 className={title}>{profile ? '에이전트 편집' : '새 에이전트'}</h2>
    <label className="block">에이전트 ID
      <input className={field} disabled={!!profile} value={id} placeholder="my-agent" onChange={e => setId(e.target.value)} />
    </label>
    <p className={muted}>{id && !valid ? duplicate ? '이미 사용 중인 ID입니다.' : '영문 소문자·숫자로 시작하고 소문자·숫자·_·-만 사용하세요. default는 예약된 이름입니다.'
      : `~/.gemini/config/agents/${id || '<id>'}.md`}</p>
    <label className="block">설명<input className={field} value={description} onChange={e => setDescription(e.target.value)} /></label>
    <section className={card}>
      <label className={row + ' justify-between'}>명령 실행 정책
        <select className={button} value={policy} onChange={e => setPolicy(e.target.value)}>
          {Object.entries(policies).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          {!(policy in policies) && <option value={policy}>{policy}</option>}
        </select>
      </label>
      <label className={row + ' justify-between'}>기본 구성 요소 제외
        <input type="checkbox" role="switch" checked={exclude} onChange={e => setExclude(e.target.checked)} />
      </label>
      <h3>사용 도구</h3>
      <div className={row}>
        {[...new Set([...tools, ...(profile?.tools ?? [])])].map(tool => {
          const on = selected.includes(tool);
          return <button key={tool} className={chip(on) + ' font-mono text-xs'} aria-pressed={on}
            onClick={() => setSelected(on ? selected.filter(t => t !== tool) : [...selected, tool])}>{tool}</button>;
        })}
      </div>
    </section>
    <label className="block">시스템 프롬프트 · Markdown
      <textarea className={field + ' font-mono leading-6'} rows={12} spellCheck={false}
        value={body} onChange={e => setBody(e.target.value)} />
    </label>
    <div className={row}>
      <button className={primary} disabled={!valid} onClick={() => run(save)}>저장</button>
      {profile && <>
        <button className={button} disabled={lead === id} onClick={() => run(() => setLead(id))}>기본 리드로 설정</button>
        <button className={button} onClick={() => startChat(id)}>이 에이전트로 새 대화</button>
        {profile.sourcePath && <button className={button} onClick={() => run(() =>
          invoke('kernel:shell:show-in-finder', { targetPath: profile.sourcePath }), '')}>Finder에서 보기</button>}
        <button className={button + ' text-red-500'} onClick={() => {
          if (window.confirm(`${id}.md 파일을 삭제할까요?${lead === id ? ' 기본 리드도 초기화됩니다.' : ''}`)) void run(remove, '');
        }}>삭제</button>
      </>}
    </div>
    <p role="status">{message}</p>
  </fieldset>;
}

function Profiles({ editId }: { editId?: string }) {
  const raw = usePluginConfigStore(s => s.configsByPlugin['agent-agy']?.defaultAgentProfile);
  const lead = typeof raw === 'string' && raw.trim() || 'default';
  const [profiles, setProfiles] = useState<AgyAgentProfile[]>();
  const [error, setError] = useState('');
  const { run, busy, message } = useAction();
  useEffect(() => {
    let sequence = 0;
    function refresh() {
      const current = ++sequence;
      invoke<AgyAgentProfile[]>(AGY_RPC.AGENTS_LIST).then(list => {
        if (sequence !== current) return;
        setProfiles(list);
        setError('');
      }).catch(reason => { if (sequence === current) setError(String(reason)); });
    }
    refresh();
    const unsubscribe = getDeskKernelBridge()?.bus.subscribe('agent-agy:profiles.updated', refresh);
    return () => { sequence++; unsubscribe?.(); };
  }, []);
  if (error && !profiles) return <p role="alert">{error}</p>;
  if (!profiles) return <p>프로필 확인 중…</p>;
  const profile = profiles.find(p => p.id === (editId ?? lead));
  const editable = profile && !profile.isBuiltin && profile.id !== 'default';
  if (editId !== undefined) {
    if (editId && !editable) return <p>편집 가능한 프로필이 아닙니다.</p>;
    return <AgentEditor profile={profile} profiles={profiles} lead={lead} />;
  }
  return <>
    <h2 className={title}>리드 에이전트</h2>
    <section className={card}>
      <label className="block">기본 AGY 프로필
        <select className={field} value={lead} disabled={busy} onChange={e => run(() => setLead(e.target.value))}>
          {profiles.map(p => <option key={p.id} value={p.id}>{p.id === 'default' ? '기본' : p.id}</option>)}
          {!profile && <option disabled value={lead}>{lead} · 없음</option>}
        </select>
      </label>
      <p>{profile?.description}</p>
      <p>명령 실행 · {policies[profile?.commandExecutionPolicy ?? ''] ?? profile?.commandExecutionPolicy}</p>
      <p>기본 구성 요소 · {profile?.excludeDefaultComponents ? '제외' : '포함'}</p>
      <p>사용 도구 · {profile?.tools?.join(', ') || '기본'}</p>
    </section>
    <div className={row}>
      <button className={primary} disabled={!profile || busy} onClick={() => startChat(lead)}>리드 에이전트로 새 대화</button>
      {editable && <button className={button} onClick={() =>
        useShellNavStore.getState().selectWorkflow({ kind: 'agent', profileId: lead })}>편집</button>}
    </div>
    <p role="status">{error || message}</p>
  </>;
}

function MonitorSummary() {
  const [status, setStatus] = useState<OrchestratorStatusSnapshot>();
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    function refresh() {
      invoke<OrchestratorStatusSnapshot>(ORCHESTRATOR_RPC.STATUS_GET).then(snapshot => {
        if (!active) return;
        setStatus(snapshot);
        setError('');
      }).catch(reason => { if (active) setError(String(reason)); });
    }
    refresh();
    const unsubscribe = getDeskKernelBridge()?.bus.subscribe(ORCHESTRATOR_BUS.STATE_UPDATED, refresh);
    return () => { active = false; unsubscribe?.(); };
  }, []);
  return <section className={card}>
    <h2 className={title}>협업 모니터</h2>
    {error ? <p role="alert">{error}</p> : status && <>
      <p>실행 중 {status.activeTaskCount}건 · 대기 중 {status.queuedTaskCount}건</p>
      <p className={muted}>{status.optimalPlan?.recipeTitle}</p>
    </>}
    <button className={primary} onClick={() => openOrchestratorPane()}>상세 모니터 열기</button>
  </section>;
}

function Configuration({ role }: { role?: Role }) {
  const config = usePluginConfigStore(s => s.configsByPlugin['agent-orchestrator']) as Config | undefined;
  const persist = useContext(WorkflowConfigContext);
  const { run, message, busy } = useAction();
  if (!persist || !config) return <p>협업 설정을 불러올 수 없습니다.</p>;
  const mode = config.orchestrationMode ?? 'efficiency';
  const patch: Patch = changes => void run(() => persist(changes));
  return <fieldset disabled={busy} className="min-w-0 space-y-5">
    {role ? <RoleView role={role} config={config} mode={mode} patch={patch} />
      : <Rules config={config} mode={mode} patch={patch} />}
    <p role="status">{message}</p>
  </fieldset>;
}

export const WorkflowDetailPane: React.FC<PaneComponentProps> = () => {
  const target = useShellNavStore(s => s.selectedWorkflow);
  const specialty = target?.kind === 'specialty' && PI_HARNESS_MODES.find(item => item.id === target.specialtyId);
  return <div className="h-full overflow-y-auto scroll-thin text-[13px] text-[var(--fg)]">
    <header className={row + ' justify-between border-b border-[var(--border)] px-5 py-3'}>
      <h1 className={row + ' font-semibold'}><Layers size={16} />워크플로우</h1>
      <button className={button + ' ' + row} onClick={() => openOrchestratorPane()}>
        <Activity size={14} />실행 모니터 · 벤치마크
      </button>
    </header>
    <div key={JSON.stringify(target)} className="mx-auto max-w-2xl space-y-5 px-5 py-8 break-words">
      {(!target || target.kind === 'rule') && (target?.id === 'monitor' ? <MonitorSummary /> : <Configuration />)}
      {target?.kind === 'role' && <Configuration role={target.role} />}
      {target?.kind === 'lead' && <Profiles />}
      {target?.kind === 'agent' && <Profiles editId={target.profileId} />}
      {target?.kind === 'new-agent' && <Profiles editId="" />}
      {specialty && <>
        <h2 className={title}>Pi · {specialty.label}</h2>
        <p>{specialty.description}</p>
        <button className={primary} onClick={() => useLayoutStore.getState().openTab('chat', {
          adapterId: 'agent-pi', piHarness: specialty.id,
        })}>Pi 새 대화에서 시작</button>
      </>}
    </div>
  </div>;
};
