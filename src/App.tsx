import React, { useEffect, useState } from 'react';
import { GitBranch, PanelLeft, PanelRight, RotateCcw, ShieldAlert } from 'lucide-react';
import { GlobalContextMenu } from './components/ContextMenu';
import { SplitTree } from './components/SplitTree';
import {
  bootstrapClientKernel,
  getDeskKernelBridge,
  PluginErrorBoundary,
  SlotOutlet,
  useCommandRegistry,
  useIntrospectionStore,
  useLayoutStore,
  useSlotRegistry,
  type BuiltinPluginPackage,
} from './kernel/client';
import { AGENT_CLIENT_PLUGINS } from './plugins/agent-group';
import { SHELL_CLIENT_PLUGINS } from './plugins/shell-group';
import { VISUAL_CLIENT_PLUGINS } from './plugins/visual-group';
import { useContextMenuStore } from './store/contextMenuStore';

interface SsdAlert {
  id: string;
  level: 'warn' | 'critical';
  filePath: string;
  fileName: string;
  sizeBytes: number;
  reason: 'truncate_rewrite' | 'rapid_growth';
  updatesInWindow: number;
  detectedAtMs: number;
  message: string;
}

const ALL_CLIENT_PLUGINS: readonly BuiltinPluginPackage[] = [
  ...AGENT_CLIENT_PLUGINS,
  ...SHELL_CLIENT_PLUGINS,
  ...VISUAL_CLIENT_PLUGINS,
];

// Guard against React StrictMode double-mount so kernel boots cleanly exactly once per renderer lifetime
let kernelBootPromise: Promise<{ dispose: () => Promise<void> }> | null = null;

function ensureClientKernelBooted(): Promise<{ dispose: () => Promise<void> }> {
  if (!kernelBootPromise) {
    kernelBootPromise = bootstrapClientKernel({
      builtins: ALL_CLIENT_PLUGINS,
      hooks: {
        showContextMenu: (x, y, items) => {
          useContextMenuStore.getState().showMenu(x, y, items);
        },
        closeContextMenu: () => {
          useContextMenuStore.getState().closeMenu();
        },
      },
    });
  }
  return kernelBootPromise;
}

