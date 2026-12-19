import React, { useEffect, useState } from 'react';
import {
  BookOpen, Boxes, ChevronRight, FileText, FolderTree, GitBranch, Network,
  RefreshCw, Sparkles, Terminal, Wrench, X, type LucideIcon,
} from 'lucide-react';
import type { RuntimeAssetsProjection, RuntimeContextAsset } from '../../kernel/client';
import { agentRpc } from '../../shared/agentProtocol';
import type { ChatMessage } from '../../shared/types';
import { Dependencies, Directory } from '../pane-launcher/ProjectOverview';
import { PROJECT_CONTEXT, type ProjectContext, type ProjectReference } from '../pane-launcher/types';
import { inspectorTarget } from '../runtime-context-inspector/target';
import type { ChatPaneViewProps } from './ChatPaneView';
import type { ChatTabState } from './chatStore';

const subtle = 'text-[11px] leading-5 text-[var(--muted)]';
const action = 'p-1.5 rounded-md cursor-pointer hover:bg-[var(--surface-active)] text-[var(--muted)] hover:text-[var(--fg)]';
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

export default function SessionContext({ close, ...props }: Props) {
  const [revision, refresh] = useState(0);
  return <aside aria-label="세션 맥락" className="absolute right-0 inset-y-0 z-30 w-[min(100%,332px)] @[760px]/session:relative @[760px]/session:z-auto @[760px]/session:w-[32%] @[760px]/session:min-w-[290px] max-w-[392px] shrink-0 flex flex-col border-l border-[var(--border)] bg-[var(--bg)] text-[var(--fg)] text-[13px]"
    onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); close(); } }}>
    <header className="flex items-center gap-1 pl-4 pr-2 h-11 shrink-0 border-b border-[var(--border)]">
      <GitBranch size={15} className="text-[var(--accent)]" />
      <h3 className="font-semibold ml-1 mr-auto">세션 맥락</h3>
      <button type="button" className={action} title="파일과 설정 새로고침" aria-label="파일과 설정 새로고침"
        onClick={() => refresh(v => v + 1)}><RefreshCw size={14} /></button>
      <button type="button" className={action} title="세션 맥락 닫기" aria-label="세션 맥락 닫기" onClick={close}><X size={15} /></button>
    </header>
    <ContextTree key={revision} {...props} />
  </aside>;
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
  const snapshot = latest?.turnContext;
  const calls = latest?.tools ?? [];
  const active = snapshot?.activeTools ?? [];
  const inactive = snapshot?.availableTools?.filter(t => !active.includes(t)) ?? [];
  const assets = runtime?.assets ?? [];
  const mcp = assets.filter(a => a.kind === 'mcp');
  const reveal = (targetPath: string) => void ctx.rpc.invoke('kernel:shell:show-in-finder', { targetPath });
  function references(title: string, kind: 'rule' | 'skill', scope: ProjectReference['scope']) {
    const files = (kind === 'rule' ? project?.instructions : project?.skills)?.filter(f => f.scope === scope) ?? [];
    const extras = assets.filter(a => a.kind === kind && (a.scope === 'workspace') === (scope === 'project')
      && !files.some(f => f.path === a.sourcePath));
    const count = files.length + extras.length;
    return <Branch title={title} icon={kind === 'rule' ? BookOpen : Sparkles} count={project || count ? count : undefined}>
      {files.map(f => <button type="button" key={f.path} title={'Finder에서 보기 · ' + f.path}
        onClick={() => reveal(f.path)} className={row + ' cursor-pointer hover:text-[var(--accent)]'}>
        <FileText size={13} className="shrink-0" /><span>{f.label.normalize('NFC')}</span>
        {kind === 'skill' && <span className={subtle + ' ml-auto'}>{f.path.split('/skills/')[0].split('/').at(-1)}</span>}
      </button>)}
      <Assets items={extras} />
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
      <h4 className={subtle + ' pl-4 pt-4 pb-1 font-medium'}>최근 응답 · 요청 구성</h4>
      <Branch title="시스템 프롬프트" icon={Terminal} expanded>
        <p className={subtle}>기본 지침은 제공자가 관리하며 원문은 확인할 수 없습니다.</p>
        {snapshot?.append ? <details className="mt-1">
          <summary className="cursor-pointer text-[var(--accent)]">앱 추가 지침 보기</summary>
          <pre className="mt-2 whitespace-pre-wrap text-[11px] leading-5 select-text">{snapshot.append}</pre>
        </details> : <p className={subtle}>{snapshot ? '앱 추가 지침 없음' : '이 응답에 저장된 요청 정보 없음'}</p>}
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
      {snapshot?.activeTools && <Branch title="활성 도구" icon={Wrench} count={active.length}>
        {active.join(' · ')}
        {!!inactive.length && <><p className={subtle + ' mt-2'}>필요할 때 로드</p>{inactive.join(' · ')}</>}
      </Branch>}
      <Branch title="MCP 서버" icon={Network} count={snapshot?.servers.length}>
        <p className={subtle}>앱이 요청에 지정한 서버</p>
        {snapshot ? snapshot.servers.join(' · ') || '없음' : '기록 없음'}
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
