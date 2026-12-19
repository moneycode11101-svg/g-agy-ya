import React, { useEffect, useState } from 'react';
import {
  BookOpen, Boxes, ChevronRight, Copy, Maximize2, FileText, FolderTree, GitBranch, Network,
  PanelRight, RefreshCw, Sparkles, Terminal, Wrench, X, type LucideIcon,
} from 'lucide-react';
import type { RuntimeAssetsProjection, RuntimeContextAsset } from '../../kernel/client';
import { agentRpc } from '../../shared/agentProtocol';
import type { ChatMessage } from '../../shared/types';
import { AGY_RPC, type AgyGenerationPrompt } from '../agent-agy/types';
import { Dependencies, Directory } from '../pane-launcher/ProjectOverview';
import { PROJECT_CONTEXT, PROJECT_REFERENCE, type ProjectContext, type ProjectReference } from '../pane-launcher/types';
import { inspectorTarget } from '../runtime-context-inspector/target';
import type { ChatPaneViewProps } from './ChatPaneView';
import { useChatSessionStore, type ChatTabState } from './chatStore';

const subtle = 'text-[11px] leading-5 text-[var(--muted)]';
const action = 'app-no-drag p-1.5 rounded-md cursor-pointer hover:bg-[var(--surface-active)] text-[var(--muted)] hover:text-[var(--fg)]';
const row = 'flex w-full items-center gap-2 py-1 text-left min-w-0';

function Branch({ icon: Icon, title, count, expanded, children }: {
  icon: LucideIcon; title: string; count?: number; expanded?: boolean; children: React.ReactNode;
}) {
  const [open, setOpen] = useState(!!expanded);
  return <div className="relative pl-4 before:absolute before:w-4 before:top-4 before:h-px before:left-0 before:bg-[var(--border)]">
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
      className="flex items-center w-full h-8 gap-2 px-1.5 rounded-md cursor-pointer hover:bg-[var(--surface-active)] font-medium">
      <ChevronRight size={12} className={open ? 'rotate-90' : ''} />
      <Icon size={14} className="text-[var(--muted)]" />{title}
      {count != null && <span className={subtle + ' tabular-nums ml-auto'}>{count}</span>}
    </button>
    {open && <div className="ml-3 pl-3 pr-1 py-1 mb-1 border-l border-[var(--border)] text-[12px] [overflow-wrap:anywhere]">{children}</div>}
  </div>;
}

function Assets({ items }: { items: RuntimeContextAsset[] }) {
  return <>{items.map(item => <div key={item.id} title={item.sourcePath} className={row}>
    <span className="truncate">{item.name}</span>
    <span className={subtle + ' ml-auto shrink-0'}>{item.pendingNextSession ? '다음 세션' :
      !item.enabled ? '꺼짐' : item.authIssue?.required ? '인증 필요' : '설정됨'}</span>
  </div>)}</>;
}

type Props = { ctx: ChatPaneViewProps['ctx']; state: ChatTabState; messages: ChatMessage[]; close: () => void };

export default function SessionContext({ close, top, ...props }: Props & { top?: boolean }) {
  const [revision, refresh] = useState(0);
  return <aside aria-label="세션 맥락" className="desk-session-panel absolute right-0 inset-y-0 z-30 w-[min(100%,var(--session-overlay-width))] @[560px]/session:relative @[560px]/session:z-auto @[560px]/session:w-[30%] @[560px]/session:min-w-[260px] @[900px]/session:min-w-[292px] max-w-[360px] shrink-0 flex flex-col border-l border-[var(--border)] bg-[var(--bg)] text-[var(--fg)] text-[13px]"
    onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); close(); } }}>
    <header className={`flex items-center gap-1 pl-4 pr-2 shrink-0 ${top ? 'h-11 app-drag' : 'h-9'}`}>
      <GitBranch size={15} className="text-[var(--accent)]" />
      <h3 className="font-semibold ml-1 mr-auto">세션 맥락</h3>
      <button type="button" className={action} title="세션 맥락 새로고침" aria-label="세션 맥락 새로고침"
        onClick={() => refresh(v => v + 1)}><RefreshCw size={14} /></button>
      <button type="button" className={action} title="세션 맥락 닫기" aria-label="세션 맥락 닫기" onClick={close}><PanelRight size={15} /></button>
    </header>
    <ContextTree key={revision} {...props} />
  </aside>;
}

