import React, { useEffect, useRef, useState } from 'react';
import { ArrowRight, Check, ChevronLeft, CircleAlert, FolderOpen, KeyRound, Layers, Loader2, LockKeyhole, RefreshCw, SlidersHorizontal, UsersRound, Video, X } from 'lucide-react';
import { ProviderIcon } from '../../components/ProviderIcon';
import type { DeskClientContext } from '../../kernel/shared/types';
import type { AgentRuntimeInfo } from '../../shared/agentProtocol';
import { supportsProfiles, validProfileName, type ChatProfile } from '../../shared/chatProfiles';
import type { PiStatus } from '../agent-pi/manifest';
import type { PaneChatConfig } from './manifest';
import { useChatSessionStore } from './chatStore';
import { useChatProfiles } from './useChatProfiles';
import './accountSetup.css';

type Context = DeskClientContext<PaneChatConfig>;
type Request = { adapterId?: string; sessionId?: string };
type AuthResult = { ok: boolean; error?: string; profileId?: string };
const engines = [
  ['agent-agy', '반중력'], ['agent-codex', 'Codex'], ['agent-claude', 'Claude'], ['agent-pi', 'Pi'],
] as const;
const steps = [
  { icon: UsersRound, name: '계정 연결', title: '어떤 계정으로 시작할까요?' },
  { icon: LockKeyhole, name: '보안과 도구', title: '로그인 정보와 도구' },
  { icon: SlidersHorizontal, name: '채팅 기본값', title: '새 탭을 내 방식대로' },
];

function displayPath(value: string) {
  const home = window.deskKernel?.env.homeDir;
  if (!home) return value;
  return value === home ? '~' : value.startsWith(home + '/') ? '~' + value.slice(home.length) : value;
}

function Diagnostics({ status }: { status?: PiStatus }) {
  const checks = [
    { name: '키체인', icon: KeyRound, ready: status?.keychain, ok: 'Pi 구독 인증을 암호화해 이 Mac에 저장합니다.', missing: '키체인을 사용할 수 없어 로그인을 멈췄습니다. 잠금을 해제한 뒤 로그인을 다시 시도하세요.' },
    { name: 'Pi SDK', icon: Layers, ready: status?.version, ok: 'v' + status?.version + ' · ChatGPT 구독 전용', missing: 'Node 22.19 이상에서 npm install -g @earendil-works/pi-coding-agent' },
    { name: '영상과 원음', icon: Video, ready: status?.media && status.ffmpeg, ok: 'GPT-6.3 Astra · video_read · audio_read', missing: !status?.ffmpeg ? 'FFmpeg와 ffprobe를 설치하고 다시 확인하세요.' : 'Pi에 mm-pi-media 확장을 설치하면 사용할 수 있습니다.' },
  ];
  return <>
    <div className="acct-checks">{checks.map(({ icon: Icon, name, ready, ok, missing }) =>
      <div key={name}>
        <Icon size={18} />
        <div><strong>{name}</strong><small>{!status ? 'Pi를 사용할 수 없습니다.' : ready === null && name === '키체인' ?
          'Pi 로그인이나 첫 전송 때 확인합니다. 인증 정보는 암호화해 저장합니다.' : ready ? ok : missing}</small></div>
        {ready === null && name === '키체인' ? <LockKeyhole size={16} /> : ready ? <Check className="acct-ok" size={17} /> : <CircleAlert size={16} className="acct-warn" />}
      </div>)}
    </div>
    <p>Codex, Claude, 반중력의 인증은 각 CLI가 관리합니다. Pi는 별도 로그인이 필요하며 기존 인증 파일을 가져오지 않습니다.</p>
  </>;
}

