import React, { useMemo } from 'react';
import { EyeOff, Gauge } from 'lucide-react';
import {
  BUILTIN_PLUGIN_IDS,
  PANE_WIDGET_ANCHORS,
  useIntrospectionStore,
  useLayoutStore,
  type ClientPluginModule,
  type DeskClientContext,
  type PaneComponentProps,
} from '../../kernel/client';
import { useChatSessionStore } from '../pane-chat/chatStore';
import { HUD_TOKEN_BAR_MANIFEST, type HudTokenBarConfig } from './manifest';
import { ProviderIcon } from './ProviderIcon';
import { bucketUsedPct, buildGlobalProviderSummaries, openGlobalTokenBandPane } from './quotaModel';
import { TokenBandPane } from './TokenBandPane';
import { TokenBarWidget } from './TokenBarWidget';

const SidebarTokenBandEntryButton: React.FC = () => {
  const groups = useLayoutStore((s) => s.groups);
  const focusedGroupId = useLayoutStore((s) => s.focusedGroupId);
  const availableAdapters = useChatSessionStore((s) => s.availableAdapters);
  const accountQuotaByAdapter = useChatSessionStore((s) => s.accountQuotaByAdapter);
  const legacyAgyQuota = useChatSessionStore((s) => s.accountQuota);

  const focusedGroup = groups[focusedGroupId];
  const activeTab = focusedGroup?.tabs.find((t) => t.id === focusedGroup.activeTabId);
  const isFocused = activeTab?.paneType === 'token-band';

  const providers = useMemo(
    () => buildGlobalProviderSummaries(availableAdapters, accountQuotaByAdapter, legacyAgyQuota),
    [availableAdapters, accountQuotaByAdapter, legacyAgyQuota]
  );

  const highestPct = useMemo(() => {
    let best: number | null = null;
    for (const p of providers) {
      if (p.maxUsedPct != null && (best == null || p.maxUsedPct > best)) best = p.maxUsedPct;
    }
    return best;
  }, [providers]);

  const anyExhausted = providers.some((p) => {
    const isMulti = p.pools.length > 1 && p.pools.every((pool) => Boolean(pool.accountId));
    if (isMulti) {
      const measured = p.pools.filter((pool) => pool.buckets.length > 0);
      return measured.length > 0 && measured.every((pool) => pool.buckets.some((b) => bucketUsedPct(b) >= 95));
    }
    return p.allBuckets.some((b) => bucketUsedPct(b) >= 95);
  });

  return (
    <button
      type="button"
      onClick={() => openGlobalTokenBandPane({ splitIfMissing: false })}
      className="relative overflow-hidden w-full h-8 flex items-center justify-between gap-2 px-2.5 rounded-[7px] border text-[11.5px] cursor-pointer transition-colors hover:bg-[var(--surface-active)] hover:border-[var(--border-strong)]"
      style={{
        background: isFocused ? 'var(--surface-active)' : 'color-mix(in srgb, var(--fg) 3.5%, transparent)',
        borderColor: isFocused ? 'var(--border-strong)' : 'var(--border)',
        color: isFocused ? 'var(--fg)' : 'var(--fg-soft)',
        fontWeight: isFocused ? 600 : 500,
      }}
      title="전역 토큰 밴드 보드 열기 (⌘⇧U)"
    >
      <span className="flex items-center gap-2 min-w-0">
        <Gauge size={13} style={{ color: anyExhausted ? 'var(--sig-red)' : 'var(--muted)' }} className="shrink-0" />
        <span className="truncate">토큰 밴드</span>
      </span>
      <span className="flex items-center gap-1 shrink-0">
        <span className="flex items-center gap-1">
          {providers.map((p) => {
            const isMulti = p.pools.length > 1 && p.pools.every((pool) => Boolean(pool.accountId));
            const exhausted = isMulti
              ? p.pools.some((pool) => pool.buckets.length > 0) &&
                p.pools
                  .filter((pool) => pool.buckets.length > 0)
                  .every((pool) => pool.buckets.some((b) => bucketUsedPct(b) >= 95))
              : p.allBuckets.some((b) => bucketUsedPct(b) >= 95);
            return (
              <ProviderIcon
                key={p.adapterId}
                adapterId={p.adapterId}
                size={10.5}
                tone="mono"
                style={{
                  color: exhausted ? 'var(--sig-red)' : 'var(--muted)',
                  opacity: p.allBuckets.length > 0 ? (exhausted ? 1 : 0.72) : 0.3,
                }}
                title={`${p.meta.shortName}: ${p.maxUsedPct != null ? `최대 ${p.maxUsedPct}% 사용` : '미조회'}`}
              />
            );
          })}
        </span>
        {highestPct != null && (
          <span
            className="num text-[11px] font-semibold ml-0.5"
            style={{ color: anyExhausted ? 'var(--sig-red)' : 'var(--muted)' }}
          >
            {highestPct}%
          </span>
        )}
      </span>
      <span className="absolute left-0 right-0 bottom-0 h-[1.5px] pointer-events-none">
        <span
          className="block h-full"
          style={{
            width: `${Math.max(0, Math.min(100, highestPct ?? 0))}%`,
            background: anyExhausted ? 'var(--sig-red)' : 'var(--sidebar-bar-fill)',
          }}
        />
      </span>
    </button>
  );
};