function useGenerationPrompt(ctx: Props['ctx'], id: string | null, running: boolean, messageId?: string, calls?: number) {
  const [result, setResult] = useState<{ id: string; record: AgyGenerationPrompt | null | 'error' }>();
  useEffect(() => {
    if (!id) return;
    let live = true;
    const read = () => void ctx.rpc.invoke<AgyGenerationPrompt | null>(AGY_RPC.SESSIONS_PROMPT, { conversationId: id })
      .then(record => { if (live) setResult({ id, record }); },
        () => { if (live) setResult({ id, record: 'error' }); });
    // A tool round can commit another generation within the same assistant message.
    const timer = setTimeout(read, running ? 400 : 0);
    return () => { live = false; clearTimeout(timer); };
  }, [ctx, id, running, messageId, calls]);
  return result?.id === id ? result.record : undefined;
}

function GenerationPrompt({ record }: { record: AgyGenerationPrompt }) {
  const [selected, select] = useState('');
  const part = record.sections.find(s => s.name === selected);
  return <>
    <p className={subtle}>{record.model} · 최근 저장 요청 #{record.generation}{record.step != null && ' · 단계 ' + record.step}</p>
    {!!record.sections.length && <select aria-label="시스템 프롬프트 섹션" value={part?.name ?? ''}
      className="my-1 px-2 py-1.5 w-full rounded-md bg-[var(--sidebar)] cursor-pointer"
      onChange={e => select(e.target.value)}>
      <option value="">전체 원문 · {record.sections.length}개 섹션</option>
      {record.sections.map(s => <option key={s.name} value={s.name}>{s.name}</option>)}
    </select>}
    <PromptText key={part?.name} title={part?.name ?? '반중력 요청 원문'} text={part?.text ?? record.prompt} />
  </>;
}

