import { BUILTIN_PLUGIN_IDS, KERNEL_API_VERSION, type PluginManifest } from '../../kernel/shared/types';
import { ORCHESTRATOR_PLUGIN_ID } from '../agent-orchestrator/types';

export interface SidebarWorkspaceConfig extends Record<string, unknown> {
  projectFolders: string[];
  sessionLimit: number;
  viewMode?: 'projects' | 'recent' | 'folders' | 'orchestration';
  sidebarDensity?: 'comfortable' | 'compact';
  showWorkspaceDock?: boolean;
  leadOnly?: boolean;
  autoExpandAttention?: boolean;
}

export const SIDEBAR_WORKSPACE_MANIFEST: PluginManifest = {
  id: BUILTIN_PLUGIN_IDS.SIDEBAR_WORKSPACE,
  name: '사이드바 세션 · 프로젝트 탐색기',
  version: '1.0.0',
  apiVersion: `^${KERNEL_API_VERSION}`,
  description: '좌측 사이드바의 + 새 대화, Antigravity 공용 프로젝트 생성/편집/탐색 및 최근 대화 목록 제공',
  layer: 'app',
  category: 'system-ux',
  icon: 'folder-kanban',
  impactClass: 'instant',
  defaultEnabled: true,
  entry: {
    host: 'builtin:sidebar-workspace/host',
    client: 'builtin:sidebar-workspace/client',
  },
  optionalRequires: [
    BUILTIN_PLUGIN_IDS.AGENT_AGY,
    BUILTIN_PLUGIN_IDS.AGENT_CLAUDE,
    BUILTIN_PLUGIN_IDS.AGENT_CODEX,
    BUILTIN_PLUGIN_IDS.PANE_CHAT,
    ORCHESTRATOR_PLUGIN_ID,
  ],
  capabilities: [],
  configSchema: [
    {
      key: 'viewMode',
      label: '사이드바 보기',
      group: '사이드바 보기',
      type: 'enum',
      widget: 'segmented',
      defaultValue: 'folders',
      options: [
        { value: 'folders', label: '프로젝트' },
        { value: 'recent', label: '최근' },
        { value: 'orchestration', label: '협업' },
      ],
    },
    {
      key: 'sidebarDensity',
      label: '세션 밀도',
      group: '사이드바 레이아웃',
      type: 'enum',
      widget: 'segmented',
      defaultValue: 'comfortable',
      options: [
        { value: 'comfortable', label: '여유' },
        { value: 'compact', label: '컴팩트' },
      ],
    },
    {
      key: 'showWorkspaceDock',
      label: '폴더 탭 표시',
      group: '사이드바 레이아웃',
      type: 'boolean',
      widget: 'toggle',
      defaultValue: true,
    },
    {
      key: 'leadOnly',
      label: '리드만',
      group: '사이드바 보기',
      type: 'boolean',
      widget: 'toggle',
      defaultValue: false,
    },
    {
      key: 'autoExpandAttention',
      label: '확인이 필요한 대화 자동 펼치기',
      group: '사이드바 보기',
      type: 'boolean',
      widget: 'toggle',
      defaultValue: true,
    },
    {
      key: 'projectFolders',
      label: '등록된 프로젝트 폴더',
      description: '사이드바에서 프로젝트별로 대화를 묶어 표시할 폴더 경로 목록입니다. 사이드바의 + 버튼으로도 바로 관리할 수 있습니다.',
      group: '프로젝트 탐색기',
      type: 'string-list',
      widget: 'tags',
      defaultValue: [],
      placeholder: '/Users/.../my-project',
      keywords: ['프로젝트', '폴더', '워크스페이스', '사이드바', 'projectFolders'],
    },
    {
      key: 'sessionLimit',
      label: '표시할 최근 대화 수',
      description: '사이드바에 불러올 최근 대화 세션의 최대 개수입니다.',
      group: '프로젝트 탐색기',
      type: 'number',
      widget: 'slider',
      defaultValue: 40,
      min: 10,
      max: 100,
      step: 10,
      keywords: ['최근 대화', '세션 수', '목록', 'limit'],
    },
  ],
  contributes: {
    slots: ['sidebar.section', 'overlay.layer', 'settings.section'],
    commands: [
      {
        id: 'sidebar-workspace:new-project',
        title: '새 프로젝트 만들기',
        defaultShortcut: 'Mod+Shift+N',
      },
    ],
  },
};
