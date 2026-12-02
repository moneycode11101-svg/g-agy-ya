export interface AdminPolicySnapshot {
  readonly sourcePath: string | null;
  readonly marketplaceDisabled: boolean;
  readonly marketplaceDisabledReason: string | null;
  readonly alwaysAllowDisabled: boolean;
  readonly blockedAlwaysAllowRules: readonly string[];
  readonly loadedAtMs: number;
}

export const DEFAULT_ADMIN_POLICY: AdminPolicySnapshot = {
  sourcePath: null,
  marketplaceDisabled: false,
  marketplaceDisabledReason: null,
  alwaysAllowDisabled: false,
  blockedAlwaysAllowRules: [],
  loadedAtMs: 0,
};

function normalizeRulePattern(raw: string): string {
  return raw.trim().toLowerCase();
}

function wildcardMatches(pattern: string, target: string): boolean {
  if (!pattern) return false;
  if (pattern === '*' || pattern === 'all') return true;
  if (!pattern.includes('*')) {
    return target === pattern || target.includes(pattern);
  }
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  try {
    return new RegExp(`^${escaped}$`, 'i').test(target);
  } catch {
    return target.includes(pattern.replace(/\*/g, ''));
  }
}

/**
 * Checks whether an `Always allow` rule is blocked by organization administrator policy
 * for the given tool name and/or argument summary.
 */
export function isAlwaysAllowBlockedByPolicy(
  policy: AdminPolicySnapshot | null | undefined,
  toolName?: string,
  argsSummary?: string
): boolean {
  if (!policy) return false;
  if (policy.alwaysAllowDisabled) return true;
  if (!policy.blockedAlwaysAllowRules || policy.blockedAlwaysAllowRules.length === 0) {
    return false;
  }
  const toolLower = (toolName || '').trim().toLowerCase();
  const summaryLower = (argsSummary || '').trim().toLowerCase();
  const combined = summaryLower ? `${toolLower} ${summaryLower}`.trim() : toolLower;

  for (const rawPattern of policy.blockedAlwaysAllowRules) {
    const pattern = normalizeRulePattern(rawPattern);
    if (!pattern) continue;
    if (pattern === '*' || pattern === 'all') return true;
    if (toolLower && wildcardMatches(pattern, toolLower)) return true;
    if (summaryLower && wildcardMatches(pattern, summaryLower)) return true;
    if (combined && wildcardMatches(pattern, combined)) return true;
  }
  return false;
}
