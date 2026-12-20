import { createHash } from 'node:crypto';
import type {
  DelegatedModeResolutionResult,
  McpCallerScope,
  McpToolGateResult,
  McpToolName,
} from '../../../src/plugins/agent-orchestrator/types';
import type { AgentAdapterId } from '../../../src/shared/agentProtocol';
import type { ChatMode } from '../../../src/shared/types';

export const CHAT_MODE_RANK: Readonly<Record<ChatMode, number>> = Object.freeze({
  strict: 0,
  plan: 1,
  'accept-edits': 2,
  auto: 3,
  turbo: 4,
});

const KNOWN_MCP_TOOLS: ReadonlySet<string> = new Set<McpToolName>([
  'load_orchestrator_tools',
  'orchestrator_capabilities',
  'delegate_task',
  'delegate_parallel',
  'wait_tasks',
  'task_status',
  'task_cancel',
  'send_message',
  'list_tasks',
  'start_session',
  'hand_off_to_session',
  'list_sessions',
  'get_session',
  'list_events',
  'search_session_transcripts',
]);

const HARD_MAX_DELEGATION_DEPTH = 4;
const HARD_MAX_PARALLEL_BATCH = 8;

function isValidChatMode(value: unknown): value is ChatMode {
  return (
    typeof value === 'string' &&
    Object.prototype.hasOwnProperty.call(CHAT_MODE_RANK, value)
  );
}

/**
 * Enforces monotonic permission ceiling for delegated tasks (`childMode <= parentMode`).
 * Ported from `t3code/apps/server/src/mcp/delegatedTaskModes.ts`.
 */
export function resolveDelegatedChatMode(
  parentMode: ChatMode,
  requestedMode?: ChatMode,
  targetAdapterId?: AgentAdapterId
): DelegatedModeResolutionResult {
  if (!isValidChatMode(parentMode)) {
    return {
      ok: false,
      code: 'mode_escalation_denied',
      message: `알 수 없는 부모 권한 모드입니다: '${String(parentMode)}'`,
    };
  }

  if (requestedMode === undefined) {
    return { ok: true, mode: parentMode };
  }

  if (!isValidChatMode(requestedMode)) {
    return {
      ok: false,
      code: 'mode_escalation_denied',
      message: `알 수 없는 자식 권한 모드입니다: '${String(requestedMode)}'`,
    };
  }

  // Pi auto requires edit/write approval; accept-edits would bypass it.
  if (targetAdapterId === 'agent-pi' && parentMode === 'auto' && requestedMode === 'accept-edits') {
    return { ok: true, mode: 'auto' };
  }

  const parentRank = CHAT_MODE_RANK[parentMode];
  const requestedRank = CHAT_MODE_RANK[requestedMode];
  if (requestedRank > parentRank) {
    return {
      ok: false,
      code: 'mode_escalation_denied',
      message: `자식 권한 모드 '${requestedMode}'는 부모 권한 모드 '${parentMode}'보다 넓을 수 없습니다.`,
    };
  }

  return { ok: true, mode: requestedMode };
}

/**
 * Computes a normalized SHA-256 hash of a delegation prompt for self-recursion detection.
 */