function AccountSetup({ ctx, request, close }: { ctx: Context; request: Request; close: () => void }) {
  const config = ctx.config.useConfig();
  const initial = !config.setupComplete && !config.setupDismissed;
  const available = useChatSessionStore(state => state.availableAdapters);
  const choices = engines.filter(([id]) => available.some(item => item.id === id));
  const [selection, setEngine] = useState(request.adapterId || (!initial && config.defaultAdapter) || '');
  const engine = choices.find(([id]) => id === selection)?.[0] || choices[0]?.[0] || '';
  const [defaults, setDefaults] = useState(config.defaultProfiles ?? {});
  const [name, setName] = useState('');
  const [step, setStep] = useState(0);
  const [folder, setFolder] = useState(config.defaultCwd || '');
  const [mode, setMode] = useState<PaneChatConfig['pendingMessageMode']>(
    config.pendingMessageMode || 'auto'
  );
  const [key, setKey] = useState(config.sendKey || 'enter');
  const [pending, setPending] = useState(false);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [revision, refresh] = useState(0);
  const [pi, setPi] = useState<PiStatus>();
  const [info, setInfo] = useState<AgentRuntimeInfo>();
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const profiled = supportsProfiles(engine);
  const active = choices.find(([id]) => id === engine);
  const label = active?.[1];
  const isPi = engine === 'agent-pi';
  const accounts = useChatProfiles(ctx, profiled && active ? engine : undefined, undefined, '');
  const profiles = accounts.profiles.filter(profile => profile.managed);
  const selected = profiles.find(profile => profile.id === defaults[engine]);
  const canLogin = !isPi || Boolean(pi?.version);
  const canSave = active && (!profiled || (selected && canLogin));
  const busy = pending || saving;

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  useEffect(() => { heading.current?.focus(); }, [step]);

  useEffect(() => {
    if (!isPi) return;
    let live = true;
    void ctx.rpc.invoke<PiStatus>('agent-pi:status').then(value => {
      if (live) setPi(value);
    }).catch(() => { if (live) setPi(undefined); });
    return () => { live = false; };
  }, [ctx, revision, isPi]);

  useEffect(() => {
    setInfo(undefined);
    if (!active || isPi) return;
    let live = true;
    void ctx.rpc.invoke<AgentRuntimeInfo>(engine + ':runtime.info').then(value => {
      if (live) setInfo(value);
    }).catch(() => { if (live) setNotice('실행 환경을 확인할 수 없습니다.'); });
    return () => { live = false; };
  }, [ctx, engine, revision, isPi, active]);

  const choose = (id: string) => {
    setDefaults(prev => ({ ...prev, [engine]: id }));
    setNotice('');
  };

  const login = async (existing?: ChatProfile) => {
    if (busy || !active || !canLogin) return;
    const label = existing?.label ?? name.trim();
    if (profiled && !validProfileName(label)) return setNotice('영문 또는 숫자로 시작하는 1~32자로 입력하세요. -와 _도 쓸 수 있습니다.');
    if (!existing && profiles.some(p => p.label.toLowerCase() === label.toLowerCase())) return setNotice('이미 사용 중인 프로필 이름입니다.');
    setPending(true);
    setNotice('');
    try {
      const result = await ctx.rpc.invoke<AuthResult>(engine + (profiled ? ':profiles.add' : ':auth.login'),
        profiled ? { name: label, profileId: existing?.id } : undefined);
      if (isPi) refresh(n => n + 1);
      if (result.ok) {
        if (result.profileId) choose(result.profileId);
        setName('');
        setNotice('로그인을 마쳤습니다.');
        if (!isPi) refresh(n => n + 1);
      } else setNotice(profiled && result.error ? result.error : '로그인을 완료하지 못했습니다. 다시 시도하세요.');
    } catch {
      setNotice('로그인을 시작할 수 없습니다. 설치와 설정을 확인하세요.');
    } finally {
      setPending(false);
    }
  };

  const finish = async (save: boolean) => {
    if (busy || (save && !canSave)) return;
    setSaving(true);
    try {
      if (save) {
        if (profiled) {
          const latest = await ctx.rpc.invoke<ChatProfile[]>(engine + ':profiles.list');
          if (!latest.some(row => row.managed && row.id === selected?.id)) {
            setStep(0);
            return setNotice('계정 정보가 바뀌었습니다. 다시 선택하세요.');
          }
        }
        await ctx.config.set({
          setupComplete: true, defaultAdapter: engine, defaultProfiles: defaults, defaultCwd: folder,
          sendKey: key, pendingMessageMode: mode,
        });
        const { callbacks, runningSessions, queuedPromptsBySession } = useChatSessionStore.getState();
        const focused = initial ? ctx.workspace.getFocusedTab() : null;
        if (focused?.tab.paneType === 'chat' && focused.tab.state.welcome === true) {
          ctx.workspace.convertTab(focused.groupId, focused.tab.id, 'chat', {
            adapterId: engine, profileId: selected?.id, inheritCwd: false, cwd: folder || undefined,
          });
        }
        const sid = request.sessionId;
        const target = sid && callbacks?.findTabBySessionId(sid);
        if (sid && target && target.state.adapterId === engine && !target.state.externalSessionId &&
            !target.state.agyConversationId && !runningSessions[sid] && !queuedPromptsBySession[sid]?.length) {
          if (selected && target.state.profileId !== selected.id) {
            callbacks?.updateTabStateBySession(sid, {
              profileId: selected.id, model: 'default', effort: 'default',
              ...(engine === 'agent-pi' && { piHarness: 'efficiency' as const }),
            });
          }
        }
        ctx.ui.toast('새 채팅의 기본 설정을 저장했습니다.', 'info');
      } else if (initial) await ctx.config.set({ setupDismissed: true });
      close();
    } catch {
      setNotice('저장하지 못했습니다. 계정과 설정 경로를 확인하세요.');
    } finally {
      setSaving(false);
    }
  };

  const pickFolder = async () => {
    try {
      const picked = await ctx.rpc.invoke<string | null>('pane-chat:pickDirectory');
      if (picked) setFolder(picked);
    } catch {
      setNotice('작업 폴더를 열지 못했습니다.');
    }
  };

  const navigate = (index: number) => { setStep(index); setNotice(''); };

  return <dialog ref={dialog} className="acct" aria-labelledby="acct-title" onCancel={event => {
    event.preventDefault();
    void finish(false);
  }}>
    <div className="acct-shell">
      <aside>
        <div className="acct-brand"><span><Layers size={18} /></span>제제이야</div>
        <nav>{steps.map(({ icon: Icon, name }, index) =>
          <button key={name} disabled={busy} aria-current={step === index ? 'step' : undefined} onClick={() => navigate(index)}>
            <Icon size={16} />{name}
          </button>)}</nav>
        <div className="acct-rail-end"><small>새 채팅 기본값</small>
          <div>{active && <ProviderIcon size={16} adapterId={engine} tone="brand" />}{label ?? '선택 필요'}</div>
          {profiled && <small>{selected?.label || '계정 미선택'}</small>}
        </div>
      </aside>
      <section>
        <header>
          <div><small>{initial ? '시작 설정' : '계정 관리'} · {step + 1} / 3</small>
            <h2 id="acct-title" ref={heading} tabIndex={-1}>{steps[step].title}</h2></div>
          <button aria-label="닫기" className="acct-icon" disabled={busy} onClick={() => void finish(false)}><X size={17} /></button>
        </header>
        <main>
          {step === 0 && <>
            <div className="acct-engines">{choices.map(([id, title]) =>
              <button key={id} aria-pressed={engine === id} disabled={busy} onClick={() => {
                setEngine(id); setName(''); setNotice('');
              }}><ProviderIcon size={16} adapterId={id} tone="brand" />{title}</button>)}</div>
            {!active ? <p>사용 가능한 엔진이 없습니다. 플러그인 설정에서 사용할 엔진을 켜세요.</p> : profiled ? <>
              <p>{isPi ? 'Pi에서 쓸 ChatGPT 구독을 연결하세요. 인증은 키체인으로 보호됩니다.' :
                '계정을 고르면 새 탭의 기본값이 됩니다. 기존 대화는 원래 계정을 유지합니다.'}</p>
              {!!profiles.length && <div className="acct-profiles">{profiles.map(profile =>
                <div key={profile.id} className="acct-row" data-selected={selected?.id === profile.id}>
                  <button disabled={busy} title={profile.homePath} aria-pressed={selected?.id === profile.id} onClick={() => choose(profile.id)}>
                    <span className="acct-avatar">{profile.label[0].toUpperCase()}</span>
                    <span><strong>{profile.label}</strong> {profile.email && <em>{profile.email}</em>}
                      {!isPi && <small>{displayPath(profile.homePath)}</small>}</span>
                    {selected?.id === profile.id && <Check className="acct-ok" size={16} />}
                  </button>
                  {isPi && <button className="acct-link" disabled={busy || !canLogin} onClick={() => void login(profile)}>재로그인</button>}
                </div>
              )}</div>}
              {canLogin ? <form onSubmit={e => { e.preventDefault(); void login(); }}>
                <input aria-label="새 프로필 이름" maxLength={32} autoComplete="off" spellCheck={false}
                  placeholder="새 프로필 이름" disabled={busy} value={name} onChange={e => setName(e.target.value)} />
                <button className="acct-secondary" type="submit" disabled={!name.trim() || busy}><KeyRound size={14} />추가 및 로그인</button>
              </form> : <button className="acct-link" onClick={() => navigate(1)}>Pi 설치 확인 <ArrowRight size={13} /></button>}
              <small>{isPi ? 'Pi 프로필은 제제이야 전용 폴더에 보관됩니다.' :
                '~/.codex-workers/' + (name.trim() || '프로필명') + ' · 공식 앱의 기본 인증은 유지됩니다.'}</small>
              {accounts.error && <p role="alert">{accounts.error}</p>}
            </> : <>
              <p>{label} CLI의 로컬 로그인과 설정을 사용합니다.</p>
              <div className="acct-checks"><div><Layers size={18} /><div><strong>{info?.email || info?.cliVersion || '로그인 상태 미확인'}</strong><small title={info?.homePath ?? undefined}>{info?.homePath && displayPath(info.homePath)}</small></div></div></div>
              <button className="acct-secondary" disabled={busy} onClick={() => void login()}><KeyRound size={15} />{label} 로그인</button>
            </>}
          </>}
          {step === 1 && <>
            {isPi ? <Diagnostics status={pi} /> : <div className="acct-checks">
              <div><Layers size={18} /><div><strong>{label} CLI</strong><small>{info?.cliVersion || '버전 미확인'}</small></div></div>
              <div><KeyRound size={18} /><div><strong>로그인</strong>
                <small>{(profiled ? selected?.email || selected?.label : info?.email) || '로그인 상태 미확인'}</small>
              </div></div>
            </div>}
            <button className="acct-link" onClick={() => refresh(n => n + 1)}><RefreshCw size={13} />다시 확인</button>
          </>}
          {step === 2 && <>
            <label>기본 작업 폴더</label>
            <button className="acct-folder" onClick={() => void pickFolder()} title={folder || '홈 폴더'}>
              <FolderOpen size={16} /><span>{folder ? displayPath(folder) : '홈 폴더'}</span><b>선택</b>
            </button>
            <label>메시지 전송</label>
            <div className="acct-segments">{(['enter', 'cmd-enter'] as const).map(option =>
              <button key={option} aria-pressed={key === option} onClick={() => setKey(option)}>{option === 'enter' ? 'Enter' : '⌘ Enter'}</button>)}</div>
            <label>응답 중에 보낸 메시지</label>
            <div className="acct-segments">{([['queue', '대기열에 추가'], ['auto', '자동'], ['immediate', '중단 후 전송']] as const).map(([id, title]) =>
              <button key={id} aria-pressed={mode === id} onClick={() => setMode(id)}>{title}</button>)}</div>
            <p>{mode === 'queue' ? '답변이 끝날 때마다 쌓인 메시지를 하나씩 순서대로 보냅니다.' :
              mode === 'auto' ? '가능하면 진행 중인 작업에 바로 전달합니다.' : '현재 작업을 중단하고 새 메시지를 전송합니다.'}</p>
            <small>응답 중 {key === 'enter' ? '⌘ Enter' : '⌘ ⇧ Enter'}로 항상 대기열에 추가할 수 있습니다.</small>
          </>}
        </main>
        <div className="acct-status" role="status">{pending ? <>
          <Loader2 size={14} className="animate-spin" /> 브라우저에서 인증을 마쳐 주세요.
          <button className="acct-link" onClick={() => void ctx.rpc.invoke(engine + ':auth.cancel').catch(() => setNotice('취소에 실패했습니다.'))}>로그인 취소</button>
        </> : notice || (step === 2 && !canSave && '계정 연결에서 사용할 계정을 먼저 선택하세요.')}</div>
        <footer>
          {step === 0 ? <button className="acct-link" disabled={busy} onClick={() => void finish(false)}>{initial ? '나중에 설정' : '취소'}</button> :
            <button className="acct-link" disabled={busy} onClick={() => navigate(step - 1)}><ChevronLeft size={14} />이전</button>}
          <div>
            {step < 2 && !initial && <button className="acct-secondary" disabled={busy || !canSave} onClick={() => void finish(true)}>저장</button>}
            <button className="acct-primary" disabled={busy || (step === 2 && !canSave)}
              onClick={() => step === 2 ? void finish(true) : navigate(step + 1)}>
              {step === 2 ? '설정 저장' : '다음'}<ArrowRight size={15} />
            </button>
          </div>
        </footer>
      </section>
    </div>
  </dialog>;
}

