import React, { useEffect, useState } from 'react';
import { Check, ChevronDown, Cpu, Lock, Network, Sparkles } from 'lucide-react';
import {
  useLayoutStore,
  usePluginConfigStore,
  type DeskClientContext,
} from '../../kernel/client';
import { saveSessionOrchestrationPref } from '../../shared/sessionOrchPrefs';
import type { OrchestrationMode } from '../../shared/types';
import { AGY_RPC, type AgyAgentProfile } from '../agent-agy/types';
import { ORCHESTRATION_MODE_META } from '../agent-orchestrator/benchmarks';
import { normalizeOrchMode, resolveFocusedChatOrchestration } from '../agent-orchestrator/sessionSync';
import type { OrchestratorActivityService } from '../agent-orchestrator/client';
import { ORCHESTRATOR_RPC } from '../agent-orchestrator/types';
import { useChatSessionStore } from '../pane-chat/chatStore';

const MODE_OPTIONS: readonly {
  readonly id: OrchestrationMode;
  readonly label: string;
  readonly desc: string;
}[] = [
  { id: 'solo', label: '단독', desc: '위임 없음 · 직접 처리' },
  { id: 'efficiency', label: '효율', desc: '독립 범위 분담 · 쿼타 절약' },
  { id: 'performance', label: '성능', desc: '최대 병렬 위임 · 고성능 집중' },
];

const FOCUS_RING = 'outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]/40';

function formatProfileLabel(id?: string): string {
  const v = (id || '').trim();
  return !v || v === 'default' ? '기본' : v;
}

function formatProfileSubtitle(profile: AgyAgentProfile): string {
  if (profile.id === 'default') return '순정 AGY · 전체 툴';
  if (profile.isCoordinator) return '읽기·위임 전용 · 명령 OFF';
  return profile.description;
}

