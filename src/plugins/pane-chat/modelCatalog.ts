import {
  isReadonlyOrchestratorModel,
  READONLY_ORCHESTRATOR_FAMILY_ID,
  READONLY_ORCHESTRATOR_MODEL_PREFIX,
  READONLY_ORCHESTRATOR_MODELS,
} from '../agent-agy/readonlyOrchestrator';
import type { AgentModelOption } from '../../shared/agentProtocol';

export interface ModelVariant {
  readonly key: string;
  readonly value: string;
  readonly effort?: string;
  readonly rawLabel: string;
  readonly tierKey: string;
  readonly tierLabel: string;
}

export interface ModelFamilyGroup {
  readonly id: string;
  readonly name: string;
  readonly resolvedModel?: string;
  readonly description?: string;
  readonly isDefault?: boolean;
  readonly isLegacy?: boolean;
  readonly requiresUpgrade?: boolean;
  readonly requiredPlan?: string;
  readonly variants: ModelVariant[];
  readonly defaultVariantValue: string;
  readonly defaultVariantEffort?: string;
  readonly badge?: { readonly label: string; readonly tone: 'new' | 'warn' | 'muted' };
  readonly isEffortSubmenu?: boolean;
}

export interface PlanUpgradeInfo {
  readonly planLabel: string | null;
  readonly hasUpgrade: boolean;
  readonly upgradeLabel: string;
  readonly upgradeUrl: string | null;
}

export const LOW_QUOTA_REMAINING_PCT = 20;

/**
 * Returns true when a quota bucket has 20% or less remaining (v2.37.0 View Usage highlight rule).
 */
export function isLowRemainingQuota(
  remainingFraction: number | null | undefined,
  thresholdPct = LOW_QUOTA_REMAINING_PCT
): boolean {
  if (remainingFraction == null || !Number.isFinite(remainingFraction)) return false;
  const remainingPct = Math.min(100, Math.max(0, Math.round(remainingFraction * 100)));
  return remainingPct <= thresholdPct;
}

/**
 * Resolves current plan display label and whether an upgrade prompt/button should appear.
 * Strictly returns `hasUpgrade: false` on top-tier / enterprise / unknown plans.
 */
export function resolvePlanUpgradeInfo(
  adapterId: string,
  rawPlanTier?: string | null
): PlanUpgradeInfo {
  const cleaned = (rawPlanTier || '').trim();
  if (!cleaned) {
    return { planLabel: null, hasUpgrade: false, upgradeLabel: '업그레이드', upgradeUrl: null };
  }
  const lower = cleaned.toLowerCase();

  // Top-tier or organization-managed plans never show an upgrade CTA
  if (
    /\b(ultra|max|enterprise|business|team|edu|workspace|org)\b/.test(lower)
  ) {
    return { planLabel: cleaned, hasUpgrade: false, upgradeLabel: '업그레이드', upgradeUrl: null };
  }

  const upgradeUrlByAdapter =
    adapterId === 'agent-claude'
      ? 'https://claude.ai/upgrade'
      : adapterId === 'agent-codex'
        ? 'https://chatgpt.com/#pricing'
        : 'https://antigravity.google/pricing';

  if (/\b(free|starter|basic|trial|hobby|individual)\b/.test(lower)) {
    return {
      planLabel: cleaned,
      hasUpgrade: true,
      upgradeLabel: '업그레이드',
      upgradeUrl: upgradeUrlByAdapter,
    };
  }

  if (/\b(pro|plus)\b/.test(lower)) {
    // OpenAI ChatGPT Pro is already top consumer tier for Codex
    if (adapterId === 'agent-codex' && /\bpro\b/.test(lower)) {
      return { planLabel: cleaned, hasUpgrade: false, upgradeLabel: '업그레이드', upgradeUrl: null };
    }
    return {
      planLabel: cleaned,
      hasUpgrade: true,
      upgradeLabel: adapterId === 'agent-agy' ? 'Ultra로 업그레이드' : '업그레이드',
      upgradeUrl: upgradeUrlByAdapter,
    };
  }

  return { planLabel: cleaned, hasUpgrade: false, upgradeLabel: '업그레이드', upgradeUrl: null };
}

