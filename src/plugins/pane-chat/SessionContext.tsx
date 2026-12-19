import React, { useEffect, useState } from 'react';
import {
  BookOpen, Boxes, Check, ChevronDown, ChevronRight, Copy, Cpu, Maximize2, FileText, FolderTree, GitBranch, Lock, Network,
  PanelRight, RefreshCw, Sparkles, Terminal, Wrench, X, type LucideIcon,
} from 'lucide-react';
import {
  useLayoutStore,
  usePluginConfigStore,
  type RuntimeAssetsProjection,
  type RuntimeContextAsset,
} from '../../kernel/client';
import { agentRpc } from '../../shared/agentProtocol';
import { saveSessionOrchestrationPref } from '../../shared/sessionOrchPrefs';
import type { ChatMessage, OrchestrationMode } from '../../shared/types';
import { AGY_RPC, type AgyAgentProfile, type AgyGenerationPrompt } from '../agent-agy/types';
import { ORCHESTRATOR_RPC } from '../agent-orchestrator/types';
import { Dependencies, Directory } from '../pane-launcher/ProjectOverview';
import { PROJECT_CONTEXT, PROJECT_REFERENCE, type ProjectContext, type ProjectReference } from '../pane-launcher/types';
import { inspectorTarget } from '../runtime-context-inspector/target';
import type { ChatPaneViewProps } from './ChatPaneView';
import { useChatSessionStore, type ChatTabState } from './chatStore';

const subtle = 'text-[11.5px] leading-[1.45] text-[var(--muted)]';
const action = 'app-no-drag grid size-7 place-items-center rounded-lg cursor-pointer transition-colors hover:bg-[var(--surface-active)] text-[var(--muted)] hover:text-[var(--fg)] outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/40';
const miniAction = 'app-no-drag inline-flex items-center justify-center h-6 min-w-6 px-1 rounded-md cursor-pointer transition-colors hover:bg-[var(--surface-active)] text-[var(--muted)] hover:text-[var(--fg)] text-[10.5px] font-medium outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/40';
const row = 'flex w-full items-center gap-2 py-1.5 text-left min-w-0';

const ADAPTER_LABELS: Record<string, string> = {
  'agent-agy': '반중력',
  'agent-claude': 'Claude',
  'agent-codex': 'Codex',
  'agent-pi': 'Pi',
};

const MODE_LABELS: Record<string, string> = {
  turbo: '터보',
  auto: '자동',
  'accept-edits': '편집 허용',
  plan: '계획',
  strict: '엄격',
};

const DELEGATION_OPTIONS: readonly {
  readonly id: OrchestrationMode;
  readonly label: string;
  readonly desc: string;
}[] = [
  { id: 'solo', label: '단독', desc: '위임 없음 · 직접 처리' },
  { id: 'efficiency', label: '효율', desc: '독립 범위 분담 · 쿼타 절약' },
  { id: 'performance', label: '성능', desc: '최대 병렬 위임 · 고성능 집중' },
];

const DELEGATION_LABEL: Record<OrchestrationMode, string> = {
  solo: '단독',
  efficiency: '효율',
  performance: '성능',
};

function normalizeOrchMode(raw: unknown, fallback: OrchestrationMode = 'efficiency'): OrchestrationMode {
  return raw === 'solo' || raw === 'efficiency' || raw === 'performance' ? raw : fallback;
}

function formatProfileLabel(id?: string): string {
  const v = (id || '').trim();
  return !v || v === 'default' ? '기본' : v;
}

function formatProfileDesc(profile: AgyAgentProfile): string {
  if (profile.id === 'default') return '순정 AGY · 전체 툴';
  if (profile.isCoordinator) return '읽기·위임 전용 · 명령 OFF';
  return profile.description;
}

function findChatTabBySessionId(sessionId: string) {
  const groups = useLayoutStore.getState().groups;
  for (const [groupId, group] of Object.entries(groups)) {
    const tab = group.tabs.find(t => t.paneType === 'chat' && t.state?.sessionId === sessionId);
    if (tab) return { groupId, tab };
  }
  return null;
}

const ROW_FOCUS = 'outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent)]/40';