export function OrchestrationSidebarControls({
  ctx,
  mcpListening,
}: {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ctx: DeskClientContext<any>;
  mcpListening?: boolean;
}) {
  const groups = useLayoutStore((s) => s.groups);
  const focusedGroupId = useLayoutStore((s) => s.focusedGroupId);
  const orchCfg = usePluginConfigStore((s) => s.configsByPlugin['agent-orchestrator'] || {});
  const agyDefaultProfile = usePluginConfigStore(
    (s) => s.configsByPlugin['agent-agy']?.defaultAgentProfile
  );
  const [agyProfiles, setAgyProfiles] = useState<AgyAgentProfile[]>([]);
  const [openMenu, setOpenMenu] = useState<'mode' | 'profile' | null>(null);
  const [autoSwitchNote, setAutoSwitchNote] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    void ctx.rpc
      .invoke<AgyAgentProfile[]>(AGY_RPC.AGENTS_LIST)
      .then((list) => {
        if (live && Array.isArray(list)) setAgyProfiles(list);
      })
      .catch(() => {
        if (live) setAgyProfiles([]);
      });
    return () => {
      live = false;
    };
  }, [ctx.rpc]);

  const focused = resolveFocusedChatOrchestration(groups, focusedGroupId, {
    orchestrationMode: normalizeOrchMode(orchCfg.orchestrationMode, 'efficiency'),
    moonshotBoost: Boolean(orchCfg.moonshotBoost),
  });
  const focusedChat = focused.focusedTab?.paneType === 'chat' ? focused.focusedTab : null;
  const focusedState = (focused.focusedChatState || {}) as {
    adapterId?: string;
    sessionId?: string;
    externalSessionId?: string | null;
    agyConversationId?: string | null;
    agentProfile?: string;
  };

  useEffect(() => {
    setAutoSwitchNote(null);
    setOpenMenu(null);
  }, [focusedChat?.id]);

  const orchEnabled = orchCfg.enabled !== false;
  const isPiChat = focusedState.adapterId === 'agent-pi';
  const isAgyChat = focusedState.adapterId === 'agent-agy';
  const showModeRow = orchEnabled && !isPiChat;
  const showProfileRow = agyProfiles.length > 0 && (isAgyChat || !focusedChat);

  if (!showModeRow && !showProfileRow) return null;

  const activeMode = focused.mode;
  const moonshotOn = focused.moonshotBoost;
  const defaultProfileId =
    typeof agyDefaultProfile === 'string' && agyDefaultProfile ? agyDefaultProfile : 'default';
  const activeProfileId = isAgyChat
    ? focusedState.agentProfile || defaultProfileId
    : defaultProfileId;
  const activeProfileObj = agyProfiles.find((p) => p.id === activeProfileId);
  const isCoordinator = Boolean(
    activeProfileObj?.isCoordinator || activeProfileId.toLowerCase() === 'coordinator'
  );
  const scopeHint = focusedChat ? '이 대화' : '새 채팅 기본';

  const patchGlobalOrchConfig = (patch: Record<string, unknown>) => {
    const svc = ctx.services.get<OrchestratorActivityService>('orchestrator:activity');
    if (svc?.patchConfig) {
      svc.patchConfig(patch);
      return;
    }
    const prev = usePluginConfigStore.getState().configsByPlugin['agent-orchestrator'] || {};
    usePluginConfigStore.getState().setPluginConfig('agent-orchestrator', { ...prev, ...patch });
  };

  const selectMode = (nextMode: OrchestrationMode) => {
    setAutoSwitchNote(null);
    if (focusedChat && focused.focusedChatState) {
      const prevMode = activeMode;
      useLayoutStore.getState().updateTabState(focused.focusedGroupId, focusedChat.id, {
        orchestrationMode: nextMode,
        orchestrationModePinned: true,
      });
      const sid = typeof focusedState.sessionId === 'string' ? focusedState.sessionId : '';
      if (sid) {
        void ctx.rpc
          .invoke(ORCHESTRATOR_RPC.SESSION_MODE_SET, {
            tabSessionId: sid,
            orchestrationMode: nextMode,
            moonshotBoost: focused.rawMoonshot,
          })
          .catch(() => {});
        if (prevMode !== nextMode) {
          useChatSessionStore
            .getState()
            .appendLocalNotice(
              sid,
              `위임 방식 변경  ${ORCHESTRATION_MODE_META[prevMode].label} → ${ORCHESTRATION_MODE_META[nextMode].label}`
            );
        }
      }
      const convId = focusedState.externalSessionId || focusedState.agyConversationId;
      if (convId) {
        saveSessionOrchestrationPref(convId, {
          orchestrationMode: nextMode,
          moonshotBoost: focused.rawMoonshot,
        });
      }
    } else {
      patchGlobalOrchConfig({ enabled: true, orchestrationMode: nextMode, recipePreset: 'auto' });
    }
    setOpenMenu(null);
  };

  const toggleMoonshot = () => {
    const nextMoonshot = !focused.rawMoonshot;
    if (focusedChat && focused.focusedChatState) {
      useLayoutStore.getState().updateTabState(focused.focusedGroupId, focusedChat.id, {
        moonshotBoost: nextMoonshot,
        moonshotBoostPinned: true,
      });
      const sid = typeof focusedState.sessionId === 'string' ? focusedState.sessionId : '';
      if (sid) {
        void ctx.rpc
          .invoke(ORCHESTRATOR_RPC.SESSION_MODE_SET, {
            tabSessionId: sid,
            orchestrationMode: activeMode,
            moonshotBoost: nextMoonshot,
          })
          .catch(() => {});
      }
      const convId = focusedState.externalSessionId || focusedState.agyConversationId;
      if (convId) {
        saveSessionOrchestrationPref(convId, {
          orchestrationMode: activeMode,
          moonshotBoost: nextMoonshot,
        });
      }
      return;
    }
    patchGlobalOrchConfig({ moonshotBoost: nextMoonshot });
  };

  const selectProfile = (profileId: string) => {
    const nextProfile = !profileId || profileId === 'default' ? 'default' : profileId;
    if (focusedChat && isAgyChat) {
      const profileObj = agyProfiles.find((p) => p.id === nextProfile);
      const autoSwitch = Boolean(profileObj?.isCoordinator && activeMode === 'solo' && orchEnabled);
      const nextMode: OrchestrationMode = autoSwitch ? 'efficiency' : activeMode;

      useLayoutStore.getState().updateTabState(focused.focusedGroupId, focusedChat.id, {
        agentProfile: nextProfile === 'default' ? undefined : nextProfile,
        ...(autoSwitch ? { orchestrationMode: 'efficiency', orchestrationModePinned: true } : {}),
      });
      const sid = typeof focusedState.sessionId === 'string' ? focusedState.sessionId : '';
      if (autoSwitch) {
        if (sid) {
          void ctx.rpc
            .invoke(ORCHESTRATOR_RPC.SESSION_MODE_SET, {
              tabSessionId: sid,
              orchestrationMode: 'efficiency',
              moonshotBoost: focused.rawMoonshot,
            })
            .catch(() => {});
        }
        const convId = focusedState.externalSessionId || focusedState.agyConversationId;
        if (convId) {
          saveSessionOrchestrationPref(convId, {
            orchestrationMode: 'efficiency',
            moonshotBoost: focused.rawMoonshot,
          });
        }
        setAutoSwitchNote('단독 → 효율 · 오케 MCP 연결');
      } else {
        setAutoSwitchNote(null);
      }

      if (sid && activeProfileId !== nextProfile) {
        useChatSessionStore
          .getState()
          .appendLocalNotice(
            sid,
            `에이전트 전환  ${formatProfileLabel(activeProfileId)} → ${formatProfileLabel(nextProfile)}`
          );
      }
      if (sid && autoSwitch && activeMode !== nextMode) {
        useChatSessionStore
          .getState()
          .appendLocalNotice(
            sid,
            `위임 방식 변경  ${ORCHESTRATION_MODE_META[activeMode].label} → ${ORCHESTRATION_MODE_META[nextMode].label} (오케 자동 연결)`
          );
      }
    } else {
      setAutoSwitchNote(null);
      void ctx.rpc
        .invoke<{ ok: boolean; defaultAgentProfile: string }>(AGY_RPC.AGENTS_SET_DEFAULT, {
          agentProfile: nextProfile,
        })
        .then((res) => {
          const prev = usePluginConfigStore.getState().configsByPlugin['agent-agy'] || {};
          usePluginConfigStore.getState().setPluginConfig('agent-agy', {
            ...prev,
            defaultAgentProfile: res?.defaultAgentProfile || nextProfile,
          });
        })
        .catch(() => {});
    }
    setOpenMenu(null);
  };

  return (
    <div
      data-orch-view-controls="true"
      className="mt-1.5 pb-1.5 border-b flex flex-col gap-0.5"
      style={{ borderColor: 'var(--border)' }}
    >
      {showModeRow && (
        <div>
          <button
            type="button"
            data-sidebar-mode-trigger="true"
            aria-expanded={openMenu === 'mode'}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setOpenMenu((v) => (v === 'mode' ? null : 'mode'))}
            className={`w-full h-7 px-1.5 rounded-md flex items-center justify-between gap-2 text-left cursor-pointer transition-colors hover:bg-[var(--surface-active)] ${FOCUS_RING}`}
            title={`위임 방식 (${scopeHint})`}
          >
            <span className="flex items-center gap-1.5 min-w-0">
              <Network
                size={13}
                className="shrink-0"
                style={{ color: activeMode !== 'solo' ? 'var(--accent)' : 'var(--muted)' }}
              />
              <span className="text-[11.5px] font-medium truncate" style={{ color: 'var(--fg-soft)' }}>
                위임 방식
              </span>
            </span>
            <span className="flex items-center gap-1 shrink-0">
              <span
                className="w-1.5 h-1.5 rounded-full shrink-0"
                style={{
                  background:
                    activeMode !== 'solo' && mcpListening ? 'var(--sig-green)' : 'var(--muted)',
                  opacity: activeMode !== 'solo' ? 0.95 : 0.45,
                }}
              />
              <span
                className="text-[11.5px] font-medium whitespace-nowrap"
                style={{ color: activeMode !== 'solo' ? 'var(--accent)' : 'var(--fg-soft)' }}
              >
                {ORCHESTRATION_MODE_META[activeMode].label}
              </span>
              {moonshotOn && (
                <Sparkles size={10} style={{ color: 'var(--sig-amber)' }} className="shrink-0" />
              )}
              <ChevronDown
                size={11.5}
                className={`transition-transform duration-150 ${openMenu === 'mode' ? 'rotate-180' : ''}`}
                style={{ color: 'var(--muted)' }}
              />
            </span>
          </button>

          {openMenu === 'mode' && (
            <div
              className="mt-0.5 mb-1 rounded-lg border p-1 space-y-0.5"
              style={{ background: 'var(--card)', borderColor: 'var(--border)' }}
              role="group"
              aria-label="위임 방식 선택"
            >
              <div
                className="px-2 pt-0.5 pb-1 flex items-center justify-between text-[10px]"
                style={{ color: 'var(--muted)' }}
              >
                <span>위임 방식</span>
                <span>{scopeHint}</span>
              </div>
              {MODE_OPTIONS.map((opt) => {
                const selected = activeMode === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={selected}
                    data-sidebar-mode-option={opt.id}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => selectMode(opt.id)}
                    className={`w-full px-2 py-1.5 rounded-md flex items-center justify-between gap-2 text-left cursor-pointer transition-colors hover:bg-[var(--surface)] ${FOCUS_RING}`}
                    style={{ background: selected ? 'var(--surface)' : 'transparent' }}
                  >
                    <div className="min-w-0">
                      <div
                        className="text-[11.5px] leading-tight"
                        style={{ color: 'var(--fg)', fontWeight: selected ? 600 : 500 }}
                      >
                        {opt.label}
                      </div>
                      <div
                        className="text-[10px] leading-snug mt-0.5 truncate"
                        style={{ color: 'var(--muted)' }}
                      >
                        {opt.desc}
                      </div>
                    </div>
                    <span className="w-3.5 flex items-center justify-center shrink-0">
                      {selected && (
                        <Check size={12.5} strokeWidth={2.2} style={{ color: 'var(--fg)' }} />
                      )}
                    </span>
                  </button>
                );
              })}
              {activeMode !== 'solo' && (
                <button
                  type="button"
                  aria-pressed={moonshotOn}
                  data-sidebar-moonshot-toggle="true"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={toggleMoonshot}
                  className={`mt-0.5 w-full px-2 py-1 rounded-md flex items-center justify-between gap-2 text-left cursor-pointer transition-colors hover:bg-[var(--surface)] ${FOCUS_RING}`}
                >
                  <span
                    className="inline-flex items-center gap-1.5 text-[11px]"
                    style={{ color: moonshotOn ? 'var(--accent)' : 'var(--fg-soft)' }}
                  >
                    <Sparkles size={10.5} />
                    <span>문샷 부스트</span>
                  </span>
                  <span
                    className="px-1.5 py-px rounded text-[9.5px] font-medium"
                    style={{
                      background: moonshotOn
                        ? 'color-mix(in srgb, var(--accent) 14%, var(--surface))'
                        : 'var(--surface)',
                      color: moonshotOn ? 'var(--accent)' : 'var(--muted)',
                    }}
                  >
                    {moonshotOn ? '켬' : '끔'}
                  </span>
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {showProfileRow && (
        <div>
          <button
            type="button"
            data-sidebar-agent-trigger="true"
            aria-expanded={openMenu === 'profile'}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setOpenMenu((v) => (v === 'profile' ? null : 'profile'))}
            className={`w-full h-7 px-1.5 rounded-md flex items-center justify-between gap-2 text-left cursor-pointer transition-colors hover:bg-[var(--surface-active)] ${FOCUS_RING}`}
            title={`AGY 에이전트 프로필 (${isAgyChat ? '이 대화' : '새 채팅 기본'})`}
          >
            <span className="flex items-center gap-1.5 min-w-0">
              {isCoordinator ? (
                <Lock size={12.5} className="shrink-0" style={{ color: 'var(--accent)' }} />
              ) : (
                <Cpu
                  size={13}
                  className="shrink-0"
                  style={{ color: activeProfileId !== 'default' ? 'var(--accent)' : 'var(--muted)' }}
                />
              )}
              <span className="text-[11.5px] font-medium truncate" style={{ color: 'var(--fg-soft)' }}>
                AGY 에이전트
              </span>
            </span>
            <span className="flex items-center gap-1 shrink-0">
              <span
                className="text-[11.5px] font-medium whitespace-nowrap"
                style={{ color: activeProfileId !== 'default' ? 'var(--accent)' : 'var(--fg-soft)' }}
              >
                {formatProfileLabel(activeProfileId)}
              </span>
              <ChevronDown
                size={11.5}
                className={`transition-transform duration-150 ${openMenu === 'profile' ? 'rotate-180' : ''}`}
                style={{ color: 'var(--muted)' }}
              />
            </span>
          </button>

          {openMenu === 'profile' && (
            <div
              className="mt-0.5 mb-1 rounded-lg border p-1 space-y-0.5"
              style={{ background: 'var(--card)', borderColor: 'var(--border)' }}
              role="group"
              aria-label="AGY 에이전트 프로필 선택"
            >
              <div
                className="px-2 pt-0.5 pb-1 flex items-center justify-between text-[10px]"
                style={{ color: 'var(--muted)' }}
              >
                <span>AGY 에이전트</span>
                <span>{isAgyChat ? '이 대화' : '새 채팅 기본'}</span>
              </div>
              {agyProfiles.map((profile) => {
                const selected = activeProfileId === profile.id;
                return (
                  <button
                    key={profile.id}
                    type="button"
                    aria-pressed={selected}
                    data-sidebar-agent-option={profile.id}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => selectProfile(profile.id)}
                    className={`w-full px-2 py-1.5 rounded-md flex items-center justify-between gap-2 text-left cursor-pointer transition-colors hover:bg-[var(--surface)] ${FOCUS_RING}`}
                    style={{ background: selected ? 'var(--surface)' : 'transparent' }}
                    title={profile.sourcePath || profile.description}
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-1">
                        <span
                          className="text-[11.5px] leading-tight truncate"
                          style={{ color: 'var(--fg)', fontWeight: selected ? 600 : 500 }}
                        >
                          {profile.id === 'default' ? '기본' : profile.name}
                        </span>
                        {profile.isCoordinator && (
                          <Lock size={10} style={{ color: 'var(--muted)' }} className="shrink-0" />
                        )}
                        {profile.tools && profile.tools.length > 0 && (
                          <span
                            className="text-[9px] px-1 py-px rounded font-mono shrink-0"
                            style={{ background: 'var(--bg)', color: 'var(--muted)' }}
                          >
                            {profile.tools.length}툴
                          </span>
                        )}
                      </div>
                      <div
                        className="text-[10px] leading-snug mt-0.5 truncate"
                        style={{ color: 'var(--muted)' }}
                      >
                        {formatProfileSubtitle(profile)}
                      </div>
                    </div>
                    <span className="w-3.5 flex items-center justify-center shrink-0">
                      {selected && (
                        <Check size={12.5} strokeWidth={2.2} style={{ color: 'var(--fg)' }} />
                      )}
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          {(isCoordinator || autoSwitchNote) && openMenu !== 'profile' && (
            <div
              data-sidebar-coordinator-note="true"
              className="px-1.5 pb-0.5 flex items-center gap-1.5 text-[10.5px]"
              style={{ color: 'var(--accent)' }}
            >
              <Lock size={10} className="shrink-0" />
              <span className="truncate">{autoSwitchNote || '오케 MCP 자동 연결'}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
