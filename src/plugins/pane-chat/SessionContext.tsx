import React, { useEffect, useState } from 'react';
import {
  BookOpen, Boxes, Check, ChevronRight, Copy, Maximize2, FileText, Folder, FolderTree, Network,
  PanelRight, RefreshCw, Sparkles, Terminal, Wrench, X, type LucideIcon,
} from 'lucide-react';
import { ProviderIcon } from '../../components/ProviderIcon';
import { PI_MODELS } from '../agent-pi/models';
import { FALLBACK_CODEX_MODELS } from '../agent-codex/types';
import { chatModeOptions } from './chatModes';
import { formatModelDisplayLabel } from './modelCatalog';
import './sessionContext.css';
import type { RuntimeAssetsProjection, RuntimeContextAsset } from '../../kernel/client';
import { agentRpc } from '../../shared/agentProtocol';
import type { ChatMessage } from '../../shared/types';
import { AGY_RPC, type AgyGenerationPrompt } from '../agent-agy/types';
import { Dependencies, Directory } from '../pane-launcher/ProjectOverview';
import { PROJECT_CONTEXT, PROJECT_REFERENCE, type ProjectContext, type ProjectReference } from '../pane-launcher/types';
import { inspectorTarget } from '../runtime-context-inspector/target';
import type { ChatPaneViewProps } from './ChatPaneView';
import { useChatSessionStore, type ChatTabState } from './chatStore';

const subtle = 'text-[12px] leading-5 text-[var(--muted)]';
const action = 'app-no-drag desk-icon-button';
const row = 'flex w-full items-center gap-2 py-1 text-left min-w-0';

