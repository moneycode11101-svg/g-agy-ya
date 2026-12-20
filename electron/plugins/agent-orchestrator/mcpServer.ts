import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { AgentAdapterId, McpServerInjection } from '../../../src/shared/agentProtocol';
import type { ChatMode, OrchestrationMode } from '../../../src/shared/types';
import {
  ORCHESTRATOR_MCP_SERVER_NAME,
  type McpCallerScope,
  type McpToolName,
} from '../../../src/plugins/agent-orchestrator/types';
import { MCP_BRIDGE_TOKEN_ENV, MCP_BRIDGE_URL_ENV } from './mcpStdioBridge';
import { evaluateMcpToolGate } from './security';
import { SIDE_SESSION_TOOLS } from './sideSession';
import { SESSION_DIRECTORY_TOOLS } from './sessionDirectory';

const MCP_PROTOCOL_VERSION = '2025-03-26';
const MCP_SERVER_VERSION = '1.0.0';
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const DEFAULT_SSE_KEEPALIVE_MS = 15_000;
const MCP_HTTP_REQUEST_TIMEOUT_MS = 900_000;
const MCP_HTTP_HEADERS_TIMEOUT_MS = 900_000;

export interface McpToolDefinition {
  readonly name: McpToolName;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export const ORCHESTRATOR_CORE_TOOLS: readonly McpToolName[] = [
  'delegate_task',
  'delegate_parallel',
  'wait_tasks',
  'task_status',
  'task_cancel',
  'send_message',
  'load_orchestrator_tools',
];

export const ORCHESTRATOR_LAZY_TOOL_GROUPS: Readonly<Record<'diagnostics' | 'sessions', readonly McpToolName[]>> = Object.freeze({
  diagnostics: ['orchestrator_capabilities', 'list_tasks'],
  sessions: [
    'start_session',
    'hand_off_to_session',
    'list_sessions',
    'get_session',
    'list_events',
    'search_session_transcripts',
  ],
});

export function resolveInitialVisibleTools(depth: number, maxDepth: number): readonly McpToolName[] {
  if (depth <= 0) return ORCHESTRATOR_CORE_TOOLS;
  if (depth >= maxDepth) return ['send_message', 'task_status'];
  return ['delegate_task', 'delegate_parallel', 'wait_tasks', 'task_status', 'task_cancel', 'send_message'];
}

export const LOAD_ORCHESTRATOR_TOOLS_DEF: McpToolDefinition = {
  name: 'load_orchestrator_tools',
  description:
    'Lazy-load auxiliary orchestrator MCP tools on demand ("sessions" for side-session/peer lookup, "diagnostics" for capabilities/task list, or "all") and return their schemas.',
  inputSchema: {
    type: 'object',
    properties: {
      group: {
        type: 'string',
        enum: ['sessions', 'diagnostics', 'all'],
        description: 'Tool group to load (default "all").',
      },
      tools: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional explicit tool names to load.',
      },
    },
    additionalProperties: false,
  },
};

const workflowAgentSchema = {
  type: 'string',
  description: 'Optional configured workflow agent ID (e.g. worker, reviewer, computer-use, heavy-worker) to route via its model chain and instructions.',
};

