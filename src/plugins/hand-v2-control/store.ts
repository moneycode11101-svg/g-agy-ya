import { create } from 'zustand';
import {
  createInitialContinuousSnapshot,
  type BrainMode,
  type ContinuousSessionSnapshot,
  type TargetWindowOption,
} from './protocol';

export interface HandControlUiState {
  snapshot: ContinuousSessionSnapshot;
  daemonConnected: boolean;
  windows: TargetWindowOption[];
  hudPinned: boolean;
  hudCompact: boolean;
  busyAction: string | null;
  lastError: string | null;
  draftGoal: string;
  draftTargetId: string;
  draftCustomTarget: string;
  draftBrainMode: BrainMode;
  setSnapshot: (snapshot: ContinuousSessionSnapshot) => void;
  setDaemonConnected: (connected: boolean) => void;
  setWindows: (windows: TargetWindowOption[]) => void;
  setHudPinned: (pinned: boolean) => void;
  toggleHudPinned: () => void;
  setHudCompact: (compact: boolean) => void;
  setBusyAction: (action: string | null) => void;
  setLastError: (error: string | null) => void;
  setDraftGoal: (goal: string) => void;
  setDraftTargetId: (targetId: string) => void;
  setDraftCustomTarget: (target: string) => void;
  setDraftBrainMode: (mode: BrainMode) => void;
  reset: () => void;
}

export const useHandControlStore = create<HandControlUiState>((set) => ({
  snapshot: createInitialContinuousSnapshot(),
  daemonConnected: false,
  windows: [],
  hudPinned: false,
  hudCompact: false,
  busyAction: null,
  lastError: null,
  draftGoal: '',
  draftTargetId: '__auto__',
  draftCustomTarget: '',
  draftBrainMode: 'auto',

  setSnapshot: (snapshot) => set({ snapshot }),
  setDaemonConnected: (daemonConnected) => set({ daemonConnected }),
  setWindows: (windows) => set({ windows }),
  setHudPinned: (hudPinned) => set({ hudPinned }),
  toggleHudPinned: () => set((s) => ({ hudPinned: !s.hudPinned })),
  setHudCompact: (hudCompact) => set({ hudCompact }),
  setBusyAction: (busyAction) => set({ busyAction }),
  setLastError: (lastError) => set({ lastError }),
  setDraftGoal: (draftGoal) => set({ draftGoal }),
  setDraftTargetId: (draftTargetId) => set({ draftTargetId }),
  setDraftCustomTarget: (draftCustomTarget) => set({ draftCustomTarget }),
  setDraftBrainMode: (draftBrainMode) => set({ draftBrainMode }),
  reset: () =>
    set({
      snapshot: createInitialContinuousSnapshot(),
      daemonConnected: false,
      busyAction: null,
      lastError: null,
    }),
}));
