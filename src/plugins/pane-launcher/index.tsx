import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, Columns2, FolderTree, Rows2, Search, Trash2 } from 'lucide-react';
import {
  useLayoutStore,
  useSlotRegistry,
  type BuiltinPluginPackage,
  type ClientPluginModule,
  type DeskClientContext,
  type PaneComponentProps,
  type PaneTypeDefinition,
} from '../../kernel/client';
import { ProjectOverview } from './ProjectOverview';
import { quickPanes } from './types';
import { paneLauncherManifest } from './manifest';

export interface LauncherTabState extends Record<string, unknown> {
  cwd?: string;
}

export { paneLauncherManifest };

export function launcherPaneInit(type: string, state: LauncherTabState, init?: Record<string, unknown>) {
  const cwd = typeof state.cwd === 'string' && state.cwd ? state.cwd : undefined;
  // Chat owns its default cwd. Other panes retain the launcher's home fallback.
  return { cwd: type === 'chat' ? cwd : cwd || window.deskKernel?.env.homeDir || '/', ...init };
}

function createLauncherComponent(ctx: DeskClientContext): React.FC<PaneComponentProps<LauncherTabState>> {
  return function DynamicLauncherPane({ groupId, tab, updateState, updateTabMeta }) {
    const convertTab = useLayoutStore((s) => s.convertTab);
    const splitGroup = useLayoutStore((s) => s.splitGroup);
    const closeSplitPane = useLayoutStore((s) => s.closeSplitPane);
    const groups = useLayoutStore((s) => s.groups);
    // Dynamically react to active pane plugins (including Plugin Studio & mounted local plugins!)
    const paneSlotEntries = useSlotRegistry((s) => s.bySlot['pane.type']);
    const getEntries = useSlotRegistry((s) => s.getEntries);

    const [omnibox, setOmnibox] = useState('');
    const inputRef = useRef<HTMLInputElement | null>(null);

    useEffect(() => {
      inputRef.current?.focus();
    }, []);

    const registeredPanes = useMemo<PaneTypeDefinition[]>(() => {
      void paneSlotEntries;
      return getEntries('pane.type')
        .map((e) => e.contribution as unknown as PaneTypeDefinition)
        .filter((p) => p.type !== 'launcher' && p.showInLauncher !== false);
    }, [getEntries, paneSlotEntries]);

    const displayCwd = tab.state.cwd || window.deskKernel?.env.homeDir || '/';
    const openPane = (type: string, init?: Record<string, unknown>) =>
      convertTab(groupId, tab.id, type, launcherPaneInit(type, tab.state, init));
    useEffect(() => {
      if (tab.title === '새 창 선택') updateTabMeta({ title: projectTitle(displayCwd) });
    }, [tab.title, displayCwd, updateTabMeta]);
    const totalGroups = Object.keys(groups).length;
    const q = omnibox.trim();
    const qLower = q.toLowerCase();

    const filteredPanes = useMemo(() => {
      if (!qLower) return quickPanes(registeredPanes);
      return registeredPanes.filter(
        (p) =>
          p.label.toLowerCase().includes(qLower) ||
          p.type.toLowerCase().includes(qLower) ||
          (p.description || '').toLowerCase().includes(qLower)
      );
    }, [qLower, registeredPanes]);

    const omniboxMatches = useMemo(() => {
      if (!q) return [];
      const matches: Array<{ pane: PaneTypeDefinition; score: number; label: string; init: Record<string, unknown> }> = [];
      for (const pane of registeredPanes) {
        const m = pane.matchOmnibox?.(q);
        if (m) matches.push({ pane, ...m });
      }
      return matches.sort((a, b) => b.score - a.score);
    }, [q, registeredPanes]);

    const handleSubmitOmnibox = (e: React.FormEvent) => {
      e.preventDefault();
      if (!q) return;
      if (omniboxMatches.length > 0) {
        const best = omniboxMatches[0];
        openPane(best.pane.type, best.init);
        return;
      }
      if (filteredPanes.length > 0) {
        openPane(filteredPanes[0].type);
        return;
      }
      // Fallback: if webview plugin exists, open search/url in webview
      const hasWebview = registeredPanes.some((p) => p.type === 'webview');
      if (hasWebview) {
        convertTab(groupId, tab.id, 'webview', { url: q });
      }
    };

    const handleContextMenu = (e: React.MouseEvent) => {
      e.preventDefault();
      ctx.ui.showContextMenu(e.clientX, e.clientY, [
        ...registeredPanes.map((p) => {
          const Icon = p.icon;
          return {
            type: 'item' as const,
            label: `${p.label} 열기`,
            icon: <Icon size={13} />,
            onSelect: () => openPane(p.type),
          };
        }),
        { type: 'separator' },
        { type: 'item', label: '오른쪽으로 분할', icon: <Columns2 size={13} />, shortcut: '⌘D', onSelect: () => splitGroup(groupId, 'h', 'launcher') },
        { type: 'item', label: '아래로 분할', icon: <Rows2 size={13} />, shortcut: '⌘⇧D', onSelect: () => splitGroup(groupId, 'v', 'launcher') },
        ...(totalGroups > 1
          ? [
              { type: 'separator' as const },
              {
                type: 'item' as const,
                label: '이 분할 창 닫기',
                icon: <Trash2 size={13} />,
                danger: true,
                onSelect: () => void closeSplitPane(groupId),
              },
            ]
          : []),
      ]);
    };

    return (
      <div
        className="flex-1 min-h-0 overflow-y-auto scroll-thin flex justify-center p-3.5 @[420px]:p-6 @container"
        style={{ background: 'var(--bg)' }}
        onContextMenu={handleContextMenu}
      >
        <div className="w-full min-w-0 max-w-[600px] pt-2 @[420px]:pt-6 space-y-3">
          <h2 className="sr-only">프로젝트 보기</h2>
          <form onSubmit={handleSubmitOmnibox} className="relative">
            <div
              className="flex items-center gap-2 px-3.5 py-2.5 rounded-xl border transition-colors focus-within:border-[var(--accent)]"
              style={{ background: 'var(--card)', borderColor: 'var(--border-strong)', boxShadow: 'var(--shadow-sm)' }}
            >
              <Search size={14} style={{ color: 'var(--muted)' }} className="shrink-0" />
              <input
                ref={inputRef}
                type="text"
                value={omnibox}
                onChange={(e) => setOmnibox(e.target.value)}
                placeholder="도구 검색 또는 URL 입력"
                aria-label="도구 검색" className="min-w-0 flex-1 bg-transparent outline-none text-[13px]"
                style={{ color: 'var(--fg)' }}
              />
              {q && (
                <button
                  type="submit"
                  className="p-1 rounded-md cursor-pointer"
                  style={{ background: 'var(--accent)', color: '#fff' }}
                  title="열기"
                >
                  <ArrowRight size={13} />
                </button>
              )}
            </div>
          </form>

          {omniboxMatches.length > 0 && (
            <div
              className="rounded-xl border divide-y overflow-hidden"
              style={{ background: 'var(--card)', borderColor: 'var(--border)' }}
            >
              {omniboxMatches.slice(0, 3).map((m) => {
                const Icon = m.pane.icon;
                return (
                  <button
                    key={`${m.pane.type}:${m.label}`}
                    type="button"
                    onClick={() => openPane(m.pane.type, m.init)}
                    className="w-full px-3 py-2 flex items-center justify-between gap-2 text-left text-[12.5px] cursor-pointer hover:bg-[var(--surface)]"
                    style={{ borderColor: 'var(--border)', color: 'var(--fg)' }}
                  >
                    <span className="flex items-center gap-2 min-w-0">
                      <Icon size={14} />
                      <span className="truncate font-medium">{m.label}</span>
                    </span>
                    <span className="text-[11px] font-mono shrink-0" style={{ color: 'var(--muted)' }}>
                      ↵
                    </span>
                  </button>
                );
              })}
            </div>
          )}

          <div className={q ? 'space-y-0.5' : 'grid grid-cols-1 @[340px]:grid-cols-2 gap-1'}>
            {filteredPanes.filter(pane => !omniboxMatches.some(m => m.pane.type === pane.type)).map(pane => {
              const Icon = pane.icon;
              return (
                <button key={pane.type} type="button" title={pane.description}
                  onClick={() => openPane(pane.type)}
                  className="flex min-w-0 w-full items-center gap-2 px-2.5 py-2 rounded-lg text-left text-[13px] cursor-pointer hover:bg-[var(--surface)] focus-visible:bg-[var(--surface)]">
                  <span className="shrink-0 text-[var(--muted)]"><Icon size={15} /></span>
                  <span className="truncate">{pane.label}</span>
                  {pane.shortcut && <kbd className="ml-auto text-[11px] text-[var(--muted)]">{pane.shortcut}</kbd>}
                </button>
              );
            })}
          </div>
          {!q && <ProjectOverview key={displayCwd} ctx={ctx} cwd={displayCwd} choose={async () => {
            const dir = await ctx.rpc.invoke<string | null>('kernel:dialog:pick-dir').catch(() => null);
            if (!dir) return;
            updateState({ cwd: dir });
            updateTabMeta({ title: projectTitle(dir) });
          }} />}
          {filteredPanes.length === 0 && !omniboxMatches.length && (
            <div className="text-center py-4 text-[12px]" style={{ color: 'var(--muted)' }}>
              일치하는 도구가 없습니다.
            </div>
          )}
        </div>
      </div>
    );
  };
}

