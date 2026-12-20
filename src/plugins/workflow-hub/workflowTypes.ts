import type { AgentAdapterId } from '../../shared/agentProtocol';
import type { ChatMode } from '../../shared/types';
import { READONLY_ORCHESTRATOR_MODELS } from '../agent-agy/readonlyOrchestrator';
import { PI_MODELS } from '../agent-pi/models';
import type { OrchestratorRole } from '../agent-orchestrator/types';

export type RouteSlotId = 'lead' | 'web_search' | 'explore' | 'maintainer';

export interface ModelChainEntry {
  readonly id: string;
  readonly adapterId: AgentAdapterId;
  readonly model: string;
  readonly label?: string;
}

export interface WorkflowRuleItem {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly cwd?: string;
  readonly addDirs?: readonly string[];
  readonly mode?: ChatMode;
  readonly routes?: Readonly<Partial<Record<RouteSlotId, RouteSlotConfig>>>;
  readonly agents?: Readonly<Record<string, RouteSlotConfig>>;
  readonly body: string;
  readonly isDefault?: boolean;
  readonly sourcePath?: string;
}

export interface RouteSlotConfig {
  readonly enabled: boolean;
  readonly models: readonly ModelChainEntry[];
}

export interface WorkflowAgentItem {
  readonly id: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly whenToUse: string;
  readonly models: readonly ModelChainEntry[];
  readonly personaMd: string;
  readonly agentMd: string;
  readonly linkedRole?: Exclude<OrchestratorRole, 'general'>;
  readonly isBuiltin?: boolean;
}

export interface WorkflowHubConfig {
  readonly workflows?: readonly WorkflowRuleItem[];
  readonly routes?: Readonly<Partial<Record<RouteSlotId, RouteSlotConfig>>>;
  readonly agents?: readonly WorkflowAgentItem[];
}

export const DEFAULT_WORKFLOW_BODY = [
  'An explicit request is the approval within its scope: carry it out, including',
  'routine supporting steps and delegation, without asking again. Resolve',
  'discoverable facts by inspection; decide minor details yourself and say which',
  'you chose. Read-only requests do not authorize changes.',
  '',
  'Ask only for a decision that only the user can make and that materially',
  "changes the outcome, or for authorization outside the request's scope —",
  'including a commit, push, release, deployment, or payment the user has not',
  'requested. When user input is required, park only the affected work, continue',
  'the rest, and ask pending questions together once no such work remains.',
].join('\n');

export const NEW_WORKFLOW_TEMPLATE = [
  '# New Workflow',
  '',
  'Describe how the Lead runs this workflow: how the work is approved,',
  'what each phase must deliver, and how results are reviewed and verified.',
].join('\n');

export const DEFAULT_WORKFLOW_RULES: readonly WorkflowRuleItem[] = [
  {
    id: 'default',
    name: 'Default',
    description: 'Handle tasks as requested.',
    body: DEFAULT_WORKFLOW_BODY,
    isDefault: true,
  },
];

export interface RouteSlotMeta {
  readonly id: RouteSlotId;
  readonly title: string;
  readonly modalTitle: string;
  readonly sectionLabel: '하는 일' | '사용 조건';
  readonly description: string;
  readonly emptySubtitle: string;
  readonly hasToggle: boolean;
  readonly linkedRole?: Exclude<OrchestratorRole, 'general'>;
}

export const ROUTE_SLOT_META: Readonly<Record<RouteSlotId, RouteSlotMeta>> = {
  lead: {
    id: 'lead',
    title: 'Lead',
    modalTitle: 'Lead 편집',
    sectionLabel: '하는 일',
    description: '사용자와 직접 대화하며 작업을 계획하고, 필요한 부분은 아래 에이전트에게 맡깁니다.',
    emptySubtitle: '기본',
    hasToggle: false,
  },
  web_search: {
    id: 'web_search',
    title: 'Web Search',
    modalTitle: 'Web Search 편집',
    sectionLabel: '사용 조건',
    description: 'web_search 도구를 실행할 때 사용합니다.',
    emptySubtitle: '기본 모델 따름',
    hasToggle: false,
    linkedRole: 'researcher',
  },
  explore: {
    id: 'explore',
    title: 'Explore',
    modalTitle: 'Explore 편집',
    sectionLabel: '사용 조건',
    description: 'explore 도구를 실행할 때 사용합니다. 모델을 선택하기 전까지 도구는 꺼져 있습니다.',
    emptySubtitle: '기본',
    hasToggle: true,
    linkedRole: 'planner',
  },
  maintainer: {
    id: 'maintainer',
    title: 'Maintainer',
    modalTitle: 'Maintainer 편집',
    sectionLabel: '사용 조건',
    description: '메모리 정리, 세션 제목 생성 등 백그라운드 운영 작업에 사용합니다.',
    emptySubtitle: '기본',
    hasToggle: true,
    linkedRole: 'fast',
  },
};

