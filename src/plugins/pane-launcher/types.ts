export const PROJECT_REFERENCE = 'pane-launcher:reference';
export const PROJECT_FILES = 'pane-launcher:files';
export const PROJECT_CONTEXT = 'pane-launcher:context';

export interface DirectoryPage {
  entries: { name: string; folder: boolean }[];
  more: boolean;
}

export interface ProjectReference {
  path: string;
  scope: 'global' | 'project';
  label: string;
}

export interface ProjectContext {
  instructions: ProjectReference[];
  skills: ProjectReference[];
  dependencies: { name: string; version: string; group: string }[];
  manifests: string[];
  notes: string[];
}

// Keep the normal choices short. Search and the command palette include the other plugins.
export function quickPanes<T extends { type: string }>(panes: readonly T[]): T[] {
  return ['chat', 'terminal', 'webview', 'diff', 'launcher'].flatMap(type => panes.filter(p => p.type === type));
}
