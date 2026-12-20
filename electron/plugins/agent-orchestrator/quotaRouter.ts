import type {
  OrchestrationMode,
  OrchestrationRecipeId,
  OrchestratorPluginConfig,
  OrchestratorRole,
  QuotaOptimalPlan,
  QuotaScopeEvaluation,
  RoleRoutingSnapshot,
  RouteCandidate,
  RouteExposureState,
  RouteFallbackVerdict,
  RouteProvenance,
  RouteResolutionDecision,
  RouteResolutionRequest,
  UsageReservePolicy,
} from '../../../src/plugins/agent-orchestrator/types';
import type { AgentAdapterId, AgentModelOption } from '../../../src/shared/agentProtocol';
import type { AccountQuotaSnapshot, AgentErrorClass } from '../../../src/shared/types';
import type { QuotaCooldownStore } from './cooldownStore';
import { computeQuotaOptimalPlan } from './quotaOptimizer';
import { evaluateAllQuotaScopes, evaluateQuotaScope, inferQuotaScope } from './quotaSnapshot';

export interface RouterAdapterAvailability {
  readonly adapterId: AgentAdapterId;
  readonly installed: boolean;
  readonly models: readonly AgentModelOption[];
}

interface PresetRung {
  readonly adapterId: AgentAdapterId;
  readonly model: string;
  /** Optional ordered fallback models checked before defaulting to models[0] (e.g. Gemini 4 Hydrogen for fast role). */
  readonly preferredModels?: readonly string[];
}

const ALL_ROLES: readonly OrchestratorRole[] = [
  'planner',
  'coder',
  'reviewer',
  'researcher',
  'fast',
  'general',
];

/**
 * 14-Way 듀얼 블라인드 벤치마크(Spearman ρ=0.82) 검증 기반 역할 프리셋.
 * - 카본(gemini-4-carbon-*)은 단가가 높아 자동 라우팅/폴백 프리셋에서 완전히 제외.
 * - coder: Codex 6.3 Astra → Claude Opus → Gemini 4 Neon (Codex 고갈 시 자동으로 Opus×2 구성!)
 * - reviewer: Claude Opus → Codex 6.3 Astra → Gemini 4 Neon (Claude 고갈 시 자동으로 Astra×2 구성!)
 */
export const ROLE_PRESETS: Readonly<Record<OrchestratorRole, readonly PresetRung[]>> = {
  planner: [
    { adapterId: 'agent-agy', model: 'gemini-4-neon-high' },
    { adapterId: 'agent-claude', model: 'opus' },
    { adapterId: 'agent-codex', model: 'gpt-6.3-astra', preferredModels: ['gpt-6.3-astra', 'gpt-6.2-astra'] },
  ],
  coder: [
    { adapterId: 'agent-codex', model: 'gpt-6.3-astra', preferredModels: ['gpt-6.3-astra', 'gpt-6.2-astra'] },
    { adapterId: 'agent-claude', model: 'opus' },
    { adapterId: 'agent-agy', model: 'gemini-4-neon-high' },
  ],
  reviewer: [
    { adapterId: 'agent-claude', model: 'opus' },
    { adapterId: 'agent-codex', model: 'gpt-6.3-astra', preferredModels: ['gpt-6.3-astra', 'gpt-6.2-astra'] },
    { adapterId: 'agent-agy', model: 'gemini-4-neon-high' },
  ],
  researcher: [
    { adapterId: 'agent-agy', model: 'gemini-4-neon-high' },
    { adapterId: 'agent-claude', model: 'opus' },
    { adapterId: 'agent-codex', model: 'gpt-6.3-astra', preferredModels: ['gpt-6.3-astra', 'gpt-6.2-astra'] },
  ],
  fast: [
    {
      adapterId: 'agent-agy',
      model: 'gemini-4-hydrogen-low',
      preferredModels: ['gemini-4-hydrogen-low', 'gemini-4-hydrogen-medium', 'gemini-helium-low', 'gemini-3.8-flash-medium'],
    },
    { adapterId: 'agent-claude', model: 'haiku', preferredModels: ['haiku', 'sonnet'] },
    { adapterId: 'agent-codex', model: 'gpt-6.2-sol' },
  ],
  general: [
    { adapterId: 'agent-agy', model: 'gemini-4-neon-high' },
    { adapterId: 'agent-codex', model: 'gpt-6.3-astra', preferredModels: ['gpt-6.3-astra', 'gpt-6.2-astra'] },
    { adapterId: 'agent-claude', model: 'opus' },
  ],
};

const CLAUDE_TIER_ALIASES = new Set(['opus', 'sonnet', 'haiku', 'fable']);

const RETRYABLE_HOP_ERRORS: ReadonlySet<AgentErrorClass> = new Set([
  'usage_limit',
  'rate_limited',
  'overloaded',
  'auth_required',
]);

function getConfiguredRolePrimaryAdapter(
  config: Readonly<OrchestratorPluginConfig>,
  role: OrchestratorRole
): AgentAdapterId | undefined {
  switch (role) {
    case 'planner':
      return config.plannerAdapter;
    case 'coder':
      return config.coderAdapter;
    case 'reviewer':
      return config.reviewerAdapter;
    case 'researcher':
      return config.researcherAdapter;
    case 'fast':
      return config.fastAdapter;
    case 'general':
      return undefined;
  }
}

