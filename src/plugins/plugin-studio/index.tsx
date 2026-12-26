import React from 'react';
import { openHarnessPane } from '../harness-hub/harnessStore';
import { Blocks, Cpu, X } from 'lucide-react';
import {
  useIntrospectionStore,
  useLayoutStore,
  type BuiltinPluginPackage,
  type ClientPluginModule,
  type DeskClientContext,
} from '../../kernel/client';
import { PLUGIN_STUDIO_MANIFEST } from './manifest';
import { useShellNavStore } from '../../store/shellNavStore';

const HarnessDetailPane = React.lazy(() => import('../harness-hub/HarnessDetailPane'));

const ExtensionsDetailPane = React.lazy(() =>
  import('../extensions-hub/ExtensionsDetailPane').then(({ ExtensionsDetailPane }) => ({
    default: ExtensionsDetailPane,
  }))
);

const StudioToastHud: React.FC = () => {
  const toasts = useIntrospectionStore((s) => s.toasts);
  const dismissToast = useIntrospectionStore((s) => s.dismissToast);
  if (toasts.length === 0) return null;

  return (
    <div className="pointer-events-none fixed bottom-4 right-4 z-[96] flex flex-col gap-1.5 max-w-[360px]">
      {toasts.map((t) => {
        const border =
          t.level === 'error'
            ? 'var(--danger)'
            : t.level === 'warn'
              ? 'var(--warn)'
              : 'var(--border-strong)';
        return (
          <div
            key={t.id}
            className="pointer-events-auto rounded-xl border px-3 py-2 text-[12px] flex items-center justify-between gap-2.5"
            style={{
              background: 'var(--card)',
              borderColor: border,
              boxShadow: 'var(--shadow-popover)',
              color: 'var(--fg)',
            }}
          >
            <span className="leading-snug">{t.message}</span>
            <button
              type="button"
              onClick={() => dismissToast(t.id)}
              className="p-0.5 rounded hover:bg-[var(--surface)] cursor-pointer shrink-0"
              style={{ color: 'var(--muted)' }}
            >
              <X size={12} />
            </button>
          </div>
        );
      })}
    </div>
  );
};

const pluginStudioClient: ClientPluginModule = {
  activate(ctx: DeskClientContext) {
    ctx.panes.registerType({
      type: 'harness', label: '하네스', description: 'Pi 런타임 레이어와 최근 도구 실행 관측',
      icon: Cpu, accentColor: '#e56b1f', shortcut: '⌘⇧H', order: 51, keepAlive: 'never',
      showInLauncher: true, showInOmnibox: true,
      matchOmnibox: query => /^(harness|하네스)$/i.test(query.trim())
        ? { score: 95, label: '하네스 열기', init: {} } : null,
      createDefaultState: () => ({ title: '하네스', state: {} }),
      Component: HarnessDetailPane,
    });
    ctx.commands.register({
      id: 'harness:open', title: '하네스 열기', shortcut: 'Mod+Shift+H', run: openHarnessPane,
    });
    const pane = {
      label: '익스텐션',
      description: '내장 기능, 로컬 플러그인 및 MCP 커넥터 관리',
      icon: Blocks,
      accentColor: '#6366f1',
      keepAlive: 'never' as const,
      order: 50,
      createDefaultState: () => ({ title: '익스텐션', state: {} }),
      Component: ExtensionsDetailPane,
    };
    ctx.panes.registerType({
      ...pane,
      type: 'extensions',
      shortcut: '⌘⇧P',
      showInLauncher: true,
      showInOmnibox: true,
      matchOmnibox: (query) =>
        /^(extensions?|plugins?|studio|익스텐션|플러그인)$/i.test(query.trim())
          ? { score: 95, label: '익스텐션 열기', init: {} }
          : null,
    });
    // Preserve saved tabs without a duplicate launcher entry.
    ctx.panes.registerType({
      ...pane,
      type: 'plugin-studio',
      showInLauncher: false,
      showInOmnibox: false,
    });

    ctx.slots.register('overlay.layer', {
      id: 'studio-toast-hud',
      zLayer: 'hud',
      order: 90,
      Component: StudioToastHud,
    });

    ctx.commands.register({
      id: 'plugin-studio:open',
      title: '익스텐션 열기',
      shortcut: 'Mod+Shift+P',
      run: () => {
        useShellNavStore.getState().setActiveRail('extensions');
        const layout = useLayoutStore.getState();
        layout.setSidebarOpen(true);
        for (const group of Object.values(layout.groups)) {
          const tab = group.tabs.find((item) => item.paneType === 'extensions');
          if (tab) {
            layout.setActiveTab(group.id, tab.id);
            return;
          }
        }
        layout.openTab('extensions');
      },
    });

    ctx.commands.register({
      id: 'plugin-studio:mount-local',
      title: '로컬 플러그인 폴더 마운트...',
      run: async () => {
        const res = await useIntrospectionStore
          .getState()
          .sendCommand({ type: 'plugin:mount-local-dialog', watch: true });
        if (res.ok) {
          useIntrospectionStore.getState().pushToast('로컬 플러그인 마운트 완료!', 'info');
        }
      },
    });
  },
};

export const pluginStudioClientPackage: BuiltinPluginPackage = {
  manifest: PLUGIN_STUDIO_MANIFEST,
  client: pluginStudioClient,
};