export const TIER_KO: Record<string, string> = {
  low: '낮음',
  medium: '보통',
  high: '높음',
  xhigh: '매우 높음',
  max: '최대',
  ultra: '울트라',
  persistent: '퍼시스턴트',
  neon: 'Neon',
  carbon: 'Carbon',
  argon: 'Argon',
};

const TIER_ORDER: Record<string, number> = {
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 4,
  max: 5,
  ultra: 6,
  persistent: 7,
  neon: 1,
  carbon: 2,
  argon: 3,
};

const AGY_FAMILY_ORDER: Record<string, number> = {
  'gemini-4-neon': 10,
  [READONLY_ORCHESTRATOR_FAMILY_ID]: 15,
  'gemini-4-carbon': 20,
  'gemini-4-argon': 30,
  'gemini-4-hydrogen': 40,
  orchestrator: 50,
  'gemini-3.8-flash': 60,
  'claude-opus-5-5': 70,
  'claude-sonnet-5-5': 80,
  'gpt-oss-120b': 90,
};

const AGY_FAMILY_BADGES: Record<string, { label: string; tone: 'new' | 'warn' | 'muted' }> = {
  'gemini-4-neon': { label: '최신', tone: 'new' },
  'gemini-4-carbon': { label: '최신', tone: 'new' },
  'gemini-4-argon': { label: '곧 지원 중단', tone: 'warn' },
  'gemini-4-hydrogen': { label: '최신', tone: 'new' },
  orchestrator: { label: '최신', tone: 'new' },
  'gemini-3.8-flash': { label: '곧 지원 중단', tone: 'warn' },
  'claude-opus-5-5': { label: '최신', tone: 'new' },
  'claude-sonnet-5-5': { label: '최신', tone: 'new' },
};

const AGY_LEGACY_FAMILY_IDS = new Set(['gemini-4-argon', 'gemini-3.8-flash', 'gpt-oss-120b']);
const CLAUDE_LATEST_ALIASES = new Set(['fable', 'opus', 'sonnet', 'haiku']);

function parseCodexGptVersion(id: string): { major: number; minor: number; score: number; line: string } | null {
  const m = id.trim().match(/^gpt-(\d+)(?:\.(\d+))?(?:-(.+))?$/i);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = m[2] ? Number(m[2]) : 0;
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return null;
  return {
    major,
    minor,
    score: major * 100 + minor,
    line: (m[3] || 'base').toLowerCase(),
  };
}

function applyLatestLegacyClassification(
  groups: ModelFamilyGroup[],
  isAgyCatalog: boolean
): ModelFamilyGroup[] {
  if (groups.length === 0) return groups;

  const isClaudeCatalog =
    !isAgyCatalog &&
    groups.some((g) => CLAUDE_LATEST_ALIASES.has(g.id.toLowerCase()) || /^claude-/i.test(g.id));
  const isCodexCatalog =
    !isAgyCatalog &&
    !isClaudeCatalog &&
    groups.some((g) => /^gpt-/i.test(g.id) || /^o\d+-/i.test(g.id) || /codex/i.test(g.id));

  let classified: ModelFamilyGroup[] = groups;

  if (isAgyCatalog) {
    classified = groups.map((g) => {
      if (g.isLegacy !== undefined) return g;
      const legacy = g.badge?.tone === 'warn' || AGY_LEGACY_FAMILY_IDS.has(g.id);
      return { ...g, isLegacy: legacy };
    });
  } else if (isClaudeCatalog) {
    const hasExplicitLatest = groups.some(
      (g) => CLAUDE_LATEST_ALIASES.has(g.id.toLowerCase()) || g.badge?.label === '최신'
    );
    if (hasExplicitLatest) {
      classified = groups.map((g) => {
        if (g.isLegacy !== undefined) return g;
        const isLatest =
          CLAUDE_LATEST_ALIASES.has(g.id.toLowerCase()) || g.badge?.label === '최신';
        return { ...g, isLegacy: !isLatest };
      });
    }
  } else if (isCodexCatalog) {
    let maxMajor = 0;
    let maxScore = 0;
    const maxScoreByLine = new Map<string, number>();

    for (const g of groups) {
      const parsed = parseCodexGptVersion(g.id);
      if (!parsed) continue;
      if (parsed.major > maxMajor) maxMajor = parsed.major;
      if (parsed.score > maxScore) maxScore = parsed.score;
      const prev = maxScoreByLine.get(parsed.line) ?? -1;
      if (parsed.score > prev) maxScoreByLine.set(parsed.line, parsed.score);
    }

    classified = groups.map((g) => {
      let legacy = g.isLegacy;
      if (legacy === undefined) {
        if (g.isDefault) {
          legacy = false;
        } else {
          const parsed = parseCodexGptVersion(g.id);
          if (parsed && maxScore > 0) {
            const isTopOfLine = parsed.score === maxScoreByLine.get(parsed.line);
            const isCurrentGen = parsed.major === maxMajor && maxScore - parsed.score <= 1;
            legacy = !(isTopOfLine && isCurrentGen);
          } else {
            legacy = maxScore > 0;
          }
        }
      }
      const badge = !legacy && !g.badge ? { label: '최신', tone: 'new' as const } : g.badge;
      return { ...g, isLegacy: legacy, badge };
    });
  }

  // Safety guard: never leave the primary "최신 모델" view empty
  if (classified.every((g) => g.isLegacy)) {
    return classified.map((g) => ({ ...g, isLegacy: false }));
  }
  return classified;
}