function isForeignModelForAdapter(adapterId: AgentAdapterId, model: string): boolean {
  const m = model.trim().toLowerCase();
  if (!m || m === 'default') return false;

  if (adapterId === 'agent-codex' || adapterId === 'agent-pi') {
    if (CLAUDE_TIER_ALIASES.has(m)) return true;
    if (m.startsWith('claude') || m.startsWith('gemini')) return true;
    return false;
  }

  if (adapterId === 'agent-claude') {
    if (m.startsWith('gemini') || m.startsWith('gpt-') || m.startsWith('codex')) return true;
    if (/^o[134](?:-|$)/.test(m)) return true;
    return false;
  }

  if (adapterId === 'agent-agy') {
    if (CLAUDE_TIER_ALIASES.has(m)) return true;
    if (m.startsWith('gpt-5') || m.startsWith('gpt-6') || m.startsWith('codex')) return true;
    if (/^o[134](?:-|$)/.test(m)) return true;
    return false;
  }

  return false;
}

function matchesPrefixBoundary(candidate: string, prefix: string): boolean {
  if (prefix.length < 3) return false;
  if (!candidate.startsWith(prefix)) return false;
  if (candidate.length === prefix.length) return true;
  const nextChar = candidate.charAt(prefix.length);
  return nextChar === '-' || nextChar === '.' || nextChar === ':' || nextChar === '_';
}

/**
 * Verifies that `desiredModel` can actually be served by `adapter` (`exactServedRungs`):
 * - Exact match on `value` or `resolvedModel`
 * - Prefix match on token boundaries
 * - Claude tier alias match (`opus` -> `claude-opus-*`) on `agent-claude` only
 * - `'default'` resolves to adapter default model (or `'default'` when list is empty)
 * - In non-strict preset mode, falls back to adapter's default model when the adapter's
 *   live catalog doesn't carry the preset version yet (still blocking cross-provider leaks).
 * - In strict mode (explicit `targetModel` or `pinDirect`), unserved/foreign models return `null`.
 */
function resolveServedModel(
  adapter: RouterAdapterAvailability | undefined,
  adapterId: AgentAdapterId,
  desiredModel: string | undefined,
  strict: boolean
): string | null {
  const trimmed = (desiredModel ?? '').trim();
  const lower = trimmed.toLowerCase();
  const models = adapter?.models ?? [];

  if (!trimmed || lower === 'default') {
    if (models.length === 0) return 'default';
    return models.find((m) => m.isDefault)?.value ?? models[0]!.value;
  }

  if (models.length > 0) {
    // 1. Exact match on value or resolvedModel
    for (const m of models) {
      if (m.value.toLowerCase() === lower) return m.value;
      if (m.resolvedModel && m.resolvedModel.toLowerCase() === lower) return m.value;
    }

    // Reject cross-provider model IDs before fuzzy/fallback matching
    if (isForeignModelForAdapter(adapterId, trimmed)) {
      return null;
    }

    // 2. Prefix match (e.g. "gemini-4-neon" -> "gemini-4-neon-high" or "claude-opus-4-6" -> "claude-opus-4-6-...")
    for (const m of models) {
      const mv = m.value.toLowerCase();
      if (matchesPrefixBoundary(mv, lower) || matchesPrefixBoundary(lower, mv)) {
        return m.value;
      }
      if (m.resolvedModel) {
        const rv = m.resolvedModel.toLowerCase();
        if (matchesPrefixBoundary(rv, lower) || matchesPrefixBoundary(lower, rv)) {
          return m.value;
        }
      }
    }

    // 3. Claude tier alias match when live catalog uses full claude-* IDs
    if (adapterId === 'agent-claude' && CLAUDE_TIER_ALIASES.has(lower)) {
      const tierPrefix = `claude-${lower}`;
      const match = models.find(
        (m) =>
          m.value.toLowerCase().startsWith(tierPrefix) ||
          (m.resolvedModel?.toLowerCase().startsWith(tierPrefix) ?? false)
      );
      if (match) return match.value;
    }

    if (strict) {
      return null;
    }

    // Non-strict role preset fallback: serve adapter's own default model
    return models.find((m) => m.isDefault)?.value ?? models[0]!.value;
  }

  // Adapter catalog not loaded yet (`models.length === 0`): still reject foreign models
  if (isForeignModelForAdapter(adapterId, trimmed)) {
    return null;
  }
  return trimmed;
}

function resolveServedModelForRung(
  adapter: RouterAdapterAvailability | undefined,
  rung: PresetRung
): string {
  if (rung.preferredModels && rung.preferredModels.length > 0 && (adapter?.models.length ?? 0) > 0) {
    for (const candidateModel of rung.preferredModels) {
      const exactOrPrefix = resolveServedModel(adapter, rung.adapterId, candidateModel, true);
      if (exactOrPrefix !== null) return exactOrPrefix;
    }
  }
  return resolveServedModel(adapter, rung.adapterId, rung.model, false) ?? 'default';
}

function makeCandidate(
  adapterId: AgentAdapterId,
  model: string,
  effort?: string
): RouteCandidate {
  const quotaScope = inferQuotaScope(adapterId, model);
  return effort ? { adapterId, model, effort, quotaScope } : { adapterId, model, quotaScope };
}

