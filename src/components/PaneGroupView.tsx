import { startTabSweeper } from '../kernel/client/layoutStore';
import { quickPanes } from '../plugins/pane-launcher/types';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Tab, TabList } from '@astryxdesign/core/TabList';
import { HStack } from '@astryxdesign/core/HStack';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Icon as Glyph } from '@astryxdesign/core/Icon';
import { Tooltip } from '@astryxdesign/core/Tooltip';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Theme } from '@astryxdesign/core/theme';
import { themes, defaultThemeSlug } from '../astryx-themes';
import { createPortal } from 'react-dom';
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ChevronDown,
  Circle,
  Columns2,
  Copy,
  Edit3,
  LayoutGrid,
  Pin,
  PinOff,
  Plus,
  Rows2,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import {
  CORE_EMPTY_PANE_TYPE,
  CoreEmptyPane,
  DormantPanePlaceholder,
  PluginErrorBoundary,
  PluginMountBoundary,
  SlotOutlet,
  useLayoutStore,
  useSlotRegistry,
  type ContextMenuContribution,
  type PaneGroupRecord,
  type PaneTabRecord,
  type PaneTypeDefinition,
  type SplitDirection,
} from '../kernel/client';
import { useContextMenuStore, type ContextMenuItem } from '../store/contextMenuStore';

interface PaneGroupViewProps {
  group: PaneGroupRecord;
  focused: boolean;
  top?: boolean;
  start?: React.ReactNode;
  end?: React.ReactNode;
}

type DropZone = SplitDirection | 'center' | null;

const actionButton = 'h-7 w-7 inline-flex items-center justify-center rounded-md hover:bg-[var(--surface-active)] cursor-pointer transition-colors';

// 테마 플러그인이 시스템 모드까지 반영해 문서에 설정한 값을 따른다.
function subscribeToTheme(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  return () => observer.disconnect();
}

function readTheme() {
  const mode = document.documentElement.dataset.theme;
  return mode === 'light' || mode === 'dark' ? mode : 'system';
}

