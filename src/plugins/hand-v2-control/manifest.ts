import { BUILTIN_PLUGIN_IDS, type ConfigFieldSchema, type PluginManifest } from '../../kernel/shared/types';
import { BRAIN_MODE_OPTIONS } from './protocol';

export const defaultBinaryPath = '~/.local/bin/hand-v2';
export const defaultSocketPath = '~/.local/state/hand-v2/hand-v2.sock';
export const defaultContinuousEnginePath = '~/.local/bin/hand-v2-run';

export interface PendingConfirmation {
  id: string;
  command: string;
  reason: string;
  createdAt: number;
}

export const handV2ControlConfigSchema: readonly ConfigFieldSchema[] = [
  { key: 'binaryPath', label: 'hand-v2 실행 파일', type: 'string', defaultValue: defaultBinaryPath },
  { key: 'socketPath', label: '로컬 소켓 경로', type: 'string', defaultValue: defaultSocketPath },
  {
    key: 'continuousEnginePath',
    label: 'hand-v3 연속 실행 엔진 경로',
    description: 'bench/v3/continuous-engine.mjs 또는 hand-v2-run CLI 경로',
    type: 'string',
    defaultValue: defaultContinuousEnginePath,
    placeholder: 'bench/v3/continuous-engine.mjs 또는 ~/.local/bin/hand-v2-run',
  },
  {
    key: 'defaultBrainMode',
    label: '기본 브레인 모드',
    type: 'enum',
    widget: 'select',
    defaultValue: 'auto',
    options: BRAIN_MODE_OPTIONS,
  },
  {
    key: 'showFloatingHud',
    label: '실행 중 플로팅 상태 HUD 자동 표시',
    type: 'boolean',
    defaultValue: true,
  },
  { key: 'autoStartDaemon', label: '첫 요청 시 데몬 자동 시작', type: 'boolean', defaultValue: false },
  { key: 'requireConfirmNonIdempotent', label: '반복 시 결과가 달라지는 명령은 승인 후 실행', type: 'boolean', defaultValue: true },
  { key: 'enableIconDetector', label: '아이콘 감지 사용', type: 'boolean', defaultValue: false },
  { key: 'enableLocalVlm', label: '로컬 시각 언어 모델 사용', type: 'boolean', defaultValue: false },
];

export const handV2ControlManifest: PluginManifest = {
  id: BUILTIN_PLUGIN_IDS.HAND_V2_CONTROL,
  name: 'hand-v2 로컬 화면 제어 · v3 자율 HUD',
  description: '로컬 hand-v2 데몬 제어, hand-v3 연속 자율 실행 HUD, 실시간 스티어링 및 1회 실행 승인',
  version: '1.1.0',
  apiVersion: '^1.0.0',
  layer: 'app',
  category: 'system-ux',
  icon: 'MousePointerClick',
  impactClass: 'instant',
  defaultEnabled: false,
  entry: {
    host: './electron/plugins/hand-v2-control/index.ts',
    client: './src/plugins/hand-v2-control/index.tsx',
  },
  capabilities: ['process:spawn', 'fs:read'],
  configSchema: handV2ControlConfigSchema,
  contributes: {
    slots: ['settings.section', 'titlebar.actions', 'overlay.layer'],
    commands: [
      { id: 'hand-v2-control:toggle-hud', title: 'hand-v3 연속 제어 HUD 열기/닫기' },
      { id: 'hand-v2-control:emergency-stop', title: 'hand-v3 연속 실행 긴급 중단 (Emergency Stop)' },
    ],
  },
};