function SessionOrchestrationControls({ ctx, state }: { ctx: Props['ctx']; state: ChatTabState }) {
  const orchCfg = usePluginConfigStore(s => s.configsByPlugin['agent-orchestrator']);
  const agyDefaultProfile = usePluginConfigStore(s => s.configsByPlugin['agent-agy']?.defaultAgentProfile);
  const tabRecord = useLayoutStore(s => {
    for (const group of Object.values(s.groups)) {
      const found = group.tabs.find(t => t.paneType === 'chat' && t.state?.sessionId === state.sessionId);
      if (found) return found;
    }
    return null;
  });
  const [agyProfiles, setAgyProfiles] = useState<AgyAgentProfile[]>([]);
  const [openMenu, setOpenMenu] = useState<'mode' | 'profile' | null>(null);
  const [autoSwitchNote, setAutoSwitchNote] = useState<string | null>(null);

  const isAgy = state.adapterId === 'agent-agy';
  const isPi = state.adapterId === 'agent-pi';
  const orchEnabled = orchCfg?.enabled !== false;

  useEffect(() => {
    if (!isAgy) {
      setAgyProfiles([]);
      return;
    }
    let live = true;
    void ctx.rpc.invoke<AgyAgentProfile[]>(AGY_RPC.AGENTS_LIST)
      .then(list => { if (live && Array.isArray(list)) setAgyProfiles(list); })
      .catch(() => { if (live) setAgyProfiles([]); });
    return () => { live = false; };
  }, [ctx.rpc, isAgy, state.sessionId]);

  useEffect(() => {
    setOpenMenu(null);
    setAutoSwitchNote(null);
  }, [state.sessionId]);

  if (isPi || (!orchEnabled && (!isAgy || agyProfiles.length === 0))) return null;

  const liveState = (tabRecord?.state || state) as ChatTabState & {
    orchestrationMode?: OrchestrationMode;
    moonshotBoost?: boolean;
  };
  const globalMode = normalizeOrchMode(orchCfg?.orchestrationMode, 'efficiency');
  const activeMode = normalizeOrchMode(liveState.orchestrationMode, globalMode);
  const rawMoonshot = typeof liveState.moonshotBoost === 'boolean'
    ? liveState.moonshotBoost
    : Boolean(orchCfg?.moonshotBoost);
  const moonshotOn = rawMoonshot && activeMode !== 'solo';

  const activeProfileId = isAgy
    ? (liveState.agentProfile || (typeof agyDefaultProfile === 'string' && agyDefaultProfile ? agyDefaultProfile : 'default'))
    : 'default';
  const activeProfileObj = agyProfiles.find(p => p.id === activeProfileId);
  const isCoordinator = Boolean(activeProfileObj?.isCoordinator || activeProfileId.toLowerCase() === 'coordinator');
  const showProfileRow = isAgy && agyProfiles.length > 0;

  const selectMode = (nextMode: OrchestrationMode) => {
    setAutoSwitchNote(null);
    const target = findChatTabBySessionId(state.sessionId);
    if (!target) return;
    useLayoutStore.getState().updateTabState(target.groupId, target.tab.id, {
      orchestrationMode: nextMode,
      orchestrationModePinned: true,
    });
    void ctx.rpc.invoke(ORCHESTRATOR_RPC.SESSION_MODE_SET, {
      tabSessionId: state.sessionId,
      orchestrationMode: nextMode,
      moonshotBoost: rawMoonshot,
    }).catch(() => {});
    const convId = liveState.externalSessionId || liveState.agyConversationId;
    if (convId) {
      saveSessionOrchestrationPref(convId, {
        orchestrationMode: nextMode,
        moonshotBoost: rawMoonshot,
      });
    }
    if (activeMode !== nextMode) {
      useChatSessionStore.getState().appendLocalNotice(
        state.sessionId,
        `위임 방식 변경  ${DELEGATION_LABEL[activeMode]} → ${DELEGATION_LABEL[nextMode]}`
      );
    }
    setOpenMenu(null);
  };

  const toggleMoonshot = () => {
    const target = findChatTabBySessionId(state.sessionId);
    if (!target) return;
    const nextMoonshot = !rawMoonshot;
    useLayoutStore.getState().updateTabState(target.groupId, target.tab.id, {
      moonshotBoost: nextMoonshot,
      moonshotBoostPinned: true,
    });
    void ctx.rpc.invoke(ORCHESTRATOR_RPC.SESSION_MODE_SET, {
      tabSessionId: state.sessionId,
      orchestrationMode: activeMode,
      moonshotBoost: nextMoonshot,
    }).catch(() => {});
    const convId = liveState.externalSessionId || liveState.agyConversationId;
    if (convId) {
      saveSessionOrchestrationPref(convId, {
        orchestrationMode: activeMode,
        moonshotBoost: nextMoonshot,
      });
    }
  };

  const selectProfile = (profileId: string) => {
    const target = findChatTabBySessionId(state.sessionId);
    if (!target) return;
    const nextProfile = !profileId || profileId === 'default' ? 'default' : profileId;
    const profileObj = agyProfiles.find(p => p.id === nextProfile);
    const autoSwitch = Boolean(profileObj?.isCoordinator && activeMode === 'solo' && orchEnabled);
    const nextMode: OrchestrationMode = autoSwitch ? 'efficiency' : activeMode;

    useLayoutStore.getState().updateTabState(target.groupId, target.tab.id, {
      agentProfile: nextProfile === 'default' ? undefined : nextProfile,
      ...(autoSwitch ? { orchestrationMode: 'efficiency', orchestrationModePinned: true } : {}),
    });
    if (autoSwitch) {
      void ctx.rpc.invoke(ORCHESTRATOR_RPC.SESSION_MODE_SET, {
        tabSessionId: state.sessionId,
        orchestrationMode: 'efficiency',
        moonshotBoost: rawMoonshot,
      }).catch(() => {});
      const convId = liveState.externalSessionId || liveState.agyConversationId;
      if (convId) {
        saveSessionOrchestrationPref(convId, {
          orchestrationMode: 'efficiency',
          moonshotBoost: rawMoonshot,
        });
      }
      setAutoSwitchNote('단독 → 효율 자동 전환됨 (오케 MCP 연결)');
    } else {
      setAutoSwitchNote(null);
    }

    if (activeProfileId !== nextProfile) {
      useChatSessionStore.getState().appendLocalNotice(
        state.sessionId,
        `에이전트 전환  ${formatProfileLabel(activeProfileId)} → ${formatProfileLabel(nextProfile)}`
      );
    }
    if (autoSwitch && activeMode !== nextMode) {
      useChatSessionStore.getState().appendLocalNotice(
        state.sessionId,
        `위임 방식 변경  ${DELEGATION_LABEL[activeMode]} → ${DELEGATION_LABEL[nextMode]} (오케 자동 연결)`
      );
    }
    setOpenMenu(null);
  };

  return <section className="space-y-1.5" data-session-orch-controls="true">
    <div className="flex items-center justify-between px-1">
      <h4 className="text-[11px] font-semibold tracking-[-0.01em] text-[var(--fg-soft)]">실행 · 협업</h4>
      <span className="text-[10.5px] font-medium text-[var(--muted)]">이 대화</span>
    </div>
    <div className="rounded-xl border border-[var(--border)] bg-[var(--card)] divide-y divide-[var(--border)] overflow-hidden" style={{ boxShadow: 'var(--shadow-sm)' }}>
      {orchEnabled && <div>
        <button
          type="button"
          data-session-mode-trigger="true"
          aria-expanded={openMenu === 'mode'}
          onMouseDown={e => e.preventDefault()}
          onClick={() => setOpenMenu(v => v === 'mode' ? null : 'mode')}
          className={`flex items-center w-full min-h-[38px] gap-2 px-3 py-2 text-left cursor-pointer transition-colors hover:bg-[color-mix(in_srgb,var(--fg)_3.5%,transparent)] ${ROW_FOCUS}`}
        >
          <Network size={14} className={`shrink-0 ${activeMode !== 'solo' ? 'text-[var(--accent)]' : 'text-[var(--fg-soft)]'}`} />
          <span className="text-[12.5px] font-medium text-[var(--fg)]">위임 방식</span>
          <span className="ml-auto inline-flex items-center gap-1 text-[12px] font-medium shrink-0"
            style={{ color: activeMode !== 'solo' ? 'var(--accent)' : 'var(--fg-soft)' }}>
            <span>{DELEGATION_LABEL[activeMode]}</span>
            {moonshotOn && <Sparkles size={10.5} />}
            <ChevronDown size={13} className={`text-[var(--muted)] transition-transform duration-150 ${openMenu === 'mode' ? 'rotate-180' : ''}`} />
          </span>
        </button>
        {openMenu === 'mode' && (
          <div className="border-t border-[var(--border)] bg-[var(--bg)] p-1.5 space-y-0.5" role="group" aria-label="위임 방식 선택">
            {DELEGATION_OPTIONS.map(opt => {
              const selected = activeMode === opt.id;
              return <button
                key={opt.id}
                type="button"
                aria-pressed={selected}
                data-session-mode-option={opt.id}
                onMouseDown={e => e.preventDefault()}
                onClick={() => selectMode(opt.id)}
                className={`w-full px-2.5 py-2 rounded-lg flex items-center justify-between gap-2 text-left cursor-pointer transition-colors hover:bg-[var(--surface)] ${ROW_FOCUS}`}
                style={{ background: selected ? 'var(--surface)' : 'transparent' }}
              >
                <div className="min-w-0">
                  <div className="text-[12px] leading-tight text-[var(--fg)]" style={{ fontWeight: selected ? 600 : 500 }}>{opt.label}</div>
                  <div className="text-[10.5px] leading-snug mt-0.5 text-[var(--muted)] truncate">{opt.desc}</div>
                </div>
                <span className="w-4 flex items-center justify-center shrink-0">
                  {selected && <Check size={13.5} strokeWidth={2.2} className="text-[var(--fg)]" />}
                </span>
              </button>;
            })}
            {activeMode !== 'solo' && (
              <button
                type="button"
                aria-pressed={moonshotOn}
                data-session-moonshot-toggle="true"
                onMouseDown={e => e.preventDefault()}
                onClick={toggleMoonshot}
                className={`mt-1 w-full px-2.5 py-1.5 rounded-lg flex items-center justify-between gap-2 text-left cursor-pointer transition-colors hover:bg-[var(--surface)] ${ROW_FOCUS}`}
              >
                <span className="inline-flex items-center gap-1.5 text-[11.5px]" style={{ color: moonshotOn ? 'var(--accent)' : 'var(--fg-soft)' }}>
                  <Sparkles size={11.5} />
                  <span>문샷 부스트</span>
                </span>
                <span className="px-1.5 py-0.5 rounded text-[10px] font-medium"
                  style={{
                    background: moonshotOn ? 'color-mix(in srgb, var(--accent) 14%, var(--surface))' : 'var(--surface)',
                    color: moonshotOn ? 'var(--accent)' : 'var(--muted)',
                  }}>
                  {moonshotOn ? '켬' : '끔'}
                </span>
              </button>
            )}
          </div>
        )}
      </div>}

      {showProfileRow && <div>
        <button
          type="button"
          data-session-agent-trigger="true"
          aria-expanded={openMenu === 'profile'}
          onMouseDown={e => e.preventDefault()}
          onClick={() => setOpenMenu(v => v === 'profile' ? null : 'profile')}
          className={`flex items-center w-full min-h-[38px] gap-2 px-3 py-2 text-left cursor-pointer transition-colors hover:bg-[color-mix(in_srgb,var(--fg)_3.5%,transparent)] ${ROW_FOCUS}`}
        >
          {isCoordinator
            ? <Lock size={13.5} className="shrink-0 text-[var(--accent)]" />
            : <Cpu size={14} className={`shrink-0 ${activeProfileId !== 'default' ? 'text-[var(--accent)]' : 'text-[var(--fg-soft)]'}`} />}
          <span className="text-[12.5px] font-medium text-[var(--fg)]">AGY 에이전트</span>
          <span className="ml-auto inline-flex items-center gap-1 text-[12px] font-medium shrink-0"
            style={{ color: activeProfileId !== 'default' ? 'var(--accent)' : 'var(--fg-soft)' }}>
            <span>{formatProfileLabel(activeProfileId)}</span>
            <ChevronDown size={13} className={`text-[var(--muted)] transition-transform duration-150 ${openMenu === 'profile' ? 'rotate-180' : ''}`} />
          </span>
        </button>
        {openMenu === 'profile' && (
          <div className="border-t border-[var(--border)] bg-[var(--bg)] p-1.5 space-y-0.5" role="group" aria-label="AGY 에이전트 프로필 선택">
            {agyProfiles.map(profile => {
              const selected = activeProfileId === profile.id;
              return <button
                key={profile.id}
                type="button"
                aria-pressed={selected}
                data-session-agent-option={profile.id}
                onMouseDown={e => e.preventDefault()}
                onClick={() => selectProfile(profile.id)}
                className={`w-full px-2.5 py-2 rounded-lg flex items-center justify-between gap-2 text-left cursor-pointer transition-colors hover:bg-[var(--surface)] ${ROW_FOCUS}`}
                style={{ background: selected ? 'var(--surface)' : 'transparent' }}
                title={profile.sourcePath || profile.description}
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span className="text-[12px] leading-tight text-[var(--fg)] truncate" style={{ fontWeight: selected ? 600 : 500 }}>
                      {profile.id === 'default' ? '기본' : profile.name}
                    </span>
                    {profile.isCoordinator && <Lock size={10.5} className="shrink-0 text-[var(--muted)]" />}
                    {profile.tools && profile.tools.length > 0 && (
                      <span className="text-[9.5px] px-1 py-px rounded font-mono bg-[var(--card)] text-[var(--muted)] shrink-0">
                        {profile.tools.length}툴
                      </span>
                    )}
                  </div>
                  <div className="text-[10.5px] leading-snug mt-0.5 text-[var(--muted)] truncate">
                    {formatProfileDesc(profile)}
                  </div>
                </div>
                <span className="w-4 flex items-center justify-center shrink-0">
                  {selected && <Check size={13.5} strokeWidth={2.2} className="text-[var(--fg)]" />}
                </span>
              </button>;
            })}
          </div>
        )}
      </div>}

      {(isCoordinator || autoSwitchNote) && (
        <div className="px-3 py-2 flex items-center gap-1.5 text-[10.5px] text-[var(--fg-soft)] bg-[var(--surface)]" data-session-coordinator-note="true">
          <Lock size={11} className="shrink-0 text-[var(--accent)]" />
          <span className="truncate">{autoSwitchNote || '읽기·위임 전용 · 오케 MCP 자동 연결'}</span>
        </div>
      )}
    </div>
  </section>;
}

