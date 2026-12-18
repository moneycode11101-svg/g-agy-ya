import React, { useEffect } from 'react';
import { Layers } from 'lucide-react';
import {
  BUILTIN_PLUGIN_IDS,
  PANE_WIDGET_ANCHORS,
  useIntrospectionStore,
  type ClientPluginModule,
  type DeskClientContext,
  type PaneComponentProps,
  type PaneTabRecord,
} from '../../kernel/client';
import { fmtKo } from '../../utils/formatKo';
import {
  RUNTIME_CONTEXT_INSPECTOR_MANIFEST,
  type RuntimeContextInspectorConfig,
} from './manifest';
import { inspectorTarget, type InspectorTarget } from './target';

const RuntimeContextInspectorView = React.lazy(() => import('./RuntimeContextInspectorView').then(module => ({ default: module.RuntimeContextInspectorView })));

export const runtimeContextInspectorClientPlugin: ClientPluginModule<RuntimeContextInspectorConfig> = {
  activate(ctx: DeskClientContext<RuntimeContextInspectorConfig>) {
    const SettingsSectionView: React.FC = () => <RuntimeContextInspectorView ctx={ctx} />;

    const PaneView: React.FC<PaneComponentProps<InspectorTarget>> = ({ tab }) => (
      <div className="flex-1 min-h-0 overflow-y-auto scroll-thin p-5" style={{ background: 'var(--bg)' }}>
        <div className="max-w-[760px] mx-auto">
          <RuntimeContextInspectorView
            ctx={ctx}
            cwdOverride={tab.state?.cwd}
            adapterIdOverride={tab.state?.adapterId}
            profileId={tab.state?.profileId}
            key={tab.state?.profileId}
          />
        </div>
      </div>
    );

    const ComposerRuntimeBadge: React.FC<{ groupId: string; tab: PaneTabRecord }> = ({ groupId, tab }) => {
      const cfg = ctx.config.useConfig();
      const target = inspectorTarget(tab.state);
      const snapshot = useIntrospectionStore((s) => target && !target.profileId ? s.snapshot : undefined);
      const refreshSnapshot = useIntrospectionStore((s) => s.refreshSnapshot);

      useEffect(() => {
        if (target && !target.profileId && !snapshot) {
          void refreshSnapshot();
        }
      }, [refreshSnapshot, snapshot, target?.profileId, target?.adapterId]);

      if (!target || cfg.showComposerBadge === false) return null;
      const proj = snapshot?.runtimeAssetsByAdapter?.[target.adapterId || BUILTIN_PLUGIN_IDS.AGENT_AGY];
      const totalTokens = proj ? proj.totals.ruleTokens + proj.totals.skillTokens + proj.totals.mcpTokens : 0;
      const skillCount = proj ? proj.assets.filter((a) => a.kind === 'skill' && a.enabled).length : 0;

      return (
        <button
          type="button"
          onClick={() =>
            ctx.workspace.openTab(
              'runtime-assets',
              target,
              { groupId, split: 'h' }
            )
          }
          className="w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-xl text-[13px] cursor-pointer hover:bg-[var(--surface)]"
          style={{ color: 'var(--muted)' }}
          title={proj ? `스킬·규칙·MCP · ${fmtKo(totalTokens)} 토큰` : '스킬·규칙·MCP 보기'}
        >
          <Layers size={15} />
          <span className="num">
            런타임 자산{proj ? ` · 스킬 ${skillCount}` : ''}
          </span>
        </button>
      );
    };

    // 1) Replaces legacy static Settings tab 6 ('스킬 · 프로젝트') with live Layer 2 inspector
    ctx.slots.register('settings.section', {
      id: 'runtime-context-inspector-section',
      group: '에이전트 · 모델',
      title: '런타임 자산 · 스킬 · MCP',
      description: 'agy CLI의 스킬·규칙·MCP·플러그인 토큰 실측 및 전역 ON/OFF를 관리합니다.',
      icon: Layers,
      order: 25,
      schema: RUNTIME_CONTEXT_INSPECTOR_MANIFEST.configSchema,
      Component: SettingsSectionView,
      searchEntries: [
        {
          id: 'runtime-context-inspector:budget',
          title: '컨텍스트 토큰 예산 (스킬 · 규칙 · MCP)',
          description: '디스크 규칙, 심볼릭 링크 스킬, MCP 캐시 스키마 토큰 실측',
          keywords: '스킬 규칙 mcp 플러그인 컨텍스트 토큰 예산 심볼릭 링크 symlink runtime assets',
        },
        {
          id: 'runtime-context-inspector:toggle',
          title: 'agy CLI 플러그인 · MCP 전역 제어',
          description: 'agy plugin/mcp enable|disable 명령으로 전역 런타임 자산 ON/OFF',
          keywords: 'agy plugin disable enable mcp 토글 전역 제어 커스터마이제이션',
        },
      ],
    });

    // 2) Independent split pane (`runtime-assets`)
    ctx.panes.registerType<InspectorTarget>({
      type: 'runtime-assets',
      label: '런타임 자산 (스킬·MCP)',
      description: 'Layer 2 스킬·규칙·MCP 토큰 실측 및 제어',
      icon: Layers,
      accentColor: '#10b981',
      keepAlive: 'never',
      showInLauncher: true,
      showInOmnibox: true,
      order: 50,
      createDefaultState: (init) => ({
        title: '런타임 자산',
        state: {
          cwd: typeof init?.cwd === 'string' ? init.cwd : undefined,
          adapterId: typeof init?.adapterId === 'string' ? init.adapterId : undefined,
          profileId: init?.adapterId === BUILTIN_PLUGIN_IDS.AGENT_CODEX && typeof init.profileId === 'string' ? init.profileId : undefined,
        },
      }),
      matchOmnibox: (query) => {
        const q = query.trim().toLowerCase();
        if (q === 'skills' || q === 'mcp' || q === 'assets' || q === '스킬' || q === '런타임') {
          return { score: 90, label: '런타임 자산 인스펙터 열기', init: {} };
        }
        return null;
      },
      Component: PaneView,
    });

    ctx.slots.register('pane.widget', {
      id: 'runtime-context-badge',
      targetPaneType: 'chat',
      anchor: PANE_WIDGET_ANCHORS.CHAT_COMPOSER_TOOLS,
      order: 10,
      Component: ComposerRuntimeBadge,
    });

    // 4) Command
    ctx.commands.register({
      id: 'runtime-context-inspector:open',
      title: '런타임 자산 인스펙터 열기',
      run: () => {
        const focused = ctx.workspace.getFocusedTab();
        const target = inspectorTarget(focused?.tab.state);
        if (!target) {
          ctx.ui.toast(focused?.tab.state?.adapterId === 'agent-pi'
            ? 'Pi는 입력창의 사용량 표시에서 문맥을 확인할 수 있습니다.'
            : '먼저 이 탭의 Codex 계정을 선택해 주세요.', 'info');
          return;
        }
        ctx.workspace.openTab('runtime-assets', target, { split: 'h' });
      },
    });
  },
};
