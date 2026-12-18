import { BUILTIN_PLUGIN_IDS, KERNEL_API_VERSION, type PluginManifest } from '../../kernel/shared/types';
import type { AgentModelOption, ClientAgentAdapterDescriptor } from '../../shared/agentProtocol';

export const PI_MODELS: AgentModelOption[] = [
  { value: 'gpt-6.3-astra', label: 'GPT-6.3 Astra', isDefault: true },
  { value: 'gpt-6.2-sol', label: 'GPT-6.2 Sol' },
  { value: 'gpt-6.2-astra', label: 'GPT-6.2 Astra' },
].map(model => ({
  ...model, supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium',
}));

export const PI_ADAPTER: ClientAgentAdapterDescriptor = {
  id: BUILTIN_PLUGIN_IDS.AGENT_PI,
  shortLabel: 'Pi',
  displayName: 'Pi · ChatGPT 구독',
  accentColor: '#ea9162',
  rpcPrefix: 'agent-pi',
  busEventTopic: 'agent-pi:event',
  busQuotaTopic: 'agent-pi:quota.updated',
  capabilities: {
    quota: false,
    runtimeAssets: false,
    sessionHistory: true,
    interactiveApproval: true,
    userQuestions: false,
    steering: true,
  },
  fallbackModels: PI_MODELS,
};

export interface PiStatus {
  version: string | null;
  keychain: boolean | null;
  media: boolean;
  ffmpeg: boolean;
}

export const AGENT_PI_MANIFEST: PluginManifest = {
  id: PI_ADAPTER.id,
  name: PI_ADAPTER.displayName,
  version: '1.0.0',
  apiVersion: KERNEL_API_VERSION,
  description: 'Pi SDK로 구독 모델과 대화합니다. 계정별 로그인과 기록을 분리하고, 설치된 mm 영상·음성 도구를 지원합니다.',
  layer: 'runtime-adapter',
  category: 'agent-adapter',
  icon: 'Terminal',
  impactClass: 'instant',
  defaultEnabled: true,
  entry: { host: 'builtin:agent-pi/host', client: 'builtin:agent-pi/client' },
  provides: ['agent-adapter:pi', 'agent-adapter'],
  capabilities: ['fs:read', 'process:spawn'],
};