function Branch({ icon: Icon, title, count, expanded, children }: {
  icon: LucideIcon; title: string; count?: number | string; expanded?: boolean; children: React.ReactNode;
}) {
  const [override, setOpen] = useState<boolean>();
  const open = override ?? !!expanded;
  return <div className="context-section">
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="context-disclosure">
      <Icon size={15} />
      <span className="truncate mr-auto">{title}</span>
      {count != null && count !== 0 && <span className="context-count">{count}</span>}
      <ChevronRight size={13} className={open ? 'rotate-90' : ''} />
    </button>
    {open && <div className="context-content">{children}</div>}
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

export default function SessionContext({ close, top, setWidth, ...props }: Props & {
  top?: boolean;
  setWidth: (width?: number) => void;
}) {
  const [revision, refresh] = useState(0);
  const panel = React.useRef<HTMLElement>(null);
  const [width, resize] = useState(props.state.contextWidth);
  const [bounds, setBounds] = useState({ current: 320, max: 480 });
  React.useLayoutEffect(() => {
    const node = panel.current;
    const parent = node?.parentElement;
    if (!node || !parent) return;
    const main = parent.querySelector<HTMLElement>(':scope > [data-pane-main]');
    const observer = new ResizeObserver(() => {
      // An overlaid inspector must not leave editable fields behind it in the tab order.
      const overlay = getComputedStyle(node).position === 'absolute';
      if (main && main.inert !== overlay) {
        if (overlay && main.contains(document.activeElement)) node.focus({ preventScroll: true });
        main.inert = overlay;
      }
      const max = Math.max(264, Math.min(480, parent.clientWidth - 400));
      setBounds({ current: Math.min(max, node.offsetWidth), max });
    });
    observer.observe(node);
    observer.observe(parent);
    if (document.activeElement === document.body) node.focus({ preventScroll: true });
    return () => {
      observer.disconnect();
      if (main) main.inert = false;
    };
  }, []);
  const start = React.useRef<{ x: number; width: number } | null>(null);
  const constrain = (next: number) => Math.round(Math.max(264, Math.min(bounds.max, next)));
  return <>
    <button type="button" tabIndex={-1} aria-label="대화로 돌아가기" className="context-backdrop" onClick={close} />
    <aside aria-label="세션 맥락" ref={panel} tabIndex={-1} className="context-panel"
      style={{ '--context-width': width == null ? undefined : width + 'px' } as React.CSSProperties}
      onKeyDown={e => {
        if (e.key === 'Escape' && !e.nativeEvent.isComposing && e.target instanceof HTMLElement && e.target.tagName !== 'SELECT') {
          e.stopPropagation();
          close();
        }
      }}>
      <div className="context-resize app-no-drag" role="separator" tabIndex={0}
        aria-label="세션 맥락 너비" aria-orientation="vertical" aria-valuemin={264} aria-valuemax={bounds.max}
        aria-valuenow={bounds.current} title="드래그로 너비 조절 · 두 번 클릭해 기본 너비 복원"
        onPointerDown={e => {
          if (e.button !== 0 || !panel.current) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          start.current = { x: e.clientX, width: panel.current.offsetWidth };
        }}
        onPointerMove={e => {
          if (start.current) resize(constrain(start.current.width + start.current.x - e.clientX));
        }}
        onLostPointerCapture={() => {
          if (start.current && width !== props.state.contextWidth) setWidth(width);
          start.current = null;
        }}
        onDoubleClick={() => { resize(undefined); setWidth(); }}
        onKeyDown={e => {
          if ((e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') || !panel.current) return;
          e.preventDefault();
          const value = constrain(panel.current.offsetWidth + (e.key === 'ArrowLeft' ? 16 : -16));
          resize(value);
          setWidth(value);
        }} />
      <header className={`flex items-center gap-1 pl-5 pr-3 shrink-0 ${top ? 'h-[52px] app-drag' : 'h-10'}`}>
        <h3 className="text-[14px] font-medium mr-auto">세션 맥락</h3>
        <button type="button" className={action} title="세션 맥락 새로고침" aria-label="세션 맥락 새로고침"
          onClick={() => refresh(v => v + 1)}><RefreshCw size={14} /></button>
        <button type="button" className={action} title="세션 맥락 닫기" aria-label="세션 맥락 닫기" onClick={close}><PanelRight size={16} /></button>
      </header>
      <ContextTree revision={revision} {...props} />
    </aside>
  </>;
}

function useGenerationPrompt(ctx: Props['ctx'], id: string | null, running: boolean, revision: number, messageId?: string, calls?: number) {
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
  }, [ctx, id, running, revision, messageId, calls]);
  return result?.id === id ? result.record : undefined;
}

function GenerationPrompt({ record }: { record: AgyGenerationPrompt }) {
  const [selected, select] = useState('');
  const part = record.sections.find(s => s.name === selected);
  return <>
    <p className={subtle}>{record.model} · 최근 저장 요청 #{record.generation}{record.step != null && ' · 단계 ' + record.step}</p>
    {!!record.sections.length && <select aria-label="시스템 프롬프트 섹션" value={part?.name ?? ''}
      className="my-2 px-2 py-1.5 w-full rounded-md bg-[var(--card)] border border-[var(--border-strong)] cursor-pointer"
      onChange={e => select(e.target.value)}>
      <option value="">전체 원문 · {record.sections.length}개 섹션</option>
      {record.sections.map(s => <option key={s.name} value={s.name}>{s.name}</option>)}
    </select>}
    <PromptText key={part?.name} title={part?.name ?? '반중력 요청 원문'} text={part?.text ?? record.prompt} />
  </>;
}

function ContextTree({ ctx, state, messages, revision }: Omit<Props, 'close'> & { revision: number }) {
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
  }, [ctx, cwd, adapterId, target?.profileId, !!target, revision]);

  let index = messages.length - 1;
  while (index >= 0 && (messages[index].role === 'system' || messages[index].steered)) index--;
  const latest = messages[index]?.role === 'assistant' ? messages[index] : undefined;
  const externalId = state.externalSessionId ?? state.agyConversationId;
  const running = useChatSessionStore(s => !!s.runningSessions[state.sessionId]);
  useEffect(() => {
    if (!externalId || running || pi) return;
    void useChatSessionStore.getState().syncSessionFromDisk(state.sessionId, adapterId, externalId);
  }, [state.sessionId, adapterId, externalId, running, pi, revision]);
  const snapshot = latest?.turnContext;
  const calls = latest?.tools ?? [];
  const agy = adapterId === 'agent-agy';
  const result = useGenerationPrompt(ctx, agy ? externalId : null, running, revision, latest?.id, calls.length);
  const generation = result && result !== 'error' ? result : null;
  const active = generation?.tools ?? snapshot?.activeTools ?? [];
  const inactive = snapshot?.availableTools?.filter(t => !active.includes(t)) ?? [];
  const assets = runtime?.assets ?? [];
  const mcp = assets.filter(a => a.kind === 'mcp');
  const rules = assets.filter(a => a.kind === 'rule' && a.enabled && (a.scope === 'global' || a.scope === 'workspace'));
  const renderAsset = (asset: RuntimeContextAsset, expanded = false) => <Reference
    key={revision + asset.sourcePath} ctx={ctx} cwd={cwd} adapterId={adapterId} profileId={target?.profileId}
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
      {files.map(file => <Reference key={revision + file.path} ctx={ctx} cwd={cwd} file={file} />)}
      {extras.map(asset => renderAsset(asset))}
      {!count && <p className={subtle}>{project ? '발견된 파일 없음' : project === null ? '폴더 확인 실패' : '확인 중…'}</p>}
    </Branch>;
  }
  const projectName = (state.projectLabel || cwd.split('/').filter(Boolean).at(-1) || cwd).normalize('NFC');
  const catalog = useChatSessionStore(s => s.availableModelsByAdapter[adapterId]);
  const fallback = pi ? PI_MODELS : adapterId === 'agent-codex' ? FALLBACK_CODEX_MODELS : [];
  const model = formatModelDisplayLabel(state.model, catalog?.length ? catalog : fallback, '기본 모델');
  return <div className="context-scroll overflow-y-auto scroll-thin flex-1 min-h-0">
    <div className="context-overview">
      <button type="button" className="context-folder" title={cwd + ' · Finder에서 보기'} onClick={() => reveal(cwd)}>
        <Folder size={16} className="shrink-0" />
        <span className="truncate">{projectName}</span>
      </button>
      <div className="context-model" title={adapterId.replace('agent-', '') + ' · ' + state.model}>
        <ProviderIcon adapterId={adapterId} size={14} tone="brand" />
        <span className="truncate">{model}</span>
        <span className="context-mode">{chatModeOptions(adapterId, state.mode).label}</span>
      </div>
    </div>
    <section className="context-group">
      <h4>{latest ? '최근 응답' : '현재 세션'}</h4>
      <Branch title="시스템 프롬프트" icon={Terminal} count={generation?.sections.length ? generation.sections.length + "개 섹션" : undefined}>
        {generation ? <GenerationPrompt key={externalId} record={generation} /> : agy && <p className={subtle}>
          {!externalId ? '첫 요청을 저장하면 원문이 표시됩니다.' :
            result === undefined ? '반중력 요청 원문 읽는 중…' :
            result === 'error' ? '요청 DB를 읽지 못했습니다. 새로고침해 주세요.' :
            '이 세션의 최근 요청에 저장된 원문이 없습니다.'}
        </p>}
        <LocalPrompt key={revision} ctx={ctx} state={state} snapshot={snapshot} />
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
      <Branch title="도구 호출" icon={Wrench} count={calls.length} expanded={calls.length > 0}>
        {!calls.length && <p className={subtle}>기록된 호출 없음</p>}
        <ol className="context-tools scroll-thin">
          {calls.map((tool, i) => <li key={tool.id + i} className={row} data-status={tool.status}>
            <span className="text-[var(--muted)] tabular-nums">{i + 1}</span>
            <span className="font-mono truncate" title={tool.name}>{tool.name}</span>
            <span className="context-result">
              {tool.status === 'done' && <Check size={12} />}
              {{ running: '실행 중', done: '완료', error: '오류' }[tool.status]}
            </span>
          </li>)}
        </ol>
      </Branch>
      {(generation || snapshot?.activeTools) && <Branch title={generation ? '요청에 포함된 도구' : '활성 도구'} icon={Wrench} count={active.length}>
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
    </section>
    <section className="context-group">
      <h4>프로젝트 환경</h4>
      {!pi && !runtime && <p className={subtle + ' pl-4'}>{!target || runtime === null ? '계정 설정 조회 불가' : '설정 확인 중…'}</p>}
      <Branch title="프로젝트 디렉토리" icon={FolderTree}>
        {[cwd, ...state.addDirs ?? []].map((dir, i) => <div key={dir}>
          <button type="button" className="text-left text-[var(--accent)] cursor-pointer py-1" title="Finder에서 보기" onClick={() => reveal(dir)}>
            {i ? '추가 · ' : ''}{dir.normalize('NFC')}
          </button>
          <Directory key={revision} ctx={ctx} cwd={dir} parts={[]} />
        </div>)}
      </Branch>
      {references('전역 지침', 'rule', 'global')}
      {references('프로젝트 지침', 'rule', 'project')}
      {references('프로젝트 스킬', 'skill', 'project')}
      {references('전역 스킬', 'skill', 'global')}
      <Branch title="의존성" icon={Boxes} count={project?.dependencies.length}>
        {project ? <Dependencies ctx={ctx} cwd={cwd} data={project} /> : project === null ? '조회 실패' : '확인 중…'}
      </Branch>
      <p className="context-note">{pi ? 'Pi는 지침과 스킬을 자동으로 읽지 않습니다.' : '현재 설정에서 찾은 항목입니다. 응답에 사용됐는지는 확인할 수 없습니다.'}</p>
      {project?.notes.map(note => <p key={note} className="context-note">{note}</p>)}
    </section>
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
    <pre className={style + ' context-source'}>{text}</pre>
    <dialog ref={dialog} aria-label={title} onKeyDown={e => e.stopPropagation()}
      className="m-auto w-[min(850px,90vw)] rounded-xl bg-[var(--bg)] text-[var(--fg)] shadow-xl backdrop:bg-black/30">
      <div className="flex items-center px-4 py-2 border-b border-[var(--border)]">
        <div className="flex-1">{heading}</div>
        <button type="button" className={action} aria-label="닫기" onClick={() => dialog.current?.close()}><X size={15} /></button>
      </div>
      <pre className={style + ' text-[13px] leading-6 p-6 max-h-[75vh]'}>{text}</pre>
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
