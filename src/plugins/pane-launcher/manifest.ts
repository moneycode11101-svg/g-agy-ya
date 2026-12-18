import { BUILTIN_PLUGIN_IDS, type PluginManifest } from '../../kernel/shared/types';

export const paneLauncherManifest: PluginManifest = {
  id: BUILTIN_PLUGIN_IDS.PANE_LAUNCHER,
  name: '분할 창 런처',
  version: '1.0.0',
  apiVersion: '^1.0.0',
  description: '폴더 트리, 지침, 스킬과 의존성을 보고 도구를 엽니다.',
  layer: 'app',
  category: 'pane',
  icon: 'FolderTree',
  impactClass: 'instant',
  defaultEnabled: true,
  capabilities: ['fs:read'],
  entry: {
    host: './electron/plugins/pane-launcher/index.ts',
    client: './src/plugins/pane-launcher/index.tsx',
  },
  contributes: {
    slots: ['pane.type'],
    paneTypes: [{ type: 'launcher', label: '프로젝트 보기', icon: 'FolderTree' }],
    commands: [
      { id: 'pane-launcher:split-right', title: '오른쪽으로 분할 (프로젝트 보기)', defaultShortcut: 'Mod+D' },
      { id: 'pane-launcher:split-down', title: '아래로 분할 (프로젝트 보기)', defaultShortcut: 'Mod+Shift+D' },
    ],
  },
};