export const DEFAULT_WORKFLOW_AGENTS: readonly WorkflowAgentItem[] = [
  {
    id: 'worker',
    name: 'Worker',
    enabled: true,
    whenToUse:
      'Default implementation agent: features, fixes, refactors, tests and investigations. Use when the required behaviour is clear, however large or many-filed the task.',
    models: [
      { id: 'm_worker_1', adapterId: 'agent-codex', model: 'gpt-6.3-astra', label: 'GPT-6.3-Astra' },
    ],
    personaMd: '',
    agentMd: [
      'Default implementation agent.',
      '',
      'Make the change the brief describes, following exact constraints and',
      'established project patterns, and avoid unrelated cleanup or redesign. Decide',
      'minor implementation details yourself and verify with targeted checks.',
    ].join('\n'),
    linkedRole: 'coder',
    isBuiltin: true,
  },
  {
    id: 'heavy-worker',
    name: 'Heavy Worker',
    enabled: false,
    whenToUse:
      'Complex, multi-file, or high-stakes implementation and deep debugging that needs heavier reasoning.',
    models: [],
    personaMd: '',
    agentMd: [
      'Heavy implementation agent for complex refactors, concurrency bugs, and cross-module changes.',
      '',
      'Inspect root causes thoroughly before editing, keep changes minimal and well-tested.',
    ].join('\n'),
    isBuiltin: true,
  },
  {
    id: 'reviewer',
    name: 'Reviewer',
    enabled: false,
    whenToUse:
      'Independent code review, regression checking, edge-case audit, and verification of completed changes.',
    models: [],
    personaMd: '',
    agentMd: [
      'Independent reviewer.',
      '',
      'Verify correctness, edge cases, regressions, and adherence to requirements.',
      'Report concrete findings with exact file paths and line numbers.',
    ].join('\n'),
    linkedRole: 'reviewer',
    isBuiltin: true,
  },
  {
    id: 'advisor',
    name: 'Advisor',
    enabled: false,
    whenToUse:
      'Read-only technical advisory on architecture, design trade-offs, root-cause hypotheses, and risk assessment.',
    models: [],
    personaMd: '',
    agentMd: [
      'Read-only senior technical advisor.',
      '',
      'Analyze architecture, trade-offs, failure modes, and risks without modifying files.',
    ].join('\n'),
    isBuiltin: true,
  },
  {
    id: 'security',
    name: 'Security',
    enabled: false,
    whenToUse:
      'Security review, auth/permission boundary checks, secret hygiene, and vulnerability analysis.',
    models: [],
    personaMd: '',
    agentMd: [
      'Security auditor.',
      '',
      'Inspect trust boundaries, input validation, credential handling, and privilege escalation paths.',
    ].join('\n'),
    isBuiltin: true,
  },
  {
    id: 'front-worker',
    name: 'Front Worker',
    enabled: false,
    whenToUse:
      'Frontend UI components, styling, responsive layout, accessibility, and interactive polish.',
    models: [],
    personaMd: '',
    agentMd: [
      'Frontend implementation specialist.',
      '',
      'Build clean, accessible, responsive UI matching the existing design system and theme tokens.',
    ].join('\n'),
    isBuiltin: true,
  },
  {
    id: 'computer-use',
    name: 'Computer Use',
    enabled: false,
    whenToUse:
      'Desktop GUI automation, launching and controlling local apps, visual screen inspection, and live end-to-end verification.',
    models: [
      { id: 'm_cu_1', adapterId: 'agent-codex', model: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' },
      { id: 'm_cu_2', adapterId: 'agent-pi', model: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' },
    ],
    personaMd: '',
    agentMd: [
      'Launch and control macOS apps with agent-desktop and approved local CLI control scripts.',
      'Inspect screen captures with ~/Documents/hand/bench/eyes/look before acting and verify each result.',
      'Stop immediately and report unexpected login or OTP prompts or loss of target window focus.',
      'Record live end-to-end runs, archive each recording and logs separately, and report results and paths.',
    ].join('\n'),
    isBuiltin: true,
  },
  {
    id: 'media',
    name: 'Media',
    enabled: false,
    whenToUse:
      'Video and audio inspection, frame/transcript extraction, timeline review, and ffmpeg media processing.',
    models: [
      { id: 'm_media_1', adapterId: 'agent-pi', model: 'gpt-6.3-astra', label: 'GPT-6.3 Astra' },
    ],
    personaMd: '',
    agentMd: [
      'Inspect video and audio with video_read and audio_read. Check stream metadata with ffprobe.',
      'Use ffmpeg to extract evidence frames or clips without overwriting the source.',
      'Report timeline findings with timestamps, frame paths and relevant transcript excerpts.',
    ].join('\n'),
    isBuiltin: true,
  },
];

export interface SelectableModelGroup {
  readonly groupLabel: string;
  readonly adapterId: AgentAdapterId;
  readonly options: readonly { readonly value: string; readonly label: string }[];
}

export const WORKFLOW_MODEL_GROUPS: readonly SelectableModelGroup[] = [
  {
    groupLabel: '반중력 (AGY)',
    adapterId: 'agent-agy',
    options: [
      ...[...READONLY_ORCHESTRATOR_MODELS].reverse(),
      { value: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon XHigh' },
      { value: 'gemini-4-neon-high', label: 'Gemini 4 Neon High' },
      { value: 'gemini-4-neon-medium', label: 'Gemini 4 Neon Medium' },
      { value: 'gemini-4-neon-low', label: 'Gemini 4 Neon Low' },
      { value: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon High' },
      { value: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon Medium' },
      { value: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen High' },
      { value: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen Medium' },
      { value: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen Low' },
      { value: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash High' },
      { value: 'gemini-3.8-flash-medium', label: 'Gemini 3.8 Flash Medium' },
      { value: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 High' },
      { value: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 High' },
    ],
  },
  {
    groupLabel: 'Codex CLI',
    adapterId: 'agent-codex',
    options: [
      { value: 'gpt-6.3-astra', label: 'GPT-6.3-Astra' },
      { value: 'gpt-6.2-astra', label: 'GPT-6.2-Astra' },
      { value: 'gpt-6.1-terra', label: 'GPT-6.1 Terra' },
      { value: 'gpt-6.2-sol', label: 'GPT-6.2-Sol' },
    ],
  },
  {
    groupLabel: 'Claude Code',
    adapterId: 'agent-claude',
    options: [
      { value: 'opus', label: 'Claude Opus' },
      { value: 'sonnet', label: 'Claude Sonnet' },
      { value: 'haiku', label: 'Claude Haiku' },
    ],
  },
  {
    groupLabel: 'Pi',
    adapterId: 'agent-pi',
    options: PI_MODELS,
  },
];

export function formatModelEntryLabel(entry: ModelChainEntry | undefined): string {
  if (!entry || !entry.model) return '';
  if (entry.label) return entry.label;
  for (const group of WORKFLOW_MODEL_GROUPS) {
    if (group.adapterId === entry.adapterId) {
      const found = group.options.find((o) => o.value === entry.model);
      if (found) return found.label;
    }
  }
  return entry.model;
}

export function resolveWorkflowHubState(hub?: WorkflowHubConfig): {
  workflows: WorkflowRuleItem[];
  routes: Record<RouteSlotId, RouteSlotConfig>;
  agents: WorkflowAgentItem[];
} {
  const workflows: WorkflowRuleItem[] =
    Array.isArray(hub?.workflows) && hub.workflows.length > 0
      ? hub.workflows.map((w) => ({ ...w }))
      : DEFAULT_WORKFLOW_RULES.map((w) => ({ ...w }));

  if (!workflows.some((w) => w.id === 'default')) {
    workflows.unshift({ ...DEFAULT_WORKFLOW_RULES[0] });
  }

  const routes: Record<RouteSlotId, RouteSlotConfig> = {
    lead: hub?.routes?.lead ?? { enabled: true, models: [] },
    web_search: hub?.routes?.web_search ?? { enabled: true, models: [] },
    explore: hub?.routes?.explore ?? { enabled: false, models: [] },
    maintainer: hub?.routes?.maintainer ?? { enabled: false, models: [] },
  };

  const agents: WorkflowAgentItem[] =
    Array.isArray(hub?.agents)
      ? hub.agents.map((a) => ({ ...a, models: [...(a.models ?? [])] }))
      : DEFAULT_WORKFLOW_AGENTS.map((a) => ({ ...a, models: [...a.models] }));

  return { workflows, routes, agents };
}

export function resolveEffectiveWorkflowPreset(
  rule: WorkflowRuleItem | undefined,
  fallbackHub?: WorkflowHubConfig
): { routes: Record<RouteSlotId, RouteSlotConfig>; agents: WorkflowAgentItem[] } {
  if (!rule?.routes && !rule?.agents) {
    const { routes, agents } = resolveWorkflowHubState(fallbackHub);
    return { routes, agents };
  }

  const { routes } = resolveWorkflowHubState({ routes: rule.routes });
  const metadata = new Map(DEFAULT_WORKFLOW_AGENTS.map((agent) => [agent.id, agent]));
  for (const agent of fallbackHub?.agents ?? []) metadata.set(agent.id, agent);
  for (const id of Object.keys(rule.agents ?? {})) {
    if (!metadata.has(id)) {
      metadata.set(id, {
        id, name: id, whenToUse: '', personaMd: '', agentMd: '', enabled: false, models: [],
      });
    }
  }
  const agents = Array.from(metadata.values(), (agent) => {
    const slot = rule.agents?.[agent.id];
    return { ...agent, enabled: slot?.enabled ?? false, models: slot?.models ?? [] };
  });
  return { routes, agents };
}