export const ORCHESTRATOR_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'orchestrator_capabilities',
    description:
      'Inspect available agy-desk agent adapters (agy, claude, codex, pi), discovered models, quota health states, active cooldowns, concurrency slots, and role routing presets.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'delegate_task',
    description:
      'Delegate a task to another agent adapter/model by role (planner, coder, reviewer, researcher, fast, general) or explicit targetAdapter/targetModel. Enforces quota routing, cooldowns, depth cap, and mode ceiling (child mode <= caller mode).',
    inputSchema: {
      type: 'object',
      required: ['prompt'],
      properties: {
        prompt: { type: 'string', description: 'Task prompt for the delegated worker.' },
        title: { type: 'string', description: 'Short display title for the task.' },
        agent: workflowAgentSchema,
        role: {
          type: 'string',
          enum: ['planner', 'coder', 'reviewer', 'researcher', 'fast', 'general'],
          description: 'Semantic role used by the quota router when targetAdapter is not pinned.',
        },
        targetAdapter: {
          type: 'string',
          description: 'Optional target adapter ID (agent-agy, agent-claude, agent-codex, agent-pi).',
        },
        targetModel: { type: 'string', description: 'Optional target model ID.' },
        effort: {
          type: 'string',
          description:
            'Optional reasoning effort (Pareto-calibrated: use "low" for quick lookups/simple edits, "medium" for standard coding, "high" only for deep architecture/debugging; omit to use automatic mode-calibrated effort).',
        },
        mode: {
          type: 'string',
          enum: ['strict', 'plan', 'accept-edits', 'auto', 'turbo'],
          description: 'Requested worker permission mode (must not exceed caller mode).',
        },
        waitMode: {
          type: 'string',
          enum: ['wait', 'async'],
          description: 'Wait for completion (promotes to async on timeout without cancelling) or return immediately.',
        },
        timeoutMs: {
          type: 'number',
          description: 'Wait timeout in milliseconds before promoting to async (default 480000).',
        },
        pinDirect: {
          type: 'boolean',
          description: 'When true, strictly pin targetAdapter/targetModel without automatic fallback.',
        },
        clientRequestId: {
          type: 'string',
          description: 'Optional idempotency key to deduplicate retried delegate_task calls.',
        },
        cwd: { type: 'string', description: 'Optional working directory (defaults to caller cwd).' },
        addDirs: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional additional directories granted to the worker.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'delegate_parallel',
    description:
      'Dispatch 2–8 independent subtasks TRULY IN PARALLEL in a single MCP round-trip (avoids host CLI serial MCP tool execution). Each item supports the same fields as delegate_task.',
    inputSchema: {
      type: 'object',
      required: ['tasks'],
      properties: {
        tasks: {
          type: 'array',
          minItems: 1,
          maxItems: 8,
          description: 'List of independent subtasks to execute concurrently.',
          items: {
            type: 'object',
            required: ['prompt'],
            properties: {
              prompt: { type: 'string', description: 'Concise, surgical task prompt for this worker.' },
              title: { type: 'string', description: 'Short display title.' },
              agent: workflowAgentSchema,
              role: {
                type: 'string',
                enum: ['planner', 'coder', 'reviewer', 'researcher', 'fast', 'general'],
                description: 'Semantic role for quota-aware routing (omit targetAdapter/pinDirect to allow auto-fallback).',
              },
              targetAdapter: { type: 'string' },
              targetModel: { type: 'string' },
              effort: {
                type: 'string',
                description:
                  'Optional Pareto reasoning effort ("low" for quick lookups, "medium" for standard coding, "high" only for complex reasoning; omit for auto-calibration).',
              },
              mode: {
                type: 'string',
                enum: ['strict', 'plan', 'accept-edits', 'auto', 'turbo'],
              },
              pinDirect: { type: 'boolean' },
              clientRequestId: { type: 'string' },
              cwd: { type: 'string' },
              addDirs: { type: 'array', items: { type: 'string' } },
            },
            additionalProperties: false,
          },
        },
        waitMode: {
          type: 'string',
          enum: ['wait', 'async'],
          description: 'Wait for all tasks concurrently (default "wait") or return immediately with taskIds.',
        },
        timeoutMs: {
          type: 'number',
          description: 'Max wait time in ms before promoting unfinished tasks to async (default 480000).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'wait_tasks',
    description:
      'Wait in a single blocking call until all (or any) specified async delegated taskIds finish (avoids polling loops).',
    inputSchema: {
      type: 'object',
      required: ['taskIds'],
      properties: {
        taskIds: {
          type: 'array',
          minItems: 1,
          items: { type: 'string' },
          description: 'Delegated task IDs returned by delegate_task or delegate_parallel.',
        },
        mode: {
          type: 'string',
          enum: ['all', 'any'],
          description: 'Wait until "all" tasks finish (default) or until "any" task finishes.',
        },
        timeoutMs: {
          type: 'number',
          description: 'Maximum wait time in ms (default 480000).',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'task_status',
    description: 'Query current lifecycle status, watchdog stage, partial/final output, and error of a delegated task.',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: {
        taskId: { type: 'string', description: 'Task ID returned by delegate_task.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'task_cancel',
    description: 'Cancel a queued or running delegated task and settle its delegation edge cleanly.',
    inputSchema: {
      type: 'object',
      required: ['taskId'],
      properties: {
        taskId: { type: 'string', description: 'Task ID to cancel.' },
        reason: { type: 'string', description: 'Optional human-readable cancellation reason.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'send_message',
    description:
      'Deliver a message to another session inbox (e.g., report final results back to a parent session or send a follow-up to a worker).',
    inputSchema: {
      type: 'object',
      required: ['targetSessionId', 'message'],
      properties: {
        targetSessionId: { type: 'string', description: 'Recipient tab/session ID.' },
        message: { type: 'string', description: 'Message text to deliver.' },
        taskId: { type: 'string', description: 'Optional associated delegated task ID.' },
        kind: { type: 'string', description: 'Optional message kind tag (default agent-message).' },
        clientRequestId: { type: 'string', description: 'Stable retry ID; do not resend an unconfirmed message.' },
        hold: { type: 'boolean', description: 'Request receiver approval. Cannot override receiver policy.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_tasks',
    description: 'List delegated tasks visible to the caller session (its own task and delegated subtree).',
    inputSchema: {
      type: 'object',
      properties: {
        parentSessionId: {
          type: 'string',
          description: 'Optional parent session ID filter within the caller visible subtree.',
        },
        status: { type: 'string', description: 'Optional task status filter.' },
        limit: { type: 'number', description: 'Maximum number of tasks to return (default 20).' },
      },
      additionalProperties: false,
    },
  },
  ...SIDE_SESSION_TOOLS,
  ...SESSION_DIRECTORY_TOOLS,
];

export interface IssueScopeInput {
  readonly tabSessionId: string;
  readonly adapterId: AgentAdapterId;
  readonly cwd: string;
  readonly mode: ChatMode;
  readonly orchestrationMode?: OrchestrationMode;
  readonly moonshotBoost?: boolean;
  readonly depth?: number;
  readonly maxDepth?: number;
  readonly parentTaskId?: string | null;
  readonly allowedTools?: readonly string[];
  readonly visibleTools?: readonly string[];
}

export interface McpToolExecutionResult {
  readonly data: unknown;
  readonly isError?: boolean;
}

export interface OrchestratorMcpServerOptions {
  readonly callTool: (
    scope: McpCallerScope,
    toolName: McpToolName,
    args: Record<string, unknown>
  ) => Promise<McpToolExecutionResult> | McpToolExecutionResult;
  readonly hasActiveDuplicateDelegation?: (parentSessionId: string, promptHash: string) => boolean;
  readonly onAuditLog?: (entry: {
    level: 'info' | 'warn';
    message: string;
    data?: Record<string, unknown>;
  }) => void;
  readonly now?: () => number;
  readonly sseKeepaliveIntervalMs?: number;
}

interface JsonRpcRequest {
  readonly jsonrpc?: unknown;
  readonly id?: string | number | null;
  readonly method?: unknown;
  readonly params?: unknown;
}

function constantTimeTokenMatch(candidate: string, expected: string): boolean {
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function readRequestBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function writeJson(res: http.ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(Buffer.byteLength(body, 'utf8')),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

export class OrchestratorMcpServer {
  private readonly opts: OrchestratorMcpServerOptions;
  private readonly now: () => number;
  private readonly scopesByToken = new Map<string, McpCallerScope>();
  private server: http.Server | null = null;
  private boundPort: number | null = null;

  constructor(opts: OrchestratorMcpServerOptions) {
    this.opts = opts;
    this.now = opts.now ?? (() => Date.now());
  }

  get isListening(): boolean {
    return this.server !== null && this.boundPort !== null;
  }

  get port(): number | null {
    return this.boundPort;
  }

  getHttpTimeouts(): { requestTimeout: number; headersTimeout: number } | null {
    if (!this.server) return null;
    return {
      requestTimeout: this.server.requestTimeout,
      headersTimeout: this.server.headersTimeout,
    };
  }

  get endpointUrl(): string {
    if (this.boundPort === null) {
      throw new Error('OrchestratorMcpServer is not listening');
    }
    return `http://127.0.0.1:${this.boundPort}/mcp`;
  }

  async start(): Promise<{ host: string; port: number; url: string }> {
    if (this.server && this.boundPort !== null) {
      return { host: '127.0.0.1', port: this.boundPort, url: this.endpointUrl };
    }

    const server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });
    server.requestTimeout = MCP_HTTP_REQUEST_TIMEOUT_MS;
    server.headersTimeout = MCP_HTTP_HEADERS_TIMEOUT_MS;

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(0, '127.0.0.1');
    });

    const address = server.address() as AddressInfo | null;
    if (!address || typeof address.port !== 'number') {
      server.close();
      throw new Error('Failed to bind loopback port for OrchestratorMcpServer');
    }

    this.server = server;
    this.boundPort = address.port;
    return { host: '127.0.0.1', port: this.boundPort, url: this.endpointUrl };
  }

  async stop(): Promise<void> {
    this.scopesByToken.clear();
    const srv = this.server;
    this.server = null;
    this.boundPort = null;
    if (!srv) return;
    await new Promise<void>((resolve) => {
      srv.closeAllConnections?.();
      srv.close(() => resolve());
    });
  }

  issueScope(input: IssueScopeInput): McpCallerScope {
    const token = crypto.randomBytes(32).toString('base64url');
    const scope: McpCallerScope = Object.freeze({
      token,
      tabSessionId: input.tabSessionId,
      adapterId: input.adapterId,
      cwd: input.cwd,
      mode: input.mode,
      ...(input.orchestrationMode ? { orchestrationMode: input.orchestrationMode } : {}),
      ...(typeof input.moonshotBoost === 'boolean' ? { moonshotBoost: input.moonshotBoost } : {}),
      depth: Math.max(0, Math.floor(input.depth ?? 0)),
      maxDepth: Math.max(1, Math.min(4, Math.floor(input.maxDepth ?? 3))),
      parentTaskId: input.parentTaskId ?? null,
      allowedTools: Object.freeze([...(input.allowedTools ?? ['*'])]),
      ...(input.visibleTools ? { visibleTools: Object.freeze([...input.visibleTools]) } : {}),
      createdAtMs: this.now(),
    });
    this.scopesByToken.set(token, scope);
    return scope;
  }

  /**
   * Updates orchestration mode/boost metadata on an active scope in place without rotating
   * the Bearer token, keeping MCP config hashes and prompt cache prefixes intact.
   */
  updateScope(
    token: string,
    patch: { orchestrationMode?: OrchestrationMode; moonshotBoost?: boolean }
  ): McpCallerScope | null {
    const existing = this.scopesByToken.get(token);
    if (!existing) return null;
    const next: McpCallerScope = Object.freeze({
      ...existing,
      ...(patch.orchestrationMode !== undefined ? { orchestrationMode: patch.orchestrationMode } : {}),
      ...(typeof patch.moonshotBoost === 'boolean' ? { moonshotBoost: patch.moonshotBoost } : {}),
    });
    this.scopesByToken.set(token, next);
    return next;
  }

  /** Reveals lazy-loaded auxiliary tools on an active scope and returns their definitions. */
  revealTools(
    token: string,
    opts: { group?: 'sessions' | 'diagnostics' | 'all'; tools?: readonly string[] }
  ): readonly McpToolDefinition[] {
    const existing = this.scopesByToken.get(token);
    if (!existing) return [];
    const requested = new Set<string>();
    if (Array.isArray(opts.tools) && opts.tools.length > 0) {
      for (const name of opts.tools) {
        if (typeof name === 'string' && name.trim()) requested.add(name.trim());
      }
    } else {
      const group = opts.group ?? 'all';
      if (group === 'sessions' || group === 'all') {
        for (const t of ORCHESTRATOR_LAZY_TOOL_GROUPS.sessions) requested.add(t);
      }
      if (group === 'diagnostics' || group === 'all') {
        for (const t of ORCHESTRATOR_LAZY_TOOL_GROUPS.diagnostics) requested.add(t);
      }
    }
    const allowAll = existing.allowedTools.includes('*');
    const matched = ORCHESTRATOR_MCP_TOOLS.filter(
      (tool) => requested.has(tool.name) && (allowAll || existing.allowedTools.includes(tool.name))
    );
    if (existing.visibleTools) {
      const merged = new Set(existing.visibleTools);
      for (const tool of matched) merged.add(tool.name);
      this.scopesByToken.set(
        token,
        Object.freeze({ ...existing, visibleTools: Object.freeze([...merged]) })
      );
    }
    return matched;
  }

  listToolsForScope(scope: McpCallerScope): readonly McpToolDefinition[] {
    const allowAll = scope.allowedTools.includes('*');
    const permitted = ORCHESTRATOR_MCP_TOOLS.filter(
      (tool) => allowAll || scope.allowedTools.includes(tool.name)
    );
    if (!scope.visibleTools) return permitted;
    const visible = new Set(scope.visibleTools);
    const out: McpToolDefinition[] = permitted.filter((tool) => visible.has(tool.name));
    if (visible.has('load_orchestrator_tools') && out.length < permitted.length) {
      out.push(LOAD_ORCHESTRATOR_TOOLS_DEF);
    }
    return out;
  }

  authenticateToken(candidate: string | null | undefined): McpCallerScope | null {
    if (!candidate || !candidate.trim()) return null;
    let matched: McpCallerScope | null = null;
    for (const [storedToken, scope] of this.scopesByToken.entries()) {
      if (constantTimeTokenMatch(candidate, storedToken)) {
        matched = scope;
      }
    }
    return matched;
  }

  revokeScope(token: string): void {
    this.scopesByToken.delete(token);
  }

  revokeBySession(tabSessionId: string): void {
    for (const [token, scope] of this.scopesByToken.entries()) {
      if (scope.tabSessionId === tabSessionId) {
        this.scopesByToken.delete(token);
      }
    }
  }

  buildInjectionForScope(
    scope: McpCallerScope,
    stdioBridgePath: string,
    opts?: { nodeExecPath?: string }
  ): McpServerInjection {
    const url = this.endpointUrl;
    return {
      name: ORCHESTRATOR_MCP_SERVER_NAME,
      http: {
        type: 'http',
        url,
        headers: {
          Authorization: `Bearer ${scope.token}`,
        },
      },
      stdio: {
        type: 'stdio',
        command: opts?.nodeExecPath ?? process.execPath,
        args: [stdioBridgePath],
        env: {
          ELECTRON_RUN_AS_NODE: '1',
          [MCP_BRIDGE_URL_ENV]: url,
          [MCP_BRIDGE_TOKEN_ENV]: scope.token,
        },
      },
      toolTimeoutSec: 600.0,
      omitToolsFrom: ['deferred'],
      internalOrchestrator: true,
    };
  }

  private extractBearerToken(req: http.IncomingMessage): string | null {
    const rawHeader = req.headers.authorization;
    const header = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    if (!header) return null;
    const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
    return match ? match[1] : null;
  }

  private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const pathname = (req.url || '/').split('?')[0];
    if (pathname !== '/mcp') {
      writeJson(res, 404, { error: 'not_found' });
      return;
    }
    if (req.method !== 'POST') {
      writeJson(res, 405, { error: 'method_not_allowed' });
      return;
    }

    const token = this.extractBearerToken(req);
    const scope = this.authenticateToken(token);
    if (!scope) {
      this.opts.onAuditLog?.({
        level: 'warn',
        message: 'mcp_auth_rejected',
        data: { hasAuthHeader: Boolean(req.headers.authorization) },
      });
      writeJson(res, 401, { error: 'unauthorized' });
      return;
    }

    let rawBody: string;
    try {
      rawBody = await readRequestBody(req);
    } catch (err) {
      writeJson(res, 413, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: err instanceof Error ? err.message : 'Body read failed' },
      });
      return;
    }

    let parsed: JsonRpcRequest;
    try {
      const value = JSON.parse(rawBody) as unknown;
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        writeJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid JSON-RPC request object' },
        });
        return;
      }
      parsed = value as JsonRpcRequest;
    } catch {
      writeJson(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }

    const method = typeof parsed.method === 'string' ? parsed.method : '';
    const hasId = parsed.id !== undefined && parsed.id !== null;
    const id = parsed.id ?? null;

    if (!method) {
      writeJson(res, 400, {
        jsonrpc: '2.0',
        id,
        error: { code: -32600, message: 'Missing JSON-RPC method' },
      });
      return;
    }

    if (method === 'notifications/initialized' || (!hasId && method.startsWith('notifications/'))) {
      res.writeHead(202, { 'Content-Length': '0', 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    if (method === 'initialize') {
      writeJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: {
            name: ORCHESTRATOR_MCP_SERVER_NAME,
            version: MCP_SERVER_VERSION,
          },
        },
      });
      return;
    }

    if (method === 'ping') {
      writeJson(res, 200, { jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      writeJson(res, 200, {
        jsonrpc: '2.0',
        id,
        result: { tools: this.listToolsForScope(scope) },
      });
      return;
    }

    if (method === 'tools/call') {
      const paramsObj =
        parsed.params && typeof parsed.params === 'object' && !Array.isArray(parsed.params)
          ? (parsed.params as Record<string, unknown>)
          : {};
      const toolName = typeof paramsObj.name === 'string' ? paramsObj.name : '';
      const toolArgs =
        paramsObj.arguments && typeof paramsObj.arguments === 'object' && !Array.isArray(paramsObj.arguments)
          ? (paramsObj.arguments as Record<string, unknown>)
          : {};

      // Single Fail-Closed MCP tool gate middleware — every tools/call must pass before handler dispatch.
      const gate = evaluateMcpToolGate({
        scope,
        toolName,
        args: toolArgs,
        hasActiveDuplicateDelegation: this.opts.hasActiveDuplicateDelegation,
        onAuditLog: this.opts.onAuditLog,
      });

      if (!gate.allowed) {
        writeJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  ok: false,
                  errorCode: gate.code,
                  error: gate.reason,
                }),
              },
            ],
            isError: true,
          },
        });
        return;
      }

      const acceptHeader = Array.isArray(req.headers.accept)
        ? req.headers.accept.join(', ')
        : (req.headers.accept ?? '');
      const useSseStream =
        (toolName === 'delegate_task' || toolName === 'delegate_parallel' || toolName === 'wait_tasks') &&
        /\btext\/event-stream\b/i.test(acceptHeader);

      if (useSseStream) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store',
          Connection: 'keep-alive',
        });
        res.flushHeaders();

        const keepaliveIntervalMs = Math.max(10, this.opts.sseKeepaliveIntervalMs ?? DEFAULT_SSE_KEEPALIVE_MS);
        let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
        const cleanupTimer = () => {
          if (keepaliveTimer) {
            clearInterval(keepaliveTimer);
            keepaliveTimer = null;
          }
        };
        keepaliveTimer = setInterval(() => {
          if (res.writableEnded || res.destroyed) {
            cleanupTimer();
            return;
          }
          try {
            res.write(': keepalive\n\n');
          } catch {
            cleanupTimer();
          }
        }, keepaliveIntervalMs);
        keepaliveTimer.unref?.();
        res.on('close', cleanupTimer);

        try {
          const execResult = await this.opts.callTool(scope, toolName as McpToolName, toolArgs);
          cleanupTimer();
          const jsonRpcResponse = {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(execResult.data),
                },
              ],
              ...(execResult.isError ? { isError: true } : {}),
            },
          };
          if (!res.writableEnded && !res.destroyed) {
            res.end(`event: message\ndata: ${JSON.stringify(jsonRpcResponse)}\n\n`);
          }
        } catch (err) {
          cleanupTimer();
          const jsonRpcResponse = {
            jsonrpc: '2.0',
            id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    ok: false,
                    error: err instanceof Error ? err.message : String(err),
                  }),
                },
              ],
              isError: true,
            },
          };
          if (!res.writableEnded && !res.destroyed) {
            res.end(`event: message\ndata: ${JSON.stringify(jsonRpcResponse)}\n\n`);
          }
        } finally {
          cleanupTimer();
          res.off('close', cleanupTimer);
        }
        return;
      }

      try {
        const execResult = await this.opts.callTool(scope, toolName as McpToolName, toolArgs);
        writeJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify(execResult.data),
              },
            ],
            ...(execResult.isError ? { isError: true } : {}),
          },
        });
      } catch (err) {
        writeJson(res, 200, {
          jsonrpc: '2.0',
          id,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  ok: false,
                  error: err instanceof Error ? err.message : String(err),
                }),
              },
            ],
            isError: true,
          },
        });
      }
      return;
    }

    if (!hasId) {
      res.writeHead(202, { 'Content-Length': '0', 'Cache-Control': 'no-store' });
      res.end();
      return;
    }

    writeJson(res, 200, {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }
}