export function registerAccountSetup(ctx: Context) {
  let show: ((request: Request) => void) | undefined;
  const Overlay = () => {
    const [request, setRequest] = useState<Request | null>(() => {
      const config = ctx.config.get();
      return config.setupComplete || config.setupDismissed ? null : {};
    });
    useEffect(() => {
      show = setRequest;
      return () => { show = undefined; };
    }, []);
    return request && <AccountSetup ctx={ctx} request={request} close={() => setRequest(null)} />;
  };
  const open = () => show?.({});
  ctx.commands.register({
    id: 'pane-chat:accounts', title: '계정 관리 · 시작 설정',
    run: args => show?.((args || {}) as Request),
  });
  ctx.slots.register('overlay.layer', { id: 'pane-chat:setup', zLayer: 'modal', order: 90, Component: Overlay });
  ctx.slots.register('sidebar.section', {
    id: 'pane-chat:account-button', zone: 'footer', order: 1,
    Component: () => <button className="acct-launch" aria-label="프로필" title="프로필 · 계정 관리" onClick={open}><UsersRound size={16} />프로필</button>,
  });
  ctx.slots.register('settings.section', {
    id: 'pane-chat-accounts', group: '에이전트 · 모델', title: '계정 관리', order: 1, icon: UsersRound,
    description: '엔진과 계정, 키체인, 작업 폴더 및 후속 메시지 동작을 관리합니다.',
    Component: () => <button className="acct-launch-settings" onClick={open}><UsersRound size={15} /> 계정 관리 · 시작 설정 열기</button>,
  });
}