function projectTitle(cwd: unknown) {
  const folder = typeof cwd === 'string' && cwd !== window.deskKernel?.env.homeDir && cwd.split('/').filter(Boolean).pop();
  return folder ? folder.normalize('NFC') : '프로젝트';
}

export const paneLauncherClient: ClientPluginModule = {
  activate(ctx) {
    ctx.panes.registerType<LauncherTabState>({
      type: 'launcher',
      label: '프로젝트 보기',
      description: '폴더 구조 · 지침 · 스킬 · 의존성',
      icon: FolderTree,
      keepAlive: 'never',
      showInLauncher: false,
      showInOmnibox: true,
      order: 1,
      createDefaultState: (init) => ({
        title: projectTitle(init?.cwd),
        state: {
          cwd: typeof init?.cwd === 'string' ? init.cwd : undefined,
        },
      }),
      Component: createLauncherComponent(ctx),
    });

    ctx.commands.register({
      id: 'pane-launcher:split-right',
      title: '오른쪽으로 분할 (프로젝트 보기)',
      shortcut: 'Mod+D',
      run: () => {
        const focused = useLayoutStore.getState().focusedGroupId;
        useLayoutStore.getState().splitGroup(focused, 'h', 'launcher');
      },
    });

    ctx.commands.register({
      id: 'pane-launcher:split-down',
      title: '아래로 분할 (프로젝트 보기)',
      shortcut: 'Mod+Shift+D',
      run: () => {
        const focused = useLayoutStore.getState().focusedGroupId;
        useLayoutStore.getState().splitGroup(focused, 'v', 'launcher');
      },
    });
  },
};

export const paneLauncherClientPackage: BuiltinPluginPackage = {
  manifest: paneLauncherManifest,
  client: paneLauncherClient,
};
