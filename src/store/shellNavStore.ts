import { create } from 'zustand';
import type { OrchestratorRole } from '../plugins/agent-orchestrator/types';

export type RailSection = 'chats' | 'runs' | 'workflow' | 'extensions' | 'harness';
export type ExtensionsSubTab = 'extensions' | 'connectors';

export interface SelectedExtensionTarget {
  readonly kind: 'builtin' | 'plugin' | 'connector';
  readonly id: string;
  readonly adapterId?: string;
}

export type SelectedWorkflowTarget =
  | { readonly kind: 'rule'; readonly id: 'solo' | 'efficiency' | 'performance' | 'prompts' | 'monitor' }
  | { readonly kind: 'lead'; readonly profileId?: string }
  | { readonly kind: 'role'; readonly role: Exclude<OrchestratorRole, 'general'> }
  | { readonly kind: 'agent'; readonly profileId: string }
  | { readonly kind: 'specialty'; readonly specialtyId: string }
  | { readonly kind: 'new-agent' };

interface ShellNavState {
  activeRail: RailSection;
  extensionsTab: ExtensionsSubTab;
  selectedExtension: SelectedExtensionTarget | null;
  selectedWorkflow: SelectedWorkflowTarget | null;
  setActiveRail: (section: RailSection) => void;
  setExtensionsTab: (tab: ExtensionsSubTab) => void;
  selectExtension: (target: SelectedExtensionTarget | null) => void;
  selectWorkflow: (target: SelectedWorkflowTarget | null) => void;
}

export const useShellNavStore = create<ShellNavState>((set) => ({
  activeRail: 'chats',
  extensionsTab: 'extensions',
  selectedExtension: null,
  selectedWorkflow: { kind: 'rule', id: 'efficiency' },
  setActiveRail: (activeRail) => set({ activeRail: activeRail === 'runs' ? 'workflow' : activeRail }),
  setExtensionsTab: (extensionsTab) => set({ extensionsTab }),
  selectExtension: (selectedExtension) => set({ selectedExtension }),
  selectWorkflow: (selectedWorkflow) => set({ selectedWorkflow }),
}));