function parseModelOption(opt: AgentModelOption): {
  familyId: string;
  familyName: string;
  tierKey: string;
  tierLabel: string;
} {
  const val = opt.value;
  const lbl = opt.label;

  if (isReadonlyOrchestratorModel(val)) {
    const tierKey = val.slice(READONLY_ORCHESTRATOR_MODEL_PREFIX.length);
    return {
      familyId: READONLY_ORCHESTRATOR_FAMILY_ID,
      familyName: '오케스트레이터 네온 (읽기전용)',
      tierKey,
      tierLabel: TIER_KO[tierKey],
    };
  }

  // Orchestrator group
  if (val.startsWith('gemini-pro-orchestrator') || /^orchestrator\b/i.test(lbl)) {
    const m = lbl.match(/\(([^)]+)\)/);
    const key = (m?.[1] || (val.endsWith('-neon') ? 'Neon' : val.endsWith('-argon') ? 'Argon' : 'Carbon')).toLowerCase();
    return {
      familyId: 'orchestrator',
      familyName: '오케스트레이터',
      tierKey: key,
      tierLabel: TIER_KO[key] || m?.[1] || 'Carbon',
    };
  }

  // Single fixed-tier model like GPT-OSS 120B (Medium)
  if (val.startsWith('gpt-oss')) {
    return {
      familyId: 'gpt-oss-120b',
      familyName: lbl,
      tierKey: 'medium',
      tierLabel: '',
    };
  }

  // Standard "Family Name (Tier)" pattern from `agy models`
  const paren = lbl.match(/^(.+?)\s*\((Low|Medium|High|XHigh|Max)\)$/i);
  if (paren) {
    const famName = paren[1].trim();
    const tierKey = paren[2].toLowerCase();
    const famId = val.replace(/-(low|medium|high|xhigh|max)$/i, '');
    return {
      familyId: famId,
      familyName: famName,
      tierKey,
      tierLabel: TIER_KO[tierKey] || paren[2],
    };
  }

  // Fallback for embedded-tier model ids
  const suffix = val.match(/^(.+)-(low|medium|high|xhigh|max)$/i);
  if (suffix) {
    const tierKey = suffix[2].toLowerCase();
    return {
      familyId: suffix[1],
      familyName: lbl,
      tierKey,
      tierLabel: TIER_KO[tierKey] || suffix[2],
    };
  }

  return {
    familyId: val,
    familyName: lbl,
    tierKey: '',
    tierLabel: '',
  };
}

/**
 * Groups flat `agy models` entries into families AND builds effort submenus for
 * Claude / Codex models that expose `supportedEfforts`, while preserving each
 * provider's official curated ordering (without virtual `'default'` rows).
 */