export const PaneGroupView: React.FC<PaneGroupViewProps> = ({ group, focused, top, start, end }) => {
  const sidebarOpen = useLayoutStore((s) => s.sidebarOpen);
  const rightSidebarOpen = useLayoutStore((s) => s.rightSidebarOpen);
  const layout = useLayoutStore((s) => s.layout);
  const groups = useLayoutStore((s) => s.groups);
  const ownsSweeper = group.id === Object.keys(groups)[0];
  useEffect(() => ownsSweeper ? startTabSweeper() : undefined, [ownsSweeper]);
  const frozenTabs = useLayoutStore(s => s.frozenTabs);
  const freezeTab = useLayoutStore(s => s.freezeTab);
  const wakeTab = useLayoutStore(s => s.wakeTab);
  const setFocusedGroup = useLayoutStore((s) => s.setFocusedGroup);
  const setActiveTab = useLayoutStore((s) => s.setActiveTab);
  const closeTab = useLayoutStore((s) => s.closeTab);
  const closeOtherTabs = useLayoutStore((s) => s.closeOtherTabs);
  const closeAllTabs = useLayoutStore((s) => s.closeAllTabs);
  const closeTabsToRight = useLayoutStore((s) => s.closeTabsToRight);
  const closeSplitPane = useLayoutStore((s) => s.closeSplitPane);
  const addTabToGroup = useLayoutStore((s) => s.addTabToGroup);
  const convertTab = useLayoutStore((s) => s.convertTab);
  const splitGroup = useLayoutStore((s) => s.splitGroup);
  const moveTabToGroup = useLayoutStore((s) => s.moveTabToGroup);
  const moveTabToNewSplit = useLayoutStore((s) => s.moveTabToNewSplit);
  const duplicateTab = useLayoutStore((s) => s.duplicateTab);
  const togglePinTab = useLayoutStore((s) => s.togglePinTab);
  const setTabColor = useLayoutStore((s) => s.setTabColor);
  const renameTab = useLayoutStore((s) => s.renameTab);
  const updateTabState = useLayoutStore((s) => s.updateTabState);
  const updateTabMeta = useLayoutStore((s) => s.updateTabMeta);
  const draggedTab = useLayoutStore((s) => s.draggedTab);
  const setDraggedTab = useLayoutStore((s) => s.setDraggedTab);

  const paneTypesMap = useSlotRegistry((s) => s.paneTypes);
  const paneSlotEntries = useSlotRegistry((s) => s.bySlot['pane.type']);
  const menuSlotEntries = useSlotRegistry((s) => s.bySlot['context-menu.item']);
  const getEntries = useSlotRegistry((s) => s.getEntries);
  const showMenu = useContextMenuStore((s) => s.showMenu);

  const [picker, setPicker] = useState<'new' | 'tabs' | null>(null);
  const newTabOpen = picker === 'new';
  const themeMode = React.useSyncExternalStore(subscribeToTheme, readTheme);
  const panelId = React.useId();
  const solo = group.tabs.length === 1;
  const [isOverflowing, setIsOverflowing] = useState(false);
  const showAllTabs = group.tabs.length > 1 && (isOverflowing || group.tabs.length > 4);
  const [pickerQuery, setPickerQuery] = useState('');
  const [editingTabId, setEditingTabId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState('');
  const [dropZone, setDropZone] = useState<DropZone>(null);
  const [tabDropTargetId, setTabDropTargetId] = useState<string | null>(null);

  const plusBtnRef = useRef<HTMLButtonElement | null>(null);
  const tabsBtnRef = useRef<HTMLButtonElement>(null);
  const pickerRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLElement>(null);
  const stripRef = useRef<HTMLElement>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  // Moving a mounted webview in the DOM destroys its guest. Only reorder headers.
  const bodyTabs = useMemo(() => [...group.tabs].sort((a, b) => a.id.localeCompare(b.id)), [group.tabs]);
  const activeTab = group.tabs.find((t) => t.id === group.activeTabId) || group.tabs[0];
  const activeTabIndex = group.tabs.findIndex((t) => t.id === activeTab?.id);
  const unpinnedCount = group.tabs.filter((tab) => !tab.pinned).length;
  const otherCount = group.tabs.filter((tab) => !tab.pinned && tab.id !== group.activeTabId).length;
  const rightCount = group.tabs.filter((tab, i) => !tab.pinned && i > activeTabIndex).length;
  const totalGroups = Object.keys(groups).length;

  const registeredPanes = useMemo<PaneTypeDefinition[]>(() => {
    void paneSlotEntries;
    return getEntries('pane.type')
      .map((e) => e.contribution as unknown as PaneTypeDefinition)
      .filter((p) => p.showInOmnibox !== false);
  }, [getEntries, paneSlotEntries]);

  const measure = useCallback(() => {
    const strip = stripRef.current?.querySelector('[role=tablist]');
    if (strip) setIsOverflowing(strip.scrollWidth > strip.clientWidth + 2);
  }, []);

  useLayoutEffect(() => {
    const strip = stripRef.current?.querySelector<HTMLElement>('[role=tablist]');
    if (!strip) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      const max = strip.scrollWidth - strip.clientWidth;
      if (e.deltaY > 0 ? strip.scrollLeft >= max : strip.scrollLeft <= 0) return;
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? strip.clientWidth : 1;
      e.preventDefault();
      strip.scrollLeft += e.deltaY * unit;
    };
    const observer = new ResizeObserver(measure);
    observer.observe(strip);
    if (headerRef.current) observer.observe(headerRef.current);
    strip.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      observer.disconnect();
      strip.removeEventListener('wheel', onWheel);
    };
  }, [measure]);

  useLayoutEffect(measure, [group.tabs, measure]);

  useLayoutEffect(() => {
    if (!picker) return;
    const anchor = newTabOpen ? plusBtnRef.current : tabsBtnRef.current;
    const popup = pickerRef.current;
    if (!anchor || !popup) {
      setPicker(null);
      return;
    }
    const updatePos = () => {
      const rect = anchor.getBoundingClientRect();
      const row = headerRef.current?.getBoundingClientRect() ?? rect;
      const below = window.innerHeight - row.bottom - 12;
      const above = row.top - 12;
      const flip = below < 320 && above > below;
      popup.style.maxHeight = Math.max(0, Math.min(420, flip ? above : below)) + 'px';
      const maxLeft = Math.min(row.right, window.innerWidth - 8) - popup.offsetWidth;
      popup.style.left = Math.max(8, Math.min(rect.left, maxLeft)) + 'px';
      popup.style.top = (flip ? row.top - 4 - popup.offsetHeight : row.bottom + 4) + 'px';
    };
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!anchor.contains(target) && !popup.contains(target)) setPicker(null);
    };
    const closePicker = () => setPicker(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closePicker();
        anchor.focus();
      } else if ((e.metaKey || e.ctrlKey) &&
        (e.key === ',' || e.key.toLowerCase() === 'k' || (e.shiftKey && e.key.toLowerCase() === 'p'))) {
        closePicker();
      }
    };
    updatePos();
    const observer = new ResizeObserver(updatePos);
    observer.observe(popup);
    if (headerRef.current) observer.observe(headerRef.current);
    if (stripRef.current) observer.observe(stripRef.current);
    window.addEventListener('resize', updatePos);
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', closePicker);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', updatePos);
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', closePicker);
    };
  }, [picker, newTabOpen, showAllTabs, sidebarOpen, rightSidebarOpen, layout]);

  useEffect(() => {
    if (!draggedTab) {
      setDropZone(null);
      setTabDropTargetId(null);
    }
  }, [draggedTab]);

  const resolveExtraContextMenuItems = (
    target: 'tab' | 'pane-body',
    tab?: PaneTabRecord
  ): ContextMenuItem[] => {
    void menuSlotEntries;
    const entries = getEntries('context-menu.item');
    const extras: ContextMenuItem[] = [];
    for (const e of entries) {
      const c = e.contribution as ContextMenuContribution;
      if (c.target !== target) continue;
      try {
        const resolved = c.resolve({ groupId: group.id, tab });
        if (resolved.length > 0) extras.push(...(resolved as ContextMenuItem[]));
      } catch {
        // isolate plugin context menu errors
      }
    }
    return extras;
  };

  const buildSplitSubmenu = (dir: 'h' | 'v', side: 'before' | 'after' = 'after'): ContextMenuItem[] => {
    const items: ContextMenuItem[] = [];
    for (const pane of registeredPanes) {
      const Icon = pane.icon;
      items.push({
        type: 'item',
        label: pane.label,
        icon: <Icon size={13} />,
        onSelect: () => splitGroup(group.id, dir, pane.type, undefined, side),
      });
    }
    return items;
  };

  const openTabContextMenu = (e: React.MouseEvent, tab: PaneTabRecord) => {
    e.preventDefault();
    e.stopPropagation();
    const policy = paneTypesMap[tab.paneType]?.hibernation?.policy;
    const canMoveToSplit = group.tabs.length > 1;
    const unpinnedOthers = group.tabs.filter((t) => t.id !== tab.id && !t.pinned).length;
    const extraPluginItems = resolveExtraContextMenuItems('tab', tab);

    const items: ContextMenuItem[] = [
      { type: 'submenu', label: '오른쪽으로 분할', icon: <Columns2 size={13} />, items: buildSplitSubmenu('h', 'after') },
      { type: 'submenu', label: '아래로 분할', icon: <Rows2 size={13} />, items: buildSplitSubmenu('v', 'after') },
      ...(canMoveToSplit
        ? [
            {
              type: 'submenu' as const,
              label: '이 탭을 분할 창으로 이동',
              icon: <ArrowRight size={13} />,
              items: [
                { type: 'item' as const, label: '오른쪽', icon: <ArrowRight size={13} />, onSelect: () => moveTabToNewSplit(group.id, tab.id, group.id, 'right') },
                { type: 'item' as const, label: '아래', icon: <ArrowDown size={13} />, onSelect: () => moveTabToNewSplit(group.id, tab.id, group.id, 'down') },
                { type: 'item' as const, label: '왼쪽', icon: <ArrowLeft size={13} />, onSelect: () => moveTabToNewSplit(group.id, tab.id, group.id, 'left') },
                { type: 'item' as const, label: '위', icon: <ArrowUp size={13} />, onSelect: () => moveTabToNewSplit(group.id, tab.id, group.id, 'up') },
              ],
            },
          ]
        : []),
      { type: 'separator' },
      {
        type: 'item',
        label: tab.pinned ? '탭 고정 해제' : '탭 고정',
        icon: tab.pinned ? <PinOff size={13} /> : <Pin size={13} />,
        onSelect: () => togglePinTab(group.id, tab.id),
      },
      ...(policy && policy !== 'never' ? [{
        type: 'item' as const,
        label: frozenTabs[tab.id] ? '절전 해제' : '탭 절전 (동결)',
        onSelect: () => {
          if (!frozenTabs[tab.id]) return freezeTab(group.id, tab.id, 'manual');
          wakeTab(group.id, tab.id);
          setActiveTab(group.id, tab.id);
        },
      }] : []),
      { type: 'item', label: '탭 복제', icon: <Copy size={13} />, onSelect: () => duplicateTab(group.id, tab.id) },
      {
        type: 'item',
        label: '이름 바꾸기',
        icon: <Edit3 size={13} />,
        onSelect: () => startRename(tab),
      },
      {
        type: 'color-picker',
        label: '탭 색상',
        value: tab.color ?? null,
        onSelect: (color) => setTabColor(group.id, tab.id, color),
      },
      ...(extraPluginItems.length > 0 ? [{ type: 'separator' as const }, ...extraPluginItems] : []),
      { type: 'separator' },
      {
        type: 'item',
        label: '닫기',
        icon: <X size={13} />,
        shortcut: '⌘W',
        disabled: Boolean(tab.pinned),
        onSelect: () => void closeTab(group.id, tab.id),
      },
      {
        type: 'item',
        label: '다른 탭 닫기',
        disabled: unpinnedOthers === 0,
        onSelect: () => void closeOtherTabs(group.id, tab.id),
      },
      {
        type: 'item',
        label: '오른쪽 탭 닫기',
        disabled: !group.tabs.slice(group.tabs.indexOf(tab) + 1).some((t) => !t.pinned),
        onSelect: () => void closeTabsToRight(group.id, tab.id),
      },
      {
        type: 'item',
        label: '모든 탭 닫기',
        shortcut: '⌘⇧W',
        disabled: unpinnedCount === 0,
        onSelect: () => void closeAllTabs(group.id),
      },
      ...(totalGroups > 1
        ? [
            { type: 'separator' as const },
            {
              type: 'item' as const,
              label: '분할 창 닫기',
              icon: <Trash2 size={13} />,
              danger: true,
              onSelect: () => void closeSplitPane(group.id),
            },
          ]
        : []),
    ];

    showMenu(e.clientX, e.clientY, items);
  };

  const openPaneActionsMenu = (x: number, y: number) => {
    const items: ContextMenuItem[] = [
      { type: 'label', label: '이 창에 탭 추가' },
      ...registeredPanes.map((pane) => {
        const Icon = pane.icon;
        return {
          type: 'item' as const,
          label: pane.label,
          icon: <Icon size={13} />,
          shortcut: pane.shortcut,
          onSelect: () => addTabToGroup(group.id, pane.type),
        };
      }),
      { type: 'separator' },
      { type: 'submenu', label: '오른쪽으로 분할', icon: <Columns2 size={13} />, items: buildSplitSubmenu('h', 'after') },
      { type: 'submenu', label: '아래로 분할', icon: <Rows2 size={13} />, items: buildSplitSubmenu('v', 'after') },
      { type: 'submenu', label: '왼쪽으로 분할', icon: <ArrowLeft size={13} />, items: buildSplitSubmenu('h', 'before') },
      { type: 'submenu', label: '위로 분할', icon: <ArrowUp size={13} />, items: buildSplitSubmenu('v', 'before') },
      { type: 'separator' },
      {
        type: 'item',
        label: '현재 창의 다른 탭 닫기',
        disabled: otherCount === 0,
        onSelect: () => void closeOtherTabs(group.id, group.activeTabId),
      },
      {
        type: 'item',
        label: '현재 창의 모든 탭 닫기',
        shortcut: '⌘⇧W',
        disabled: unpinnedCount === 0,
        onSelect: () => void closeAllTabs(group.id),
      },
      ...(totalGroups > 1
        ? [
            { type: 'separator' as const },
            {
              type: 'item' as const,
              label: '이 분할 창 닫기',
              icon: <Trash2 size={13} />,
              danger: true,
              onSelect: () => void closeSplitPane(group.id),
            },
          ]
        : []),
    ];
    showMenu(x, y, items);
  };

  const q = newTabOpen ? pickerQuery.trim() : '';
  const tabQuery = pickerQuery.trim().toLowerCase();
  const matchingTabs = picker === 'tabs'
    ? group.tabs.filter((tab) => tab.title.toLowerCase().includes(tabQuery))
    : [];

  const selectTab = (tab: PaneTabRecord) => {
    setPicker(null);
    setActiveTab(group.id, tab.id);
    const selected = stripRef.current?.querySelectorAll<HTMLElement>('[role=tab]')[group.tabs.indexOf(tab)];
    selected?.focus({ preventScroll: true });
    if (tab.id === activeTab?.id) selected?.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  };

  // 방향키는 포커스 이동과 동시에 해당 작업 탭을 연다.
  const handleTabKey = (e: React.KeyboardEvent, index: number) => {
    if (e.altKey || e.ctrlKey || e.metaKey || e.target !== e.currentTarget) return;
    const count = group.tabs.length;
    let next: number;
    switch (e.key) {
      case 'ArrowLeft': next = (index + count - 1) % count; break;
      case 'ArrowRight': next = (index + 1) % count; break;
      case 'Home': next = 0; break;
      case 'End': next = count - 1; break;
      default: return;
    }
    e.preventDefault();
    e.stopPropagation();
    selectTab(group.tabs[next]);
  };

  useLayoutEffect(() => {
    if (editingTabId) stripRef.current?.querySelector<HTMLInputElement>('.desk-tab-edit input')?.select();
  }, [editingTabId]);

  const startRename = (tab: PaneTabRecord) => {
    setEditingTabId(tab.id);
    setEditingTitle(tab.title);
  };

  const commitRename = (tabId: string) => {
    renameTab(group.id, tabId, editingTitle);
    setEditingTabId(null);
  };

  const togglePicker = (next: 'new' | 'tabs') => {
    setPickerQuery('');
    setPicker(picker === next ? null : next);
  };

  const qLower = q.toLowerCase();

  const omniboxMatches = useMemo(() => {
    if (!q) return [];
    const list: Array<{ pane: PaneTypeDefinition; score: number; label: string; init: Record<string, unknown> }> = [];
    for (const pane of registeredPanes) {
      const m = pane.matchOmnibox?.(q);
      if (m) list.push({ pane, ...m });
    }
    return list.sort((a, b) => b.score - a.score);
  }, [q, registeredPanes]);

  const filteredQuickPanes = useMemo(() => {
    if (!qLower) return quickPanes(registeredPanes);
    return registeredPanes.filter(
      (p) =>
        p.label.toLowerCase().includes(qLower) ||
        p.type.toLowerCase().includes(qLower) ||
        (p.description || '').toLowerCase().includes(qLower)
    );
  }, [qLower, registeredPanes]);

  const handleQuickCreate = (paneType: string, init?: Record<string, unknown>) => {
    setPicker(null);
    setPickerQuery('');
    addTabToGroup(group.id, paneType, init);
  };

  const handleNewTabOmniboxSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!q) {
      if (filteredQuickPanes[0]) handleQuickCreate(filteredQuickPanes[0].type);
      return;
    }
    if (omniboxMatches.length > 0) {
      const best = omniboxMatches[0];
      handleQuickCreate(best.pane.type, best.init);
      return;
    }
    if (filteredQuickPanes.length > 0) {
      handleQuickCreate(filteredQuickPanes[0].type);
      return;
    }
    if (paneTypesMap['webview']) {
      handleQuickCreate('webview', { url: q });
    }
  };

  const handleBodyDragOver = (e: React.DragEvent) => {
    if (!draggedTab) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    const rect = bodyRef.current?.getBoundingClientRect();
    if (!rect) return;
    const rx = (e.clientX - rect.left) / Math.max(1, rect.width);
    const ry = (e.clientY - rect.top) / Math.max(1, rect.height);
    const edge = 0.26;

    const isOnlyTabInSelf = draggedTab.groupId === group.id && group.tabs.length <= 1;
    if (isOnlyTabInSelf) {
      setDropZone(null);
      return;
    }

    if (rx < edge) setDropZone('left');
    else if (rx > 1 - edge) setDropZone('right');
    else if (ry < edge) setDropZone('up');
    else if (ry > 1 - edge) setDropZone('down');
    else setDropZone('center');
  };

  const handleBodyDrop = (e: React.DragEvent) => {
    if (!draggedTab || !dropZone) return;
    e.preventDefault();
    const { groupId: fromG, tabId } = draggedTab;
    const zone = dropZone;
    setDropZone(null);
    setDraggedTab(null);

    if (zone === 'center') {
      moveTabToGroup(fromG, tabId, group.id);
    } else {
      moveTabToNewSplit(fromG, tabId, group.id, zone);
    }
  };

  return (
    <div
      onMouseDown={() => setFocusedGroup(group.id)}
      className="desk-pane-group flex-1 min-w-0 min-h-0 flex relative overflow-hidden"
      style={{
        background: 'var(--bg)',
        boxShadow:
          totalGroups > 1 && focused
            ? 'inset 0 2px 0 0 color-mix(in srgb, var(--accent) 75%, transparent)'
            : undefined,
      }}
    >
      <div className="desk-pane-main flex flex-col flex-1 min-w-0 min-h-0 relative overflow-hidden">
      {/* 통합 패인 탭 바 */}
      <div
        onContextMenu={(e) => {
          if (e.target === e.currentTarget || e.target === headerRef.current) {
            e.preventDefault();
            openPaneActionsMenu(e.clientX, e.clientY);
          }
        }}
        onDragOver={(e) => {
          if (!draggedTab) return;
          e.preventDefault();
        }}
        onDrop={(e) => {
          if (!draggedTab) return;
          e.preventDefault();
          moveTabToGroup(draggedTab.groupId, draggedTab.tabId, group.id);
          setDraggedTab(null);
          setTabDropTargetId(null);
        }}
        className={`desk-tab-bar ${top ? 'h-11 app-drag' : 'h-9'} shrink-0 ${start ? 'pl-1.5 pr-2' : 'px-2'} flex items-center gap-1 select-none`}
        data-desk-slot="pane.header.action"
      >
        {start}
        <Theme theme={themes[defaultThemeSlug]} mode={themeMode}>
          <HStack ref={headerRef} gap={1} vAlign="center" className="desk-tabs flex-1 min-w-0 h-full">
            <HStack ref={stripRef} gap={0} className="desk-tab-strip app-no-drag">
              <TabList
                role="tablist"
                aria-label="패인 탭"
                value={activeTab?.id ?? ''}
                onChange={(id) => setActiveTab(group.id, id)}
                size="sm"
                layout="hug"
              >
                {group.tabs.map((tab, idx) => {
                  const isActive = tab.id === activeTab?.id;
                  const isEditing = editingTabId === tab.id;
                  const paneDef = paneTypesMap[tab.paneType];
                  const PaneIcon = paneDef?.icon || LayoutGrid;
                  const TabIcon = paneDef?.TabIcon;
                  const TabBadge = paneDef?.TabBadge;
                  return (
                    <HStack
                      key={tab.id}
                      role="presentation"
                      gap={0}
                      vAlign="center"
                      className="desk-tab"
                      data-frozen={frozenTabs[tab.id] ? 'true' : undefined}
                      data-pinned={Boolean(tab.pinned)}
                      data-drop={tabDropTargetId === tab.id}
                      data-dormant={!paneDef && tab.paneType !== CORE_EMPTY_PANE_TYPE}
                      onContextMenu={(e) => openTabContextMenu(e, tab)}
                    >
                      <Tooltip
                        content={tab.title}
                        placement="below"
                        delay={650}
                        isEnabled={!isEditing && !draggedTab}
                      >
                        <Tab
                          value={tab.id}
                          label={tab.title}
                          aria-description="더블클릭으로 이름 변경, 드래그로 분할, 우클릭으로 메뉴 열기"
                          panelId={panelId}
                          draggable={!isEditing}
                          onKeyDown={(e) => handleTabKey(e, idx)}
                          onDoubleClick={() => startRename(tab)}
                          onDragStart={(e) => {
                            e.dataTransfer.effectAllowed = 'move';
                            e.dataTransfer.setData('text/plain', tab.id);
                            setDraggedTab({ groupId: group.id, tabId: tab.id });
                          }}
                          onDragEnd={() => {
                            setDraggedTab(null);
                            setTabDropTargetId(null);
                            setDropZone(null);
                          }}
                          onDragOver={(e) => {
                            if (!draggedTab || draggedTab.tabId === tab.id) return;
                            e.preventDefault();
                            e.stopPropagation();
                            setTabDropTargetId(tab.id);
                          }}
                          onDragLeave={() => {
                            if (tabDropTargetId === tab.id) setTabDropTargetId(null);
                          }}
                          onDrop={(e) => {
                            if (!draggedTab) return;
                            e.preventDefault();
                            e.stopPropagation();
                            moveTabToGroup(draggedTab.groupId, draggedTab.tabId, group.id, idx);
                            setDraggedTab(null);
                            setTabDropTargetId(null);
                          }}
                          icon={
                            <HStack as="span" className="desk-tab-leading" vAlign="center" gap={1}>
                              {tab.color && <Glyph icon={Circle} className="desk-tab-color" style={{ color: tab.color }} />}
                              {tab.pinned && <Glyph icon={Pin} size="xsm" />}
                              {TabIcon ? (
                                <PluginErrorBoundary pluginId={tab.ownerPluginId} slotId="pane.type" compact>
                                  <TabIcon tab={tab} active={isActive} size={13} />
                                </PluginErrorBoundary>
                              ) : (
                                <PaneIcon size={13} />
                              )}
                            </HStack>
                          }
                          endContent={frozenTabs[tab.id] ? (
                            <span title="절전 중" className="text-[10px] opacity-60">Zz</span>
                          ) : TabBadge && (
                            <PluginErrorBoundary pluginId={tab.ownerPluginId} slotId="pane.type" compact>
                              <TabBadge tab={tab} active={isActive} tabs={group.tabs} />
                            </PluginErrorBoundary>
                          )}
                        />
                      </Tooltip>
                      {isEditing ? (
                        <TextInput
                          label="탭 이름"
                          isLabelHidden
                          hasAutoFocus
                          containerClassName="desk-tab-edit"
                          size="sm"
                          value={editingTitle}
                          onChange={setEditingTitle}
                          onBlur={() => commitRename(tab.id)}
                          onEnter={() => commitRename(tab.id)}
                          onKeyDown={(e) => {
                            e.stopPropagation();
                            if (e.nativeEvent.isComposing) return;
                            if (e.key === 'Escape') setEditingTabId(null);
                          }}
                        />
                      ) : !tab.pinned && (
                        <IconButton
                          label={`${tab.title} 탭 닫기`}
                          tooltip="탭 닫기 (⌘W)"
                          size="sm"
                          variant="ghost"
                          icon={<Glyph icon={X} size="xsm" />}
                          tabIndex={isActive ? 0 : -1}
                          className="desk-tab-close"
                          onClick={() => void closeTab(group.id, tab.id)}
                        />
                      )}
                    </HStack>
                  );
                })}
              </TabList>
            </HStack>

            <IconButton
              ref={plusBtnRef}
              label="새 탭"
              tooltip="새 탭 추가"
              aria-haspopup="dialog"
              aria-expanded={newTabOpen}
              variant="ghost"
              size="sm"
              icon={<Glyph icon={Plus} />}
              className="desk-tab-add app-no-drag"
              onClick={() => togglePicker('new')}
            />
            {showAllTabs && (
              <IconButton
                ref={tabsBtnRef}
                tooltip={`전체 탭 ${group.tabs.length}개`}
                label={`전체 탭 ${group.tabs.length}개`}
                aria-haspopup="dialog"
                aria-expanded={picker === 'tabs'}
                variant="ghost"
                size="sm"
                icon={<Glyph icon={ChevronDown} />}
                className="desk-tab-more app-no-drag"
                onClick={() => togglePicker('tabs')}
              />
            )}
          </HStack>
        </Theme>

        {picker &&
          createPortal(
            <div
              key={picker}
              ref={pickerRef}
              role="dialog"
              aria-label={newTabOpen ? '새 탭' : '전체 탭'}
              className={`fixed ${newTabOpen ? 'w-[276px]' : 'w-[328px]'} max-w-[calc(100vw-16px)] overflow-y-auto scroll-thin rounded-xl border p-1.5 z-40 space-y-1`}
              style={{
                background: 'var(--card)',
                borderColor: 'var(--border-strong)',
                boxShadow: 'var(--shadow-popover)',
              }}
            >
              <form onSubmit={newTabOpen ? handleNewTabOmniboxSubmit : (e) => {
                e.preventDefault();
                if (matchingTabs[0]) selectTab(matchingTabs[0]);
              }}>
                <div
                  className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border text-xs"
                  style={{ background: 'var(--bg)', borderColor: 'var(--border)' }}
                >
                  <Search size={12} style={{ color: 'var(--muted)' }} className="shrink-0" />
                  <input
                    autoFocus
                    type="text"
                    value={pickerQuery}
                    onChange={(e) => setPickerQuery(e.target.value)}
                    placeholder={newTabOpen ? '도구 검색 또는 URL 입력' : '전체 탭 검색'}
                    className="w-full bg-transparent outline-none text-[12px]"
                    style={{ color: 'var(--fg)' }}
                  />
                </div>
              </form>

              {!newTabOpen && (
                <div className="flex flex-wrap justify-between gap-1 pb-1 border-b border-[var(--border)]">
                  {[
                    { label: '다른 탭 닫기', count: otherCount, run: () => closeOtherTabs(group.id, group.activeTabId) },
                    { label: '오른쪽 닫기', count: rightCount, run: () => closeTabsToRight(group.id, group.activeTabId) },
                    { label: '모두 닫기', count: unpinnedCount, run: () => closeAllTabs(group.id), danger: true },
                  ].map(({ label, count, run, danger }) => (
                    <button
                      key={label}
                      type="button"
                      disabled={count === 0}
                      className={`inline-flex items-center gap-1 px-1.5 py-1 rounded-md text-[11px] text-[var(--muted)] transition-colors enabled:cursor-pointer disabled:opacity-40 ${
                        danger
                          ? 'enabled:hover:bg-red-500/10 enabled:hover:text-[var(--danger)]'
                          : 'enabled:hover:bg-[var(--surface-active)] enabled:hover:text-[var(--fg)]'
                      }`}
                      onClick={() => {
                        setPicker(null);
                        setPickerQuery('');
                        void run();
                      }}
                    >
                      {label}
                      <span className="num rounded px-1 bg-[var(--surface)]">{count}</span>
                    </button>
                  ))}
                </div>
              )}

              {omniboxMatches.length > 0 && (
                <div className="space-y-0.5 pt-0.5">
                  {omniboxMatches.slice(0, 3).map((m) => {
                    const Icon = m.pane.icon;
                    return (
                      <button
                        key={`match:${m.pane.type}:${m.label}`}
                        type="button"
                        onClick={() => handleQuickCreate(m.pane.type, m.init)}
                        className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg text-[12px] text-left cursor-pointer hover:bg-[var(--surface)]"
                      >
                        <span className="flex items-center gap-2 min-w-0">
                          <span style={{ color: 'var(--accent)' }} className="shrink-0">
                            <Icon size={13} />
                          </span>
                          <span className="truncate">{m.label}</span>
                        </span>
                        <span className="text-[10.5px] font-mono shrink-0" style={{ color: 'var(--muted)' }}>
                          ↵
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}

              <div className="space-y-0.5 pt-0.5">
                {!newTabOpen && matchingTabs.length === 0 && (
                  <p className="p-2 text-xs text-[var(--muted)]">일치하는 탭이 없습니다.</p>
                )}
                {matchingTabs.map((tab) => {
                  const paneDef = paneTypesMap[tab.paneType];
                  const Icon = paneDef?.icon || LayoutGrid;
                  const TabIcon = paneDef?.TabIcon;
                  return (
                    <div
                      key={tab.id}
                      className="flex items-center rounded-md px-1 text-xs hover:bg-[var(--surface)]"
                      style={{ background: tab.id === activeTab?.id ? 'var(--surface-active)' : undefined }}
                    >
                      <button
                        type="button"
                        className="flex items-center gap-2 flex-1 min-w-0 h-7 px-1 cursor-pointer"
                        aria-current={tab.id === activeTab?.id}
                        onClick={() => selectTab(tab)}
                      >
                        <span className="shrink-0">
                          {TabIcon ? (
                            <PluginErrorBoundary pluginId={tab.ownerPluginId} slotId="pane.type" compact>
                              <TabIcon tab={tab} active={tab.id === activeTab?.id} size={13} />
                            </PluginErrorBoundary>
                          ) : (
                            <Icon size={13} />
                          )}
                        </span>
                        <span className="truncate">{tab.title}</span>
                      </button>
                      {tab.pinned ? (
                        <Pin size={12} aria-label="고정됨" className="mx-2 text-[var(--muted)]" />
                      ) : (
                        <button
                          type="button"
                          className={actionButton}
                          aria-label={`${tab.title} 닫기`}
                          onClick={() => void closeTab(group.id, tab.id)}
                        >
                          <X size={12} />
                        </button>
                      )}
                    </div>
                  );
                })}
                {newTabOpen && filteredQuickPanes.map((pane) => {
                  const Icon = pane.icon;
                  return (
                    <button
                      key={pane.type}
                      type="button"
                      onClick={() => handleQuickCreate(pane.type)}
                      className="w-full flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg text-[12.5px] text-left cursor-pointer hover:bg-[var(--surface)]"
                      style={{ color: 'var(--fg)' }}
                    >
                      <span className="flex items-center gap-2 min-w-0">
                        <span style={{ color: 'var(--muted)' }} className="shrink-0">
                          <Icon size={13} />
                        </span>
                        <span className="truncate">{pane.label}</span>
                      </span>
                      {pane.shortcut && (
                        <span className="text-[11px] font-mono shrink-0" style={{ color: 'var(--muted)' }}>
                          {pane.shortcut}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>,
            document.body
          )}

        <div className="flex items-center app-no-drag gap-0.5 shrink-0 pl-1">
          {end}
          <SlotOutlet slotId="pane.header.action" groupId={group.id} tab={activeTab} compactError />
        </div>
      </div>

      {/* 패인 본문: 일반화된 keepAlive + DormantPanePlaceholder + PluginErrorBoundary + X-Ray 계측 */}
      <div
        ref={bodyRef}
        id={panelId}
        role="tabpanel"
        aria-label={activeTab?.title}
        onDragOver={handleBodyDragOver}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setDropZone(null);
          }
        }}
        onDrop={handleBodyDrop}
        className="flex-1 min-h-0 flex flex-col relative"
      >
        {bodyTabs.map((tab) => {
          const isActive = tab.id === activeTab?.id;
          const paneDef = paneTypesMap[tab.paneType];
          const isKeepAlive = paneDef?.keepAlive === 'group';

          const frozen = frozenTabs[tab.id];
          if (!isActive && (!isKeepAlive || Boolean(frozen))) return null;
          if (isActive && frozen) {
            return (
              <DormantPanePlaceholder
                key={tab.id}
                mode="hibernated"
                groupId={group.id}
                tab={tab}
                frozenReason={frozen.reason}
                frozenAt={frozen.frozenAt}
                onWakeTab={() => wakeTab(group.id, tab.id)}
                onCloseTab={() => void closeTab(group.id, tab.id)}
              />
            );
          }

          if (tab.paneType === CORE_EMPTY_PANE_TYPE) {
            return (
              <CoreEmptyPane
                key={tab.id}
                onSelectPaneType={(pt) => convertTab(group.id, tab.id, pt)}
              />
            );
          }

          if (!paneDef) {
            return (
              <DormantPanePlaceholder
                key={tab.id}
                groupId={group.id}
                tab={tab}
                onCloseTab={() => void closeTab(group.id, tab.id)}
              />
            );
          }

          const PaneComp = paneDef.Component;
          return (
            <PluginMountBoundary
              key={tab.id}
              mountId={`pane.type:${group.id}:${tab.id}`}
              slotId="pane.type"
              pluginId={paneDef.ownerPluginId || tab.ownerPluginId}
              contributionId={`pane:${paneDef.type}`}
              groupId={group.id}
              tabId={tab.id}
              depth={1}
              hiddenPreserved={isKeepAlive && !isActive}
            >
              <PaneComp
                groupId={group.id}
                tab={tab}
                active={isActive}
                updateState={(patch) => updateTabState(group.id, tab.id, patch)}
                updateTabMeta={(patch) => updateTabMeta(group.id, tab.id, patch)}
              />
            </PluginMountBoundary>
          );
        })}

        {/* 탭 드래그 → 가장자리 분할 드롭존 프리뷰 */}
        {draggedTab && dropZone && (
          <div className="pointer-events-none absolute inset-0 z-40">
            <div
              className="absolute rounded-xl border-2 flex items-center justify-center transition-all duration-100"
              style={{
                borderColor: 'var(--accent)',
                background: 'color-mix(in srgb, var(--accent) 14%, transparent)',
                top: dropZone === 'down' ? '50%' : '8px',
                bottom: dropZone === 'up' ? '50%' : '8px',
                left: dropZone === 'right' ? '50%' : '8px',
                right: dropZone === 'left' ? '50%' : '8px',
              }}
            >
              <span
                className="px-3 py-1 rounded-full text-[12px] font-semibold shadow-sm"
                style={{ background: 'var(--accent)', color: '#fff' }}
              >
                {dropZone === 'left'
                  ? '왼쪽으로 분할'
                  : dropZone === 'right'
                    ? '오른쪽으로 분할'
                    : dropZone === 'up'
                      ? '위로 분할'
                      : dropZone === 'down'
                        ? '아래로 분할'
                        : '이 창에 탭으로 이동'}
              </span>
            </div>
          </div>
        )}
      </div>
      </div>
    </div>
  );
};