function orderedPresetForRole(
  config: Readonly<OrchestratorPluginConfig>,
  role: OrchestratorRole
): readonly PresetRung[] {
  const base = ROLE_PRESETS[role];
  const configuredPrimary = getConfiguredRolePrimaryAdapter(config, role);
  const defaultPrimary = base[0]!.adapterId;

  // 1. Explicit user role adapter override (Advanced Settings) always takes top precedence.
  if (configuredPrimary && configuredPrimary !== defaultPrimary) {
    const matching = base.find((r) => r.adapterId === configuredPrimary);
    const rest = base.filter((r) => r.adapterId !== configuredPrimary);
    const promoted: PresetRung = matching ?? { adapterId: configuredPrimary, model: 'default' };
    return [promoted, ...rest];
  }

  // 2. Recipe-aware promotion when user kept default role adapters:
  // `performance_opus` (`네온 → 오푸스 × 2`) routes both coder & reviewer to Opus primary (Astra fallback).
  // Only apply when the effective orchestration mode is performance (never override an efficiency session).
  if (
    config.recipePreset === 'performance_opus' &&
    (config.orchestrationMode ?? 'efficiency') === 'performance' &&
    role === 'coder'
  ) {
    const matching = base.find((r) => r.adapterId === 'agent-claude');
    const rest = base.filter((r) => r.adapterId !== 'agent-claude');
    if (matching) return [matching, ...rest];
  }

  return base;
}

/**
 * Builds immutable per-role routing snapshots combining user config overrides with
 * each adapter's served model catalog (`exactServedRungs`).
 */
export function buildRoleRoutingSnapshots(
  config: Readonly<OrchestratorPluginConfig>,
  adapters: readonly RouterAdapterAvailability[]
): Readonly<Record<OrchestratorRole, RoleRoutingSnapshot>> {
  const adapterMap = new Map<string, RouterAdapterAvailability>();
  for (const a of adapters) {
    adapterMap.set(a.adapterId, a);
  }

  const out = {} as Record<OrchestratorRole, RoleRoutingSnapshot>;

  for (const role of ALL_ROLES) {
    const rungs = orderedPresetForRole(config, role);
    const resolvedCandidates: RouteCandidate[] = rungs.map((rung) => {
      const adapter = adapterMap.get(rung.adapterId);
      const servedModel = resolveServedModelForRung(adapter, rung);
      return Object.freeze(makeCandidate(rung.adapterId, servedModel));
    });

    const [primary, ...fallbacks] = resolvedCandidates;
    out[role] = Object.freeze({
      role,
      primary: primary!,
      fallbacks: Object.freeze(fallbacks),
    });
  }

  return Object.freeze(out);
}

/**
 * Post-exposure fallback safety rule (`mixdog RouteVerdict::Stay`):
 * Once any visible text or tool call has been emitted (or marked unsafe to retry),
 * never hop to another model/provider.
 */
export function evaluateRouteFallback(
  exposure: RouteExposureState,
  errorClass: AgentErrorClass
): RouteFallbackVerdict {
  if (exposure.textEmitted || exposure.toolDispatched || exposure.unsafeToRetry) {
    return 'stay';
  }
  if (errorClass === 'context_overflow') {
    return 'context_overflow';
  }
  if (RETRYABLE_HOP_ERRORS.has(errorClass)) {
    return 'hop';
  }
  return 'stay';
}

export function findWorkflowAgent(
  config: Readonly<OrchestratorPluginConfig>,
  agentId?: string
) {
  const norm = agentId?.trim().toLowerCase();
  if (!norm) return undefined;
  return config.workflowHub?.agents?.find(a =>
    a.enabled === true && (a.id.toLowerCase() === norm || a.name.toLowerCase() === norm)
  );
}

function resolveWorkflowHubRoleChain(
  config: Readonly<OrchestratorPluginConfig>,
  role: OrchestratorRole,
  agentId?: string
) {
  const agent = findWorkflowAgent(config, agentId);
  if (agent?.models?.length) return agent.models;
  const { routes, agents } = config.workflowHub ?? {};
  if (role === 'researcher') return routes?.web_search?.models ?? [];
  if (role === 'planner' || role === 'fast') {
    const route = role === 'planner' ? routes?.explore : routes?.maintainer;
    return route?.enabled === true ? route.models ?? [] : [];
  }
  if (role === 'coder' || role === 'reviewer') {
    const builtinId = role === 'coder' ? 'worker' : 'reviewer';
    return agents?.find((agent) =>
      agent.enabled === true && (agent.linkedRole === role || agent.id === builtinId) &&
      agent.models?.length > 0
    )?.models ?? [];
  }
  return [];
}

interface CandidateRung {
  readonly adapterId: AgentAdapterId;
  readonly model: string;
  readonly effort?: string;
  readonly baseProvenance: RouteProvenance;
  readonly strictModel: boolean;
}

function candidateLabel(adapterId: AgentAdapterId, model: string): string {
  return `${adapterId}/${model}`;
}

export class QuotaRouter {
  private readonly getConfig: () => Readonly<OrchestratorPluginConfig>;
  private readonly cooldowns: QuotaCooldownStore;
  private readonly getAdapters: () => readonly RouterAdapterAvailability[];
  private readonly getQuotaSnapshots: () => ReadonlyMap<string, AccountQuotaSnapshot>;
  private readonly now: () => number;