export function groupModelsIntoFamilies(models: readonly AgentModelOption[]): ModelFamilyGroup[] {
  const concreteModels = models.filter((m) => m && m.value && m.value !== 'default');
  const isAgyCatalog = concreteModels.some(
    (m) => m.value.startsWith('gemini-') || m.value.startsWith('gpt-oss')
  );

  const byFamily = new Map<
    string,
    {
      name: string;
      resolvedModel?: string;
      description?: string;
      isDefault?: boolean;
      isLegacy?: boolean;
      requiresUpgrade?: boolean;
      requiredPlan?: string;
      defaultEffort?: string;
      badge?: { readonly label: string; readonly tone: 'new' | 'warn' | 'muted' };
      variants: ModelVariant[];
      isEffortSubmenu: boolean;
      firstSeenIndex: number;
    }
  >();

  concreteModels.forEach((opt, idx) => {
    if (!opt.value) return;

    // Models with separate `supportedEfforts` (Claude Code / Codex)
    if (Array.isArray(opt.supportedEfforts) && opt.supportedEfforts.length > 0) {
      const seenEfforts = new Set<string>();
      const effortItems: ModelVariant[] = [];
      for (const rawEff of opt.supportedEfforts) {
        const eff = String(rawEff || '').trim().toLowerCase();
        if (!eff || eff === 'default' || seenEfforts.has(eff)) continue;
        seenEfforts.add(eff);
        effortItems.push({
          key: `${opt.value}::${eff}`,
          value: opt.value,
          effort: eff,
          rawLabel: `${opt.label} (${TIER_KO[eff] || eff})`,
          tierKey: eff,
          tierLabel: TIER_KO[eff] || eff,
        });
      }

      if (effortItems.length > 0) {
        byFamily.set(opt.value, {
          name: opt.label,
          resolvedModel: opt.resolvedModel,
          description: opt.description,
          isDefault: opt.isDefault,
          isLegacy: opt.isLegacy,
          requiresUpgrade: opt.requiresUpgrade,
          requiredPlan: opt.requiredPlan,
          defaultEffort: opt.defaultEffort?.trim().toLowerCase() || undefined,
          badge: opt.badge,
          variants: effortItems,
          isEffortSubmenu: true,
          firstSeenIndex: idx,
        });
        return;
      }
    }

    const p = parseModelOption(opt);
    let bucket = byFamily.get(p.familyId);
    if (!bucket) {
      bucket = {
        name: p.familyName,
        resolvedModel: opt.resolvedModel,
        description: opt.description,
        isDefault: opt.isDefault,
        isLegacy: opt.isLegacy,
        requiresUpgrade: opt.requiresUpgrade,
        requiredPlan: opt.requiredPlan,
        badge: opt.badge ?? (isAgyCatalog ? AGY_FAMILY_BADGES[p.familyId] : undefined),
        variants: [],
        isEffortSubmenu: false,
        firstSeenIndex: idx,
      };
      byFamily.set(p.familyId, bucket);
    } else {
      if (opt.isDefault) bucket.isDefault = true;
      if (opt.isLegacy === false) bucket.isLegacy = false;
      if (opt.requiresUpgrade === false) bucket.requiresUpgrade = false;
      else if (opt.requiresUpgrade === true && bucket.requiresUpgrade !== false) {
        bucket.requiresUpgrade = true;
        bucket.requiredPlan = opt.requiredPlan || bucket.requiredPlan;
      }
    }
    if (!bucket.variants.some((v) => v.value === opt.value)) {
      bucket.variants.push({
        key: opt.value,
        value: opt.value,
        rawLabel: opt.label,
        tierKey: p.tierKey,
        tierLabel: p.tierLabel,
      });
    }
  });

  const groups: Array<{ group: ModelFamilyGroup; firstSeenIndex: number }> = [];
  for (const [id, bucket] of byFamily.entries()) {
    const sorted = [...bucket.variants].sort(
      (a, b) => (TIER_ORDER[a.tierKey] ?? 99) - (TIER_ORDER[b.tierKey] ?? 99)
    );

    let defaultVariantValue = sorted[0]?.value || id;
    let defaultVariantEffort: string | undefined;

    if (bucket.isEffortSubmenu) {
      const preferredEffort =
        (bucket.defaultEffort && sorted.find((v) => v.effort === bucket.defaultEffort)) ||
        sorted.find((v) => v.tierKey === 'high') ||
        sorted.find((v) => v.tierKey === 'medium') ||
        sorted.find((v) => v.tierKey === 'xhigh') ||
        sorted[0];
      defaultVariantValue = id;
      defaultVariantEffort = preferredEffort?.effort || sorted[0]?.effort;
    } else {
      // Prefer xhigh/high/medium/neon as sensible click default for embedded-tier `agy` families
      const preferred =
        sorted.find((v) => v.tierKey === 'xhigh') ||
        sorted.find((v) => v.tierKey === 'high') ||
        sorted.find((v) => v.tierKey === 'medium') ||
        sorted.find((v) => v.tierKey === 'neon') ||
        sorted[0];
      defaultVariantValue = preferred?.value || sorted[0]?.value || id;
      defaultVariantEffort = preferred?.effort;
    }

    // Neon tiers use concrete model IDs, not a separate effort parameter.
    const readonlyNeon = id === READONLY_ORCHESTRATOR_FAMILY_ID;
    groups.push({
      firstSeenIndex: bucket.firstSeenIndex,
      group: {
        id,
        name: bucket.name,
        resolvedModel: readonlyNeon ? undefined : bucket.resolvedModel,
        description: readonlyNeon ? READONLY_ORCHESTRATOR_MODELS[0].description : bucket.description,
        isDefault: readonlyNeon ? false : bucket.isDefault,
        isLegacy: bucket.isLegacy,
        requiresUpgrade: bucket.requiresUpgrade,
        requiredPlan: bucket.requiredPlan,
        variants: sorted,
        defaultVariantValue,
        defaultVariantEffort,
        badge: readonlyNeon ? { label: '읽기전용 코디', tone: 'new' } : bucket.badge,
        isEffortSubmenu: readonlyNeon || bucket.isEffortSubmenu,
      },
    });
  }

  const ordered = groups
    .sort((a, b) => {
      if (isAgyCatalog) {
        const orderDiff = (AGY_FAMILY_ORDER[a.group.id] ?? 500) - (AGY_FAMILY_ORDER[b.group.id] ?? 500);
        if (orderDiff !== 0) return orderDiff;
      }
      return a.firstSeenIndex - b.firstSeenIndex;
    })
    .map((x) => x.group);

  return applyLatestLegacyClassification(ordered, isAgyCatalog);
}

