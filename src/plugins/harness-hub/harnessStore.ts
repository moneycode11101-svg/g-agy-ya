import { useEffect } from 'react';
import { create } from 'zustand';
import { getDeskKernelBridge, useLayoutStore } from '../../kernel/client';
import { useShellNavStore } from '../../store/shellNavStore';
import { isModule, type HarnessSnapshot, type ModuleId, type NodeId } from './types';

export function openHarnessPane() {
  useShellNavStore.getState().setActiveRail('harness');
  const layout = useLayoutStore.getState();
  layout.setSidebarOpen(true);
  for (const group of Object.values(layout.groups)) {
    const tab = group.tabs.find(item => item.paneType === 'harness');
    if (tab) {
      layout.setActiveTab(group.id, tab.id);
      return;
    }
  }
  layout.openTab('harness');
}

type Mode = HarnessSnapshot['config']['mode'];
interface State {
  snapshot?: HarnessSnapshot;
  selected: NodeId;
  error?: string;
  saving: boolean;
  refresh(): Promise<void>;
  setMode(mode: Mode): Promise<void>;
  toggleModule(id: ModuleId): Promise<void>;
  selectNode(id: NodeId): void;
  receive(snapshot: HarnessSnapshot): void;
}

export const useHarnessStore = create<State>((set, get) => {
  let revision = 0;
  async function request(patch?: { mode?: Mode; modules?: Partial<Record<ModuleId, boolean>> }) {
    if (get().saving) return;
    const current = ++revision;
    if (patch) set({ saving: true });
    try {
      const rpc = getDeskKernelBridge()?.rpc;
      const result = patch ? await rpc?.invoke<HarnessSnapshot>('harness:update', patch)
        : await rpc?.invoke<HarnessSnapshot>('harness:snapshot');
      if (!result) throw Error('Pi unavailable');
      if (revision === current) get().receive(result);
    } catch {
      if (revision === current) set({ error: patch ? '하네스 설정 저장 실패' : '하네스를 불러올 수 없습니다. Pi 익스텐션을 확인하세요.' });
    } finally {
      if (patch) set({ saving: false });
    }
  }
  return {
    selected: 'core', saving: false,
    receive(snapshot) {
      revision++;
      const selected = get().selected;
      set({ snapshot, error: undefined, selected: snapshot.config.mode === 'raw' && isModule(selected) ? 'core' : selected });
    },
    refresh: () => request(),
    setMode: mode => request({ mode }),
    toggleModule: id => request({ modules: { [id]: !get().snapshot?.config.modules[id] } }),
    async selectNode(id) {
      if (isModule(id) && get().snapshot?.config.mode === 'raw') {
        await get().setMode('custom');
        if (get().snapshot?.config.mode !== 'custom') return;
      }
      set({ selected: id });
    },
  };
});

// Sidebar and pane may mount separately or together; share one subscription.
let subscribers = 0;
let disconnect: (() => void) | undefined;
export function useHarness() {
  useEffect(() => {
    if (++subscribers === 1) {
      const store = useHarnessStore.getState();
      disconnect = getDeskKernelBridge()?.bus.subscribe('harness:updated', event => store.receive(event.payload as HarnessSnapshot));
      void store.refresh();
    }
    return () => { if (--subscribers === 0) disconnect?.(); };
  }, []);
  return useHarnessStore();
}
