export const READONLY_ORCHESTRATOR_FAMILY_ID = 'agy-readonly-orchestrator-neon';
export const READONLY_ORCHESTRATOR_MODEL_PREFIX = 'agy-readonly-orchestrator-neon-';
export const READONLY_ORCHESTRATOR_AGENT_PROFILE = 'coordinator';

type Tier = 'medium' | 'high' | 'xhigh';

export interface ReadonlyOrchestratorModelOption {
  readonly value: `${typeof READONLY_ORCHESTRATOR_MODEL_PREFIX}${Tier}`;
  readonly label: string;
  readonly resolvedModel: `gemini-4-neon-${Tier}`;
  readonly description: string;
  readonly isDefault?: false;
}

export const READONLY_ORCHESTRATOR_MODELS: readonly ReadonlyOrchestratorModelOption[] =
  (['medium', 'high', 'xhigh'] as const).map((tier): ReadonlyOrchestratorModelOption => ({
    value: `${READONLY_ORCHESTRATOR_MODEL_PREFIX}${tier}`,
    label: `오케스트레이터 네온 · 읽기전용 (${tier === 'medium' ? 'Medium' : tier === 'high' ? 'High' : 'XHigh'})`,
    resolvedModel: `gemini-4-neon-${tier}`,
    description: '읽기·멀티에이전트 위임 전담 (직접 수정/셸 차단)',
    ...(tier === 'high' ? { isDefault: false as const } : {}),
  }));

export function resolveReadonlyOrchestratorBackendModel(model?: string | null): string | null {
  return READONLY_ORCHESTRATOR_MODELS.find(option => option.value === model)?.resolvedModel ?? null;
}

export function isReadonlyOrchestratorModel(model?: string | null): boolean {
  return resolveReadonlyOrchestratorBackendModel(model) !== null;
}

export function withReadonlyOrchestratorModels<T extends { value: string; label: string }>(
  models: readonly T[]
): Array<T | ReadonlyOrchestratorModelOption> {
  if (!models.some(model => /^gemini-4-neon-.+/.test(model.value))) return [...models];
  const existing = new Set(models.map(model => model.value));
  return [...models, ...READONLY_ORCHESTRATOR_MODELS.filter(model => !existing.has(model.value))];
}
