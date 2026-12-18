import React, { useEffect, useState } from 'react';
import { KeyRound, Loader2, RefreshCw, Terminal } from 'lucide-react';
import { SchemaSettingsForm } from '../../kernel/client/SchemaSettingsForm';
import type { ClientPluginModule, DeskClientContext } from '../../kernel/shared/types';
import type { ClientAgentAdapterDescriptor } from '../../shared/agentProtocol';
import type { AccountQuotaSnapshot } from '../../shared/types';
import { fmtReset, quotaBucketTitle } from '../../utils/formatKo';
import { AGENT_CODEX_MANIFEST } from './manifest';
import {
  CODEX_BUS,
  CODEX_RPC,
  FALLBACK_CODEX_MODELS,
  type CodexPluginConfig,
  type CodexRuntimeInfo,
} from './types';

const DonutRing: React.FC<{ pct: number }> = ({ pct }) => {
  const clamped = Math.max(0, Math.min(100, pct));
  const r = 11;
  const c = 2 * Math.PI * r;
  const offset = c * (1 - clamped / 100);
  const strokeColor = clamped <= 20 ? 'var(--danger)' : clamped <= 40 ? 'var(--warn)' : '#10b981';
  return (
    <svg width="28" height="28" viewBox="0 0 28 28" className="-rotate-90">
      <circle cx="14" cy="14" r={r} fill="none" stroke="var(--border)" strokeWidth="3.2" />
      <circle
        cx="14"
        cy="14"
        r={r}
        fill="none"
        stroke={strokeColor}
        strokeWidth="3.2"
        strokeDasharray={c}
        strokeDashoffset={offset}
        strokeLinecap="round"
      />
    </svg>
  );
};