function Branch({ icon: Icon, title, count, expanded, children }: {
  icon: LucideIcon; title: string; count?: number; expanded?: boolean; children: React.ReactNode;
}) {
  const [open, setOpen] = useState(!!expanded);
  const empty = count === 0;
  return <div>
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
      className="flex items-center w-full min-h-[36px] gap-2 px-3 py-2 text-left cursor-pointer transition-colors hover:bg-[color-mix(in_srgb,var(--fg)_3.5%,transparent)] outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--accent)]/40">
      <ChevronRight size={13} className={`shrink-0 text-[var(--muted)] transition-transform duration-150 ${open ? 'rotate-90' : ''}`} />
      <Icon size={14} className={`shrink-0 ${empty ? 'text-[var(--muted)] opacity-70' : 'text-[var(--fg-soft)]'}`} />
      <span className={`truncate text-[12.5px] font-medium ${empty ? 'text-[var(--fg-soft)]' : 'text-[var(--fg)]'}`}>{title}</span>
      {count != null && (
        count > 0 ? (
          <span
            className="ml-auto shrink-0 min-w-[20px] px-1.5 py-0.5 rounded-md text-center text-[10.5px] font-semibold leading-none tabular-nums"
            style={{ background: 'color-mix(in srgb, var(--accent) 12%, transparent)', color: 'var(--accent)' }}
          >
            {count}
          </span>
        ) : (
          <span className="ml-auto shrink-0 text-[11px] tabular-nums text-[var(--muted)] opacity-60">{count}</span>
        )
      )}
    </button>
    {open && <div className="px-3 pb-3 pt-1 text-[12px] text-[var(--fg-soft)] [overflow-wrap:anywhere]">{children}</div>}
  </div>;
}