export function hashDelegationPrompt(prompt: string): string {
  const normalized = String(prompt ?? '')
    .trim()
    .replace(/\s+/g, ' ');
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

/**
 * Single Fail-Closed MCP tool authorization gate middleware.
 * Every MCP `tools/call` must pass through this function before dispatching to a handler.
 * Combines `cao/security/mcp_tool_gate.py` and `t3code/delegatedTaskModes.ts`.
 */
export function evaluateMcpToolGate(params: {
  scope: McpCallerScope | null | undefined;
  toolName: string;
  args: Record<string, unknown>;
  /** Self-recursion guard: true if an active delegation already exists for `(parentSessionId, promptHash)`. */
  hasActiveDuplicateDelegation?: (parentSessionId: string, promptHash: string) => boolean;
  onAuditLog?: (entry: {
    level: 'info' | 'warn';
    message: string;
    data?: Record<string, unknown>;
  }) => void;
}): McpToolGateResult {
  const { scope, toolName, hasActiveDuplicateDelegation, onAuditLog } = params;
  const args = params.args && typeof params.args === 'object' ? params.args : {};

  // 1. Fail-closed caller scope & token verification
  if (!scope || typeof scope.token !== 'string' || !scope.token.trim()) {
    onAuditLog?.({
      level: 'warn',
      message: 'MCP tool call denied: missing or empty caller token',
      data: { toolName },
    });
    return {
      allowed: false,
      code: 'unauthorized',
      reason: '인증된 호출자 스코프(Bearer 토큰)가 필요합니다.',
    };
  }

  // 2. Registered tool verification
  if (typeof toolName !== 'string' || !KNOWN_MCP_TOOLS.has(toolName)) {
    onAuditLog?.({
      level: 'warn',
      message: `MCP tool call denied: unregistered tool '${String(toolName)}'`,
      data: { tabSessionId: scope.tabSessionId, toolName },
    });
    return {
      allowed: false,
      code: 'forbidden_tool',
      reason: `등록되지 않은 MCP 도구입니다: '${String(toolName)}'`,
    };
  }

  // 3. Per-scope allowlist enforcement (with audited worker callback exemption for `send_message`)
  const allowedTools = Array.isArray(scope.allowedTools) ? scope.allowedTools : [];
  const explicitlyAllowed = allowedTools.includes('*') || allowedTools.includes(toolName);
  let exempt = false;

  if (!explicitlyAllowed) {
    if (toolName === 'send_message' && scope.parentTaskId !== null) {
      exempt = true;
      onAuditLog?.({
        level: 'info',
        message: 'MCP send_message callback exemption granted for delegated worker',
        data: {
          tabSessionId: scope.tabSessionId,
          parentTaskId: scope.parentTaskId,
          toolName,
        },
      });
    } else {
      onAuditLog?.({
        level: 'warn',
        message: `MCP tool '${toolName}' denied: not in caller allowlist`,
        data: { tabSessionId: scope.tabSessionId, toolName },
      });
      return {
        allowed: false,
        code: 'forbidden_tool',
        reason: `호출자 스코프에 '${toolName}' 도구 권한이 없습니다.`,
      };
    }
  }

  // 4. Tool-specific security invariants
  if (toolName === 'start_session' || toolName === 'hand_off_to_session') {
    if (!Number.isInteger(scope.depth) || !Number.isInteger(scope.maxDepth) ||
        scope.depth < 0 || scope.depth >= Math.min(scope.maxDepth, HARD_MAX_DELEGATION_DEPTH)) {
      return { allowed: false, code: 'max_depth_exceeded', reason: '최대 중첩 위임 깊이를 초과했습니다.' };
    }
    if (args.mode !== undefined || args.addDirs !== undefined ||
        (args.use_worktree && (scope.mode === 'strict' || scope.mode === 'plan'))) {
      return { allowed: false, code: 'forbidden_tool', reason: '세션 권한 또는 작업 범위를 확장할 수 없습니다.' };
    }
    const brief = toolName === 'start_session' ? args.prompt : args.remaining_plan;
    if (typeof brief === 'string' && hasActiveDuplicateDelegation?.(scope.tabSessionId, hashDelegationPrompt(brief))) {
      return { allowed: false, code: 'self_recursion_denied', reason: '동일한 작업이 이미 진행 중입니다.' };
    }
  }

  if (toolName === 'delegate_task') {
    const rawMaxDepth = Number.isFinite(scope.maxDepth) ? Math.trunc(scope.maxDepth) : 0;
    const effectiveMaxDepth = Math.min(HARD_MAX_DELEGATION_DEPTH, Math.max(0, rawMaxDepth));
    if (!Number.isFinite(scope.depth) || scope.depth < 0 || scope.depth >= effectiveMaxDepth) {
      onAuditLog?.({
        level: 'warn',
        message: `MCP delegate_task denied: max depth exceeded (${scope.depth}/${effectiveMaxDepth})`,
        data: {
          tabSessionId: scope.tabSessionId,
          depth: scope.depth,
          maxDepth: effectiveMaxDepth,
        },
      });
      return {
        allowed: false,
        code: 'max_depth_exceeded',
        reason: `최대 중첩 위임 깊이(${effectiveMaxDepth})를 초과했습니다 (현재 depth=${scope.depth}).`,
      };
    }

    if (typeof args.prompt !== 'string' || !args.prompt.trim()) {
      onAuditLog?.({
        level: 'warn',
        message: 'MCP delegate_task denied: missing or empty prompt argument',
        data: { tabSessionId: scope.tabSessionId },
      });
      return {
        allowed: false,
        code: 'invalid_arguments',
        reason: 'delegate_task의 prompt 인자는 비어 있지 않은 문자열이어야 합니다.',
      };
    }

    if (args.mode !== undefined) {
      const modeRes = resolveDelegatedChatMode(scope.mode, args.mode as ChatMode);
      if (!modeRes.ok) {
        onAuditLog?.({
          level: 'warn',
          message: `MCP delegate_task denied: ${modeRes.code}`,
          data: {
            tabSessionId: scope.tabSessionId,
            parentMode: scope.mode,
            requestedMode: args.mode,
          },
        });
        return {
          allowed: false,
          code: 'forbidden_tool',
          reason: `${modeRes.code}: ${modeRes.message}`,
        };
      }
    }

    const promptHash = hashDelegationPrompt(args.prompt);
    if (hasActiveDuplicateDelegation?.(scope.tabSessionId, promptHash)) {
      onAuditLog?.({
        level: 'warn',
        message: 'MCP delegate_task denied: duplicate active delegation (self-recursion)',
        data: { tabSessionId: scope.tabSessionId, promptHash },
      });
      return {
        allowed: false,
        code: 'self_recursion_denied',
        reason: '동일 세션에서 같은 프롬프트의 활성 위임이 이미 진행 중입니다 (자기 재귀 차단).',
      };
    }
  }

  if (toolName === 'delegate_parallel') {
    const rawMaxDepth = Number.isFinite(scope.maxDepth) ? Math.trunc(scope.maxDepth) : 0;
    const effectiveMaxDepth = Math.min(HARD_MAX_DELEGATION_DEPTH, Math.max(0, rawMaxDepth));
    if (!Number.isFinite(scope.depth) || scope.depth < 0 || scope.depth >= effectiveMaxDepth) {
      onAuditLog?.({
        level: 'warn',
        message: `MCP delegate_parallel denied: max depth exceeded (${scope.depth}/${effectiveMaxDepth})`,
        data: {
          tabSessionId: scope.tabSessionId,
          depth: scope.depth,
          maxDepth: effectiveMaxDepth,
        },
      });
      return {
        allowed: false,
        code: 'max_depth_exceeded',
        reason: `최대 중첩 위임 깊이(${effectiveMaxDepth})를 초과했습니다 (현재 depth=${scope.depth}).`,
      };
    }

    const rawTasks = args.tasks;
    if (!Array.isArray(rawTasks) || rawTasks.length === 0 || rawTasks.length > HARD_MAX_PARALLEL_BATCH) {
      onAuditLog?.({
        level: 'warn',
        message: 'MCP delegate_parallel denied: tasks must be a non-empty array (1..8)',
        data: { tabSessionId: scope.tabSessionId, count: Array.isArray(rawTasks) ? rawTasks.length : -1 },
      });
      return {
        allowed: false,
        code: 'invalid_arguments',
        reason: `delegate_parallel의 tasks 배열은 1~${HARD_MAX_PARALLEL_BATCH}개 항목이어야 합니다.`,
      };
    }

    const seenHashes = new Set<string>();
    for (let i = 0; i < rawTasks.length; i += 1) {
      const item = rawTasks[i];
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return {
          allowed: false,
          code: 'invalid_arguments',
          reason: `delegate_parallel tasks[${i}]는 객체여야 합니다.`,
        };
      }
      const rec = item as Record<string, unknown>;
      if (typeof rec.prompt !== 'string' || !rec.prompt.trim()) {
        return {
          allowed: false,
          code: 'invalid_arguments',
          reason: `delegate_parallel tasks[${i}].prompt는 비어 있지 않은 문자열이어야 합니다.`,
        };
      }
      if (rec.mode !== undefined) {
        const modeRes = resolveDelegatedChatMode(scope.mode, rec.mode as ChatMode);
        if (!modeRes.ok) {
          onAuditLog?.({
            level: 'warn',
            message: `MCP delegate_parallel denied: ${modeRes.code}`,
            data: {
              tabSessionId: scope.tabSessionId,
              parentMode: scope.mode,
              requestedMode: rec.mode,
              index: i,
            },
          });
          return {
            allowed: false,
            code: 'forbidden_tool',
            reason: `${modeRes.code}: ${modeRes.message}`,
          };
        }
      }
      const promptHash = hashDelegationPrompt(rec.prompt);
      if (seenHashes.has(promptHash) || hasActiveDuplicateDelegation?.(scope.tabSessionId, promptHash)) {
        onAuditLog?.({
          level: 'warn',
          message: 'MCP delegate_parallel denied: duplicate delegation prompt',
          data: { tabSessionId: scope.tabSessionId, promptHash, index: i },
        });
        return {
          allowed: false,
          code: 'self_recursion_denied',
          reason: `delegate_parallel tasks[${i}]에 중복/자기 재귀 프롬프트가 포함되어 있습니다.`,
        };
      }
      seenHashes.add(promptHash);
    }
  }

  if (toolName === 'wait_tasks') {
    const rawIds = args.taskIds;
    if (
      !Array.isArray(rawIds) ||
      rawIds.length === 0 ||
      rawIds.some((id) => typeof id !== 'string' || !id.trim())
    ) {
      return {
        allowed: false,
        code: 'invalid_arguments',
        reason: 'wait_tasks의 taskIds는 비어 있지 않은 문자열 배열이어야 합니다.',
      };
    }
  }

  if (toolName === 'send_message') {
    if (
      typeof args.targetSessionId === 'string' &&
      args.targetSessionId === scope.tabSessionId
    ) {
      onAuditLog?.({
        level: 'warn',
        message: 'MCP send_message denied: self-targeting recursion',
        data: { tabSessionId: scope.tabSessionId, targetSessionId: args.targetSessionId },
      });
      return {
        allowed: false,
        code: 'self_recursion_denied',
        reason: '자기 자신 세션으로 send_message를 전송할 수 없습니다.',
      };
    }
  }

  return exempt ? { allowed: true, exempt: true } : { allowed: true };
}