  constructor(opts: {
    getConfig: () => Readonly<OrchestratorPluginConfig>;
    cooldowns: QuotaCooldownStore;
    getAdapters: () => readonly RouterAdapterAvailability[];
    getQuotaSnapshots: () => ReadonlyMap<string, AccountQuotaSnapshot>;
    now?: () => number;
  }) {
    this.getConfig = opts.getConfig;
    this.cooldowns = opts.cooldowns;
    this.getAdapters = opts.getAdapters;
    this.getQuotaSnapshots = opts.getQuotaSnapshots;
    this.now = opts.now ?? (() => Date.now());
  }

  getRoleSnapshots(): Readonly<Record<OrchestratorRole, RoleRoutingSnapshot>> {
    return buildRoleRoutingSnapshots(this.getConfig(), this.getAdapters());
  }

  getQuotaEvaluations(): QuotaScopeEvaluation[] {
    const cfg = this.getConfig();
    return evaluateAllQuotaScopes(this.getQuotaSnapshots(), {
      warningThresholdPct: cfg.warningThresholdPct,
      dangerThresholdPct: cfg.dangerThresholdPct,
      nowMs: this.now(),
    });
  }

  getOptimalPlan(opts?: {
    orchestrationMode?: OrchestrationMode;
    previousRecipeId?: Exclude<OrchestrationRecipeId, 'auto'> | null;
  }): QuotaOptimalPlan {
    const baseConfig = this.getConfig();
    const effectiveMode: OrchestrationMode =
      opts?.orchestrationMode ?? baseConfig.orchestrationMode ?? 'efficiency';
    const effectiveRecipe: OrchestrationRecipeId =
      opts?.orchestrationMode && opts.orchestrationMode !== baseConfig.orchestrationMode
        ? 'auto'
        : baseConfig.recipePreset ?? 'auto';
    const adapters = this.getAdapters();
    const installedAdapters = adapters.filter((a) => a.installed).map((a) => a.adapterId);
    return computeQuotaOptimalPlan({
      mode: effectiveMode,
      recipePreset: effectiveRecipe,
      quotaAutoOptimize: baseConfig.quotaAutoOptimize !== false,
      installedAdapters,
      quotaSnapshots: this.getQuotaSnapshots(),
      isInCooldown: (adapterId, scope) => this.cooldowns.isInCooldown(adapterId, scope),
      warningThresholdPct: baseConfig.warningThresholdPct,
      dangerThresholdPct: baseConfig.dangerThresholdPct,
      previousRecipeId: opts?.previousRecipeId ?? null,
      nowMs: this.now(),
    });
  }