function ContextTree({ ctx, state, messages }: Omit<Props, 'close'>) {
  const { cwd, adapterId } = state;
  const pi = adapterId === 'agent-pi';
  const target = inspectorTarget(state);
  const [project, setProject] = useState<ProjectContext | null>();
  const [runtime, setRuntime] = useState<RuntimeAssetsProjection | null>();
  useEffect(() => {
    let live = true;
    void ctx.rpc.invoke<ProjectContext>(PROJECT_CONTEXT, { cwd }).then(
      data => { if (live) setProject(data); }, () => { if (live) setProject(null); });
    if (target) void ctx.rpc.invoke<RuntimeAssetsProjection>(agentRpc(adapterId, 'assets.scan'),
      { cwd, profileId: target.profileId }).then(
      data => { if (live) setRuntime(data ?? null); }, () => { if (live) setRuntime(null); });
    return () => { live = false; };
  }, [ctx, cwd, adapterId, target?.profileId, !!target]);

  let index = messages.length - 1;
  while (index >= 0 && (messages[index].role === 'system' || messages[index].steered)) index--;
  const latest = messages[index]?.role === 'assistant' ? messages[index] : undefined;
  const externalId = state.externalSessionId ?? state.agyConversationId;
  const running = useChatSessionStore(s => !!s.runningSessions[state.sessionId]);
  useEffect(() => {
    if (!externalId || running || pi) return;
    void useChatSessionStore.getState().syncSessionFromDisk(state.sessionId, adapterId, externalId);
  }, [state.sessionId, adapterId, externalId, running, pi]);
  const snapshot = latest?.turnContext;
  const calls = latest?.tools ?? [];
  const agy = adapterId === 'agent-agy';
  const result = useGenerationPrompt(ctx, agy ? externalId : null, running, latest?.id, calls.length);
  const generation = result && result !== 'error' ? result : null;
  const active = generation?.tools ?? snapshot?.activeTools ?? [];
  const inactive = snapshot?.availableTools?.filter(t => !active.includes(t)) ?? [];
  const assets = runtime?.assets ?? [];
  const mcp = assets.filter(a => a.kind === 'mcp');
  const rules = assets.filter(a => a.kind === 'rule' && a.enabled && (a.scope === 'global' || a.scope === 'workspace'));
  const renderAsset = (asset: RuntimeContextAsset, expanded = false) => <Reference
    key={asset.sourcePath} ctx={ctx} cwd={cwd} adapterId={adapterId} profileId={target?.profileId}
    asset={asset} expanded={expanded} file={{ path: asset.sourcePath, label: asset.name,
      scope: asset.scope === 'workspace' ? 'project' : 'global' }} />;
  const reveal = (targetPath: string) => void ctx.rpc.invoke('kernel:shell:show-in-finder', { targetPath });
  function references(title: string, kind: 'rule' | 'skill', scope: ProjectReference['scope']) {
    // Pi's resource picker spans engines. Other adapters own their own profile roots.
    const files = (kind === 'rule' ? project?.instructions : project?.skills)?.filter(f =>
      f.scope === scope && (pi || (adapterId === 'agent-codex' && (
        (kind === 'skill' && /\/\.agents\/skills\//.test(f.path)) ||
        (scope === 'project' && (kind === 'rule' ? /^AGENTS(\.override)?\.md$/.test(f.label) : f.path.includes('/.codex/skills/')))
      )))) ?? [];
    const extras = assets.filter(a => a.kind === kind && (a.scope === 'workspace') === (scope === 'project')
      && !files.some(f => f.path === a.sourcePath));
    const count = files.length + extras.length;
    return <Branch title={title} icon={kind === 'rule' ? BookOpen : Sparkles} count={project || count ? count : undefined}>
      {files.map(file => <Reference key={file.path} ctx={ctx} cwd={cwd} file={file} />)}
      {extras.map(asset => renderAsset(asset))}
      {!count && <p className={subtle}>{project ? '발견된 파일 없음' : project === null ? '폴더 확인 실패' : '확인 중…'}</p>}
    </Branch>;
  }
  return <div className="overflow-y-auto scroll-thin flex-1 min-h-0 px-3 py-4">
    <div className="flex gap-2 items-center pl-1">
      <span className="w-2 h-2 shrink-0 rounded-full bg-[var(--accent)]" />
      <span className="font-semibold truncate" title={cwd}>{(state.projectLabel || cwd.split('/').filter(Boolean).at(-1) || cwd).normalize('NFC')}</span>
    </div>
    <div className="border-l border-[var(--border)] ml-2 pb-2">
      <p className={subtle + ' pl-4 truncate'}>{adapterId.replace('agent-', '')} · {state.model || '기본 모델'} · {state.mode}</p>
      <h4 className={subtle + ' pl-4 pt-4 pb-1 font-medium'}>{latest ? '최근 응답 · 요청 구성' : '현재 세션 · 요청 구성'}</h4>
      <Branch title="시스템 프롬프트" icon={Terminal} expanded>
        {generation ? <GenerationPrompt key={externalId} record={generation} /> : agy && <p className={subtle}>
          {!externalId ? '첫 요청을 저장하면 원문이 표시됩니다.' :
            result === undefined ? '반중력 요청 원문 읽는 중…' :
            result === 'error' ? '요청 DB를 읽지 못했습니다. 새로고침해 주세요.' :
            '이 세션의 최근 요청에 저장된 원문이 없습니다.'}
        </p>}
        <LocalPrompt ctx={ctx} state={state} snapshot={snapshot} />
        {!pi && !generation && (!agy || result !== undefined) && !snapshot?.systemPrompt && <>
          {!agy && latest && <p className={subtle}>기록에 기본 프롬프트 전문은 없습니다.</p>}
          {!agy && !latest && !rules.length && <p className={subtle}>첫 요청 후 기록된 지시문이 표시됩니다.</p>}
          {!!rules.length && <div className="mt-2">
            <p className={subtle}>현재 엔진의 로컬 지침 · 파일 기준</p>
            {rules.map((rule, i) => renderAsset(rule, i === 0 && !snapshot?.append))}
          </div>}
        </>}
        {snapshot?.requestMetadata && <PromptText title="요청 환경·설정 원문" text={snapshot.requestMetadata} />}
      </Branch>
      {!!snapshot?.resources?.length && <Branch title="읽은 지침과 스킬" icon={BookOpen} count={snapshot.resources.length} expanded>
        {snapshot.resources.map((resource, i) => <div key={i} className={row}>
          <span className={subtle}>{resource.scope === 'project' ? '프로젝트' : '전역'} · {resource.kind === 'skill' ? '스킬' : '지침'}</span>
          {resource.label}
        </div>)}
      </Branch>}
      <Branch title="도구 호출" icon={Wrench} count={calls.length} expanded>
        {!calls.length && <p className={subtle}>기록된 호출 없음</p>}
        {calls.map((tool, i) => <div key={tool.id + i} className={row}>
          <span className={subtle}>{i + 1}</span><span>{tool.name}</span>
          <span className={subtle + ' shrink-0 ml-auto'}>{{ running: '실행 중', done: '완료', error: '오류' }[tool.status]}</span>
        </div>)}
      </Branch>
      {(generation || snapshot?.activeTools) && <Branch title={generation ? '최근 요청에 포함된 도구' : '활성 도구'} icon={Wrench} count={active.length}>
        {active.join(' · ')}
        {!!inactive.length && <><p className={subtle + ' mt-2'}>필요할 때 로드</p>{inactive.join(' · ')}</>}
      </Branch>}
      <Branch title="MCP 서버" icon={Network} count={snapshot?.fromTranscript ? undefined : snapshot?.servers.length}>
        {generation?.sections.filter(s => s.name === 'mcp_servers').map(s =>
          <PromptText key={s.name} title="최근 요청 · mcp_servers" text={s.text} />)}
        {(!generation || (snapshot && !snapshot.fromTranscript)) && <>
          <p className={subtle}>앱이 요청에 지정한 서버</p>
          {snapshot && !snapshot.fromTranscript ? snapshot.servers.join(' · ') || '없음' : '기록 없음'}
        </>}
        {!pi && <><p className={subtle + ' mt-2'}>현재 설정 · {runtime ? mcp.length + '개' : '미확인'}</p><Assets items={mcp} /></>}
      </Branch>
      <h4 className={subtle + ' pl-4 pt-5 pb-1 font-medium'}>현재 폴더와 설정</h4>
      <p className={subtle + ' pl-4 mb-2'}>{pi ? 'Pi는 지침 파일과 스킬을 자동으로 읽지 않습니다.' : '발견된 파일과 설정입니다. 응답에 사용됐는지는 확인할 수 없습니다.'}</p>
      {!pi && !runtime && <p className={subtle + ' pl-4'}>{!target || runtime === null ? '계정 설정 조회 불가' : '설정 확인 중…'}</p>}
      <Branch title="프로젝트 디렉토리" icon={FolderTree}>
        {[cwd, ...state.addDirs ?? []].map((dir, i) => <div key={dir}>
          <button type="button" className="text-left text-[var(--accent)] cursor-pointer py-1" title="Finder에서 보기" onClick={() => reveal(dir)}>
            {i ? '추가 · ' : ''}{dir.normalize('NFC')}
          </button>
          <Directory ctx={ctx} cwd={dir} parts={[]} />
        </div>)}
      </Branch>
      {references('전역 지침', 'rule', 'global')}
      {references('프로젝트 지침', 'rule', 'project')}
      {references('프로젝트 스킬', 'skill', 'project')}
      {references('전역 스킬', 'skill', 'global')}
      <Branch title="의존성" icon={Boxes} count={project?.dependencies.length}>
        {project ? <Dependencies ctx={ctx} cwd={cwd} data={project} /> : project === null ? '조회 실패' : '확인 중…'}
      </Branch>
      {project?.notes.map(note => <p key={note} className={subtle + ' pl-4'}>{note}</p>)}
    </div>
  </div>;
}

function PromptText({ title, text }: { title: string; text: string }) {
  const dialog = React.useRef<HTMLDialogElement>(null);
  const [copied, setCopied] = useState('');
  const copy = async () => {
    try { await navigator.clipboard.writeText(text); setCopied('복사됨'); }
    catch { setCopied('복사 실패'); }
    setTimeout(() => setCopied(''), 1500);
  };
  const heading = <span className="flex items-center gap-1">
    <span className={subtle + ' mr-auto'}>{title}</span>
    <button type="button" className={action} title="원문 복사" aria-label="원문 복사" onClick={copy}>
      {copied || <Copy size={13} />}
    </button>
  </span>;
  const style = 'select-text whitespace-pre-wrap [overflow-wrap:anywhere] scroll-thin overflow-auto';
  return <>
    <div className="flex items-center"><div className="flex-1">{heading}</div>
      <button type="button" className={action} title="크게 보기" aria-label="크게 보기"
        onClick={() => dialog.current?.showModal()}><Maximize2 size={13} /></button>
    </div>
    <pre className={style + ' text-[11.5px] leading-5 max-h-72 p-2.5 rounded-md bg-[var(--sidebar)]'}>{text}</pre>
    <dialog ref={dialog} aria-label={title} onKeyDown={e => e.stopPropagation()}
      className="m-auto w-[min(850px,90vw)] rounded-xl bg-[var(--bg)] text-[var(--fg)] shadow-xl backdrop:bg-black/30">
      <div className="flex items-center px-4 py-2 border-b border-[var(--border)]">
        <div className="flex-1">{heading}</div>
        <button type="button" className={action} aria-label="닫기" onClick={() => dialog.current?.close()}><X size={15} /></button>
      </div>
      <pre className={style + ' text-[13px] leading-6 p-5 max-h-[75vh]'}>{text}</pre>
    </dialog>
  </>;
}

function LocalPrompt({ ctx, state, snapshot }: Pick<Props, 'ctx' | 'state'> & { snapshot?: ChatMessage['turnContext'] }) {
  const { adapterId, cwd, model, effort, mode, addDirs } = state;
  const [preview, setPreview] = useState<string | null>();
  const needsPreview = adapterId === 'agent-pi' && !snapshot?.systemPrompt;
  useEffect(() => {
    if (!needsPreview) return;
    let live = true;
    setPreview(undefined);
    void ctx.rpc.invoke<string>('agent-pi:prompt.preview', { cwd, model, effort, mode, addDirs })
      .then(text => { if (live) setPreview(text); }, () => { if (live) setPreview(null); });
    return () => { live = false; };
  }, [ctx, needsPreview, cwd, model, effort, mode, addDirs]);
  return <>
    {snapshot?.systemPrompt ? <PromptText title={adapterId === 'agent-codex' ? 'Codex 세션 기본 지침' :
      adapterId === 'agent-claude' ? 'Claude 요청 원문' : 'Pi 요청 원문'} text={snapshot.systemPrompt} />
      : needsPreview ? preview ? <PromptText title="Pi 미리보기 · 현재 설정" text={preview} />
        : <p className={subtle}>{preview === null ? 'Pi 미리보기를 불러오지 못했습니다.' : 'Pi 원문 생성 중…'}</p>
      : null}
    {adapterId !== 'agent-pi' && snapshot?.append && <PromptText title="앱 추가 지침" text={snapshot.append} />}
    {snapshot?.recordedMessages && <PromptText title="응답 전 시스템 메시지" text={snapshot.recordedMessages} />}
    {snapshot?.directive && <PromptText title="이번 요청의 추가 지시" text={snapshot.directive} />}
  </>;
}

function Reference({ ctx, cwd, file, asset, adapterId, profileId, expanded }: {
  ctx: Props['ctx']; cwd: string; file: ProjectReference; asset?: RuntimeContextAsset;
  adapterId?: string; profileId?: string; expanded?: boolean;
}) {
  const [open, setOpen] = useState(!!expanded);
  const [text, setText] = useState<string | null>();
  useEffect(() => {
    if (!open) return;
    let live = true;
    setText(undefined);
    const request = asset && adapterId
      ? ctx.rpc.invoke<string>(agentRpc(adapterId, 'assets.read'), { cwd, profileId, file: file.path, id: asset.id })
      : ctx.rpc.invoke<string>(PROJECT_REFERENCE, { cwd, file: file.path });
    void request.then(
      value => { if (live) setText(value); }, () => { if (live) setText(null); });
    return () => { live = false; };
  }, [ctx, cwd, file.path, open, asset?.id, adapterId, profileId]);
  return <>
    <div className="flex items-center">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} title={file.path}
        className={row + ' cursor-pointer hover:text-[var(--accent)]'}>
        <ChevronRight size={12} className={open ? 'rotate-90 shrink-0' : 'shrink-0'} />
        <span>{file.label.normalize('NFC')}</span>
        {asset && !asset.enabled && <span className={subtle}>꺼짐</span>}
        {file.path.endsWith('/SKILL.md') && <span className={subtle + ' ml-auto'}>{file.path.split('/skills/')[0].split('/').at(-1)}</span>}
      </button>
      <button type="button" className={action} title={'Finder에서 보기 · ' + file.path}
        onClick={() => void ctx.rpc.invoke('kernel:shell:show-in-finder', { targetPath: file.path })}>
        <FileText size={13} />
      </button>
    </div>
    {open && asset && <p className={subtle + ' select-text break-all'}>
      {asset.sourcePath}{asset.realPath && asset.realPath !== asset.sourcePath && ' → ' + asset.realPath}
    </p>}
    {open && (text ? <PromptText title="파일 원문" text={text} /> : <p className={subtle}>
      {text === null ? '파일 경로와 크기(512 KiB 이하)를 확인하세요.' : text === '' ? '빈 파일' : '읽는 중…'}
    </p>)}
  </>;
}
