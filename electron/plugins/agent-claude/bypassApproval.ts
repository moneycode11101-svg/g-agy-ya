import {
  isAlwaysAllowBlockedByPolicy,
  type AdminPolicySnapshot,
} from '../../../src/shared/adminPolicy';

/**
 * Pure TypeScript safety helpers for `agent-claude`:
 * 1. `bypassApprovesAsk`: Ported from paseo `providers/claude/bypass-approval.ts`.
 *    In `bypassPermissions` (`turbo`) mode, Claude Code still forwards `canUseTool` asks when
 *    a user/org configured `permissions.ask` rule, `PreToolUse` hook, or interactive question
 *    fires. Only Claude's own internal checks are auto-approved; user rules stay Fail-Closed.
 * 2. `isPoisonedPreviousMessageIdError`: Ported from paperclip RED-978 guard.
 *    Detects corrupted `diagnostics.previous_message_id` session state so the adapter can
 *    drop the poisoned session and let the next turn recover cleanly on a fresh session ID.
 */

export interface ClaudeCanUseToolOptions {
  signal?: AbortSignal;
  toolUseID?: string;
  title?: string;
  description?: string;
  decisionReason?: string;
  decisionReasonType?: unknown;
  decisionReasonCode?: unknown;
  requiresUserInteraction?: unknown;
  suggestions?: Array<Record<string, unknown>>;
  matchedAskRule?: unknown;
  suppressAlwaysAllowRule?: boolean;
  [key: string]: unknown;
}

// In bypassPermissions, approve only Claude's own internal checks.
// `subcommandResults` is intentionally omitted because compound/piped commands can wrap a
// user's matched `permissions.ask` rule. `sandboxOverride` is omitted because Claude forwards
// it in bypass mode only when a user read-block or hook raised it.
const CLAUDE_OWN_CHECK_TYPES: ReadonlySet<string> = new Set([
  'safetyCheck',
  'workingDir',
  'mode',
  'classifier',
  'asyncAgent',
]);

// User or organization settings reported under Claude's own decisionReasonType values:
// `permissions.blockReadsOutsideWorkingDirectories` and an organization's ask ceiling.
const CONFIGURED_ASK_CODES: ReadonlySet<string> = new Set([
  'outside_reads_blocked',
  'org_ask_ceiling',
]);

const QUESTION_TOOLS: ReadonlySet<string> = new Set(['AskUserQuestion', 'ExitPlanMode']);

const POISONED_PREVIOUS_MESSAGE_ID_RE = /diagnostics\.previous_message_id.*starts with `msg_`/i;

/**
 * Returns `true` only when `bypassPermissions` mode may auto-approve a `canUseTool` ask
 * without overriding a user/org `permissions.ask` rule or an interactive prompt.
 * Fail-closed: missing or unknown `decisionReasonType` returns `false`.
 */
export function bypassApprovesAsk(
  toolName: string,
  opts: ClaudeCanUseToolOptions,
  adminPolicy?: AdminPolicySnapshot | null,
  argsSummary?: string
): boolean {
  if (!opts || QUESTION_TOOLS.has(toolName) || Boolean(opts.matchedAskRule)) {
    return false;
  }
  if (opts.requiresUserInteraction === true || opts.suppressAlwaysAllowRule === true) {
    return false;
  }
  if (adminPolicy && isAlwaysAllowBlockedByPolicy(adminPolicy, toolName, argsSummary)) {
    return false;
  }
  const reasonCode = opts.decisionReasonCode;
  if (typeof reasonCode === 'string' && CONFIGURED_ASK_CODES.has(reasonCode)) {
    return false;
  }
  const reasonType = opts.decisionReasonType;
  return typeof reasonType === 'string' && CLAUDE_OWN_CHECK_TYPES.has(reasonType);
}

/**
 * Detects Anthropic/Claude RED-978 poisoned session errors where a transcript carries an
 * invalid `diagnostics.previous_message_id` that does not start with `msg_`.
 */
export function isPoisonedPreviousMessageIdError(texts: readonly string[]): boolean {
  if (!Array.isArray(texts)) return false;
  return texts.some((t) => typeof t === 'string' && POISONED_PREVIOUS_MESSAGE_ID_RE.test(t));
}