  resolve(req: RouteResolutionRequest): RouteResolutionDecision {
    const baseConfig = this.getConfig();
    const config: Readonly<OrchestratorPluginConfig> = req.orchestrationMode
      ? {
          ...baseConfig,
          orchestrationMode: req.orchestrationMode,
          ...(req.orchestrationMode !== baseConfig.orchestrationMode ? { recipePreset: 'auto' } : {}),
        }
      : baseConfig;
    const adapters = this.getAdapters();
    const adapterMap = new Map<string, RouterAdapterAvailability>();
    for (const a of adapters) {
      adapterMap.set(a.adapterId, a);
    }
    const snapshots = buildRoleRoutingSnapshots(config, adapters);
    const quotaSnapshots = this.getQuotaSnapshots();
    const reservePolicy: UsageReservePolicy =
      req.reservePolicy ?? config.usageReservePolicy ?? 'auto';
    const nowMs = this.now();

    // Stage 1: `__direct__` pinning — strictly zero fallback to any other adapter or model
    if (req.pinDirect) {
      return this.resolveDirectPin({
        req,
        config,
        adapterMap,
        quotaSnapshots,
        reservePolicy,
        nowMs,
      });
    }

    const rungs = this.buildCandidateRungs(req, config, snapshots, adapters, quotaSnapshots, reservePolicy, nowMs);
    const attempted: string[] = [];
    const skippedReasons: Array<{ readonly candidate: string; readonly reason: string }> = [];

    let primarySkipReason: 'cooldown' | 'quota' | 'unavailable' | null = null;
    let firstWarning: {
      readonly index: number;
      readonly candidate: RouteCandidate;
      readonly provenance: RouteProvenance;
      readonly eval: QuotaScopeEvaluation;
      readonly label: string;
    } | null = null;
    let firstDanger: {
      readonly index: number;
      readonly candidate: RouteCandidate;
      readonly provenance: RouteProvenance;
      readonly eval: QuotaScopeEvaluation;
    } | null = null;

    for (let i = 0; i < rungs.length; i += 1) {
      const rung = rungs[i]!;
      const initialLabel = candidateLabel(rung.adapterId, rung.model);
      const adapter = adapterMap.get(rung.adapterId);

      if (!adapter || !adapter.installed) {
        attempted.push(initialLabel);
        skippedReasons.push({ candidate: initialLabel, reason: 'adapter_not_installed' });
        if (i === 0 && primarySkipReason === null) primarySkipReason = 'unavailable';
        continue;
      }

      const servedModel = resolveServedModel(
        adapter,
        rung.adapterId,
        rung.model,
        rung.strictModel
      );
      if (servedModel === null) {
        attempted.push(initialLabel);
        skippedReasons.push({ candidate: initialLabel, reason: 'model_not_served' });
        if (i === 0 && primarySkipReason === null) primarySkipReason = 'unavailable';
        continue;
      }

      const candidate = makeCandidate(rung.adapterId, servedModel, rung.effort);
      const label = candidateLabel(candidate.adapterId, candidate.model);
      attempted.push(label);

      const activeCooldown = this.cooldowns.getActiveCooldown(
        candidate.adapterId,
        candidate.quotaScope
      );
      if (activeCooldown) {
        skippedReasons.push({
          candidate: label,
          reason: `cooldown_active (${activeCooldown.errorClass}: ${activeCooldown.reason})`,
        });
        if (primarySkipReason === null) primarySkipReason = 'cooldown';
        continue;
      }

      const qEval = evaluateQuotaScope({
        adapterId: candidate.adapterId,
        quotaScope: candidate.quotaScope,
        snapshot: quotaSnapshots.get(candidate.adapterId),
        warningThresholdPct: config.warningThresholdPct,
        dangerThresholdPct: config.dangerThresholdPct,
        nowMs,
      });

      if (qEval.state === 'depleted') {
        skippedReasons.push({
          candidate: label,
          reason: `quota_depleted (${qEval.maxUsedPct ?? 100}%)`,
        });
        if (primarySkipReason === null) primarySkipReason = 'quota';
        continue;
      }

      const provenanceForRung = this.deriveProvenance(i, rung.baseProvenance, primarySkipReason);

      if (qEval.state === 'danger') {
        if (!firstDanger) {
          firstDanger = { index: i, candidate, provenance: provenanceForRung, eval: qEval };
        }
        skippedReasons.push({
          candidate: label,
          reason: `quota_danger (${qEval.maxUsedPct ?? config.dangerThresholdPct}%)`,
        });
        if (primarySkipReason === null) primarySkipReason = 'quota';
        continue;
      }

      if (qEval.state === 'warning') {
        // Prefer a healthy/unknown candidate if one exists later; retain first warning as fallback.
        if (!firstWarning) {
          firstWarning = {
            index: i,
            candidate,
            provenance: provenanceForRung,
            eval: qEval,
            label,
          };
        }
        continue;
      }

      // Healthy or unknown candidate found!
      if (firstWarning) {
        skippedReasons.push({
          candidate: firstWarning.label,
          reason: `quota_warning_deprioritized (${firstWarning.eval.maxUsedPct ?? config.warningThresholdPct}%)`,
        });
      }

      const blockedByDanger =
        firstDanger !== null && (!firstWarning || firstDanger.index < firstWarning.index);

      const finalProvenance: RouteProvenance =
        blockedByDanger || firstWarning ? 'quota_fallback' : provenanceForRung;

      if (blockedByDanger && firstDanger && reservePolicy === 'confirm') {
        return {
          ok: false,
          selected: candidate,
          provenance: 'quota_fallback',
          requiresConfirmation: true,
          confirmationReason: `${firstDanger.candidate.adapterId} (${firstDanger.candidate.quotaScope}) 한도가 위험 구간(${firstDanger.eval.maxUsedPct}%)입니다. ${candidate.adapterId}/${candidate.model}(으)로 전환할까요?`,
          attempted,
          skippedReasons,
        };
      }

      return {
        ok: true,
        selected: candidate,
        provenance: finalProvenance,
        attempted,
        skippedReasons,
      };
    }

    // No healthy/unknown candidate found — check warning candidate
    if (firstWarning) {
      const blockedByDanger = firstDanger !== null && firstDanger.index < firstWarning.index;
      if (blockedByDanger && firstDanger && reservePolicy === 'confirm') {
        return {
          ok: false,
          selected: firstWarning.candidate,
          provenance: 'quota_fallback',
          requiresConfirmation: true,
          confirmationReason: `${firstDanger.candidate.adapterId} (${firstDanger.candidate.quotaScope}) 한도가 위험 구간(${firstDanger.eval.maxUsedPct}%)입니다. 주의 구간인 ${firstWarning.candidate.adapterId}/${firstWarning.candidate.model}(으)로 전환할까요?`,
          attempted,
          skippedReasons,
        };
      }
      if (blockedByDanger && firstDanger && reservePolicy === 'fail-closed') {
        return {
          ok: false,
          attempted,
          skippedReasons,
          error: `한도 위험(fail-closed): 건강한 폴백 프로바이더가 없습니다 (${firstDanger.candidate.adapterId} ${firstDanger.eval.maxUsedPct}%).`,
        };
      }
      return {
        ok: true,
        selected: firstWarning.candidate,
        provenance: blockedByDanger ? 'quota_fallback' : firstWarning.provenance,
        attempted,
        skippedReasons,
      };
    }

    // Only danger candidate(s) remain
    if (firstDanger) {
      if (reservePolicy === 'fail-closed') {
        return {
          ok: false,
          attempted,
          skippedReasons,
          error: `한도 위험(fail-closed): 모든 가용 프로바이더가 위험 구간(${firstDanger.eval.maxUsedPct}%) 이상입니다.`,
        };
      }
      if (reservePolicy === 'confirm') {
        return {
          ok: false,
          selected: firstDanger.candidate,
          provenance: firstDanger.provenance,
          requiresConfirmation: true,
          confirmationReason: `대체할 건강한 프로바이더가 없으며 ${firstDanger.candidate.adapterId} (${firstDanger.candidate.quotaScope}) 한도가 ${firstDanger.eval.maxUsedPct}%입니다. 계속 진행할까요?`,
          attempted,
          skippedReasons,
        };
      }
      // `auto` with no healthy/warning fallback: allow danger (still < 99% depleted) as last resort
      return {
        ok: true,
        selected: firstDanger.candidate,
        provenance: firstDanger.provenance,
        attempted,
        skippedReasons,
      };
    }

    return {
      ok: false,
      attempted,
      skippedReasons,
      error: '실행 가능한 어댑터 후보를 찾지 못했습니다 (설치·모델·쿨다운·쿼타 조건 미충족).',
    };
  }