/**
 * Resolves any unset or legacy `'default'` model/effort into concrete values
 * backed by the adapter's available model catalog.
 */
export function resolveConcreteModelSelection(opts: {
  models: readonly AgentModelOption[];
  currentModel?: string;
  currentEffort?: string;
  preferredModel?: string;
  preferredEffort?: string;
}): { model: string; effort: string } {
  const families = groupModelsIntoFamilies(opts.models);
  const explicitCurrent =
    opts.currentModel && opts.currentModel !== 'default' ? opts.currentModel : '';
  const explicitPreferred =
    opts.preferredModel && opts.preferredModel !== 'default' ? opts.preferredModel : '';

  if (families.length === 0) {
    return {
      model: explicitCurrent || explicitPreferred || '',
      effort:
        opts.currentEffort && opts.currentEffort !== 'default'
          ? opts.currentEffort
          : opts.preferredEffort && opts.preferredEffort !== 'default'
            ? opts.preferredEffort
            : '',
    };
  }

  const findFamily = (val: string): ModelFamilyGroup | undefined => {
    if (!val) return undefined;
    return (
      families.find((f) => f.variants.some((v) => v.value === val)) ||
      families.find((f) => f.resolvedModel === val)
    );
  };

  const matchedCurrent = findFamily(explicitCurrent);
  const matchedPreferred = matchedCurrent ? undefined : findFamily(explicitPreferred);
  const targetFamily =
    matchedCurrent ||
    matchedPreferred ||
    families.find((f) => f.isDefault) ||
    families[0];

  let resolvedModel: string;
  if (explicitCurrent) {
    if (matchedCurrent) {
      const exactVariant = matchedCurrent.variants.find((v) => v.value === explicitCurrent);
      resolvedModel = exactVariant ? exactVariant.value : matchedCurrent.defaultVariantValue;
    } else {
      resolvedModel = explicitCurrent;
    }
  } else if (matchedPreferred) {
    const exactVariant = matchedPreferred.variants.find((v) => v.value === explicitPreferred);
    resolvedModel = exactVariant ? exactVariant.value : matchedPreferred.defaultVariantValue;
  } else {
    resolvedModel = targetFamily.defaultVariantValue;
  }

  const effortFamily = matchedCurrent || (!explicitCurrent ? targetFamily : undefined);
  if (effortFamily?.defaultVariantEffort) {
    const pickValidEffort = (eff?: string): string | undefined => {
      if (!eff || eff === 'default') return undefined;
      const lower = eff.trim().toLowerCase();
      return effortFamily.variants.find((v) => v.effort === lower)?.effort;
    };
    const resolvedEffort =
      pickValidEffort(opts.currentEffort) ||
      pickValidEffort(opts.preferredEffort) ||
      effortFamily.defaultVariantEffort ||
      effortFamily.variants[0]?.effort ||
      '';
    return { model: resolvedModel, effort: resolvedEffort };
  }

  return { model: resolvedModel, effort: '' };
}

