import type { AgyEvent, ChatMode } from '../../shared/types';
import type {
  AgentAdapterHostService,
  AgentLoadedSession,
  AgentModelOption,
  AgentRuntimeInfo,
  AgentSendPromptRequest,
} from '../../shared/agentProtocol';

export interface AgyPluginConfig extends Record<string, unknown> {
  defaultModel: string;
  defaultEffort: string;
  defaultMode: ChatMode;
  localPermission: 'turbo' | 'auto' | 'accept-edits' | 'plan' | 'strict';
  allowedCommands: string[];
  /** Enable automatic `/compact` when Gemini 1M context reaches `autoCompactThresholdK` (default true). */
  autoCompactEnabled?: boolean;
  /** Default AGY agent profile (`'default'` or discovered `~/.gemini/config/agents/*.md` id). */
  defaultAgentProfile?: string;
  /** Auto-compact threshold in thousands of tokens (K) for Gemini 1M sessions (default 400 = 400K). */
  autoCompactThresholdK?: number;
  nonBlockingPostTurnCompact?: boolean;
  idleCompactionEnabled?: boolean;
  idleCompactionMinTokens?: number;
  idleCompactionMinutes?: number;
  contextRecoveryEnabled?: boolean;
  limitAutoResumeEnabled?: boolean;
}

export type AgyModelOption = AgentModelOption;
export type AgySendPromptRequest = AgentSendPromptRequest;
export type AgyRuntimeInfo = AgentRuntimeInfo;
export type AgyLoadedSession = AgentLoadedSession;
export type AgyAgentAdapterHostService = AgentAdapterHostService;

export const FALLBACK_AGY_MODELS: AgyModelOption[] = [
  { value: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' },
  { value: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
  { value: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' },
  { value: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
  { value: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
  { value: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)' },
  { value: 'gemini-4-carbon-low', label: 'Gemini 4 Carbon (Low)' },
  { value: 'gemini-4-argon-high', label: 'Gemini 4 Argon (High)' },
  { value: 'gemini-4-argon-medium', label: 'Gemini 4 Argon (Medium)' },
  { value: 'gemini-4-argon-low', label: 'Gemini 4 Argon (Low)' },
  { value: 'gemini-4-hydrogen-xhigh', label: 'Gemini 4 Hydrogen (XHigh)' },
  { value: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
  { value: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen (Medium)' },
  { value: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)' },
  { value: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
  { value: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)' },
  { value: 'gemini-pro-orchestrator-argon', label: 'Orchestrator (Argon)' },
  { value: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)' },
  { value: 'gemini-3.8-flash-medium', label: 'Gemini 3.8 Flash (Medium)' },
  { value: 'gemini-3.8-flash-low', label: 'Gemini 3.8 Flash (Low)' },
  { value: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
  { value: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 (Medium)' },
  { value: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)' },
  { value: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' },
  { value: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)' },
  { value: 'claude-sonnet-5-5-low', label: 'Claude Sonnet 5.5 (Low)' },
  { value: 'gpt-oss-120b-medium', label: 'GPT-OSS 120B (Medium)' },
];

export interface AgyAgentProfile {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly isBuiltin?: boolean;
  readonly isCoordinator: boolean;
  readonly commandExecutionPolicy?: string;
  readonly excludeDefaultComponents?: boolean;
  readonly tools?: readonly string[];
  readonly sourcePath?: string;
  readonly bodyPreview?: string;
  readonly body?: string;
}

export interface AgyAgentSaveRequest {
  readonly id: string;
  readonly description: string;
  readonly body: string;
  readonly commandExecutionPolicy?: string;
  readonly excludeDefaultComponents?: boolean;
  readonly tools?: readonly string[];
}

export interface AgyAgentSaveResult {
  readonly ok: boolean;
  readonly profile?: AgyAgentProfile;
  readonly error?: string;
}

export interface AgyAgentDeleteResult {
  readonly ok: boolean;
  readonly error?: string;
}

export interface AgyGenerationPrompt {
  generation: number;
  step?: number;
  model?: string;
  prompt: string;
  sections: { name: string; text: string }[];
  tools: string[];
}

export const AGY_RPC = {
  SESSIONS_PROMPT: 'agent-agy:sessions.prompt',
  SESSIONS_LIST: 'agent-agy:sessions.list',
  SESSIONS_LOAD: 'agent-agy:sessions.load',
  SESSIONS_WATCH: 'agent-agy:sessions.watch',
  SESSIONS_UNWATCH: 'agent-agy:sessions.unwatch',
  SESSIONS_CLOSE: 'agent-agy:sessions.close',
  PROMPT_SEND: 'agent-agy:prompt.send',
  PROMPT_CANCEL: 'agent-agy:prompt.cancel',
  AUTH_SUBMIT: 'agent-agy:auth.submitCode',
  AUTH_LOGIN: 'agent-agy:auth.login',
  AUTH_CANCEL: 'agent-agy:auth.cancel',
  PERMISSION_RESPOND: 'agent-agy:permission.respond',
  QUOTA_GET: 'agent-agy:quota.get',
  MODELS_LIST: 'agent-agy:models.list',
  RUNTIME_INFO: 'agent-agy:runtime.info',
  ASSETS_SCAN: 'agent-agy:assets.scan',
  ASSETS_TOGGLE: 'agent-agy:assets.toggle',
  AGENTS_LIST: 'agent-agy:agents.list',
  AGENTS_SET_DEFAULT: 'agent-agy:agents.setDefault',
  AGENTS_SAVE: 'agent-agy:agents.save',
  AGENTS_DELETE: 'agent-agy:agents.delete',
} as const;

export const AGY_BUS = {
  EVENT: 'agent-agy:event',
  QUOTA_UPDATED: 'agent-agy:quota.updated',
  MODELS_UPDATED: 'agent-agy:models.updated',
  ASSETS_UPDATED: 'agent-agy:assets.updated',
} as const;

export type AgyBusEventPayload = AgyEvent;