  private resolveDirectPin(ctx: {
    req: RouteResolutionRequest;
    config: Readonly<OrchestratorPluginConfig>;
    adapterMap: Map<string, RouterAdapterAvailability>;
    quotaSnapshots: ReadonlyMap<string, AccountQuotaSnapshot>;
    reservePolicy: UsageReservePolicy;
    nowMs: number;
  }): RouteResolutionDecision {
    const { req, config, adapterMap, quotaSnapshots, reservePolicy, nowMs } = ctx;
    const adapterId = req.targetAdapter ?? req.callerAdapterId;
    if (!adapterId) {
      return {
        ok: false,
        attempted: [],
        skippedReasons: [],
        error: 'pinDirect(__direct__) 요청에는 targetAdapter가 필요합니다.',
      };
    }

    const desiredModel = req.targetModel?.trim() || 'default';
    const initialLabel = candidateLabel(adapterId, desiredModel);
    const adapter = adapterMap.get(adapterId);

    if (!adapter || !adapter.installed) {
      return {
        ok: false,
        attempted: [initialLabel],
        skippedReasons: [{ candidate: initialLabel, reason: 'adapter_not_installed' }],
        error: `__direct__ 대상 어댑터(${adapterId})가 설치되어 있지 않습니다.`,
      };
    }

    const servedModel = resolveServedModel(adapter, adapterId, desiredModel, Boolean(req.targetModel));
    if (servedModel === null) {
      return {
        ok: false,
        attempted: [initialLabel],
        skippedReasons: [{ candidate: initialLabel, reason: 'model_not_served' }],
        error: `__direct__ 대상 어댑터(${adapterId})는 모델 '${desiredModel}'을(를) 서빙할 수 없습니다.`,
      };
    }

    const candidate = makeCandidate(adapterId, servedModel, req.targetEffort);
    const label = candidateLabel(candidate.adapterId, candidate.model);

    const activeCooldown = this.cooldowns.getActiveCooldown(
      candidate.adapterId,
      candidate.quotaScope
    );
    if (activeCooldown) {
      return {
        ok: false,
        attempted: [label],
        skippedReasons: [
          {
            candidate: label,
            reason: `cooldown_active (${activeCooldown.errorClass}: ${activeCooldown.reason})`,
          },
        ],
        error: `__direct__ 대상(${label})이 쿨다운 중입니다 (${activeCooldown.reason}). 자동 폴백이 비활성화되어 있습니다.`,
      };
    }

    const qEval = evaluateQuotaScope({
      adapterId: candidate.adapterId,
      quotaScope: candidate.quotaScope,
      snapshot: quotaSnapshots.get(candidate.adapterId),
      warningThresholdPct: config.warningThresholdPct,
      dangerThresholdPct: config.dangerThresholdPct,
      nowMs,
    });

    if (qEval.state === 'depleted') {
      return {
        ok: false,
        attempted: [label],
        skippedReasons: [{ candidate: label, reason: `quota_depleted (${qEval.maxUsedPct ?? 100}%)` }],
        error: `__direct__ 대상(${label})의 쿼타가 고갈(${qEval.maxUsedPct ?? 100}%)되었습니다. 자동 폴백이 비활성화되어 있습니다.`,
      };
    }

    if (qEval.state === 'danger') {
      if (reservePolicy === 'fail-closed') {
        return {
          ok: false,
          attempted: [label],
          skippedReasons: [{ candidate: label, reason: `quota_danger (${qEval.maxUsedPct}%)` }],
          error: `__direct__ 대상(${label})의 쿼타가 위험 구간(${qEval.maxUsedPct}%)이며 fail-closed 정책으로 차단되었습니다.`,
        };
      }
      if (reservePolicy === 'confirm') {
        return {
          ok: false,
          selected: candidate,
          provenance: 'direct_pin',
          requiresConfirmation: true,
          confirmationReason: `__direct__ 대상(${label})의 쿼타가 위험 구간(${qEval.maxUsedPct}%)입니다. 폴백 없이 계속 진행할까요?`,
          attempted: [label],
          skippedReasons: [{ candidate: label, reason: `quota_danger (${qEval.maxUsedPct}%)` }],
        };
      }
    }

    return {
      ok: true,
      selected: candidate,
      provenance: 'direct_pin',
      attempted: [label],
      skippedReasons: [],
    };
  }