export const App: React.FC = () => {
  const bootPhase = useLayoutStore((s) => s.bootPhase);
  const layout = useLayoutStore((s) => s.layout);
  const groups = useLayoutStore((s) => s.groups);
  const focusedGroupId = useLayoutStore((s) => s.focusedGroupId);
  const sidebarOpen = useLayoutStore((s) => s.sidebarOpen);
  const toggleSidebar = useLayoutStore((s) => s.toggleSidebar);
  const rightSidebarOpen = useLayoutStore((s) => s.rightSidebarOpen);
  const toggleRightSidebar = useLayoutStore((s) => s.toggleRightSidebar);
  const setRightSidebarOpen = useLayoutStore((s) => s.setRightSidebarOpen);
  const resetLayout = useLayoutStore((s) => s.resetLayout);
  const sidebarEntries = useSlotRegistry((s) => s.bySlot['sidebar.section']);
  const paneTypesMap = useSlotRegistry((s) => s.paneTypes);
  const [lastPanelTarget, setLastPanelTarget] = useState<{ groupId: string; tabId: string } | null>(null);
  const [ssdAlert, setSsdAlert] = useState<SsdAlert | null>(null);
  const alertColor = ssdAlert?.level === 'critical' ? 'var(--danger)' : 'var(--warn)';
  const [safeModeDismissed, setSafeModeDismissed] = useState(false);

  useEffect(() => {
    void ensureClientKernelBooted();

    const offSidebarCmd = useCommandRegistry.getState().register({
      id: 'kernel:toggle-sidebar',
      title: '사이드바 토글',
      pluginId: 'kernel',
      shortcut: 'Mod+B',
      run: () => useLayoutStore.getState().toggleSidebar(),
    });

    const offCloseTabCmd = useCommandRegistry.getState().register({
      id: 'kernel:close-active-tab',
      title: '현재 탭 닫기',
      pluginId: 'kernel',
      shortcut: 'Mod+W',
      run: () => {
        const s = useLayoutStore.getState();
        const grp = s.groups[s.focusedGroupId];
        if (grp?.activeTabId) {
          void s.closeTab(grp.id, grp.activeTabId);
        }
      },
    });

    const offCloseAllTabsCmd = useCommandRegistry.getState().register({
      id: 'kernel:close-all-tabs',
      title: '현재 창의 모든 탭 닫기',
      pluginId: 'kernel',
      shortcut: 'Mod+Shift+W',
      run: () => {
        const s = useLayoutStore.getState();
        const grp = s.groups[s.focusedGroupId];
        if (grp) return s.closeAllTabs(grp.id);
      },
    });

    const offCloseOtherTabsCmd = useCommandRegistry.getState().register({
      id: 'kernel:close-other-tabs',
      title: '현재 창의 다른 탭 닫기',
      pluginId: 'kernel',
      run: () => {
        const s = useLayoutStore.getState();
        const grp = s.groups[s.focusedGroupId];
        if (grp?.activeTabId) return s.closeOtherTabs(grp.id, grp.activeTabId);
      },
    });

    const offSsdAlert = getDeskKernelBridge()?.bus.subscribe('agent-agy:ssd-alert', ({ payload }) => {
      const alert = payload as SsdAlert | null;
      if (
        alert && (alert.level === 'warn' || alert.level === 'critical') &&
        typeof alert.fileName === 'string' && typeof alert.filePath === 'string' &&
        Number.isFinite(alert.sizeBytes) && typeof alert.message === 'string'
      ) {
        setSsdAlert(current => current?.level === 'critical' && alert.level === 'warn' ? current : alert);
      }
    });

    const onWindowDragOver = (e: DragEvent) => {
      if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files')) {
        e.preventDefault();
      }
    };
    const onWindowDrop = (e: DragEvent) => {
      if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files')) {
        e.preventDefault();
      }
    };
    window.addEventListener('dragover', onWindowDragOver);
    window.addEventListener('drop', onWindowDrop);

    return () => {
      void offSidebarCmd();
      void offCloseTabCmd();
      void offCloseAllTabsCmd();
      void offCloseOtherTabsCmd();
      void offSsdAlert?.();
      window.removeEventListener('dragover', onWindowDragOver);
      window.removeEventListener('drop', onWindowDrop);
    };
  }, []);

  const bridge = getDeskKernelBridge();
  const isMac = bridge ? bridge.env.platform === 'darwin' : navigator.platform.toLowerCase().includes('mac');
  const isSafeMode = Boolean(bridge?.env.safeMode);

  const splitCount = Object.keys(groups).length;
  const hasSidebarSections = (sidebarEntries?.length || 0) > 0;
  const showSidebar = sidebarOpen && hasSidebarSections;

  const focusedGroup = groups[focusedGroupId] || Object.values(groups)[0];
  const focusedTab = focusedGroup?.tabs.find((t) => t.id === focusedGroup.activeTabId) || focusedGroup?.tabs[0];
  const focusedSidePanel = focusedTab ? paneTypesMap[focusedTab.paneType]?.SidePanel : undefined;

  useEffect(() => {
    if (focusedGroup && focusedTab && focusedSidePanel) {
      setLastPanelTarget((prev) =>
        prev?.groupId === focusedGroup.id && prev.tabId === focusedTab.id
          ? prev
          : { groupId: focusedGroup.id, tabId: focusedTab.id }
      );
    }
  }, [focusedGroup, focusedTab, focusedSidePanel]);

  const resolvedSidePanel = (() => {
    if (focusedGroup && focusedTab && focusedSidePanel) {
      return { groupId: focusedGroup.id, tab: focusedTab, SidePanel: focusedSidePanel };
    }
    if (lastPanelTarget) {
      const grp = groups[lastPanelTarget.groupId];
      const tab = grp?.tabs.find((t) => t.id === lastPanelTarget.tabId);
      const SidePanel = tab ? paneTypesMap[tab.paneType]?.SidePanel : undefined;
      if (grp && tab && SidePanel) {
        return { groupId: grp.id, tab, SidePanel };
      }
    }
    return null;
  })();

  const hasAnySidePanelTab = Boolean(resolvedSidePanel) || Object.values(groups).some((g) =>
    g.tabs.some((t) => Boolean(paneTypesMap[t.paneType]?.SidePanel))
  );

  const sidebarToggleBtn = hasSidebarSections && (
    <button
      type="button"
      onClick={toggleSidebar}
      className="grid size-7 place-items-center rounded-lg text-[var(--muted)] hover:text-[var(--fg)] hover:bg-[var(--surface-active)] cursor-pointer transition-colors"
      aria-label="사이드바 토글"
      title="사이드바 토글 (⌘B)"
    >
      <PanelLeft size={15} />
    </button>
  );
  const rightSidebarToggleBtn = !rightSidebarOpen && hasAnySidePanelTab && (
    <button
      type="button"
      onClick={toggleRightSidebar}
      aria-expanded={false}
      aria-label="세션 맥락 열기"
      title="세션 맥락 열기"
      className="grid size-7 place-items-center rounded-lg text-[var(--muted)] hover:text-[var(--fg)] hover:bg-[var(--surface-active)] cursor-pointer transition-colors"
    >
      <PanelRight size={15} />
    </button>
  );
  const windowButtons = (
    <div className="flex items-center h-full shrink-0" style={{ paddingLeft: isMac ? 78 : 6 }}>
      <div className="flex items-center gap-0.5 app-no-drag">
        {sidebarToggleBtn}
        <SlotOutlet slotId="titlebar.actions" zone="left" compactError />
      </div>
    </div>
  );
  const windowActions = (
    <div className="flex items-center app-no-drag gap-0.5 shrink-0 empty:hidden">
      <SlotOutlet slotId="titlebar.actions" zone="center" compactError />
      <SlotOutlet slotId="titlebar.actions" zone="right" compactError />
      {splitCount > 1 && <button type="button" onClick={() => void resetLayout()}
        className="grid size-7 place-items-center rounded-md text-[var(--muted)] hover:bg-[var(--surface-active)] cursor-pointer"
        title="단일 화면으로 복귀"><RotateCcw size={14} /></button>}
      {rightSidebarToggleBtn}
    </div>
  );

  return (
    <div
      className="h-screen w-screen flex flex-col overflow-hidden"
      style={{ background: 'var(--bg)', color: 'var(--fg)' }}
    >
      {/* Safe Mode 복구 배너 (외부 로컬 플러그인 로드 중단 시 커널이 자동 제공) */}
      {isSafeMode && !safeModeDismissed && (
        <div
          className="h-8 shrink-0 px-3 border-b flex items-center justify-between gap-2 text-[12px]"
          style={{
            paddingLeft: isMac ? '84px' : undefined,
            background: 'color-mix(in srgb, var(--warn) 14%, var(--card))',
            borderColor: 'color-mix(in srgb, var(--warn) 40%, var(--border))',
            color: 'var(--fg)',
          }}
        >
          <span className="flex items-center gap-1.5 min-w-0 truncate">
            <ShieldAlert size={13} style={{ color: 'var(--warn)' }} className="shrink-0" />
            <span className="font-semibold">Safe Mode</span>
            <span className="truncate" style={{ color: 'var(--muted)' }}>
              외부 로컬 플러그인이 일시 중지되었습니다. Plugin Studio 또는 설정 파일에서 복구할 수 있습니다.
            </span>
          </span>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => void useIntrospectionStore.getState().sendCommand({ type: 'plugin:open-config-file' })}
              className="px-2 py-0.5 rounded border text-[11px] cursor-pointer hover:bg-[var(--surface)]"
              style={{ borderColor: 'var(--border)', background: 'var(--card)' }}
            >
              설정 파일 열기
            </button>
            <button
              type="button"
              onClick={() => {
                void useIntrospectionStore.getState().sendCommand({ type: 'system:set-safe-mode', enabled: false });
                setSafeModeDismissed(true);
              }}
              className="px-2 py-0.5 rounded border text-[11px] cursor-pointer hover:bg-[var(--surface)]"
              style={{ borderColor: 'var(--border)', background: 'var(--card)' }}
            >
              안전 모드 해제
            </button>
          </div>
        </div>
      )}

      {ssdAlert && (
        <div
          role="alert"
          className="h-8 shrink-0 px-3 border-b flex items-center gap-2 text-[12px] whitespace-nowrap"
          style={{
            paddingLeft: isMac && (!isSafeMode || safeModeDismissed) ? '78px' : undefined,
            background: `color-mix(in srgb, ${alertColor} 14%, var(--card))`,
            borderColor: `color-mix(in srgb, ${alertColor} 40%, var(--border))`,
          }}
        >
          <ShieldAlert size={13} className="shrink-0" style={{ color: alertColor }} />
          <span className="font-semibold" style={{ color: alertColor }}>
            SSD 쓰기 {ssdAlert.level === 'critical' ? '위험' : '경고'}
          </span>
          <span className="truncate max-w-[30%]" title={ssdAlert.filePath}>{ssdAlert.fileName}</span>
          <span className="num">{(ssdAlert.sizeBytes / 1048576).toFixed(1)} MiB</span>
          <span className="flex-1 truncate" title={ssdAlert.message}>{ssdAlert.message}</span>
          <button
            type="button"
            onClick={() => setSsdAlert(null)}
            className="shrink-0 px-2 py-0.5 rounded border border-[var(--border)] text-[11px] cursor-pointer hover:bg-[var(--surface)]"
          >
            닫기
          </button>
        </div>
      )}

      {/* 바디: 빈 사이드바 슬롯 컨테이너 + Data-Agnostic 분할 트리 */}
      <div className="flex-1 min-h-0 flex">
        {showSidebar && (
          <aside
            className="w-[260px] shrink-0 border-r flex flex-col select-none min-h-0"
            style={{ background: 'var(--sidebar)', borderColor: 'var(--border)' }}
            data-desk-slot="sidebar.section"
          >
            <header
              className="h-11 app-drag shrink-0 flex items-center justify-between pr-2.5 border-b"
              style={{ paddingLeft: isMac ? 78 : 14, borderColor: 'var(--border)' }}
            >
              <span className="text-[13px] font-semibold tracking-[-0.015em] text-[var(--fg)]">제제이야</span>
              <div className="flex items-center gap-0.5 app-no-drag">
                <SlotOutlet slotId="titlebar.actions" zone="left" compactError />
                {sidebarToggleBtn}
              </div>
            </header>
            <div className="empty:hidden px-2.5 pt-2 pb-1 shrink-0 flex flex-col gap-0.5">
              <SlotOutlet slotId="sidebar.section" zone="top" />
            </div>
            <div className="flex-1 min-h-0 flex flex-col overflow-hidden">
              <SlotOutlet slotId="sidebar.section" zone="body" />
            </div>
            <div className="h-11 px-2.5 border-t shrink-0 flex items-center justify-between" style={{ borderColor: 'var(--border)' }}>
              <SlotOutlet slotId="sidebar.section" zone="footer" />
            </div>
          </aside>
        )}

        <main className="flex-1 min-w-0 min-h-0 flex">
          {bootPhase === 'hydrated' ? (
            <SplitTree node={layout} top start={!showSidebar && windowButtons} end={windowActions} />
          ) : (
            <div className="flex-1 flex items-center justify-center text-[12px]" style={{ color: 'var(--muted)' }}>
              워크스페이스 커널 준비 중...
            </div>
          )}
        </main>

        {bootPhase === 'hydrated' && rightSidebarOpen && (
          resolvedSidePanel ? (
            <PluginErrorBoundary
              key={resolvedSidePanel.tab.id}
              pluginId={resolvedSidePanel.tab.ownerPluginId}
              slotId="pane.type"
              compact
            >
              <resolvedSidePanel.SidePanel
                groupId={resolvedSidePanel.groupId}
                tab={resolvedSidePanel.tab}
                top
              />
            </PluginErrorBoundary>
          ) : (
            <aside
              aria-label="세션 맥락"
              className="w-[clamp(276px,24vw,356px)] shrink-0 h-full min-h-0 flex flex-col border-l border-[var(--border)] bg-[var(--sidebar)] text-[var(--fg)] text-[13px]"
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  e.stopPropagation();
                  setRightSidebarOpen(false);
                }
              }}
            >
              <header className="h-11 app-drag flex items-center gap-1 pl-3.5 pr-2 shrink-0 border-b border-[var(--border)] bg-[var(--bg)]">
                <GitBranch size={14} className="text-[var(--accent)] shrink-0" />
                <h3 className="text-[13px] font-semibold tracking-[-0.01em] ml-1 mr-auto">세션 맥락</h3>
                <button
                  type="button"
                  onClick={() => setRightSidebarOpen(false)}
                  aria-label="세션 맥락 닫기"
                  title="세션 맥락 닫기"
                  className="app-no-drag grid size-7 place-items-center rounded-lg text-[var(--muted)] hover:text-[var(--fg)] hover:bg-[var(--surface-active)] cursor-pointer transition-colors"
                >
                  <PanelRight size={14.5} />
                </button>
              </header>
              <div className="flex-1 flex items-center justify-center px-5 text-center text-[12px] text-[var(--muted)]">
                채팅 탭을 선택하면 세션 맥락이 표시됩니다.
              </div>
            </aside>
          )
        )}
      </div>

      {/* 전역 오버레이 슬롯 (SettingsModal, CommandPalette, UI X-Ray, Toast HUD) */}
      <SlotOutlet slotId="overlay.layer" />
      <GlobalContextMenu />
    </div>
  );
};