export const agentCodexClientPlugin: ClientPluginModule<CodexPluginConfig> = {
  activate(ctx: DeskClientContext<CodexPluginConfig>) {
    const descriptor: ClientAgentAdapterDescriptor = {
      id: 'agent-codex',
      shortLabel: 'Codex',
      displayName: 'Codex CLI (app-server)',
      accentColor: '#10b981',
      rpcPrefix: 'agent-codex',
      busEventTopic: CODEX_BUS.EVENT,
      busQuotaTopic: CODEX_BUS.QUOTA_UPDATED,
      capabilities: {
        quota: true,
        runtimeAssets: true,
        sessionHistory: true,
        interactiveApproval: true,
        userQuestions: true,
        steering: true,
      },
      fallbackModels: FALLBACK_CODEX_MODELS,
    };

    ctx.services.provide('agent-adapter:codex', descriptor);
    ctx.services.provide('agent-adapter', descriptor);

    const AgentCodexSettingsPanel: React.FC = () => {
      const cfg = ctx.config.useConfig();
      const [quota, setQuota] = useState<AccountQuotaSnapshot | null>(null);
      const [loadingQuota, setLoadingQuota] = useState(false);
      const [runtimeInfo, setRuntimeInfo] = useState<CodexRuntimeInfo | null>(null);
      const [loggingIn, setLoggingIn] = useState(false);
      const [loginStatus, setLoginStatus] = useState<string | null>(null);

      const [newProfile, setNewProfile] = useState('');
      const handleCliLogin = async (name?: string) => {
        setLoggingIn(true);
        setLoginStatus(null);
        try {
          const res = await ctx.rpc.invoke<{ ok: boolean; error?: string }>(
            name ? CODEX_RPC.ADD_PROFILE : CODEX_RPC.AUTH_LOGIN, name ? { name } : undefined
          );
          if (res?.ok) {
            setLoginStatus(name ? name + ' 로그인 완료 · 새 Codex 탭에서 선택하세요.' : '기본 프로필 로그인 완료');
            if (name) setNewProfile('');
            void loadQuota(true);
          } else {
            setLoginStatus(res?.error || '로그인에 실패했습니다.');
          }
        } catch (err) {
          setLoginStatus(err instanceof Error ? err.message : '로그인 요청 실패');
        } finally {
          setLoggingIn(false);
        }
      };

      const loadQuota = async (force = false) => {
        setLoadingQuota(true);
        try {
          const snap = await ctx.rpc.invoke<AccountQuotaSnapshot>(CODEX_RPC.QUOTA_GET, { force });
          setQuota(snap);
          const info = await ctx.rpc.invoke<CodexRuntimeInfo>(CODEX_RPC.RUNTIME_INFO);
          setRuntimeInfo(info);
        } catch {
          // ignore
        } finally {
          setLoadingQuota(false);
        }
      };

      useEffect(() => {
        void loadQuota(false);
        const unsub = ctx.bus.subscribe<AccountQuotaSnapshot>(CODEX_BUS.QUOTA_UPDATED, (env) => {
          if (env.payload?.buckets?.length || env.payload?.accounts?.length) setQuota(env.payload);
        });
        return () => {
          void unsub();
        };
      }, []);

      const buckets = quota?.buckets || [];
      const accounts = quota?.accounts || [];
      const hasMultiAccounts = accounts.length > 0;

      return (
        <div className="space-y-5">
          <div className="rounded-xl border p-4 space-y-2" style={{ borderColor: 'var(--border)' }}>
            <div className="text-[13px] font-semibold">독립 계정 추가</div>
            <p className="text-xs" style={{ color: 'var(--muted)' }}>
              새 탭에서 계정을 선택하세요. 로그인 정보와 대화는 프로필별로 저장됩니다.
            </p>
            <form className="flex gap-2" onSubmit={e => {
              e.preventDefault();
              if (!loggingIn && newProfile) void handleCliLogin(newProfile);
            }}>
              <input aria-label="새 Codex 프로필 이름" required pattern="[A-Za-z0-9][A-Za-z0-9_\-]{0,31}"
                className="min-w-0 flex-1 rounded-lg border px-2 py-1.5 text-xs"
                style={{ borderColor: 'var(--border)', background: 'var(--surface)' }}
                value={newProfile} onChange={e => setNewProfile(e.target.value)} disabled={loggingIn}
                placeholder="영문 또는 숫자로 시작하는 이름" maxLength={32} />
              <button type="submit" disabled={loggingIn || !newProfile}
                className="px-3 rounded-lg text-xs font-medium text-white disabled:opacity-50"
                style={{ background: 'var(--accent)' }}>계정 추가 및 로그인</button>
            </form>
            <div className="text-[11px] break-all" style={{ color: 'var(--muted)' }}>
              ~/.codex-workers/{newProfile || '프로필명'}
            </div>
            <div role="status" className="text-xs">{loggingIn ? '브라우저에서 로그인해 주세요.' : loginStatus}</div>
            {loggingIn && <button type="button" className="text-xs underline" onClick={() => void ctx.rpc.invoke(CODEX_RPC.AUTH_CANCEL)}>로그인 취소</button>}
          </div>

          <SchemaSettingsForm
            schema={AGENT_CODEX_MANIFEST.configSchema || []}
            values={cfg}
            onChange={(patch) => void ctx.config.set(patch as Partial<CodexPluginConfig>)}
          />

          <div className="space-y-2">
            <div className="flex items-center justify-between px-0.5">
              <div className="text-[12px] font-semibold" style={{ color: 'var(--muted)' }}>
                Codex 공식 할당량 (`account/rateLimits/read` · 텔레메트리 0%)
              </div>
              <button
                type="button"
                onClick={() => void loadQuota(true)}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg text-[11.5px] cursor-pointer hover:bg-[var(--surface)]"
                style={{ color: 'var(--muted)' }}
              >
                <RefreshCw size={11} className={loadingQuota ? 'animate-spin' : ''} />
                <span>조회</span>
              </button>
            </div>
            <div
              className="rounded-xl border divide-y overflow-hidden"
              style={{ background: 'var(--card)', borderColor: 'var(--border)' }}
            >
              {hasMultiAccounts ? (
                accounts.map((acct) => (
                  <div key={acct.id} className="divide-y" style={{ borderColor: 'var(--border)' }}>
                    <div
                      className="px-4 py-2 flex items-center justify-between gap-3 text-[11.5px]"
                      style={{ background: 'var(--surface)', borderColor: 'var(--border)' }}
                    >
                      <span className="font-semibold truncate" style={{ color: 'var(--fg)' }}>
                        {acct.label}
                        {acct.email ? ` · ${acct.email}` : ''}
                        {acct.planTier ? ` (${acct.planTier})` : ''}
                      </span>
                      {acct.homePath && (
                        <span className="font-mono text-[10.5px] truncate shrink-0" style={{ color: 'var(--muted)' }}>
                          {acct.homePath}
                        </span>
                      )}
                    </div>
                    {acct.buckets.length > 0 ? (
                      acct.buckets.map((b) => {
                        const remPct = b.remainingFraction != null ? Math.round(b.remainingFraction * 100) : 100;
                        const usedPct = 100 - remPct;
                        const reset = fmtReset(b.resetInSeconds, b.resetTime);
                        return (
                          <div
                            key={b.id}
                            className="px-4 py-2.5 flex items-center justify-between gap-4"
                            style={{ borderColor: 'var(--border)' }}
                          >
                            <div className="min-w-0">
                              <div className="text-[13px] font-medium" style={{ color: 'var(--fg)' }}>
                                {quotaBucketTitle(b)}
                              </div>
                              <div className="text-[11.5px] mt-0.5" style={{ color: 'var(--muted)' }}>
                                {reset ? `${reset} 초기화 · ${usedPct}% 사용` : `${usedPct}% 사용`}
                              </div>
                            </div>
                            <div className="flex items-center gap-2.5 shrink-0">
                              <span className="num text-[13.5px] font-semibold">{remPct}% 남음</span>
                              <DonutRing pct={remPct} />
                            </div>
                          </div>
                        );
                      })
                    ) : (
                      <div className="px-4 py-2.5 text-[12px]" style={{ color: acct.error ? 'var(--danger)' : 'var(--muted)' }}>
                        {acct.error || '측정된 한도가 없습니다.'}
                      </div>
                    )}
                  </div>
                ))
              ) : buckets.length > 0 ? (
                buckets.map((b) => {
                  const remPct = b.remainingFraction != null ? Math.round(b.remainingFraction * 100) : 100;
                  const usedPct = 100 - remPct;
                  const reset = fmtReset(b.resetInSeconds, b.resetTime);
                  return (
                    <div
                      key={b.id}
                      className="px-4 py-3 flex items-center justify-between gap-4"
                      style={{ borderColor: 'var(--border)' }}
                    >
                      <div className="min-w-0">
                        <div className="text-[13px] font-medium" style={{ color: 'var(--fg)' }}>
                          {quotaBucketTitle(b)}
                        </div>
                        <div className="text-[11.5px] mt-0.5" style={{ color: 'var(--muted)' }}>
                          {reset ? `${reset} 초기화 · ${usedPct}% 사용` : `${usedPct}% 사용`}
                        </div>
                      </div>
                      <div className="flex items-center gap-2.5 shrink-0">
                        <span className="num text-[13.5px] font-semibold">{remPct}% 남음</span>
                        <DonutRing pct={remPct} />
                      </div>
                    </div>
                  );
                })
              ) : (
                <div className="px-4 py-3 text-[12px]" style={{ color: 'var(--muted)' }}>
                  {loadingQuota
                    ? 'codex app-server에서 5시간/주간 한도를 불러오는 중…'
                    : quota?.error || '우측 조회 버튼을 누르거나 대화를 시작하면 5시간/주간 한도가 표시됩니다.'}
                </div>
              )}
              {runtimeInfo && (
                <div
                  className="px-4 py-2.5 flex items-center justify-between gap-3 text-[11.5px]"
                  style={{ borderColor: 'var(--border)', color: 'var(--muted)' }}
                >
                  <div className="min-w-0">
                    <div className="truncate">
                      <span>런타임 · 계정 · </span>
                      <span className="font-mono">
                        {runtimeInfo.cliVersion}
                        {runtimeInfo.email ? ` · ${runtimeInfo.email}` : ''}
                        {runtimeInfo.homePath ? ` · ${runtimeInfo.homePath}` : ''}
                      </span>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {loggingIn ? (
                      <button
                        type="button"
                        onClick={() => void ctx.rpc.invoke(CODEX_RPC.AUTH_CANCEL)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-medium cursor-pointer"
                        style={{ background: 'var(--surface)', color: 'var(--fg-soft)' }}
                      >
                        <Loader2 size={11} className="animate-spin" />
                        <span>로그인 취소</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void handleCliLogin()}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[11px] font-medium cursor-pointer hover:opacity-90"
                        style={{ background: 'var(--accent)', color: '#fff' }}
                      >
                        <KeyRound size={11} />
                        <span>기본 프로필 로그인</span>
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      );
    };

    ctx.slots.register('settings.section', {
      id: 'agent-codex-settings',
      group: '에이전트 · 모델',
      title: 'Codex CLI (app-server)',
      description: 'OpenAI Codex app-server 모델·추론 강도·권한·CODEX_HOME 및 5시간/주간 한도를 관리합니다.',
      icon: Terminal,
      order: 24,
      schema: AGENT_CODEX_MANIFEST.configSchema,
      Component: AgentCodexSettingsPanel,
      searchEntries: [
        {
          id: 'agent-codex:quota',
          title: 'Codex 할당량 · 계정 설정',
          description: 'Codex 5시간/주간 사용 한도 및 CODEX_HOME 계정 전환',
          keywords: 'codex openai gpt sol quota 한도 계정',
        },
      ],
    });
  },
};