const TitlebarTokenBandButton: React.FC = () => {
  const availableAdapters = useChatSessionStore((s) => s.availableAdapters);
  const accountQuotaByAdapter = useChatSessionStore((s) => s.accountQuotaByAdapter);
  const legacyAgyQuota = useChatSessionStore((s) => s.accountQuota);

  const providers = useMemo(
    () => buildGlobalProviderSummaries(availableAdapters, accountQuotaByAdapter, legacyAgyQuota),
    [availableAdapters, accountQuotaByAdapter, legacyAgyQuota]
  );

  const anyExhausted = providers.some((p) => {
    const isMulti = p.pools.length > 1 && p.pools.every((pool) => Boolean(pool.accountId));
    if (isMulti) {
      const measured = p.pools.filter((pool) => pool.buckets.length > 0);
      return measured.length > 0 && measured.every((pool) => pool.buckets.some((b) => bucketUsedPct(b) >= 95));
    }
    return p.allBuckets.some((b) => bucketUsedPct(b) >= 95);
  });

  return (
    <button
      type="button"
      onClick={() => openGlobalTokenBandPane({ splitIfMissing: true })}
      className="relative h-7 w-7 inline-flex items-center justify-center rounded-md hover:bg-[var(--surface-active)] cursor-pointer transition-colors app-no-drag"
      style={{ color: anyExhausted ? 'var(--danger)' : 'var(--muted)' }}
      title="전역 토큰 밴드 통합 보드 열기 (⌘⇧U)"
    >
      <Gauge size={14.5} />
      {anyExhausted && (
        <span
          className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full"
          style={{ background: 'var(--danger)' }}
        />
      )}
    </button>
  );
};

export const hudTokenBarClientPlugin: ClientPluginModule<HudTokenBarConfig> = {
  activate(ctx: DeskClientContext<HudTokenBarConfig>) {
    const BoundTokenBar: React.FC<{ groupId: string; tab: import('../../kernel/client').PaneTabRecord }> = (props) => (
      <TokenBarWidget {...props} ctx={ctx} />
    );

    const BoundTokenBandPane: React.FC<PaneComponentProps> = (props) => (
      <TokenBandPane {...props} ctx={ctx} />
    );

    // 1. Local Chat HUD (1:1 matched to active chat tab's adapter & model)
    ctx.slots.register('pane.widget', {
      id: 'token-bar',
      targetPaneType: 'chat',
      anchor: PANE_WIDGET_ANCHORS.CHAT_ABOVE_COMPOSER,
      order: 10,
      Component: BoundTokenBar,
    });

    // 2. Global Token Band Dedicated Pane (all 3 providers + all open sessions + aggregated tools)
    ctx.panes.registerType({
      type: 'token-band',
      label: '토큰 밴드',
      description: '반중력 · Claude · Codex 구독 한도 통합 보드 및 전체 세션 컨텍스트',
      icon: Gauge,
      accentColor: '#3b82f6',
      shortcut: '⌘⇧U',
      keepAlive: 'never',
      showInLauncher: true,
      showInOmnibox: true,
      order: 45,
      createDefaultState: () => ({
        title: '토큰 밴드',
        state: {},
      }),
      matchOmnibox: (q: string) => {
        const lower = q.trim().toLowerCase();
        if (
          lower === 'token' ||
          lower === 'quota' ||
          lower === 'usage' ||
          lower === 'band' ||
          lower === '토큰' ||
          lower === '한도' ||
          lower === '사용량' ||
          lower === '토큰밴드'
        ) {
          return { score: 95, label: '토큰 밴드 통합 보드 열기', init: {} };
        }
        return null;
      },
      Component: BoundTokenBandPane,
    });

    // 3. Sidebar Footer Entry
    ctx.slots.register('sidebar.section', {
      id: 'token-band-nav',
      zone: 'top',
      order: 10,
      Component: SidebarTokenBandEntryButton,
    });

    // 4. Titlebar Quick Open Button
    ctx.slots.register('titlebar.actions', {
      id: 'token-band-titlebar',
      zone: 'right',
      order: 12,
      Component: TitlebarTokenBandButton,
    });

    // 5. Global Command & Shortcut (⌘⇧U)
    ctx.commands.register({
      id: 'hud-token-bar:open-global',
      title: '토큰 밴드 통합 보드 열기',
      shortcut: 'Mod+Shift+U',
      run: (payload?: unknown) => {
        const opts = (payload && typeof payload === 'object' ? payload : undefined) as
          | { splitIfMissing?: boolean }
          | undefined;
        openGlobalTokenBandPane({ splitIfMissing: opts?.splitIfMissing ?? false });
      },
    });

    // 6. Chat Context Menu Actions
    ctx.slots.register('context-menu.item', {
      id: 'hud-token-bar:toggle',
      target: 'pane-body',
      order: 60,
      resolve: ({ tab }) => {
        if (tab?.paneType !== 'chat') return [];
        return [
          {
            type: 'item',
            label: '전역 토큰 밴드 보드 열기',
            icon: <Gauge size={13} />,
            onSelect: () => {
              openGlobalTokenBandPane({ splitIfMissing: true });
            },
          },
          {
            type: 'item',
            label: '토큰 바 HUD 플러그인 끄기',
            icon: <EyeOff size={13} />,
            onSelect: () => {
              void useIntrospectionStore.getState().sendCommand({
                type: 'plugin:toggle',
                pluginId: BUILTIN_PLUGIN_IDS.HUD_TOKEN_BAR,
                enabled: false,
              });
            },
          },
        ];
      },
    });

    // 7. Settings Section
    ctx.slots.register('settings.section', {
      id: 'hud-token-bar-settings',
      group: '화면 · 채팅',
      title: '토큰 밴드 · HUD',
      description: '입력창 위 로컬 토큰 바와 전역 토큰 밴드 표시 기준을 설정합니다.',
      icon: Gauge,
      order: 35,
      schema: HUD_TOKEN_BAR_MANIFEST.configSchema,
    });
  },
};