/** Formats any model value into a concise Korean label for the composer pill */
export function formatModelDisplayLabel(
  modelValue: string,
  models: readonly AgentModelOption[],
  adapterShortLabel = 'agy'
): string {
  const concreteModels = models.filter((m) => m && m.value && m.value !== 'default');
  const effectiveValue =
    !modelValue || modelValue === 'default'
      ? resolveConcreteModelSelection({ models: concreteModels }).model
      : modelValue;
  if (!effectiveValue) return adapterShortLabel;
  if (isReadonlyOrchestratorModel(effectiveValue)) {
    const tier = effectiveValue.slice(READONLY_ORCHESTRATOR_MODEL_PREFIX.length);
    const label = tier === 'xhigh' ? 'XHigh' : tier === 'high' ? 'High' : 'Medium';
    return `오케스트레이터 네온 (${label})`;
  }
  const found =
    concreteModels.find((m) => m.value === effectiveValue) ||
    concreteModels.find((m) => m.resolvedModel === effectiveValue);
  if (!found) return effectiveValue;
  const p = parseModelOption(found);
  if (!p.tierLabel || p.familyName.includes(`(${p.tierLabel})`)) return p.familyName;
  return `${p.familyName} ${p.tierLabel}`;
}

export interface SlashCommandItem {
  readonly command: string;
  readonly description: string;
  readonly category: '내장 명령' | '스킬';
}

export const BUILTIN_SLASH_COMMANDS: readonly SlashCommandItem[] = [
  { command: '/btw', description: '본 대화에 남기지 않고 별도로 짧게 질문합니다', category: '내장 명령' },
  { command: '/compact', description: '대화 컨텍스트를 압축해 토큰 사용량을 줄입니다', category: '내장 명령' },
  { command: '/plan', description: '복잡한 작업을 실행 전 단계별로 계획합니다', category: '내장 명령' },
  { command: '/goal', description: '목표가 완전히 달성될 때까지 자율 반복 실행합니다', category: '내장 명령' },
  { command: '/grill-me', description: '질문 인터뷰로 설계 결정을 꼼꼼히 맞춥니다', category: '내장 명령' },
  { command: '/teamwork', description: '자율 에이전트 팀 협업으로 큰 작업을 진행합니다', category: '내장 명령' },
  { command: '/boost', description: '깊은 추론 · 다각도 분석 · 엄격 검증 모드', category: '내장 명령' },
  { command: '/learn', description: '교정 사항이나 설정을 규칙으로 영구 저장합니다', category: '내장 명령' },
  { command: '/schedule', description: '반복 스케줄 또는 일회성 타이머를 설정합니다', category: '내장 명령' },
  { command: '/browser', description: '웹 탐색 및 브라우저 자동화를 실행합니다', category: '내장 명령' },
  { command: '/usage', description: '계정 모델 사용량 및 한도를 조회합니다', category: '내장 명령' },
  { command: '/help', description: 'agy CLI 도움말을 확인합니다', category: '내장 명령' },
  { command: '/changelog', description: '최신 업데이트 변경 내역을 봅니다', category: '내장 명령' },
];