  private buildCandidateRungs(
    req: RouteResolutionRequest,
    config: Readonly<OrchestratorPluginConfig>,
    snapshots: Readonly<Record<OrchestratorRole, RoleRoutingSnapshot>>,
    adapters: readonly RouterAdapterAvailability[],
    quotaSnapshots: ReadonlyMap<string, AccountQuotaSnapshot>,
    reservePolicy: UsageReservePolicy,
    nowMs: number
  ): CandidateRung[] {
    const role: OrchestratorRole = req.role ?? 'general';
    const snapshot = snapshots[role];
    const baseRoleRungs: RouteCandidate[] = [snapshot.primary, ...snapshot.fallbacks];

    // Special handling for `general` role with `callerAdapterId`
    let roleOrderedRungs = baseRoleRungs;
    if (role === 'general' && req.callerAdapterId) {
      const callerEntry = baseRoleRungs.find((c) => c.adapterId === req.callerAdapterId);
      const others = baseRoleRungs.filter((c) => c.adapterId !== req.callerAdapterId);
      const promoted =
        callerEntry ??
        makeCandidate(req.callerAdapterId, 'default');
      roleOrderedRungs = [promoted, ...others];
    }

    const rungs: CandidateRung[] = [];
    const seen = new Set<string>();
    const pushUnique = (rung: CandidateRung) => {
      const key = `${rung.adapterId}::${rung.model}`;
      if (seen.has(key)) return;
      seen.add(key);
      rungs.push(rung);
    };

    // Stage 2a: Explicit targetAdapter (with optional targetModel)
    if (req.targetAdapter) {
      const roleModelForTarget =
        roleOrderedRungs.find((c) => c.adapterId === req.targetAdapter)?.model ?? 'default';
      pushUnique({
        adapterId: req.targetAdapter,
        model: req.targetModel?.trim() || roleModelForTarget,
        effort: req.targetEffort,
        baseProvenance: 'explicit_target',
        strictModel: Boolean(req.targetModel?.trim()),
      });

      // Fallback chain uses each fallback adapter's own native model (never leaks targetModel cross-provider)
      for (const fallback of roleOrderedRungs) {
        if (fallback.adapterId === req.targetAdapter) continue;
        pushUnique({
          adapterId: fallback.adapterId,
          model: fallback.model,
          effort: req.targetEffort,
          baseProvenance: 'system_default',
          strictModel: false,
        });
      }
      return rungs;
    }

    // Stage 2b: Explicit targetModel without targetAdapter
    if (req.targetModel?.trim()) {
      const desired = req.targetModel.trim();
      const adapterMap = new Map(adapters.map((a) => [a.adapterId, a]));

      // Try adapters in role order that can serve the requested model
      for (const rc of roleOrderedRungs) {
        const adapter = adapterMap.get(rc.adapterId);
        if (resolveServedModel(adapter, rc.adapterId, desired, true) !== null) {
          pushUnique({
            adapterId: rc.adapterId,
            model: desired,
            effort: req.targetEffort,
            baseProvenance: 'explicit_target',
            strictModel: true,
          });
        }
      }

      // Also keep roleOrderedRungs as native-model fallbacks if explicit targetModel candidates are unavailable/in cooldown
      for (const rc of roleOrderedRungs) {
        pushUnique({
          adapterId: rc.adapterId,
          model: rc.model,
          effort: req.targetEffort,
          baseProvenance: 'system_default',
          strictModel: false,
        });
      }
      return rungs;
    }

    // Stage 2c: Keep the configured workflow order ahead of automatic quota optimization.
    const chain = resolveWorkflowHubRoleChain(config, role, req.agentId);
    if (chain.length) {
      [...chain, ...roleOrderedRungs].forEach(({ adapterId, model }, index) => {
        pushUnique({
          adapterId,
          model,
          effort: req.targetEffort,
          baseProvenance: index === 0 ? 'user_role_override' : 'system_default',
          strictModel: false,
        });
      });
      return rungs;
    }

    // Stage 3 & 4: User role override vs dynamic quota cost-efficiency vs role primary
    const defaultPrimaryAdapter = ROLE_PRESETS[role][0]!.adapterId;
    const configuredPrimary = getConfiguredRolePrimaryAdapter(config, role);
    const isUserOverride = Boolean(
      configuredPrimary && configuredPrimary !== defaultPrimaryAdapter
    );
    let primaryProvenance: RouteProvenance = !req.role
      ? 'system_default'
      : isUserOverride
        ? 'user_role_override'
        : 'role_primary';

    // Proactive 3-provider quota cost-efficiency ordering (`quota_optimized`):
    // - Only applies when user kept default role adapter & auto recipe preset & `quotaAutoOptimize` is on.
    // - Only promotes ahead of the static primary when `reservePolicy === 'auto'` AND the static primary
    //   is still healthy/unknown (preserving `confirm`/`fail-closed` and `quota_fallback`/`cooldown_fallback`
    //   semantics whenever the static primary is in warning/danger/depleted/cooldown).
    if (
      !isUserOverride &&
      (config.recipePreset ?? 'auto') === 'auto' &&
      config.quotaAutoOptimize !== false &&
      (config.orchestrationMode ?? 'efficiency') !== 'solo' &&
      !(role === 'general' && req.callerAdapterId)
    ) {
      const installedAdapters = adapters.filter((a) => a.installed).map((a) => a.adapterId);
      const plan = computeQuotaOptimalPlan({
        mode: config.orchestrationMode ?? 'efficiency',
        recipePreset: 'auto',
        quotaAutoOptimize: true,
        installedAdapters,
        quotaSnapshots,
        isInCooldown: (adapterId, scope) => this.cooldowns.isInCooldown(adapterId, scope),
        warningThresholdPct: config.warningThresholdPct,
        dangerThresholdPct: config.dangerThresholdPct,
        nowMs,
      });

      const desiredAdapterOrder: readonly AgentAdapterId[] | null = (() => {
        if (req.preferredAdapter) {
          return [
            req.preferredAdapter,
            ...roleOrderedRungs
              .map((c) => c.adapterId)
              .filter((id) => id !== req.preferredAdapter),
          ];
        }
        if (role === 'coder' && plan.dynamicApplied) {
          return plan.coderOrder;
        }
        if (role === 'reviewer' && plan.dynamicApplied) {
          return plan.reviewerOrder;
        }
        if (role === 'planner' || role === 'researcher') {
          const agyInfo = plan.providers.find((p) => p.adapterId === 'agent-agy');
          const bestPeer = plan.providers
            .filter(
              (p) =>
                p.adapterId !== 'agent-agy' &&
                p.installed &&
                !p.inCooldown &&
                p.state === 'healthy' &&
                (p.abundanceScore ?? 0) >= 72
            )
            .sort((a, b) => (b.abundanceScore ?? 0) - (a.abundanceScore ?? 0))[0];
          if (
            agyInfo &&
            agyInfo.abundanceScore != null &&
            agyInfo.abundanceScore < 48 &&
            bestPeer
          ) {
            return [
              bestPeer.adapterId,
              ...roleOrderedRungs
                .map((c) => c.adapterId)
                .filter((id) => id !== bestPeer.adapterId),
            ];
          }
        }
        return null;
      })();

      if (desiredAdapterOrder && desiredAdapterOrder.length > 0) {
        const staticPrimary = roleOrderedRungs[0];
        const staticPrimaryHealthy = (() => {
          if (!staticPrimary) return false;
          if (this.cooldowns.isInCooldown(staticPrimary.adapterId, staticPrimary.quotaScope)) {
            return false;
          }
          const stEval = evaluateQuotaScope({
            adapterId: staticPrimary.adapterId,
            quotaScope: staticPrimary.quotaScope,
            snapshot: quotaSnapshots.get(staticPrimary.adapterId),
            warningThresholdPct: config.warningThresholdPct,
            dangerThresholdPct: config.dangerThresholdPct,
            nowMs,
          });
          return stEval.state === 'healthy' || stEval.state === 'unknown';
        })();

        const byAdapter = new Map(roleOrderedRungs.map((rc) => [rc.adapterId, rc]));
        const reordered: RouteCandidate[] = [];
        for (const id of desiredAdapterOrder) {
          const hit = byAdapter.get(id);
          if (hit) reordered.push(hit);
        }
        for (const rc of roleOrderedRungs) {
          if (!reordered.some((x) => x.adapterId === rc.adapterId)) {
            reordered.push(rc);
          }
        }

        if (
          reservePolicy === 'auto' &&
          staticPrimaryHealthy &&
          reordered[0] &&
          staticPrimary &&
          reordered[0].adapterId !== staticPrimary.adapterId
        ) {
          roleOrderedRungs = reordered;
          primaryProvenance = 'quota_optimized';
        } else if (!staticPrimaryHealthy && staticPrimary) {
          // Keep strained static primary at index 0 so warning/danger/cooldown provenance & confirm/fail-closed stay intact,
          // while ordering healthy fallbacks by abundance!
          roleOrderedRungs = [
            staticPrimary,
            ...reordered.filter((rc) => rc.adapterId !== staticPrimary.adapterId),
          ];
        }
      }
    }

    roleOrderedRungs.forEach((rc, idx) => {
      pushUnique({
        adapterId: rc.adapterId,
        model: rc.model,
        effort: req.targetEffort,
        baseProvenance: idx === 0 ? primaryProvenance : 'system_default',
        strictModel: false,
      });
    });

    // Append any additional installed custom adapters not in the built-in 3 presets
    for (const adapter of adapters) {
      if (!rungs.some((r) => r.adapterId === adapter.adapterId)) {
        pushUnique({
          adapterId: adapter.adapterId,
          model: 'default',
          effort: req.targetEffort,
          baseProvenance: 'system_default',
          strictModel: false,
        });
      }
    }

    return rungs;
  }

  private deriveProvenance(
    index: number,
    baseProvenance: RouteProvenance,
    primarySkipReason: 'cooldown' | 'quota' | 'unavailable' | null
  ): RouteProvenance {
    if (index === 0) return baseProvenance;
    if (primarySkipReason === 'cooldown') return 'cooldown_fallback';
    if (primarySkipReason === 'quota') return 'quota_fallback';
    return baseProvenance === 'explicit_target' ? 'explicit_target' : 'system_default';
  }
}