function Assets({ items }: { items: RuntimeContextAsset[] }) {
  return <>{items.map(item => <div key={item.id} title={item.sourcePath} className={row}>
    <span className="truncate text-[var(--fg)]">{item.name}</span>
    <span className="ml-auto shrink-0 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium bg-[var(--surface)] text-[var(--fg-soft)]">
      {item.pendingNextSession ? '다음 세션' :
        !item.enabled ? '꺼짐' : item.authIssue?.required ? '인증 필요' : '설정됨'}
    </span>
  </div>)}</>;
}

type Props = { ctx: ChatPaneViewProps['ctx']; state: ChatTabState; messages: ChatMessage[]; close: () => void };

export default function SessionContext({ close, ...props }: Props & { top?: boolean }) {
  const [revision, refresh] = useState(0);
  return <aside aria-label="세션 맥락" className="w-[clamp(276px,24vw,356px)] shrink-0 h-full min-h-0 flex flex-col border-l border-[var(--border)] bg-[var(--sidebar)] text-[var(--fg)] text-[13px]"
    onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); close(); } }}>
    <header className="h-11 app-drag flex items-center gap-1 pl-3.5 pr-2 shrink-0 border-b border-[var(--border)] bg-[var(--bg)]">
      <GitBranch size={14} className="text-[var(--accent)] shrink-0" />
      <h3 className="text-[13px] font-semibold tracking-[-0.01em] ml-1 mr-auto">세션 맥락</h3>
      <button type="button" className={action} title="세션 맥락 새로고침" aria-label="세션 맥락 새로고침"
        onClick={() => refresh(v => v + 1)}><RefreshCw size={13.5} /></button>
      <button type="button" className={action} title="세션 맥락 닫기" aria-label="세션 맥락 닫기" onClick={close}><PanelRight size={14.5} /></button>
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
  return <div className="space-y-2">
    <p className={subtle}>{record.model} · 최근 저장 요청 #{record.generation}{record.step != null && ' · 단계 ' + record.step}</p>
    {!!record.sections.length && <select aria-label="시스템 프롬프트 섹션" value={part?.name ?? ''}
      className="px-2.5 py-1.5 w-full rounded-lg border border-[var(--border)] bg-[var(--sidebar)] text-[12px] text-[var(--fg)] cursor-pointer outline-none focus-visible:border-[var(--accent)]"
      onChange={e => select(e.target.value)}>
      <option value="">전체 원문 · {record.sections.length}개 섹션</option>
      {record.sections.map(s => <option key={s.name} value={s.name}>{s.name}</option>)}
    </select>}
    <PromptText key={part?.name} title={part?.name ?? '반중력 요청 원문'} text={part?.text ?? record.prompt} />
  </div>;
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
  const folderName = (state.projectLabel || cwd.split('/').filter(Boolean).at(-1) || cwd).normalize('NFC');
  const adapterLabel = ADAPTER_LABELS[adapterId] || adapterId.replace('agent-', '');
  const modeLabel = pi && state.mode === 'auto' ? '승인 요청'
    : pi && state.mode === 'strict' ? '읽기 전용'
    : MODE_LABELS[state.mode] || state.mode;
  const modelLabel = state.model && state.model !== 'default' ? state.model : '기본 모델';

  return <div className="overflow-y-auto scroll-thin flex-1 min-h-0 p-3 space-y-4">
    {/* 세션 요약 카드 */}
    <div className="rounded-xl border border-[var(--border)] bg-[var(--card)] px-3 py-2.5 space-y-1.5" style={{ boxShadow: 'var(--shadow-sm)' }}>
      <div className="flex items-center gap-2 min-w-0">
        <span className="size-2 shrink-0 rounded-full bg-[var(--accent)]" />
        <span className="text-[13px] font-semibold text-[var(--fg)] truncate" title={cwd}>{folderName}</span>
        <span className="ml-auto shrink-0 rounded-md px-1.5 py-0.5 text-[10.5px] font-semibold bg-[var(--surface)] text-[var(--fg-soft)]">
          {adapterLabel}
        </span>
      </div>
      <div className="flex items-center gap-1.5 text-[11.5px] text-[var(--fg-soft)] min-w-0 flex-wrap">
        <span className="truncate font-medium">{modelLabel}</span>
        <span className="text-[var(--muted)]">·</span>
        <span className="shrink-0 text-[var(--muted)]">{modeLabel}</span>
      </div>
    </div>

    {/* 실행 · 협업 컨트롤 (Mixdog 우측 정보 패널 패턴) */}
    <SessionOrchestrationControls ctx={ctx} state={state} />

    {/* 요청 구성 섹션 */}
    <section className="space-y-1.5">
      <div className="flex items-center justify-between px-1">
        <h4 className="text-[11px] font-semibold tracking-[-0.01em] text-[var(--fg-soft)]">요청 구성</h4>
        <span className="text-[10.5px] font-medium text-[var(--muted)]">{latest ? '최근 응답 기준' : '현재 세션'}</span>
      </div>
      <div className="rounded-xl border border-[var(--border)] bg-[var(--card)] divide-y divide-[var(--border)] overflow-hidden" style={{ boxShadow: 'var(--shadow-sm)' }}>
        <Branch title="시스템 프롬프트" icon={Terminal} expanded>
          <div className="space-y-2">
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
              {!!rules.length && <div className="space-y-1">
                <p className={subtle}>현재 엔진의 로컬 지침 · 파일 기준</p>
                {rules.map((rule, i) => renderAsset(rule, i === 0 && !snapshot?.append))}
              </div>}
            </>}
            {snapshot?.requestMetadata && <PromptText title="요청 환경·설정 원문" text={snapshot.requestMetadata} />}
          </div>
        </Branch>
        {!!snapshot?.resources?.length && <Branch title="읽은 지침과 스킬" icon={BookOpen} count={snapshot.resources.length} expanded>
          <div className="divide-y divide-[var(--border)]">
            {snapshot.resources.map((resource, i) => <div key={i} className={row}>
              <span className="shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium bg-[var(--surface)] text-[var(--fg-soft)]">
                {resource.scope === 'project' ? '프로젝트' : '전역'} · {resource.kind === 'skill' ? '스킬' : '지침'}
              </span>
              <span className="truncate text-[var(--fg)]">{resource.label}</span>
            </div>)}
          </div>
        </Branch>}
        <Branch title="도구 호출" icon={Wrench} count={calls.length} expanded={calls.length > 0}>
          {!calls.length ? <p className={subtle}>기록된 호출 없음</p> : (
            <div className="divide-y divide-[var(--border)]">
              {calls.map((tool, i) => <div key={tool.id + i} className={row}>
                <span className="text-[10.5px] font-mono text-[var(--muted)] tabular-nums w-4 shrink-0">{i + 1}</span>
                <span className="font-mono text-[11.5px] text-[var(--fg)] truncate">{tool.name}</span>
                <span
                  className="shrink-0 ml-auto rounded-md px-1.5 py-0.5 text-[10px] font-medium"
                  style={{
                    background: tool.status === 'error'
                      ? 'color-mix(in srgb, var(--danger) 12%, transparent)'
                      : tool.status === 'running'
                        ? 'color-mix(in srgb, var(--accent) 12%, transparent)'
                        : 'color-mix(in srgb, var(--ok) 12%, transparent)',
                    color: tool.status === 'error' ? 'var(--danger)' : tool.status === 'running' ? 'var(--accent)' : 'var(--ok)',
                  }}
                >
                  {{ running: '실행 중', done: '완료', error: '오류' }[tool.status]}
                </span>
              </div>)}
            </div>
          )}
        </Branch>
        {(generation || snapshot?.activeTools) && <Branch title={generation ? '최근 요청에 포함된 도구' : '활성 도구'} icon={Wrench} count={active.length}>
          <div className="flex flex-wrap gap-1">
            {active.map(t => (
              <code key={t} className="rounded-md bg-[var(--surface)] px-1.5 py-0.5 text-[11px] font-mono text-[var(--fg)]">{t}</code>
            ))}
          </div>
          {!!inactive.length && <div className="mt-2.5 space-y-1">
            <p className={subtle}>필요할 때 로드</p>
            <div className="flex flex-wrap gap-1">
              {inactive.map(t => (
                <code key={t} className="rounded-md bg-[var(--sidebar)] border border-[var(--border)] px-1.5 py-0.5 text-[10.5px] font-mono text-[var(--muted)]">{t}</code>
              ))}
            </div>
          </div>}
        </Branch>}
        <Branch title="MCP 서버" icon={Network} count={snapshot?.fromTranscript ? undefined : snapshot?.servers.length}>
          <div className="space-y-2">
            {generation?.sections.filter(s => s.name === 'mcp_servers').map(s =>
              <PromptText key={s.name} title="최근 요청 · mcp_servers" text={s.text} />)}
            {(!generation || (snapshot && !snapshot.fromTranscript)) && <div>
              <p className={subtle}>앱이 요청에 지정한 서버</p>
              <p className="mt-0.5 text-[12px] text-[var(--fg)]">
                {snapshot && !snapshot.fromTranscript ? snapshot.servers.join(' · ') || '없음' : '기록 없음'}
              </p>
            </div>}
            {!pi && <div><p className={subtle}>현재 설정 · {runtime ? mcp.length + '개' : '미확인'}</p><Assets items={mcp} /></div>}
          </div>
        </Branch>
      </div>
    </section>

    {/* 폴더와 설정 섹션 */}
    <section className="space-y-1.5">
      <div className="px-1">
        <h4 className="text-[11px] font-semibold tracking-[-0.01em] text-[var(--fg-soft)]">현재 폴더와 설정</h4>
      </div>
      <p className="rounded-lg border border-[var(--border)] bg-[color-mix(in_srgb,var(--surface)_65%,var(--card))] px-2.5 py-1.5 text-[11px] leading-[1.5] text-[var(--fg-soft)]">
        {pi ? 'Pi는 지침 파일과 스킬을 자동으로 읽지 않습니다.' : '발견된 파일과 설정입니다. 응답에 사용됐는지는 확인할 수 없습니다.'}
      </p>
      {!pi && !runtime && <p className={subtle + ' px-1'}>{!target || runtime === null ? '계정 설정 조회 불가' : '설정 확인 중…'}</p>}
      <div className="rounded-xl border border-[var(--border)] bg-[var(--card)] divide-y divide-[var(--border)] overflow-hidden" style={{ boxShadow: 'var(--shadow-sm)' }}>
        <Branch title="프로젝트 디렉토리" icon={FolderTree}>
          <div className="space-y-2">
            {[cwd, ...state.addDirs ?? []].map((dir, i) => <div key={dir}>
              <button type="button" className="text-left text-[11.5px] font-medium text-[var(--accent)] hover:underline cursor-pointer py-1 break-all" title="Finder에서 보기" onClick={() => reveal(dir)}>
                {i ? '추가 · ' : ''}{dir.normalize('NFC')}
              </button>
              <Directory ctx={ctx} cwd={dir} parts={[]} />
            </div>)}
          </div>
        </Branch>
        {references('전역 지침', 'rule', 'global')}
        {references('프로젝트 지침', 'rule', 'project')}
        {references('프로젝트 스킬', 'skill', 'project')}
        {references('전역 스킬', 'skill', 'global')}
        <Branch title="의존성" icon={Boxes} count={project?.dependencies.length}>
          {project ? <Dependencies ctx={ctx} cwd={cwd} data={project} /> : project === null ? '조회 실패' : '확인 중…'}
        </Branch>
      </div>
      {project?.notes.map(note => <p key={note} className={subtle + ' px-1'}>{note}</p>)}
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
  const style = 'select-text whitespace-pre-wrap [overflow-wrap:anywhere] scroll-thin overflow-auto font-mono text-[var(--fg)]';
  return <>
    <div className="rounded-lg border border-[var(--border)] bg-[var(--sidebar)] overflow-hidden">
      <div className="flex items-center gap-1 px-2.5 py-1.5 border-b border-[var(--border)]" style={{ background: 'color-mix(in srgb, var(--surface) 65%, var(--card))' }}>
        <span className="text-[11px] font-medium text-[var(--fg-soft)] truncate mr-auto">{title}</span>
        <button type="button" className={miniAction} title="원문 복사" aria-label="원문 복사" onClick={copy}>
          {copied || <Copy size={12.5} />}
        </button>
        <button type="button" className={miniAction} title="크게 보기" aria-label="크게 보기"
          onClick={() => dialog.current?.showModal()}><Maximize2 size={12.5} /></button>
      </div>
      <pre className={style + ' text-[11.5px] leading-[1.6] max-h-60 p-2.5'}>{text}</pre>
    </div>
    <dialog ref={dialog} aria-label={title} onKeyDown={e => e.stopPropagation()}
      className="m-auto w-[min(860px,90vw)] rounded-2xl border border-[var(--border-strong)] bg-[var(--card)] text-[var(--fg)] p-0 overflow-hidden backdrop:bg-black/45 backdrop:backdrop-blur-[2px]"
      style={{ boxShadow: 'var(--shadow-popover)' }}>
      <div className="flex items-center gap-1.5 px-4 py-2.5 border-b border-[var(--border)] bg-[var(--sidebar)]">
        <span className="text-[13px] font-semibold text-[var(--fg)] truncate mr-auto">{title}</span>
        <button type="button" className={miniAction} title="원문 복사" aria-label="원문 복사" onClick={copy}>
          {copied || <Copy size={13.5} />}
        </button>
        <button type="button" className={action} aria-label="닫기" onClick={() => dialog.current?.close()}><X size={15} /></button>
      </div>
      <pre className={style + ' text-[12.5px] leading-[1.65] p-5 max-h-[75vh] bg-[var(--bg)]'}>{text}</pre>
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
  return <div className="space-y-1.5">
    <div className="flex items-center gap-1 rounded-lg px-1.5 -mx-1.5 hover:bg-[var(--surface)]/70 transition-colors">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} title={file.path}
        className={row + ' cursor-pointer text-[var(--fg)] hover:text-[var(--accent)] outline-none'}>
        <ChevronRight size={12} className={`shrink-0 text-[var(--muted)] transition-transform duration-150 ${open ? 'rotate-90' : ''}`} />
        <span className="truncate font-medium text-[12px]">{file.label.normalize('NFC')}</span>
        {asset && !asset.enabled && <span className="shrink-0 rounded px-1 py-0.5 text-[10px] bg-[var(--surface)] text-[var(--muted)]">꺼짐</span>}
        {file.path.endsWith('/SKILL.md') && <span className="ml-auto shrink-0 rounded px-1.5 py-0.5 text-[10px] bg-[var(--surface)] text-[var(--muted)]">{file.path.split('/skills/')[0].split('/').at(-1)}</span>}
      </button>
      <button type="button" className={miniAction + ' shrink-0'} title={'Finder에서 보기 · ' + file.path}
        onClick={() => void ctx.rpc.invoke('kernel:shell:show-in-finder', { targetPath: file.path })}>
        <FileText size={12.5} />
      </button>
    </div>
    {open && asset && <p className={subtle + ' select-text break-all'}>
      {asset.sourcePath}{asset.realPath && asset.realPath !== asset.sourcePath && ' → ' + asset.realPath}
    </p>}
    {open && (text ? <PromptText title="파일 원문" text={text} /> : <p className={subtle}>
      {text === null ? '파일 경로와 크기(512 KiB 이하)를 확인하세요.' : text === '' ? '빈 파일' : '읽는 중…'}
    </p>)}
  </div>;
}
