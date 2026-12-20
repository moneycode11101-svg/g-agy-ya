import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import readline from 'node:readline';
import { describe, it } from 'node:test';
import {
  AGENT_BUS,
  applyOrchestratorTurnDirective,
  stripInjectedSystemMessages,
  type AgentAdapterHostService,
  type AgentAdapterId,
  type AgentModelOption,
  type AgentSendPromptRequest,
  type AgentSendPromptResult,
} from '../src/shared/agentProtocol';
import type { AccountQuotaSnapshot, AgentEvent, ChatMode } from '../src/shared/types';
import {
  ORCHESTRATOR_MCP_SERVER_NAME,
  ORCHESTRATOR_RPC,
  ORCHESTRATOR_SERVICE_TOKEN,
  type OrchestratorHostService,
  type OrchestratorPluginConfig,
} from '../src/plugins/agent-orchestrator/types';
import {
  computeGlobalSyncTabPatch,
  countDivergentChatTabs,
  resolveFocusedChatOrchestration,
} from '../src/plugins/agent-orchestrator/sessionSync';
import {
  AgentAwaits,
  AgentInbox,
  DelegatedTaskQuestionReactor,
  DelegationEdgeStore,
  USER_AWAIT_ID,
  YieldQueue,
  formatTrailingEnvelope,
  parseTrailingEnvelope,
  parseTrailingEnvelopes,
} from '../electron/plugins/agent-orchestrator/inbox';
import { OrchestratorMcpServer } from '../electron/plugins/agent-orchestrator/mcpServer';
import {
  DEFAULT_ORCHESTRATOR_CONFIG,
  DEFAULT_WAIT_TIMEOUT_MS,
  OrchestratorCoreService,
  buildOrchestratorSystemPromptAppend,
  buildOrchestratorTurnDirective,
  resolveCalibratedWorkerEffort,
  type AdapterRegistryLike,
} from '../electron/plugins/agent-orchestrator/service';
import {
  AutomaticRunBrake,
  MultiClockWatchdog,
  WATCHDOG_DEFAULTS,
  classifyInBandProviderError,
  classifyRunLiveness,
  evaluateWatchdogStale,
  parsePsCpuTimeMs,
  resolveRoleWatchdogPolicy,
} from '../electron/plugins/agent-orchestrator/watchdog';
import { agentOrchestratorHostPlugin } from '../electron/plugins/agent-orchestrator/host';
import type { DeskHostContext, EventEnvelope } from '../src/kernel/shared/types';
import { AGENT_ORCHESTRATOR_MANIFEST } from '../src/plugins/agent-orchestrator/manifest';

function resolveBuiltStdioBridgePath(): string {
  return path.resolve(process.cwd(), 'dist-electron/mcp-stdio-bridge.cjs');
}

function httpPostRaw(
  url: string,
  body: string,
  headers: Record<string, string> = {}
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const buf = Buffer.from(body, 'utf8');
    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: parsed.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(buf.length),
          ...headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') });
        });
      }
    );
    req.on('error', reject);
    req.write(buf);
    req.end();
  });
}

interface MockAdapterController {
  readonly service: AgentAdapterHostService;
  readonly sentPrompts: AgentSendPromptRequest[];
  readonly cancelledSessions: string[];
  setHandler(
    handler: (
      req: AgentSendPromptRequest,
      emit: (ev: AgentEvent) => void
    ) => Promise<AgentSendPromptResult> | AgentSendPromptResult
  ): void;
}

function createMockAdapter(
  id: AgentAdapterId,
  displayName: string,
  models: readonly AgentModelOption[],
  emitEvent: (ev: AgentEvent) => void
): MockAdapterController {
  const sentPrompts: AgentSendPromptRequest[] = [];
  const cancelledSessions: string[] = [];
  let handler: (
    req: AgentSendPromptRequest,
    emit: (ev: AgentEvent) => void
  ) => Promise<AgentSendPromptResult> | AgentSendPromptResult = (req, emit) => {
    setTimeout(() => {
      emit({ type: 'session_init', adapterId: id, tabSessionId: req.tabSessionId, agyConversationId: `ext-${req.tabSessionId}` });
      emit({ type: 'text_delta', adapterId: id, tabSessionId: req.tabSessionId, delta: `[${id}:${req.model}] done` });
      emit({ type: 'done', adapterId: id, tabSessionId: req.tabSessionId, exitCode: 0 });
    }, 10);
    return { ok: true };
  };

  const service: AgentAdapterHostService = {
    id,
    displayName,
    capabilities: {
      quota: true,
      runtimeAssets: true,
      sessionHistory: true,
      interactiveApproval: true,
      userQuestions: id !== 'agent-agy',
      steering: true,
    },
    sendPrompt(req) {
      sentPrompts.push(req);
      return handler(req, emitEvent);
    },
    cancelTurn(tabSessionId) {
      cancelledSessions.push(tabSessionId);
    },
    respondPermission: () => true,
    respondQuestion: () => true,
    listSessions: () => [],
    loadSession: () => ({ messages: [], metrics: null }),
    getQuota: async () => ({ adapterId: id, buckets: [], updatedAt: new Date().toISOString() }),
    listModels: async () => [...models],
    getRuntimeInfo: () => ({
      appVersion: '0.1.3',
      cliVersion: '1.5.20',
      hostname: 'localhost',
      email: null,
      planTier: null,
    }),
  };

  return {
    service,
    sentPrompts,
    cancelledSessions,
    setHandler(next) {
      handler = next;
    },
  };
}

function makeHealthyRegistry(emitEvent: (ev: AgentEvent) => void) {
  const agy = createMockAdapter(
    'agent-agy',
    'Antigravity (agy)',
    [
      { value: 'gemini-4-neon-high', label: 'Gemini 4 Neon High', isDefault: true },
      { value: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon High' },
      { value: 'gemini-3.8-flash-medium', label: 'Gemini 3.8 Flash Medium' },
    ],
    emitEvent
  );
  const claude = createMockAdapter(
    'agent-claude',
    'Claude Code',
    [
      { value: 'opus', label: 'Claude Opus' },
      { value: 'fable', label: 'Claude Fable', isDefault: true },
      { value: 'sonnet', label: 'Claude Sonnet' },
      { value: 'haiku', label: 'Claude Haiku' },
    ],
    emitEvent
  );
  const codex = createMockAdapter(
    'agent-codex',
    'Codex CLI',
    [
      { value: 'gpt-6.2-sol', label: 'GPT 6.2 Sol', isDefault: true },
      { value: 'gpt-6.2-astra', label: 'GPT 6.2 Astra' },
      { value: 'gpt-6.3-astra', label: 'GPT 6.3 Astra' },
    ],
    emitEvent
  );

  const map = new Map<AgentAdapterId, AgentAdapterHostService>([
    ['agent-agy', agy.service],
    ['agent-claude', claude.service],
    ['agent-codex', codex.service],
  ]);

  const registry: AdapterRegistryLike = {
    getAdapters: () => [...map.values()],
    getAdapter: (id) => map.get(id),
  };

  return { agy, claude, codex, registry };
}

// ============================================================================
// 1. Loopback HTTP MCP Server + Fail-Closed Auth & Tool Gate E2E
// ============================================================================

describe('OrchestratorMcpServer (loopback HTTP + Fail-Closed gate)', () => {
  it('binds 127.0.0.1:0, rejects missing/invalid Bearer with 401, and handles MCP JSON-RPC lifecycle', async () => {
    const called: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const server = new OrchestratorMcpServer({
      callTool: (_scope, toolName, args) => {
        called.push({ tool: toolName, args });
        return { data: { ok: true, tool: toolName } };
      },
    });

    const bound = await server.start();
    try {
      assert.equal(bound.host, '127.0.0.1');
      assert.ok(bound.port > 0);
      assert.equal(server.isListening, true);

      // Missing Authorization -> 401
      const noAuth = await httpPostRaw(bound.url, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }));
      assert.equal(noAuth.status, 401);

      // Invalid Bearer -> 401
      const badAuth = await httpPostRaw(
        bound.url,
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
        { Authorization: 'Bearer invalid-token-value' }
      );
      assert.equal(badAuth.status, 401);

      const scope = server.issueScope({
        tabSessionId: 'tab-parent-1',
        adapterId: 'agent-agy',
        cwd: '/tmp/ws',
        mode: 'plan',
        depth: 0,
        maxDepth: 2,
      });
      const authHeader = { Authorization: `Bearer ${scope.token}` };

      // initialize
      const initRes = await httpPostRaw(
        bound.url,
        JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'initialize', params: {} }),
        authHeader
      );
      assert.equal(initRes.status, 200);
      const initJson = JSON.parse(initRes.body);
      assert.equal(initJson.result.serverInfo.name, ORCHESTRATOR_MCP_SERVER_NAME);
      assert.equal(initJson.result.protocolVersion, '2025-03-26');

      // notifications/initialized -> 202 empty body
      const notifRes = await httpPostRaw(
        bound.url,
        JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
        authHeader
      );
      assert.equal(notifRes.status, 202);
      assert.equal(notifRes.body, '');

      const listRes = await httpPostRaw(
        bound.url,
        JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list' }),
        authHeader
      );
      assert.equal(listRes.status, 200);
      const toolNames = JSON.parse(listRes.body).result.tools.map((t: { name: string }) => t.name);
      assert.deepEqual(toolNames, [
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

      // tools/call: mode escalation (plan -> turbo) must be blocked by evaluateMcpToolGate BEFORE handler!
      const escalateRes = await httpPostRaw(
        bound.url,
        JSON.stringify({
          jsonrpc: '2.0',
          id: 12,
          method: 'tools/call',
          params: {
            name: 'delegate_task',
            arguments: { prompt: 'do work', mode: 'turbo' },
          },
        }),
        authHeader
      );
      assert.equal(escalateRes.status, 200);
      const escalatePayload = JSON.parse(escalateRes.body);
      assert.equal(escalatePayload.result.isError, true);
      const innerEscalate = JSON.parse(escalatePayload.result.content[0].text);
      assert.equal(innerEscalate.ok, false);
      assert.equal(innerEscalate.errorCode, 'forbidden_tool');
      assert.equal(called.length, 0);

      // tools/call: allowed mode (plan -> strict) passes gate and reaches handler
      const okCallRes = await httpPostRaw(
        bound.url,
        JSON.stringify({
          jsonrpc: '2.0',
          id: 13,
          method: 'tools/call',
          params: {
            name: 'delegate_task',
            arguments: { prompt: 'inspect files', mode: 'strict' },
          },
        }),
        authHeader
      );
      assert.equal(okCallRes.status, 200);
      const okCallJson = JSON.parse(okCallRes.body);
      assert.notEqual(okCallJson.result.isError, true);
      assert.equal(called.length, 1);
      assert.equal(called[0].tool, 'delegate_task');

      // Revoked token -> 401
      server.revokeScope(scope.token);
      const revokedRes = await httpPostRaw(
        bound.url,
        JSON.stringify({ jsonrpc: '2.0', id: 14, method: 'ping' }),
        authHeader
      );
      assert.equal(revokedRes.status, 401);
    } finally {
      await server.stop();
    }
  });

  it('sets 900s HTTP timeouts, streams SSE keepalives for Accept:text/event-stream delegate_task, and keeps JSON for non-SSE clients (Bug 2)', async () => {
    assert.equal(DEFAULT_WAIT_TIMEOUT_MS, 480_000);

    const server = new OrchestratorMcpServer({
      sseKeepaliveIntervalMs: 25,
      callTool: async (_scope, toolName, args) => {
        if (toolName === 'delegate_task' && args.prompt === 'throw-sse') {
          await new Promise((r) => setTimeout(r, 35));
          throw new Error('boom inside sse handler');
        }
        if (toolName === 'delegate_task') {
          await new Promise((r) => setTimeout(r, 90));
          return { data: { ok: true, taskId: 'sse-task-1', output: 'done-via-sse' } };
        }
        return { data: { ok: true, tool: toolName } };
      },
    });
    const bound = await server.start();

    try {
      const timeouts = server.getHttpTimeouts();
      assert.deepEqual(timeouts, { requestTimeout: 900_000, headersTimeout: 900_000 });

      const scope = server.issueScope({
        tabSessionId: 'sse-tab',
        adapterId: 'agent-claude',
        cwd: '/tmp/ws',
        mode: 'auto',
      });
      const auth = { Authorization: `Bearer ${scope.token}` };

      // 1. SSE-capable client calling delegate_task gets immediate 200 text/event-stream headers,
      //    multiple `: keepalive\n\n` heartbeats while awaiting, and final `event: message\ndata: ...` frame.
      const sseRes = await new Promise<{
        status: number;
        headers: http.IncomingHttpHeaders;
        headersReceivedInMs: number;
        body: string;
      }>((resolve, reject) => {
        const parsed = new URL(bound.url);
        const payload = Buffer.from(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 201,
            method: 'tools/call',
            params: { name: 'delegate_task', arguments: { prompt: 'long worker task' } },
          }),
          'utf8'
        );
        const t0 = Date.now();
        const req = http.request(
          {
            hostname: parsed.hostname,
            port: parsed.port,
            path: parsed.pathname,
            method: 'POST',
            headers: {
              ...auth,
              'Content-Type': 'application/json',
              Accept: 'application/json, text/event-stream',
              'Content-Length': String(payload.length),
            },
          },
          (res) => {
            const headersReceivedInMs = Date.now() - t0;
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () =>
              resolve({
                status: res.statusCode ?? 0,
                headers: res.headers,
                headersReceivedInMs,
                body: Buffer.concat(chunks).toString('utf8'),
              })
            );
            res.on('error', reject);
          }
        );
        req.on('error', reject);
        req.write(payload);
        req.end();
      });

      assert.equal(sseRes.status, 200);
      assert.match(String(sseRes.headers['content-type'] ?? ''), /^text\/event-stream/i);
      assert.equal(sseRes.headers['cache-control'], 'no-store');
      assert.ok(
        sseRes.headersReceivedInMs < 60,
        `Expected SSE headers to flush immediately before 90ms work completes, took ${sseRes.headersReceivedInMs}ms`
      );
      const keepaliveMatches = sseRes.body.match(/: keepalive\n\n/g) ?? [];
      assert.ok(keepaliveMatches.length >= 2, `Expected >=2 keepalive frames, got body: ${JSON.stringify(sseRes.body)}`);
      const msgMatch = /event: message\ndata: (.+)\n\n$/m.exec(sseRes.body);
      assert.ok(msgMatch, `Expected trailing SSE message event, got: ${sseRes.body}`);
      const rpcPayload = JSON.parse(msgMatch[1]);
      assert.equal(rpcPayload.id, 201);
      const innerData = JSON.parse(rpcPayload.result.content[0].text);
      assert.deepEqual(innerData, { ok: true, taskId: 'sse-task-1', output: 'done-via-sse' });

      // 2. Handler exception during SSE stream still emits valid SSE JSON-RPC error payload cleanly
      const sseErrBody = await httpPostRaw(
        bound.url,
        JSON.stringify({
          jsonrpc: '2.0',
          id: 202,
          method: 'tools/call',
          params: { name: 'delegate_task', arguments: { prompt: 'throw-sse' } },
        }),
        { ...auth, Accept: 'application/json, text/event-stream' }
      );
      assert.equal(sseErrBody.status, 200);
      const errMsgMatch = /event: message\ndata: (.+)\n\n$/m.exec(sseErrBody.body);
      assert.ok(errMsgMatch);
      const errRpc = JSON.parse(errMsgMatch[1]);
      assert.equal(errRpc.result.isError, true);
      assert.match(JSON.parse(errRpc.result.content[0].text).error, /boom inside sse handler/);

      // 3. Non-SSE client (Accept: application/json, like mcp-stdio-bridge.cjs) gets plain JSON for delegate_task
      const plainJsonRes = await httpPostRaw(
        bound.url,
        JSON.stringify({
          jsonrpc: '2.0',
          id: 203,
          method: 'tools/call',
          params: { name: 'delegate_task', arguments: { prompt: 'plain json client' } },
        }),
        { ...auth, Accept: 'application/json' }
      );
      assert.equal(plainJsonRes.status, 200);
      const plainRpc = JSON.parse(plainJsonRes.body);
      assert.equal(plainRpc.id, 203);
      assert.equal(JSON.parse(plainRpc.result.content[0].text).ok, true);

      // 4. Non-delegate_task call with Accept: text/event-stream still returns normal JSON
      const capRes = await httpPostRaw(
        bound.url,
        JSON.stringify({
          jsonrpc: '2.0',
          id: 204,
          method: 'tools/call',
          params: { name: 'orchestrator_capabilities', arguments: {} },
        }),
        { ...auth, Accept: 'application/json, text/event-stream' }
      );
      assert.equal(capRes.status, 200);
      assert.equal(JSON.parse(capRes.body).id, 204);
    } finally {
      await server.stop();
    }
  });
});

// ============================================================================
// 2. Real stdio Bridge Process E2E (`dist-electron/mcp-stdio-bridge.cjs`)
// ============================================================================

describe('mcpStdioBridge (real child process round-trip)', () => {
  it('bridges NDJSON over stdio to loopback HTTP MCP concurrently without serial head-of-line blocking', async () => {
    const bridgePath = resolveBuiltStdioBridgePath();
    assert.ok(fs.existsSync(bridgePath), `Expected built stdio bridge at ${bridgePath}`);

    const server = new OrchestratorMcpServer({
      callTool: async (_scope, toolName, args) => {
        if (toolName === 'task_status' && args.taskId === 'slow-task') {
          await new Promise((r) => setTimeout(r, 120));
          return { data: { ok: true, slow: true } };
        }
        return { data: { ok: true, tool: toolName, fast: true } };
      },
    });
    const bound = await server.start();

    try {
      const scope = server.issueScope({
        tabSessionId: 'agy-tab-1',
        adapterId: 'agent-agy',
        cwd: '/tmp/ws',
        mode: 'auto',
      });
      const injection = server.buildInjectionForScope(scope, bridgePath, {
        nodeExecPath: process.execPath,
      });

      assert.equal(injection.name, ORCHESTRATOR_MCP_SERVER_NAME);
      assert.equal(injection.internalOrchestrator, true);
      assert.equal(injection.toolTimeoutSec, 600.0);
      assert.deepEqual(injection.omitToolsFrom, ['deferred']);
      assert.ok(injection.stdio && injection.http);

      const child = spawn(injection.stdio.command, [...injection.stdio.args], {
        env: { ...process.env, ...injection.stdio.env },
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const responses: Array<Record<string, unknown>> = [];
      const rl = readline.createInterface({ input: child.stdout });
      const receivedAll = new Promise<void>((resolve) => {
        rl.on('line', (line) => {
          if (!line.trim()) return;
          responses.push(JSON.parse(line));
          if (responses.length === 4) resolve();
        });
      });

      // 1. initialize
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
      // 2. notifications/initialized (HTTP 202 -> must emit NO stdout line)
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      // 3. slow call (id: 2) followed immediately by fast call (id: 3) -> fast call must complete BEFORE slow call!
      child.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'task_status', arguments: { taskId: 'slow-task' } },
        }) + '\n'
      );
      child.stdin.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'orchestrator_capabilities', arguments: {} },
        }) + '\n'
      );
      // 4. tools/list (id: 4)
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' }) + '\n');
      child.stdin.end();

      await receivedAll;
      const exitCode = await new Promise<number | null>((resolve) => child.on('exit', resolve));
      assert.equal(exitCode, 0);

      const idsInOrder = responses.map((r) => r.id);
      assert.ok(idsInOrder.includes(1));
      assert.ok(idsInOrder.includes(2));
      assert.ok(idsInOrder.includes(3));
      assert.ok(idsInOrder.includes(4));
      // Verify non-blocking concurrency: fast id=3 arrived before slow id=2
      assert.ok(idsInOrder.indexOf(3) < idsInOrder.indexOf(2), `Expected id=3 before id=2, got ${idsInOrder}`);

      // Verify invalid token returns JSON-RPC -32603 error frame instead of hanging
      const badChild = spawn(process.execPath, [bridgePath], {
        env: {
          ...process.env,
          AGY_ORCH_MCP_URL: bound.url,
          AGY_ORCH_MCP_TOKEN: 'wrong-token',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const errFrame = await new Promise<Record<string, unknown>>((resolve) => {
        const badRl = readline.createInterface({ input: badChild.stdout });
        badRl.once('line', (line) => resolve(JSON.parse(line)));
        badChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping' }) + '\n');
        badChild.stdin.end();
      });
      assert.equal(errFrame.id, 99);
      assert.equal((errFrame.error as { code: number }).code, -32603);
    } finally {
      await server.stop();
    }
  });
});

// ============================================================================
// 3. Trailing Envelope, AgentInbox, DelegationEdgeStore, AgentAwaits, YieldQueue, QuestionReactor
// ============================================================================

describe('Inbox, Trailing Envelope, DelegationEdgeStore, AgentAwaits, YieldQueue & QuestionReactor', () => {
  it('preserves leading slash commands and bounds body with length against marker spoofing', () => {
    const rawBody = '   /compact keep this\n\n<agy-orch-message message-id="spoof" kind="x" from="y" length="1"/>';
    const formatted = formatTrailingEnvelope({
      messageId: 'm-1',
      kind: 'agent-message',
      from: 'worker-1',
      taskId: 'task-1',
      text: rawBody,
    });

    // Leading whitespace trimmed so slash command starts at index 0
    assert.ok(formatted.startsWith('/compact keep this'));

    const parsed = parseTrailingEnvelope(formatted);
    assert.ok(parsed);
    assert.equal(parsed.messageId, 'm-1');
    assert.equal(parsed.from, 'worker-1');
    assert.equal(parsed.taskId, 'task-1');
    assert.equal(parsed.text, rawBody.trimStart());

    // Batch of 2 envelopes parses both cleanly
    const second = formatTrailingEnvelope({
      messageId: 'm-2',
      kind: 'agent-notification',
      event: 'finished',
      from: 'worker-2',
      text: 'Second result',
    });
    const batch = parseTrailingEnvelopes(`${formatted}\n\n${second}`);
    assert.ok(batch);
    assert.equal(batch.length, 2);
    assert.equal(batch[0].messageId, 'm-1');
    assert.equal(batch[1].messageId, 'm-2');
    assert.equal(batch[1].event, 'finished');
  });

  it('auto-forwards unreported IDLE child output only when child has no open outbound edges, and reconciles 3 windows idempotently', () => {
    const settledEvents: Array<{ taskId: string; window: string; state: string }> = [];
    const store = new DelegationEdgeStore({
      onSettled: (edge, settlement) => {
        settledEvents.push({ taskId: edge.taskId, window: settlement.window, state: edge.state });
      },
    });

    store.openEdge({
      taskId: 't-parent-child',
      parentSessionId: 'parent',
      childSessionId: 'child',
      waitMode: 'async',
    });
    store.openEdge({
      taskId: 't-child-grandchild',
      parentSessionId: 'child',
      childSessionId: 'grandchild',
      waitMode: 'async',
    });

    // Child still has an open outbound edge to grandchild -> must NOT auto-forward yet
    assert.equal(store.evaluateChildIdleAutoForward('child', 'interim').length, 0);
    assert.equal(store.getEdge('t-parent-child')?.state, 'open');

    // Grandchild finishes -> auto-forwards to child
    const grandFwd = store.evaluateChildIdleAutoForward('grandchild', 'grand result');
    assert.equal(grandFwd.length, 1);
    assert.equal(grandFwd[0].state, 'auto_forwarded');

    // Now child has no open outbound edges -> auto-forwards to parent!
    const childFwd = store.evaluateChildIdleAutoForward('child', 'child final answer');
    assert.equal(childFwd.length, 1);
    assert.equal(childFwd[0].state, 'auto_forwarded');
    assert.equal(childFwd[0].finalOutput, 'child final answer');

    // 3-window idempotency: subsequent cancel / watchdog_partial / failed calls are no-ops (0 duplicates!)
    assert.equal(
      store.reconcileOnce('t-parent-child', { window: 'cancelled', nextState: 'cancelled' }).settled,
      false
    );
    assert.equal(
      store.reconcileOnce('t-parent-child', { window: 'watchdog_partial', nextState: 'failed' }).settled,
      false
    );
    assert.equal(
      store.reconcileOnce('t-parent-child', { window: 'failed', nextState: 'failed' }).settled,
      false
    );
    assert.equal(settledEvents.filter((e) => e.taskId === 't-parent-child').length, 1);
  });

  it('detects direct and transitive circular waits in AgentAwaits and drops stale entries in YieldQueue', async () => {
    let clock = 1000;
    const awaits = new AgentAwaits(() => clock);

    const relAB = awaits.hold('A', ['B'], { interruptible: false });
    const relBC = awaits.hold('B', ['C'], { interruptible: false });

    // Direct wait A -> B
    assert.equal(awaits.blocksOn('A', 'B', clock), true);
    assert.deepEqual(awaits.blockedVia('A', 'B', clock), []);

    // Transitive wait A -> B -> C
    assert.equal(awaits.blocksOn('A', 'C', clock), true);
    assert.deepEqual(awaits.blockedVia('A', 'C', clock), ['B']);
    assert.deepEqual(awaits.wouldCreateCycle('C', 'A', clock), ['B']);

    // USER_AWAIT_ID hold
    const relUser = awaits.hold('C', [USER_AWAIT_ID], { interruptible: false });
    assert.equal(awaits.blocksOn('A', USER_AWAIT_ID, clock), true);
    relUser();
    assert.equal(awaits.blocksOn('A', USER_AWAIT_ID, clock), false);

    relAB();
    relBC();
    assert.equal(awaits.blocksOn('A', 'C', clock), false);

    // YieldQueue isStale drops already-consumed wait completions
    const consumed = new Set<string>(['task-already-returned']);
    const injected: string[] = [];
    const yq = new YieldQueue<string>({
      isStreaming: () => false,
      injectIdle: (msgs) => {
        injected.push(...msgs);
      },
      scheduleIdleFlush: () => {},
    });
    yq.register<{ taskId: string; text: string }>('done', {
      isStale: (e) => consumed.has(e.taskId),
      build: (items) => items.map((i) => i.text).join('|'),
    });

    yq.enqueue('done', { taskId: 'task-already-returned', text: 'stale' });
    yq.enqueue('done', { taskId: 'task-async', text: 'fresh' });
    assert.equal(yq.hasDeliverable('done'), true);
    await yq.flush('idle');
    assert.deepEqual(injected, ['fresh']);
  });

  it('bubbles child question to parent inbox and cancels stale queued wake immediately when cleared', async () => {
    const delivered: Array<{ recipientId: string; text: string }> = [];
    const inbox = new AgentInbox({
      batchDelayMs: 5_000, // keep queued long enough to test cancellation
      maxBatchWaitMs: 10_000,
      deliver: (recipientId, text) => {
        delivered.push({ recipientId, text });
      },
    });
    const awaits = new AgentAwaits();
    const reactor = new DelegatedTaskQuestionReactor({ inbox, awaits });

    try {
      await reactor.onChildRequest({
        taskId: 't-1',
        parentSessionId: 'parent-1',
        childSessionId: 'child-1',
        requestId: 'req-1',
        kind: 'question',
        summary: 'Proceed with migration?',
      });

      assert.equal(inbox.getPendingCount('parent-1'), 1);
      assert.equal(awaits.blocksOn('child-1', USER_AWAIT_ID), true);

      // Child question cleared before flush -> stale wake cancelled & USER_AWAIT_ID released
      const cancelled = await reactor.onChildRequestCleared({
        parentSessionId: 'parent-1',
        childSessionId: 'child-1',
        requestId: 'req-1',
      });
      assert.equal(cancelled, 1);
      assert.equal(inbox.getPendingCount('parent-1'), 0);
      assert.equal(awaits.blocksOn('child-1', USER_AWAIT_ID), false);
      assert.equal(delivered.length, 0);
    } finally {
      inbox.dispose();
    }
  });
});

// ============================================================================
// 4. MultiClockWatchdog, plan_only Liveness, 5-Guard Error Classifier & AutomaticRunBrake
// ============================================================================

describe('Watchdog, plan_only Liveness, In-Band Error Classifier & AutomaticRunBrake', () => {
  it('enforces unattended role budgets, exemptions (awaiting_user/tool_running/retry), 3x keepalive cap, CPU activity & banner', async () => {
    let nowMs = 1_000_000;
    const stalls: Array<{ taskId: string; reason: string; bannerText: string }> = [];
    let simulatedCpuMs = 500;

    const wd = new MultiClockWatchdog({
      now: () => nowMs,
      sweepIntervalMs: 0, // manual deterministic sweeps
      sampleCpuTime: async () => simulatedCpuMs,
      onStall: (taskId, reason, bannerText) => {
        stalls.push({ taskId, reason, bannerText });
      },
    });

    // Attended (human) session: NEVER stalled even after hours
    wd.register({ taskId: 'human-tab', role: 'coder', isUnattended: false });
    wd.recordProgress('human-tab', 'streaming', nowMs);

    // Unattended coder task (idleStaleMs = 300_000)
    wd.register({
      taskId: 'worker-coder',
      role: 'coder',
      isUnattended: true,
      getPid: () => 4242,
      getPartialOutput: () => 'partial diff generated',
    });
    wd.recordProgress('worker-coder', 'streaming', nowMs);

    // Exempt: awaiting_user
    wd.setStage('worker-coder', 'awaiting_user', { nowMs });
    nowMs += 900_000;
    assert.equal((await wd.sweep(nowMs)).length, 0);

    // Exempt: tool_running (within 30m cap)
    wd.setStage('worker-coder', 'tool_running', { nowMs });
    nowMs += 1_200_000; // 20 min
    assert.equal((await wd.sweep(nowMs)).length, 0);

    // Back to streaming: establish fresh progress timestamp
    const progressAt = nowMs;
    wd.recordProgress('worker-coder', 'streaming', progressAt);
    await wd.sweep(progressAt); // initialize baseline CPU sample = 500ms

    // At +350s (> 300s idle), OS CPU grew -> keepalive saves it (within 3x = 900s)
    nowMs = progressAt + 350_000;
    simulatedCpuMs = 1_200;
    assert.equal((await wd.sweep(nowMs)).length, 0);

    // At +700s (> 2x idle, <= 3x = 900s), another keepalive still saves it
    nowMs = progressAt + 700_000;
    simulatedCpuMs = 2_400;
    assert.equal((await wd.sweep(nowMs)).length, 0);

    // At +950s (> 3x = 900s cap), even with fresh keepalive it MUST stall with Korean banner + partial output!
    nowMs = progressAt + 950_000;
    simulatedCpuMs = 3_600;
    const hit = await wd.sweep(nowMs);
    assert.equal(hit.length, 1);
    assert.equal(hit[0].taskId, 'worker-coder');
    assert.match(hit[0].bannerText, /^\[워치독 중단: .*아래 출력은 부분 결과입니다\.\]/);
    assert.ok(hit[0].bannerText.includes('partial diff generated'));
    assert.equal(stalls.length, 1);

    // Human tab was NEVER stalled
    assert.equal(wd.getSnapshot('human-tab')?.stalled, false);
    assert.equal(parsePsCpuTimeMs('01:02.50'), 62_500);
    assert.equal(parsePsCpuTimeMs('1-00:01:00'), 86_460_000);
    wd.dispose();
  });

  it('grants up to 4x firstSemanticMs (720s) grace when thinking_delta keepalives are active before first semantic output (Bug 4)', () => {
    const policy = resolveRoleWatchdogPolicy('coder');
    assert.equal(policy.firstSemanticMs, 180_000);
    assert.equal(WATCHDOG_DEFAULTS.firstSemanticKeepaliveMaxMultiplier, 4);

    const baseSnap = {
      taskId: 'thinking-worker',
      role: 'coder' as const,
      isUnattended: true,
      stage: 'requesting' as const,
      policy,
      startedAtMs: 1_000,
      requestStartedAtMs: 1_000,
      firstTransportAtMs: 2_000,
      firstSemanticAtMs: 0,
      lastProgressAtMs: 0,
      lastKeepaliveAtMs: 0,
      toolStartedAtMs: 0,
      retryAtMs: 0,
      stalled: false,
    };

    // 1. Without any keepalive, still stalls right after 180s
    assert.equal(evaluateWatchdogStale(baseSnap, 1_000 + 180_000), null);
    assert.match(
      evaluateWatchdogStale(baseSnap, 1_000 + 180_001) ?? '',
      /first semantic response stale/
    );

    // 2. With active keepalives (thinking_delta), healthy at 250s, 500s, and up to 720s (4x)
    assert.equal(
      evaluateWatchdogStale({ ...baseSnap, lastKeepaliveAtMs: 1_000 + 240_000 }, 1_000 + 250_000),
      null
    );
    assert.equal(
      evaluateWatchdogStale({ ...baseSnap, lastKeepaliveAtMs: 1_000 + 480_000 }, 1_000 + 500_000),
      null
    );
    assert.equal(
      evaluateWatchdogStale({ ...baseSnap, lastKeepaliveAtMs: 1_000 + 700_000 }, 1_000 + 720_000),
      null
    );

    // 3. If keepalives stop for > 180s, must stall even before 720s ceiling
    assert.match(
      evaluateWatchdogStale({ ...baseSnap, lastKeepaliveAtMs: 1_000 + 100_000 }, 1_000 + 280_001) ?? '',
      /first semantic response stale/
    );

    // 4. Past 720s (4x) hard ceiling, must stall even if keepalives keep firing
    assert.match(
      evaluateWatchdogStale({ ...baseSnap, lastKeepaliveAtMs: 1_000 + 719_000 }, 1_000 + 720_001) ?? '',
      /first semantic response stale/
    );
  });

  it('detects English & Korean plan_only with max-2 continuation cap and exempts plan mode / blockers', () => {
    const enPlan = classifyRunLiveness({
      exitCode: 0,
      output: "I'll first inspect the auth module and update the tests.",
      mode: 'auto',
      toolCallCount: 0,
      isUnattended: true,
      continuationAttempt: 0,
    });
    assert.equal(enPlan.state, 'plan_only');
    assert.equal(enPlan.shouldAutoContinue, true);

    const koPlan = classifyRunLiveness({
      exitCode: 0,
      output: '먼저 해당 파일을 확인하겠습니다.',
      mode: 'auto',
      toolCallCount: 0,
      isUnattended: true,
      continuationAttempt: 1,
    });
    assert.equal(koPlan.state, 'plan_only');
    assert.equal(koPlan.shouldAutoContinue, true);

    // 2nd continuation already used -> cap reached -> needs_followup, no further auto-continue
    const capped = classifyRunLiveness({
      exitCode: 0,
      output: '다음 단계:\n- 파일 수정',
      mode: 'auto',
      toolCallCount: 0,
      isUnattended: true,
      continuationAttempt: 2,
    });
    assert.equal(capped.state, 'needs_followup');
    assert.equal(capped.shouldAutoContinue, false);

    // Explicit plan mode is exempt
    const planModeExempt = classifyRunLiveness({
      exitCode: 0,
      output: '작업 계획:\n1. 모듈 분리',
      mode: 'plan',
      toolCallCount: 0,
      isUnattended: true,
    });
    assert.equal(planModeExempt.state, 'completed');
    assert.equal(planModeExempt.shouldAutoContinue, false);

    // Blocker declaration is not auto-continued
    const blocked = classifyRunLiveness({
      exitCode: 0,
      output: 'Cannot proceed without API key credentials; approval required.',
      mode: 'auto',
      toolCallCount: 0,
      isUnattended: true,
    });
    assert.equal(blocked.state, 'blocked');
    assert.equal(blocked.shouldAutoContinue, false);
  });

  it('enforces all 5 guards in classifyInBandProviderError', () => {
    // True positives
    assert.equal(
      classifyInBandProviderError('agent-claude', 'API Error: 429 rate_limit_error')?.errorClass,
      'rate_limited'
    );
    assert.equal(
      classifyInBandProviderError('agent-codex', '■ unexpected status 503 Service Unavailable')?.errorClass,
      'overloaded'
    );
    assert.equal(
      classifyInBandProviderError('agent-agy', '⚠ quota exhausted: reset in 2h')?.errorClass,
      'usage_limit'
    );
    assert.equal(
      classifyInBandProviderError('agent-codex', 'Unknown model: gpt-999')?.errorClass,
      'provider_error'
    );

    // Guard 1: > 1200 chars -> null
    assert.equal(
      classifyInBandProviderError('agent-claude', `API Error: 429\n${'x'.repeat(1300)}`),
      null
    );
    // Guard 3: adapter scoping (Codex-only model chrome ignored for agent-agy)
    assert.equal(classifyInBandProviderError('agent-agy', 'Unknown model: gpt-999'), null);
    // Guard 5: markdown blockquote & fenced code blocks excluded
    assert.equal(classifyInBandProviderError('agent-claude', '> API Error: 429 too many requests'), null);
    assert.equal(
      classifyInBandProviderError('agent-claude', '```\nAPI Error: 500 internal error\n```'),
      null
    );
  });

  it('transitions AutomaticRunBrake through closed -> open -> half_open -> closed and exempts person priority', () => {
    let nowMs = 10_000;
    const brake = new AutomaticRunBrake({ now: () => nowMs });

    // 5 consecutive provider refusals trip closed -> open
    for (let i = 0; i < 5; i += 1) {
      brake.recordOutcome({ priority: 'work', outcome: 'provider_refusal', nowMs });
      nowMs += 1_000;
    }
    assert.equal(brake.getState().state, 'open');
    assert.equal(brake.canAdmit('work', nowMs).allowed, false);
    // Person priority is ALWAYS exempt
    assert.equal(brake.canAdmit('person', nowMs).allowed, true);

    // After minOpenMs (2 min) -> transitions open -> half_open and admits 1 probe
    nowMs += 120_000;
    const probe1 = brake.canAdmit('work', nowMs);
    assert.equal(probe1.allowed, true);
    assert.equal(probe1.isProbe, true);
    assert.equal(brake.getState().state, 'half_open');

    // Concurrent second request while probe in flight is held
    assert.equal(brake.canAdmit('work', nowMs).allowed, false);

    // Probe 1 succeeds
    brake.recordOutcome({ priority: 'work', outcome: 'healthy', isProbe: true, nowMs });
    assert.equal(brake.getState().state, 'half_open');

    // Before 60s probe interval -> held
    assert.equal(brake.canAdmit('work', nowMs + 30_000).allowed, false);

    // After 60s -> Probe 2 admitted & succeeds -> half_open -> closed!
    nowMs += 60_000;
    const probe2 = brake.canAdmit('work', nowMs);
    assert.equal(probe2.allowed, true);
    brake.recordOutcome({ priority: 'work', outcome: 'healthy', isProbe: true, nowMs });
    assert.equal(brake.getState().state, 'closed');

    // Also verify 12-run >=80% failure rate trips closed -> open
    for (let i = 0; i < 12; i += 1) {
      brake.recordOutcome({
        priority: 'work',
        outcome: i < 10 ? 'failed_before_starting' : 'healthy',
        nowMs: nowMs + i * 100,
      });
    }
    assert.equal(brake.getState().state, 'open');
  });
});

// ============================================================================
// 5. End-to-End OrchestratorCoreService + Host Plugin Integration
// ============================================================================

describe('OrchestratorCoreService & agentOrchestratorHostPlugin integration', () => {
  it('supports cross-adapter delegate_task (wait, async, timeout promotion, cancel, mode ceiling, quota 85% fallback, plan_only continuation)', async () => {
    let serviceRef: OrchestratorCoreService | null = null;
    const emit = (ev: AgentEvent) => serviceRef?.onAgentEvent(ev);
    const { agy, claude, codex, registry } = makeHealthyRegistry(emit);
    const config: OrchestratorPluginConfig = { ...DEFAULT_ORCHESTRATOR_CONFIG };

    const service = new OrchestratorCoreService({
      adapters: registry,
      getConfig: () => config,
      stdioBridgePath: resolveBuiltStdioBridgePath(),
      nodeExecPath: process.execPath,
      inboxBatchDelayMs: 25,
      inboxMaxBatchWaitMs: 60,
      watchdogSweepIntervalMs: 0,
    });
    serviceRef = service;
    await service.start();

    try {
      // 1. prepareSessionInjection provides BOTH stdio bridge (for agy) and http (for claude/codex)
      const inj = service.prepareSessionInjection({
        tabSessionId: 'main-agy-tab',
        adapterId: 'agent-agy',
        cwd: '/tmp/project',
        mode: 'auto',
      });
      assert.ok(inj);
      assert.equal(inj.mcpServer.name, ORCHESTRATOR_MCP_SERVER_NAME);
      assert.ok(inj.mcpServer.stdio?.args[0].endsWith('mcp-stdio-bridge.cjs'));
      assert.equal(inj.mcpServer.stdio?.env?.ELECTRON_RUN_AS_NODE, '1');
      assert.ok(inj.mcpServer.http?.headers?.Authorization?.startsWith('Bearer '));

      // 2. Synchronous wait delegation: agy -> coder (routes to codex)
      const waitRes = await service.delegateFromHost(
        { tabSessionId: 'main-agy-tab', adapterId: 'agent-agy', cwd: '/tmp/project', mode: 'auto' },
        { role: 'coder', prompt: 'Implement helper function', waitMode: 'wait', timeoutMs: 5_000 }
      );
      assert.equal(waitRes.ok, true);
      assert.equal(waitRes.adapterId, 'agent-codex');
      assert.equal(waitRes.status, 'completed');
      assert.match(waitRes.output ?? '', /\[agent-codex:gpt-6\.3-astra\] done/);
      // Confirm child received MCP injection + delegation metadata
      assert.equal(codex.sentPrompts.length, 1);
      assert.equal(codex.sentPrompts[0].delegatedFrom?.parentAdapterId, 'agent-agy');
      assert.equal(codex.sentPrompts[0].delegatedFrom?.depth, 1);
      assert.ok(codex.sentPrompts[0].mcpServers && codex.sentPrompts[0].mcpServers.length === 1);

      // 3. Mode escalation refusal (parent 'plan' cannot delegate 'turbo')
      const escalationRes = await service.delegateFromHost(
        { tabSessionId: 'plan-tab', adapterId: 'agent-claude', cwd: '/tmp/project', mode: 'plan' },
        { role: 'coder', prompt: 'Modify files', mode: 'turbo' }
      );
      assert.equal(escalationRes.ok, false);
      assert.equal(escalationRes.errorCode, 'mode_escalation_denied');

      // 4. Quota > 85% danger auto-fallback: planner defaults to agent-agy -> falls back to agent-claude!
      const dangerQuota: AccountQuotaSnapshot = {
        adapterId: 'agent-agy',
        updatedAt: new Date().toISOString(),
        buckets: [
          {
            id: 'gemini-5h',
            group: 'gemini',
            window: '5h',
            remainingFraction: 0.08, // 92% used -> danger!
            resetInSeconds: 3600,
            resetTime: new Date(Date.now() + 3600_000).toISOString(),
          },
        ],
      };
      service.onQuotaUpdated('agent-agy', dangerQuota);

      const fallbackRes = await service.delegateFromHost(
        { tabSessionId: 'main-agy-tab', adapterId: 'agent-agy', cwd: '/tmp/project', mode: 'auto' },
        { role: 'planner', prompt: 'Design phase 2 architecture', waitMode: 'wait', timeoutMs: 5_000 }
      );
      assert.equal(fallbackRes.ok, true);
      assert.equal(fallbackRes.adapterId, 'agent-claude', 'Expected >85% quota danger to auto-fallback to Claude');
      assert.equal(fallbackRes.status, 'completed');

      // 5. Wait timeout promotes to async WITHOUT cancelling worker, then auto-forwards to parent inbox via follow_up!
      let finishSlowWorker: (() => void) | null = null;
      claude.setHandler((req, emitEv) => {
        emitEv({ type: 'session_init', adapterId: 'agent-claude', tabSessionId: req.tabSessionId, agyConversationId: 'c-slow' });
        emitEv({ type: 'text_delta', adapterId: 'agent-claude', tabSessionId: req.tabSessionId, delta: 'working...' });
        finishSlowWorker = () => {
          emitEv({ type: 'text_delta', adapterId: 'agent-claude', tabSessionId: req.tabSessionId, delta: ' finished!' });
          emitEv({ type: 'done', adapterId: 'agent-claude', tabSessionId: req.tabSessionId, exitCode: 0 });
        };
        return { ok: true };
      });

      const parentPromptsBefore = agy.sentPrompts.length;
      const promoted = await service.delegateFromHost(
        { tabSessionId: 'main-agy-tab', adapterId: 'agent-agy', cwd: '/tmp/project', mode: 'auto' },
        { role: 'reviewer', prompt: 'Deep security audit', waitMode: 'wait', timeoutMs: 60 }
      );
      assert.equal(promoted.ok, true);
      assert.equal(promoted.promotedToAsync, true);
      assert.equal(promoted.status, 'running');
      assert.equal(claude.cancelledSessions.length, 0, 'Timeout promotion must NOT cancel the worker');

      // Finish slow worker -> should deliver completion to parent inbox with deliveryMode: 'follow_up'
      assert.ok(finishSlowWorker);
      (finishSlowWorker as () => void)();
      await new Promise((r) => setTimeout(r, 120));

      const followUpSent = agy.sentPrompts.slice(parentPromptsBefore);
      assert.equal(followUpSent.length, 1);
      assert.equal(followUpSent[0].deliveryMode, 'follow_up');
      assert.ok(followUpSent[0].prompt.includes('finished!'));
      assert.ok(parseTrailingEnvelope(followUpSent[0].prompt));

      // 6. Task cancellation stops worker cleanly and releases provider concurrency slot
      codex.setHandler((req, emitEv) => {
        emitEv({ type: 'session_init', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, agyConversationId: 'cx-cancel' });
        return { ok: true };
      });
      const asyncTask = await service.delegateFromHost(
        { tabSessionId: 'main-agy-tab', adapterId: 'agent-agy', cwd: '/tmp/project', mode: 'auto' },
        { role: 'coder', prompt: 'Long refactor to cancel', waitMode: 'async' }
      );
      assert.equal(asyncTask.ok, true);
      await new Promise((r) => setTimeout(r, 20));

      const cancelRes = await service.cancelTask(asyncTask.taskId!, 'user requested stop');
      assert.equal(cancelRes.ok, true);
      assert.ok(codex.cancelledSessions.includes(asyncTask.childSessionId!));
      const codexSlot = service.getStatusSnapshot().slots.find((s) => s.adapterId === 'agent-codex');
      assert.equal(codexSlot?.active, 0, 'Slot lease must be released on cancel');

      // 7. plan_only continuation in real service loop: 1st turn narrates plan -> auto-continued -> 2nd turn runs tool & completes
      let discoveries = 0;
      codex.service.listProfiles = () => [{
        id: String(++discoveries).padStart(24, '0'), label: 'worker', homePath: '/worker', planTier: 'plus', email: null,
      }];
      let attempt = 0;
      codex.setHandler((req, emitEv) => {
        attempt += 1;
        setTimeout(() => {
          emitEv({ type: 'session_init', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, agyConversationId: 'cx-plan-cont' });
          if (attempt === 1) {
            emitEv({
              type: 'text_delta',
              adapterId: 'agent-codex',
              tabSessionId: req.tabSessionId,
              delta: '먼저 테스트 파일을 확인하겠습니다.',
            });
          } else {
            emitEv({
              type: 'tool_use',
              adapterId: 'agent-codex',
              tabSessionId: req.tabSessionId,
              tool: { id: 'tool-1', name: 'edit_file', argsSummary: 'src/a.ts', status: 'running' },
            });
            emitEv({ type: 'tool_result', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, toolId: 'tool-1', output: 'ok' });
            emitEv({
              type: 'text_delta',
              adapterId: 'agent-codex',
              tabSessionId: req.tabSessionId,
              delta: '구현 완료했습니다.',
            });
          }
          emitEv({ type: 'done', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, exitCode: 0 });
        }, 10);
        return { ok: true };
      });

      const contRes = await service.delegateFromHost(
        { tabSessionId: 'main-agy-tab', adapterId: 'agent-agy', cwd: '/tmp/project', mode: 'auto' },
        { role: 'coder', prompt: 'Fix parser bug', waitMode: 'wait', timeoutMs: 5_000 }
      );
      assert.equal(contRes.ok, true);
      assert.equal(attempt, 2, 'Expected 1 automatic plan_only continuation');
      assert.equal(contRes.output, '구현 완료했습니다.');
      assert.equal(discoveries, 1);
      assert.deepEqual(codex.sentPrompts.slice(-2).map(p => p.profileId), ['1'.padStart(24, '0'), '1'.padStart(24, '0')]);

      // 8. Full HTTP MCP tools/call E2E: orchestrator_capabilities, delegate_task (with pre-exposure usage_limit hop),
      //    post-exposure RouteVerdict::Stay (no hop after text emitted), task_status, list_tasks, and send_message reply.
      const callerScope = service.issueCallerScope({
        tabSessionId: 'mcp-caller-tab',
        adapterId: 'agent-agy',
        cwd: '/tmp/project',
        mode: 'auto',
      });
      const auth = { Authorization: `Bearer ${callerScope.token}` };
      const mcpUrl = service.mcpEndpointUrl;

      // Clear prior agy quota danger so agy is attempted first for researcher role, then fails pre-exposure with usage_limit -> hops to claude!
      service.onQuotaUpdated('agent-agy', { adapterId: 'agent-agy', buckets: [], updatedAt: new Date().toISOString() });
      service.clearCooldowns();

      agy.setHandler((req, emitEv) => {
        setTimeout(() => {
          emitEv({
            type: 'done',
            adapterId: 'agent-agy',
            tabSessionId: req.tabSessionId,
            exitCode: 1,
            error: 'quota exhausted: resets in 2h',
            errorClass: 'usage_limit',
          });
        }, 5);
        return { ok: true };
      });
      claude.setHandler((req, emitEv) => {
        setTimeout(() => {
          emitEv({ type: 'session_init', adapterId: 'agent-claude', tabSessionId: req.tabSessionId, agyConversationId: 'c-hop' });
          emitEv({ type: 'text_delta', adapterId: 'agent-claude', tabSessionId: req.tabSessionId, delta: 'hopped-to-claude-ok' });
          emitEv({ type: 'done', adapterId: 'agent-claude', tabSessionId: req.tabSessionId, exitCode: 0 });
        }, 5);
        return { ok: true };
      });

      const hopRpc = await httpPostRaw(
        mcpUrl,
        JSON.stringify({
          jsonrpc: '2.0',
          id: 501,
          method: 'tools/call',
          params: {
            name: 'delegate_task',
            arguments: { role: 'researcher', prompt: 'Investigate fallback hop', waitMode: 'wait', timeoutMs: 5_000 },
          },
        }),
        auth
      );
      assert.equal(hopRpc.status, 200);
      const hopResult = JSON.parse(JSON.parse(hopRpc.body).result.content[0].text);
      assert.equal(hopResult.ok, true);
      assert.equal(hopResult.adapterId, 'agent-claude', 'Pre-exposure usage_limit must transparently hop to Claude');
      assert.equal(hopResult.output, 'hopped-to-claude-ok');
      assert.ok(service.getCooldowns().isInCooldown('agent-agy', 'gemini'), 'Failed adapter scope must enter cooldown');

      // Post-exposure failure: once text_delta was emitted, RouteVerdict::Stay MUST NOT hop to another provider!
      const codexBeforeStay = codex.sentPrompts.length;
      claude.setHandler((req, emitEv) => {
        setTimeout(() => {
          emitEv({ type: 'text_delta', adapterId: 'agent-claude', tabSessionId: req.tabSessionId, delta: 'partial visible output' });
          emitEv({
            type: 'done',
            adapterId: 'agent-claude',
            tabSessionId: req.tabSessionId,
            exitCode: 1,
            error: 'usage limit reached mid-stream',
            errorClass: 'usage_limit',
          });
        }, 5);
        return { ok: true };
      });
      const stayRpc = await httpPostRaw(
        mcpUrl,
        JSON.stringify({
          jsonrpc: '2.0',
          id: 502,
          method: 'tools/call',
          params: {
            name: 'delegate_task',
            arguments: { role: 'reviewer', prompt: 'Mid-stream failure stay check', waitMode: 'wait', timeoutMs: 5_000 },
          },
        }),
        auth
      );
      const stayResult = JSON.parse(JSON.parse(stayRpc.body).result.content[0].text);
      assert.equal(stayResult.ok, false);
      assert.equal(stayResult.status, 'failed');
      assert.equal(codex.sentPrompts.length, codexBeforeStay, 'Must NEVER hop after visible text exposure (RouteVerdict::Stay)');

      // task_status & list_tasks over HTTP MCP
      const statusRpc = await httpPostRaw(
        mcpUrl,
        JSON.stringify({
          jsonrpc: '2.0',
          id: 503,
          method: 'tools/call',
          params: { name: 'task_status', arguments: { taskId: hopResult.taskId } },
        }),
        auth
      );
      const statusData = JSON.parse(JSON.parse(statusRpc.body).result.content[0].text);
      assert.equal(statusData.ok, true);
      assert.equal(statusData.task.taskId, hopResult.taskId);

      const listRpc = await httpPostRaw(
        mcpUrl,
        JSON.stringify({
          jsonrpc: '2.0',
          id: 504,
          method: 'tools/call',
          params: { name: 'list_tasks', arguments: { parentSessionId: 'mcp-caller-tab', limit: 10 } },
        }),
        auth
      );
      const listData = JSON.parse(JSON.parse(listRpc.body).result.content[0].text);
      assert.equal(listData.ok, true);
      assert.ok(listData.tasks.length >= 2);
    } finally {
      await service.dispose();
    }
  });

  it('activates agentOrchestratorHostPlugin using kernel ServiceRegistry without modifying kernel core', async () => {
    const busHandlers = new Map<string, Array<(env: EventEnvelope) => void>>();
    const published: Array<{ topic: string; payload: unknown }> = [];
    const rpcHandlers = new Map<string, (payload: unknown) => unknown>();
    const providedServices = new Map<string, Array<{ pluginId: string; impl: unknown }>>();
    const disposers: Array<() => void | Promise<void>> = [];

    const { agy, claude, codex } = makeHealthyRegistry((ev) => {
      for (const fn of busHandlers.get(AGENT_BUS.EVENT) ?? []) {
        fn({ id: '1', topic: AGENT_BUS.EVENT, source: ev.adapterId || 'mock', timestamp: Date.now(), payload: ev });
      }
    });
    providedServices.set('agent-adapter', [
      { pluginId: 'agent-agy', impl: agy.service },
      { pluginId: 'agent-claude', impl: claude.service },
      { pluginId: 'agent-codex', impl: codex.service },
    ]);

    let currentConfig: OrchestratorPluginConfig = { ...DEFAULT_ORCHESTRATOR_CONFIG };
    const configListeners: Array<(next: Readonly<OrchestratorPluginConfig>, prev: Readonly<OrchestratorPluginConfig>) => void> = [];

    const fakeCtx = {
      pluginId: AGENT_ORCHESTRATOR_MANIFEST.id,
      manifest: AGENT_ORCHESTRATOR_MANIFEST,
      scope: {
        effect: () => () => {},
        onDispose: (d: () => void | Promise<void>) => {
          disposers.push(d);
          return () => {};
        },
        listActive: () => [],
        size: () => disposers.length,
        disposeAll: async () => {
          for (const d of disposers) await d();
        },
      },
      config: {
        get: () => currentConfig,
        getKey: <K extends keyof OrchestratorPluginConfig>(k: K) => currentConfig[k],
        set: async (patch: Partial<OrchestratorPluginConfig>) => {
          const prev = currentConfig;
          currentConfig = { ...currentConfig, ...patch };
          for (const cb of configListeners) cb(currentConfig, prev);
          return currentConfig;
        },
        onChange: (cb: (next: Readonly<OrchestratorPluginConfig>, prev: Readonly<OrchestratorPluginConfig>) => void) => {
          configListeners.push(cb);
          return () => {};
        },
      },
      services: {
        provide: <T,>(token: string, impl: T) => {
          const arr = providedServices.get(token) ?? [];
          arr.push({ pluginId: AGENT_ORCHESTRATOR_MANIFEST.id, impl });
          providedServices.set(token, arr);
          return () => {};
        },
        get: <T,>(token: string) => providedServices.get(token)?.[0]?.impl as T | undefined,
        getAll: <T,>(token: string) => (providedServices.get(token) ?? []) as Array<{ pluginId: string; impl: T }>,
        whenAvailable: <T,>(token: string, cb: (impl: T, pluginId: string) => void) => {
          for (const item of providedServices.get(token) ?? []) {
            cb(item.impl as T, item.pluginId);
          }
          return () => {};
        },
        getBindingsSnapshot: () => ({}),
      },
      bus: {
        publish: (topic: string, payload: unknown) => {
          published.push({ topic, payload });
        },
        subscribe: (pattern: string, handler: (env: EventEnvelope) => void) => {
          const arr = busHandlers.get(pattern) ?? [];
          arr.push(handler);
          busHandlers.set(pattern, arr);
          return () => {};
        },
      },
      rpc: {
        handle: (method: string, handler: (payload: unknown) => unknown) => {
          rpcHandlers.set(method, handler);
          return () => {};
        },
        onNotify: () => () => {},
      },
      host: {
        dataDir: '/tmp',
        homeDir: '/tmp',
        appVersion: '0.1.3',
      },
      logger: {
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
      },
    } as unknown as DeskHostContext<OrchestratorPluginConfig>;

    await agentOrchestratorHostPlugin.activate(fakeCtx);
    try {
      // Service provided under ORCHESTRATOR_SERVICE_TOKEN
      const svc = fakeCtx.services.get<OrchestratorHostService>(ORCHESTRATOR_SERVICE_TOKEN);
      assert.ok(svc);

      // All RPC methods registered
      for (const method of Object.values(ORCHESTRATOR_RPC)) {
        assert.ok(rpcHandlers.has(method), `Expected RPC handler ${method}`);
      }

      const status = (await rpcHandlers.get(ORCHESTRATOR_RPC.STATUS_GET)!(undefined)) as {
        mcpListening: boolean;
        slots: Array<{ adapterId: string; limit: number }>;
      };
      assert.equal(status.mcpListening, true);

      // Only an accepted, live offer may persist a preference. Unknown peers have no authority.
      const decide = rpcHandlers.get(ORCHESTRATOR_RPC.SIDE_DECIDE)!;
      const invalid = { tabSessionId: 'unknown', proposalId: 'task_00000000', remember: true };
      for (const decision of ['new_session', 'accept', 'unknown']) {
        assert.equal((await decide({ ...invalid, decision }) as { ok: boolean }).ok, false);
        assert.equal(currentConfig.newTaskPromptMode, 'ask');
      }
      for (const method of [ORCHESTRATOR_RPC.PEER_MARK_READ, ORCHESTRATOR_RPC.PEER_DECIDE_HOLD, ORCHESTRATOR_RPC.PEER_LINK]) {
        const result = await rpcHandlers.get(method)!({
          tabSessionId: 'unknown', targetSessionId: 'missing', messageId: 'mock', enabled: true, decision: 'released',
        }) as { ok: boolean };
        assert.equal(result.ok, false);
      }
      assert.equal(agy.sentPrompts.length + claude.sentPrompts.length + codex.sentPrompts.length, 0);

      // Config change resizes semaphore limit in-place
      await fakeCtx.config.set({ claudeMaxConcurrency: 5 });
      const resized = (await rpcHandlers.get(ORCHESTRATOR_RPC.STATUS_GET)!(undefined)) as {
        slots: Array<{ adapterId: string; limit: number }>;
      };
      assert.equal(resized.slots.find((s) => s.adapterId === 'agent-claude')?.limit, 5);
      assert.ok(published.length > 0);
    } finally {
      await fakeCtx.scope.disposeAll();
    }
  });

  it('defers inbox follow_up delivery when recipient tab returns steerRefused until done, and marks needs_followup after 2 plan_only continuations', async () => {
    assert.ok(
      AGENT_ORCHESTRATOR_MANIFEST.contributes?.slots?.includes('titlebar.actions'),
      'manifest contributes.slots must declare titlebar.actions'
    );

    let serviceRef: OrchestratorCoreService | null = null;
    const emit = (ev: AgentEvent) => serviceRef?.onAgentEvent(ev);
    const { agy, codex, registry } = makeHealthyRegistry(emit);
    const config: OrchestratorPluginConfig = { ...DEFAULT_ORCHESTRATOR_CONFIG };

    const service = new OrchestratorCoreService({
      adapters: registry,
      getConfig: () => config,
      stdioBridgePath: resolveBuiltStdioBridgePath(),
      nodeExecPath: process.execPath,
      inboxBatchDelayMs: 15,
      inboxMaxBatchWaitMs: 40,
      watchdogSweepIntervalMs: 0,
    });
    serviceRef = service;
    await service.start();

    try {
      // 1. Parent tab is busy (inTurn) -> follow_up returns steerRefused -> batch is deferred until parent emits done.
      let parentBusy = true;
      const acceptedParentBatches: AgentSendPromptRequest[] = [];
      agy.setHandler((req) => {
        if (req.tabSessionId === 'busy-parent-tab') {
          if (parentBusy) {
            return { ok: false, steerRefused: 'not_steerable' };
          }
          acceptedParentBatches.push(req);
          return { ok: true };
        }
        return { ok: true };
      });

      codex.setHandler((req, emitEv) => {
        setTimeout(() => {
          emitEv({ type: 'session_init', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, agyConversationId: 'cx-defer' });
          emitEv({ type: 'text_delta', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, delta: 'async result while parent busy' });
          emitEv({ type: 'done', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, exitCode: 0 });
        }, 10);
        return { ok: true };
      });

      const asyncRes = await service.delegateFromHost(
        { tabSessionId: 'busy-parent-tab', adapterId: 'agent-agy', cwd: '/tmp/project', mode: 'auto' },
        { role: 'coder', prompt: 'Run background check', waitMode: 'async' }
      );
      assert.equal(asyncRes.ok, true);

      // Wait for child completion + inbox flush attempt while parent is still busy.
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(acceptedParentBatches.length, 0, 'Busy parent must not receive interrupted prompt');
      assert.equal(
        service.getDeferredInboxCount('busy-parent-tab'),
        1,
        'Batch rejected with steerRefused must be retained in deferred queue'
      );

      // Parent turn finishes -> emits done -> deferred batch automatically redelivered with follow_up!
      parentBusy = false;
      service.onAgentEvent({
        type: 'done',
        adapterId: 'agent-agy',
        tabSessionId: 'busy-parent-tab',
        exitCode: 0,
      });
      await new Promise((r) => setTimeout(r, 40));

      assert.equal(service.getDeferredInboxCount('busy-parent-tab'), 0);
      assert.equal(acceptedParentBatches.length, 1);
      assert.equal(acceptedParentBatches[0].deliveryMode, 'follow_up');
      assert.ok(acceptedParentBatches[0].prompt.includes('async result while parent busy'));
      const parsedEnvelopes = parseTrailingEnvelopes(acceptedParentBatches[0].prompt);
      assert.ok(parsedEnvelopes && parsedEnvelopes.length === 1);

      // 2. Worker stays plan_only through initial + 2 continuations -> settled with terminalReason: 'needs_followup'.
      let planTurns = 0;
      codex.setHandler((req, emitEv) => {
        planTurns += 1;
        setTimeout(() => {
          emitEv({ type: 'session_init', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, agyConversationId: 'cx-plan-cap' });
          emitEv({
            type: 'text_delta',
            adapterId: 'agent-codex',
            tabSessionId: req.tabSessionId,
            delta: `먼저 단계 ${planTurns} 파일을 확인하겠습니다.`,
          });
          emitEv({ type: 'done', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, exitCode: 0 });
        }, 5);
        return { ok: true };
      });

      const cappedRes = await service.delegateFromHost(
        { tabSessionId: 'busy-parent-tab', adapterId: 'agent-agy', cwd: '/tmp/project', mode: 'auto' },
        { role: 'coder', prompt: 'Execute changes directly', waitMode: 'wait', timeoutMs: 5_000 }
      );
      assert.equal(cappedRes.ok, true);
      assert.equal(planTurns, 3, 'Initial turn + max 2 continuations = 3 turns');
      const taskRecord = service.listTasks({ limit: 20 }).find((t) => t.taskId === cappedRes.taskId);
      assert.ok(taskRecord);
      assert.equal(taskRecord.planOnlyContinuations, 2);
      assert.equal(taskRecord.terminalReason, 'needs_followup');
    } finally {
      await service.dispose();
    }
  });

  it('serves scoped session tools over authenticated HTTP without granting peer access to unrelated roots', async () => {
    let service!: OrchestratorCoreService;
    const { registry, agy, codex, claude } = makeHealthyRegistry((ev) => service.onAgentEvent(ev));
    service = new OrchestratorCoreService({
      adapters: registry,
      getConfig: () => ({ ...DEFAULT_ORCHESTRATOR_CONFIG, newTaskPromptMode: 'ask' }),
      stdioBridgePath: resolveBuiltStdioBridgePath(),
      watchdogSweepIntervalMs: 0,
    });
    await service.start();
    try {
      const root = { cwd: process.cwd(), mode: 'plan', adapterId: 'agent-agy' } as const;
      const caller = service.issueCallerScope({ ...root, tabSessionId: 'ux-root' });
      service.issueCallerScope({ ...root, tabSessionId: 'unlinked-root' });
      let id = 0;
      const call = async (name: string, args: Record<string, unknown>) => {
        const res = await httpPostRaw(
          service.mcpEndpointUrl,
          JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } }),
          { Authorization: 'Bearer ' + caller.token }
        );
        assert.equal(res.status, 200);
        const reply = JSON.parse(res.body).result;
        return JSON.parse(reply.content[0].text);
      };
      assert.equal((await call('get_session', { sessionId: 'self' })).session.sessionId, 'ux-root');
      assert.deepEqual((await call('list_sessions', { linkedOnly: false })).sessions, []);
      for (const name of ['get_session', 'list_events']) {
        assert.equal((await call(name, { sessionId: 'unlinked-root' })).ok, false);
      }
      assert.equal((await call('send_message', { targetSessionId: 'unlinked-root', message: 'fixture' })).ok, false);
      assert.equal((await call('search_session_transcripts', { query: 'x' })).ok, false);
      const proposal = await call('start_session', { title: 'Test offer', initiation: 'offer' });
      assert.equal(proposal.status, 'offered');
      assert.ok(proposal.proposal_id);
      assert.equal(agy.sentPrompts.length + codex.sentPrompts.length + claude.sentPrompts.length, 0);
      const pending = await call('start_session', {
        initiation: 'user_asked', title: 'Review', prompt: 'Inspect a fixture',
        background: 'Synthetic fixture only. '.repeat(5), targetAdapter: 'agent-claude',
      });
      assert.equal(pending.status, 'offered', 'an agent label is not proof of user consent');
      assert.ok(pending.proposal_id);
      assert.equal(agy.sentPrompts.length + codex.sentPrompts.length + claude.sentPrompts.length, 0);
      const selected = service.ux.snapshot('ux-root').offers.find(item => item.proposal_id === pending.proposal_id);
      assert.equal(selected?.preview?.prompt, 'Inspect a fixture');
      assert.equal(selected?.targetAdapter, 'agent-claude');
      const decision = { parentSessionId: 'ux-root', proposal_id: pending.proposal_id, decision: 'accept' as const };
      assert.equal((await service.ux.side.decide({ ...decision, parentSessionId: 'unlinked-root' })).ok, false);
      const started = await service.ux.side.decide(decision);
      assert.equal((await service.ux.side.decide(decision)).ok, false);
      assert.equal(started.status, 'started', JSON.stringify(started));
      assert.ok(started.childSessionId);
      assert.equal((await call('get_session', { sessionId: started.childSessionId })).session.parentSessionId, 'ux-root');
      assert.equal(claude.sentPrompts.length, 1);
      assert.equal(codex.sentPrompts.length + agy.sentPrompts.length, 0);
    } finally {
      await service.dispose();
    }
  });

  it('does not count peer queue acceptance as delivery: an authorized recipient must release and start a turn', { timeout: 5000 }, async () => {
    let service!: OrchestratorCoreService;
    const { registry, claude } = makeHealthyRegistry((ev) => service.onAgentEvent(ev));
    const sent = new Promise<AgentSendPromptRequest>((resolve) => {
      claude.setHandler((request) => { resolve(request); return { ok: true }; });
    });
    service = new OrchestratorCoreService({
      adapters: registry,
      getConfig: () => ({ ...DEFAULT_ORCHESTRATOR_CONFIG, peerMessagePolicy: 'hold' }),
      stdioBridgePath: resolveBuiltStdioBridgePath(),
      watchdogSweepIntervalMs: 0, inboxBatchDelayMs: 0, inboxMaxBatchWaitMs: 0,
    });
    await service.start();
    try {
      const workspace = { cwd: process.cwd(), mode: 'plan' } as const;
      const caller = service.issueCallerScope({ ...workspace, tabSessionId: 'peer-a', adapterId: 'agent-agy' });
      service.issueCallerScope({ ...workspace, tabSessionId: 'peer-b', adapterId: 'agent-claude' });
      assert.equal(service.ux.link('peer-a', 'peer-b', true).ok, true);
      const response = await httpPostRaw(service.mcpEndpointUrl, JSON.stringify({
        jsonrpc: '2.0', id: 53, method: 'tools/call',
        params: { name: 'send_message', arguments: { targetSessionId: 'peer-b', message: '/compact fixture', hold: false } },
      }), { Authorization: 'Bearer ' + caller.token });
      assert.equal(response.status, 200);
      const result = JSON.parse(JSON.parse(response.body).result.content[0].text);
      assert.equal(result.receipt.hold, 'held');
      assert.equal(service.ux.snapshot('peer-a').holds.length, 0);
      assert.equal(service.ux.snapshot('peer-b').holds[0].messageId, result.messageId);
      assert.equal(claude.sentPrompts.length, 0);
      assert.equal(service.ux.peers.decideHold('peer-b', result.messageId, 'release').ok, true);
      const received = await sent;
      assert.equal(received.tabSessionId, 'peer-b');
      assert.equal(parseTrailingEnvelope(received.prompt)?.origin, 'peer');
      assert.ok(!received.prompt.startsWith('/'));
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(service.ux.snapshot('peer-a').receipts[0].status, 'queued');
      service.onAgentEvent({ type: 'turn_state', phase: 'started', tabSessionId: 'peer-b', adapterId: 'agent-claude' });
      assert.equal(service.ux.snapshot('peer-a').receipts[0].status, 'delivered');
      assert.equal(claude.sentPrompts.length, 1);
    } finally {
      await service.dispose();
    }
  });

  it('enforces cross-session scoping on list_tasks, task_status, and task_cancel while preserving subtree visibility and root prompt guidance (Bug 1 & prompt bonus)', async () => {
    let service!: OrchestratorCoreService;
    const { registry, codex, claude } = makeHealthyRegistry((ev) => service.onAgentEvent(ev));

    service = new OrchestratorCoreService({
      adapters: registry,
      getConfig: () => ({ ...DEFAULT_ORCHESTRATOR_CONFIG }),
      stdioBridgePath: resolveBuiltStdioBridgePath(),
      watchdogSweepIntervalMs: 0,
      inboxBatchDelayMs: 10,
      inboxMaxBatchWaitMs: 30,
    });
    await service.start();

    try {
      // Keep child tasks running until explicitly cancelled so we can verify cancel isolation too
      codex.setHandler(() => ({ ok: true }));
      claude.setHandler(() => ({ ok: true }));

      // Verify root vs child systemPromptAppend guidance
      const rootInjection = service.prepareSessionInjection({
        tabSessionId: 'session-A',
        adapterId: 'agent-agy',
        cwd: '/tmp/project',
        mode: 'auto',
      });
      assert.ok(rootInjection);
      assert.ok(
        rootInjection.systemPromptAppend?.includes('delegate_parallel(tasks=[')
      );
      assert.ok(
        rootInjection.systemPromptAppend?.includes(
          'Start immediately with the final deliverable itself'
        ) &&
          rootInjection.systemPromptAppend?.includes(
            'never mention internal workers, delegation steps, worker comparisons, or model names unless the user explicitly asks.'
          )
      );

      const childInjection = service.prepareSessionInjection({
        tabSessionId: 'child-session-X',
        adapterId: 'agent-codex',
        cwd: '/tmp/project',
        mode: 'auto',
        delegatedFrom: {
          taskId: 'task-parent-1',
          parentSessionId: 'session-A',
          parentAdapterId: 'agent-agy',
          parentMode: 'auto',
          role: 'coder',
          depth: 1,
          maxDepth: 3,
          isUnattended: true,
          priority: 'work',
        },
      });
      assert.ok(childInjection);
      assert.ok(childInjection.systemPromptAppend.includes('You are executing delegated task "task-parent-1"'));
      assert.equal(
        childInjection.systemPromptAppend.includes('When synthesizing delegated results for the user'),
        false,
        'Root-only synthesis rule must not be appended to delegated child workers'
      );

      const scopeA = service.issueCallerScope({
        tabSessionId: 'session-A',
        adapterId: 'agent-agy',
        cwd: '/tmp/project',
        mode: 'auto',
      });
      const scopeB = service.issueCallerScope({
        tabSessionId: 'session-B',
        adapterId: 'agent-claude',
        cwd: '/tmp/project',
        mode: 'auto',
      });
      const mcpUrl = service.mcpEndpointUrl;
      const callMcp = async (token: string, id: number, name: string, args: Record<string, unknown>) => {
        const res = await httpPostRaw(
          mcpUrl,
          JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
          { Authorization: `Bearer ${token}` }
        );
        assert.equal(res.status, 200);
        const rpc = JSON.parse(res.body);
        return {
          isError: Boolean(rpc.result?.isError),
          data: JSON.parse(rpc.result.content[0].text),
        };
      };

      // Session A spawns taskA1 and sibling taskA1b; taskA1 spawns grandchild taskA2; Session B spawns taskB1
      const resA1 = await callMcp(scopeA.token, 1, 'delegate_task', {
        role: 'coder',
        prompt: 'A1 task',
        waitMode: 'async',
      });
      const resA1b = await callMcp(scopeA.token, 2, 'delegate_task', {
        role: 'reviewer',
        prompt: 'A1b sibling task',
        waitMode: 'async',
      });
      const resB1 = await callMcp(scopeB.token, 3, 'delegate_task', {
        role: 'coder',
        prompt: 'B1 secret task',
        waitMode: 'async',
      });
      assert.equal(resA1.data.ok, true);
      assert.equal(resA1b.data.ok, true);
      assert.equal(resB1.data.ok, true);

      const childA1Scope = service.issueCallerScope({
        tabSessionId: resA1.data.childSessionId,
        adapterId: 'agent-codex',
        cwd: '/tmp/project',
        mode: 'auto',
        depth: 1,
        maxDepth: 3,
        parentTaskId: resA1.data.taskId,
      });
      const resA2 = await callMcp(childA1Scope.token, 4, 'delegate_task', {
        role: 'reviewer',
        prompt: 'A2 grandchild task',
        waitMode: 'async',
      });
      assert.equal(resA2.data.ok, true);

      // 1. list_tasks without filter: Session A sees A1, A1b, A2 (subtree) and NEVER B1
      const listA = await callMcp(scopeA.token, 5, 'list_tasks', {});
      assert.equal(listA.isError, false);
      const idsA = (listA.data.tasks as Array<{ taskId: string }>).map((t) => t.taskId).sort();
      assert.deepEqual(idsA, [resA1.data.taskId, resA1b.data.taskId, resA2.data.taskId].sort());

      // 2. list_tasks with spoofed cross-session parentSessionId='session-B': returns empty []
      const listASpoof = await callMcp(scopeA.token, 6, 'list_tasks', { parentSessionId: 'session-B' });
      assert.equal(listASpoof.isError, false);
      assert.deepEqual(listASpoof.data.tasks, []);

      // 3. list_tasks with valid subtree parentSessionId (childA1): returns [A2]
      const listASubtree = await callMcp(scopeA.token, 7, 'list_tasks', {
        parentSessionId: resA1.data.childSessionId,
      });
      assert.deepEqual(
        (listASubtree.data.tasks as Array<{ taskId: string }>).map((t) => t.taskId),
        [resA2.data.taskId]
      );

      // 4. Worker childA1 sees itself (A1) + its child (A2), NOT sibling A1b and NOT B1
      const listChildA1 = await callMcp(childA1Scope.token, 8, 'list_tasks', {});
      const idsChildA1 = (listChildA1.data.tasks as Array<{ taskId: string }>).map((t) => t.taskId).sort();
      assert.deepEqual(idsChildA1, [resA1.data.taskId, resA2.data.taskId].sort());

      // 5. Cross-session task_status / task_cancel MUST fail with Task not found and NOT cancel B1
      const statusBFromA = await callMcp(scopeA.token, 9, 'task_status', { taskId: resB1.data.taskId });
      assert.equal(statusBFromA.isError, true);
      assert.equal(statusBFromA.data.ok, false);
      assert.match(statusBFromA.data.error, /Task not found/);

      const cancelBFromA = await callMcp(scopeA.token, 10, 'task_cancel', {
        taskId: resB1.data.taskId,
        reason: 'cross-session attack',
      });
      assert.equal(cancelBFromA.isError, true);
      assert.equal(cancelBFromA.data.ok, false);
      assert.match(cancelBFromA.data.error, /Task not found/);

      // Verify B1 is still intact via Session B
      const statusBFromB = await callMcp(scopeB.token, 11, 'task_status', { taskId: resB1.data.taskId });
      assert.equal(statusBFromB.isError, false);
      assert.equal(statusBFromB.data.ok, true);
      assert.notEqual(statusBFromB.data.task.status, 'cancelled');

      // 6. Session A CAN inspect & cancel its own grandchild A2
      const statusA2FromA = await callMcp(scopeA.token, 12, 'task_status', { taskId: resA2.data.taskId });
      assert.equal(statusA2FromA.isError, false);
      assert.equal(statusA2FromA.data.task.taskId, resA2.data.taskId);

      const cancelA2FromA = await callMcp(scopeA.token, 13, 'task_cancel', { taskId: resA2.data.taskId });
      assert.equal(cancelA2FromA.isError, false);
      assert.equal(cancelA2FromA.data.ok, true);

      // 7. Internal Host UI service.listTasks() still sees all tasks across sessions
      const hostAllIds = service.listTasks({ limit: 50 }).map((t) => t.taskId);
      assert.ok(hostAllIds.includes(resA1.data.taskId));
      assert.ok(hostAllIds.includes(resB1.data.taskId));
    } finally {
      await service.dispose();
    }
  });

  it('captures Codex plan_proposed events into task outputBuffer/preview/watchdog without returning empty responses (Bug 3)', async () => {
    let service!: OrchestratorCoreService;
    const { registry, codex, claude } = makeHealthyRegistry((ev) => service.onAgentEvent(ev));

    service = new OrchestratorCoreService({
      adapters: registry,
      getConfig: () => ({ ...DEFAULT_ORCHESTRATOR_CONFIG }),
      stdioBridgePath: resolveBuiltStdioBridgePath(),
      watchdogSweepIntervalMs: 0,
      inboxBatchDelayMs: 10,
      inboxMaxBatchWaitMs: 30,
    });
    await service.start();

    try {
      // 1. Codex plan-mode worker emits ONLY `plan_proposed` (plus duplicate) and NO `text_delta`
      codex.setHandler((req, emitEv) => {
        setTimeout(() => {
          emitEv({ type: 'session_init', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, agyConversationId: 'cx-plan-1' });
          emitEv({
            type: 'plan_proposed',
            adapterId: 'agent-codex',
            tabSessionId: req.tabSessionId,
            plan: '## Architecture Plan\n1. Add scoping guard\n2. Add SSE keepalive',
          });
          // Duplicate plan_proposed with identical text must not duplicate buffer
          emitEv({
            type: 'plan_proposed',
            adapterId: 'agent-codex',
            tabSessionId: req.tabSessionId,
            plan: '## Architecture Plan\n1. Add scoping guard\n2. Add SSE keepalive',
          });
          emitEv({ type: 'done', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, exitCode: 0 });
        }, 5);
        return { ok: true };
      });

      const planOnlyRes = await service.delegateFromHost(
        { tabSessionId: 'plan-parent-tab', adapterId: 'agent-agy', cwd: '/tmp/project', mode: 'plan' },
        { role: 'coder', prompt: 'Propose refactoring plan', mode: 'plan', waitMode: 'wait', timeoutMs: 5_000 }
      );
      assert.equal(planOnlyRes.ok, true);
      assert.equal(planOnlyRes.output, '## Architecture Plan\n1. Add scoping guard\n2. Add SSE keepalive');
      assert.equal(planOnlyRes.partialOutput, '## Architecture Plan\n1. Add scoping guard\n2. Add SSE keepalive');

      // 2. Existing text_delta followed by plan_proposed appends with `\n\n` separator
      codex.setHandler((req, emitEv) => {
        setTimeout(() => {
          emitEv({ type: 'text_delta', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, delta: 'Summary note.' });
          emitEv({ type: 'plan_proposed', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, plan: 'Step 1: Implement' });
          emitEv({ type: 'done', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, exitCode: 0 });
        }, 5);
        return { ok: true };
      });

      const combinedRes = await service.delegateFromHost(
        { tabSessionId: 'plan-parent-tab', adapterId: 'agent-agy', cwd: '/tmp/project', mode: 'plan' },
        { role: 'coder', prompt: 'Summarize and propose plan', mode: 'plan', waitMode: 'wait', timeoutMs: 5_000 }
      );
      assert.equal(combinedRes.ok, true);
      assert.equal(combinedRes.output, 'Summary note.\n\nStep 1: Implement');

      // 3. Exposure guard: after plan_proposed sets exposure.textEmitted=true, mid-turn usage_limit must NOT hop (RouteVerdict::Stay)
      const claudeBefore = claude.sentPrompts.length;
      codex.setHandler((req, emitEv) => {
        setTimeout(() => {
          emitEv({ type: 'plan_proposed', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, plan: 'Partial plan emitted' });
          emitEv({
            type: 'done',
            adapterId: 'agent-codex',
            tabSessionId: req.tabSessionId,
            exitCode: 1,
            error: 'usage limit reached after plan',
            errorClass: 'usage_limit',
          });
        }, 5);
        return { ok: true };
      });
      const stayAfterPlan = await service.delegateFromHost(
        { tabSessionId: 'plan-parent-tab', adapterId: 'agent-agy', cwd: '/tmp/project', mode: 'plan' },
        { role: 'coder', prompt: 'Plan with late quota hit', mode: 'plan', waitMode: 'wait', timeoutMs: 5_000 }
      );
      assert.equal(stayAfterPlan.ok, false);
      assert.equal(claude.sentPrompts.length, claudeBefore, 'Must not hop after plan_proposed marked textEmitted');
    } finally {
      await service.dispose();
    }
  });

  it('supports solo/efficiency/performance/+moonshot injection and safe CLI_CHECK probing', async () => {
    let serviceRef: OrchestratorCoreService | null = null;
    const { agy, claude, codex, registry } = makeHealthyRegistry((ev) => serviceRef?.onAgentEvent(ev));

    // Simulate agent-codex uninstalled (`미설치`) in a later check
    let codexVersion = '0.9.1';
    codex.service.getRuntimeInfo = () => ({
      appVersion: '0.1.3',
      cliVersion: codexVersion,
      hostname: 'localhost',
      email: null,
      planTier: null,
    });
    assert.ok(agy && claude);

    let cfg: OrchestratorPluginConfig = { ...DEFAULT_ORCHESTRATOR_CONFIG };
    const service = new OrchestratorCoreService({
      adapters: registry,
      getConfig: () => cfg,
      stdioBridgePath: resolveBuiltStdioBridgePath(),
    });
    serviceRef = service;
    await service.start();

    try {
      // 1. solo mode -> returns null for root session (zero MCP overhead!)
      cfg = { ...DEFAULT_ORCHESTRATOR_CONFIG, orchestrationMode: 'solo' };
      const soloInj = service.prepareSessionInjection({
        tabSessionId: 'tab-solo',
        adapterId: 'agent-agy',
        cwd: '/tmp/ws',
        mode: 'auto',
      });
      assert.equal(soloInj, null);

      // 2. efficiency mode (default) -> injects Astra x2 guidance + zero-preamble meta guard
      cfg = { ...DEFAULT_ORCHESTRATOR_CONFIG, orchestrationMode: 'efficiency', moonshotBoost: false };
      const effInj = service.prepareSessionInjection({
        tabSessionId: 'tab-eff',
        adapterId: 'agent-agy',
        cwd: '/tmp/ws',
        mode: 'auto',
      });
      assert.ok(effInj);
      assert.ok((effInj.systemPromptAppend ?? '').length < 1000, 'systemPromptAppend should stay compact');
      assert.match(effInj.systemPromptAppend ?? '', /Start immediately with the final deliverable/);
      assert.match(effInj.turnDirective ?? '', /Active Mode: EFFICIENCY/);
      assert.equal((effInj.turnDirective ?? '').includes('Moonshot Boost'), false);

      // 3. performance + moonshotBoost -> keeps systemPromptAppend cache-invariant and delivers mode/Moonshot via turnDirective
      cfg = { ...DEFAULT_ORCHESTRATOR_CONFIG, orchestrationMode: 'performance', moonshotBoost: true };
      const perfMoonInj = service.prepareSessionInjection({
        tabSessionId: 'tab-perf',
        adapterId: 'agent-agy',
        cwd: '/tmp/ws',
        mode: 'auto',
      });
      assert.ok(perfMoonInj);
      assert.equal(perfMoonInj.systemPromptAppend, effInj.systemPromptAppend);
      assert.match(perfMoonInj.turnDirective ?? '', /Active Mode: PERFORMANCE/);
      assert.match(perfMoonInj.turnDirective ?? '', /Moonshot Boost is ON/);
      assert.match(perfMoonInj.turnDirective ?? '', /bug-audit/);

      // 4. CLI_CHECK with all 3 installed -> activeRecipeId = performance_3way
      const checkAll = await service.checkCliConnections();
      assert.deepEqual(checkAll.installedIds, ['agent-agy', 'agent-claude', 'agent-codex']);
      assert.equal(checkAll.activeRecipeId, 'performance_3way');
      assert.equal(checkAll.adapters.length, 4);
      assert.equal(checkAll.adapters.find(a => a.adapterId === 'agent-pi')?.installed, false);
      assert.equal(checkAll.adapters.filter(a => a.adapterId !== 'agent-pi').every(a => a.installed && a.modelCount > 0), true);

      // 5. CLI_CHECK when codex reports `미설치` -> automatically falls back to performance_opus (Opus x2)!
      codexVersion = '미설치';
      const checkNoCodex = await service.checkCliConnections();
      assert.deepEqual(checkNoCodex.installedIds, ['agent-agy', 'agent-claude']);
      assert.equal(checkNoCodex.activeRecipeId, 'performance_opus');

      // Also verify QuotaRouter automatically skips uninstalled codex and routes coder -> Claude Opus!
      const routeNoCodex = service.previewRoute({ role: 'coder' });
      assert.equal(routeNoCodex.ok, true);
      assert.equal(routeNoCodex.selected?.adapterId, 'agent-claude');
      assert.equal(routeNoCodex.selected?.model, 'opus');
    } finally {
      await service.dispose();
    }
  });

  it('executes delegate_parallel truly concurrently, enforces batch security, calibrates mode effort, and supports wait_tasks', async () => {
    const startTimes: number[] = [];
    const seenEfforts: string[] = [];
    let serviceRef: OrchestratorCoreService | null = null;

    const { registry, codex } = makeHealthyRegistry((ev) => serviceRef?.onAgentEvent(ev));
    codex.setHandler(async (req) => {
      startTimes.push(Date.now());
      seenEfforts.push(req.effort || '');
      setTimeout(() => {
        serviceRef?.onAgentEvent({
          type: 'tool_use',
          tabSessionId: req.tabSessionId,
          tool: { id: `t-${req.tabSessionId}`, name: 'Edit', status: 'running' },
        });
        serviceRef?.onAgentEvent({
          type: 'text_delta',
          tabSessionId: req.tabSessionId,
          delta: `DONE:${req.prompt}`,
        });
        serviceRef?.onAgentEvent({
          type: 'done',
          tabSessionId: req.tabSessionId,
          exitCode: 0,
        });
      }, 120);
      return { ok: true };
    });

    let cfg: OrchestratorPluginConfig = {
      ...DEFAULT_ORCHESTRATOR_CONFIG,
      orchestrationMode: 'efficiency',
    };
    const service = new OrchestratorCoreService({
      adapters: registry,
      getConfig: () => cfg,
      stdioBridgePath: resolveBuiltStdioBridgePath(),
    });
    serviceRef = service;
    await service.start();

    try {
      const scope = service.issueCallerScope({
        tabSessionId: 'parallel-parent',
        adapterId: 'agent-agy',
        cwd: '/tmp/ws',
        mode: 'auto',
      });
      const auth = { Authorization: `Bearer ${scope.token}` };

      // 1. delegate_parallel launches 2 tasks concurrently in ONE MCP call (~120ms, NOT ~240ms)
      const t0 = Date.now();
      const batchRes = await httpPostRaw(
        service.mcpEndpointUrl,
        JSON.stringify({
          jsonrpc: '2.0',
          id: 901,
          method: 'tools/call',
          params: {
            name: 'delegate_parallel',
            arguments: {
              tasks: [
                { role: 'coder', title: 'mod-a', prompt: 'build module A' },
                { role: 'coder', title: 'mod-b', prompt: 'build module B' },
              ],
              waitMode: 'wait',
            },
          },
        }),
        auth
      );
      const wallMs = Date.now() - t0;
      assert.equal(batchRes.status, 200);
      const batchData = JSON.parse(JSON.parse(batchRes.body).result.content[0].text);
      assert.equal(batchData.ok, true);
      assert.equal(batchData.total, 2);
      assert.equal(batchData.succeeded, 2);
      assert.equal(startTimes.length, 2);
      assert.ok(
        Math.abs(startTimes[1]! - startTimes[0]!) < 80,
        `Expected concurrent dispatch (<80ms delta), got ${Math.abs(startTimes[1]! - startTimes[0]!)}ms`
      );
      assert.ok(wallMs < 230, `Expected parallel wall clock (<230ms), got ${wallMs}ms`);
      // efficiency mode calibrates default worker effort to 'medium' instead of 'xhigh'
      assert.deepEqual(seenEfforts, ['medium', 'medium']);

      // toolCallCount exposed on task records
      const listed = service.listTasks({ parentSessionId: 'parallel-parent' });
      assert.equal(listed.length, 2);
      assert.equal(listed.every((t) => t.toolCallCount === 1), true);

      // 2. Batch security gate blocks mode escalation inside delegate_parallel
      const escRes = await httpPostRaw(
        service.mcpEndpointUrl,
        JSON.stringify({
          jsonrpc: '2.0',
          id: 902,
          method: 'tools/call',
          params: {
            name: 'delegate_parallel',
            arguments: {
              tasks: [
                { role: 'coder', prompt: 'safe task' },
                { role: 'coder', prompt: 'escalated task', mode: 'turbo' },
              ],
            },
          },
        }),
        auth
      );
      const escOuter = JSON.parse(escRes.body).result;
      assert.equal(escOuter.isError, true);
      assert.equal(JSON.parse(escOuter.content[0].text).errorCode, 'forbidden_tool');

      // 3. delegate_parallel (async) + wait_tasks settles cleanly in one blocking call
      cfg = { ...DEFAULT_ORCHESTRATOR_CONFIG, orchestrationMode: 'performance' };
      const asyncRes = await httpPostRaw(
        service.mcpEndpointUrl,
        JSON.stringify({
          jsonrpc: '2.0',
          id: 903,
          method: 'tools/call',
          params: {
            name: 'delegate_parallel',
            arguments: {
              tasks: [
                { role: 'coder', prompt: 'async task 1' },
                { role: 'coder', prompt: 'async task 2' },
              ],
              waitMode: 'async',
            },
          },
        }),
        auth
      );
      const asyncData = JSON.parse(JSON.parse(asyncRes.body).result.content[0].text);
      assert.equal(asyncData.ok, true);
      const ids = asyncData.results.map((r: { taskId: string }) => r.taskId);
      assert.equal(ids.length, 2);

      const waitRes = await httpPostRaw(
        service.mcpEndpointUrl,
        JSON.stringify({
          jsonrpc: '2.0',
          id: 904,
          method: 'tools/call',
          params: {
            name: 'wait_tasks',
            arguments: { taskIds: ids, mode: 'all', timeoutMs: 5_000 },
          },
        }),
        auth
      );
      const waitData = JSON.parse(JSON.parse(waitRes.body).result.content[0].text);
      assert.equal(waitData.ok, true);
      assert.equal(waitData.allSettled, true);
      assert.equal(waitData.timedOut, false);
      assert.equal(waitData.tasks.length, 2);
      assert.equal(waitData.tasks.every((t: { status: string }) => t.status === 'completed'), true);
      // performance mode calibrates default worker effort to 'high'
      assert.deepEqual(seenEfforts.slice(-2), ['high', 'high']);

      // 4. Compact orchestrator_capabilities includes orchestrationMode and trims payload cleanly
      const capRes = await httpPostRaw(
        service.mcpEndpointUrl,
        JSON.stringify({
          jsonrpc: '2.0',
          id: 905,
          method: 'tools/call',
          params: { name: 'orchestrator_capabilities', arguments: {} },
        }),
        auth
      );
      const capData = JSON.parse(JSON.parse(capRes.body).result.content[0].text);
      assert.equal(capData.ok, true);
      assert.equal(capData.orchestrationMode, 'performance');
      assert.ok(capData.tools.includes('delegate_parallel'));
      assert.ok(capData.tools.includes('wait_tasks'));
    } finally {
      await service.dispose();
    }
  });

  it('isolates orchestrationMode and moonshotBoost per tabSessionId without mutating global config or sibling sessions', async () => {
    const seenEffortsByPrompt = new Map<string, string>();
    let serviceRef: OrchestratorCoreService | null = null;

    const { registry, codex } = makeHealthyRegistry((ev) => serviceRef?.onAgentEvent(ev));
    codex.setHandler(async (req) => {
      seenEffortsByPrompt.set(req.prompt, req.effort || '');
      setTimeout(() => {
        serviceRef?.onAgentEvent({
          type: 'tool_use',
          tabSessionId: req.tabSessionId,
          tool: { id: `t-${req.tabSessionId}`, name: 'Edit', status: 'running' },
        });
        serviceRef?.onAgentEvent({
          type: 'text_delta',
          tabSessionId: req.tabSessionId,
          delta: `OK:${req.prompt}`,
        });
        serviceRef?.onAgentEvent({
          type: 'done',
          tabSessionId: req.tabSessionId,
          exitCode: 0,
        });
      }, 40);
      return { ok: true };
    });

    // Global default stays `efficiency` with moonshot OFF throughout the entire test
    const cfg: OrchestratorPluginConfig = {
      ...DEFAULT_ORCHESTRATOR_CONFIG,
      orchestrationMode: 'efficiency',
      moonshotBoost: false,
    };
    const service = new OrchestratorCoreService({
      adapters: registry,
      getConfig: () => cfg,
      stdioBridgePath: resolveBuiltStdioBridgePath(),
    });
    serviceRef = service;
    await service.start();

    try {
      // 1. Session A overrides to `solo`, Session B stays `efficiency`, Session C overrides to `performance + moonshot`
      const soloInj = service.prepareSessionInjection({
        tabSessionId: 'sess-solo',
        adapterId: 'agent-agy',
        cwd: '/tmp/ws',
        mode: 'auto',
        orchestrationMode: 'solo',
        moonshotBoost: false,
      });
      const effInj = service.prepareSessionInjection({
        tabSessionId: 'sess-eff',
        adapterId: 'agent-agy',
        cwd: '/tmp/ws',
        mode: 'auto',
        orchestrationMode: 'efficiency',
        moonshotBoost: false,
      });
      const perfInj = service.prepareSessionInjection({
        tabSessionId: 'sess-perf',
        adapterId: 'agent-agy',
        cwd: '/tmp/ws',
        mode: 'auto',
        orchestrationMode: 'performance',
        moonshotBoost: true,
      });

      assert.equal(soloInj, null, 'solo session must receive zero MCP injection even when global mode is efficiency');
      assert.ok(effInj);
      assert.match(effInj.turnDirective ?? '', /Active Mode: EFFICIENCY/);
      assert.equal((effInj.turnDirective ?? '').includes('Moonshot Boost'), false);
      assert.ok(perfInj);
      assert.equal(perfInj.systemPromptAppend, effInj.systemPromptAppend);
      assert.match(perfInj.turnDirective ?? '', /Active Mode: PERFORMANCE/);
      assert.match(perfInj.turnDirective ?? '', /Moonshot Boost is ON/);

      // Snapshot keeps global default untouched while tracking per-session overrides
      const snap = service.getStatusSnapshot();
      assert.equal(snap.orchestrationMode, 'efficiency');
      assert.equal(snap.moonshotBoost, false);
      assert.equal(snap.sessionModes?.['sess-solo']?.orchestrationMode, 'solo');
      assert.equal(snap.sessionModes?.['sess-eff']?.orchestrationMode, 'efficiency');
      assert.equal(snap.sessionModes?.['sess-perf']?.orchestrationMode, 'performance');
      assert.equal(snap.sessionModes?.['sess-perf']?.moonshotBoost, true);

      // 2. Concurrent delegations from Session B (`efficiency`) and Session C (`performance`) calibrate effort independently
      const effAuth = { Authorization: effInj.mcpServer.http!.headers!.Authorization! };
      const perfAuth = { Authorization: perfInj.mcpServer.http!.headers!.Authorization! };

      const [effRes, perfRes, effCapRes, perfCapRes] = await Promise.all([
        httpPostRaw(
          service.mcpEndpointUrl,
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1001,
            method: 'tools/call',
            params: {
              name: 'delegate_task',
              arguments: { role: 'coder', prompt: 'from-eff-session', waitMode: 'wait' },
            },
          }),
          effAuth
        ),
        httpPostRaw(
          service.mcpEndpointUrl,
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1002,
            method: 'tools/call',
            params: {
              name: 'delegate_task',
              arguments: { role: 'coder', prompt: 'from-perf-session', waitMode: 'wait' },
            },
          }),
          perfAuth
        ),
        httpPostRaw(
          service.mcpEndpointUrl,
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1003,
            method: 'tools/call',
            params: { name: 'orchestrator_capabilities', arguments: {} },
          }),
          effAuth
        ),
        httpPostRaw(
          service.mcpEndpointUrl,
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1004,
            method: 'tools/call',
            params: { name: 'orchestrator_capabilities', arguments: {} },
          }),
          perfAuth
        ),
      ]);

      assert.equal(effRes.status, 200);
      assert.equal(perfRes.status, 200);
      assert.equal(seenEffortsByPrompt.get('from-eff-session'), 'medium');
      assert.equal(seenEffortsByPrompt.get('from-perf-session'), 'high');

      const effCap = JSON.parse(JSON.parse(effCapRes.body).result.content[0].text);
      const perfCap = JSON.parse(JSON.parse(perfCapRes.body).result.content[0].text);
      assert.equal(effCap.orchestrationMode, 'efficiency');
      assert.equal(effCap.moonshotBoost, false);
      assert.equal(perfCap.orchestrationMode, 'performance');
      assert.equal(perfCap.moonshotBoost, true);

      // 3. Switching ONLY Session B to `solo` revokes Session B's MCP token while Session C remains fully active
      service.setSessionMode('sess-eff', { orchestrationMode: 'solo' });
      const revokedEffPing = await httpPostRaw(
        service.mcpEndpointUrl,
        JSON.stringify({ jsonrpc: '2.0', id: 1005, method: 'ping' }),
        effAuth
      );
      assert.equal(revokedEffPing.status, 401, 'revoked solo session token must fail with 401');

      const stillAlivePerfPing = await httpPostRaw(
        service.mcpEndpointUrl,
        JSON.stringify({ jsonrpc: '2.0', id: 1006, method: 'ping' }),
        perfAuth
      );
      assert.equal(stillAlivePerfPing.status, 200, 'sibling session token must remain unaffected');

      // 4. Clearing session mode removes its override cleanly
      service.clearSessionMode('sess-solo');
      assert.equal(service.getStatusSnapshot().sessionModes?.['sess-solo'], undefined);

      // 5. Global `performance_opus` recipe must NOT hijack an `efficiency`-overridden session's coder route
      const opusCfg: OrchestratorPluginConfig = {
        ...DEFAULT_ORCHESTRATOR_CONFIG,
        orchestrationMode: 'performance',
        recipePreset: 'performance_opus',
      };
      const opusService = new OrchestratorCoreService({
        adapters: registry,
        getConfig: () => opusCfg,
        stdioBridgePath: resolveBuiltStdioBridgePath(),
      });
      await opusService.start();
      try {
        const effRoute = opusService.previewRoute({ role: 'coder', orchestrationMode: 'efficiency' });
        const perfRoute = opusService.previewRoute({ role: 'coder', orchestrationMode: 'performance' });
        assert.equal(effRoute.ok, true);
        assert.equal(effRoute.selected?.adapterId, 'agent-codex');
        assert.equal(perfRoute.ok, true);
        assert.equal(perfRoute.selected?.adapterId, 'agent-claude');

        const effPrompt = opusService.prepareSessionInjection({
          tabSessionId: 'sess-eff-in-opus-global',
          adapterId: 'agent-agy',
          cwd: '/tmp/ws',
          mode: 'auto',
          orchestrationMode: 'efficiency',
        });
        assert.ok(effPrompt);
        assert.match(effPrompt.turnDirective ?? '', /Active Mode: EFFICIENCY/);
        assert.equal((effPrompt.turnDirective ?? '').includes('Opus x2'), false);
      } finally {
        await opusService.dispose();
      }
    } finally {
      await service.dispose();
    }
  });

  it('keeps prompt prefix and MCP token stable across mode switches and lazy-loads auxiliary orchestrator tools', async () => {
    const { registry } = makeHealthyRegistry(() => {});
    const service = new OrchestratorCoreService({
      adapters: registry,
      getConfig: () => ({ ...DEFAULT_ORCHESTRATOR_CONFIG, orchestrationMode: 'efficiency' }),
      stdioBridgePath: resolveBuiltStdioBridgePath(),
    });
    await service.start();
    try {
      const eff = service.prepareSessionInjection({
        tabSessionId: 'sess-cache-lazy',
        adapterId: 'agent-agy',
        cwd: '/tmp/ws',
        mode: 'auto',
        orchestrationMode: 'efficiency',
        moonshotBoost: false,
      });
      assert.ok(eff);
      const perf = service.prepareSessionInjection({
        tabSessionId: 'sess-cache-lazy',
        adapterId: 'agent-agy',
        cwd: '/tmp/ws',
        mode: 'auto',
        orchestrationMode: 'performance',
        moonshotBoost: true,
      });
      assert.ok(perf);
      // Same systemPromptAppend + same Bearer token -> zero ACP reconnect & zero prefix cache reset
      assert.equal(perf.systemPromptAppend, eff.systemPromptAppend);
      assert.equal(perf.mcpServer.http?.headers?.Authorization, eff.mcpServer.http?.headers?.Authorization);
      assert.match(perf.turnDirective ?? '', /Active Mode: PERFORMANCE/);
      assert.match(perf.turnDirective ?? '', /Moonshot Boost is ON/);

      const auth = { Authorization: eff.mcpServer.http!.headers!.Authorization! };
      // Root session starts with 7 core tools instead of all 14
      const initialListRes = await httpPostRaw(
        service.mcpEndpointUrl,
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        auth
      );
      const initialNames = JSON.parse(initialListRes.body).result.tools.map((t: { name: string }) => t.name);
      assert.deepEqual(initialNames, [
        'delegate_task',
        'delegate_parallel',
        'wait_tasks',
        'task_status',
        'task_cancel',
        'send_message',
        'load_orchestrator_tools',
      ]);

      // Calling load_orchestrator_tools reveals session tools and returns their schemas
      const loadRes = await httpPostRaw(
        service.mcpEndpointUrl,
        JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'load_orchestrator_tools', arguments: { group: 'sessions' } },
        }),
        auth
      );
      const loadPayload = JSON.parse(JSON.parse(loadRes.body).result.content[0].text);
      assert.equal(loadPayload.ok, true);
      assert.ok(loadPayload.loaded.includes('start_session'));
      assert.ok(loadPayload.loaded.includes('list_sessions'));

      const expandedListRes = await httpPostRaw(
        service.mcpEndpointUrl,
        JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
        auth
      );
      const expandedNames = JSON.parse(expandedListRes.body).result.tools.map((t: { name: string }) => t.name);
      assert.ok(expandedNames.includes('start_session'));
      assert.ok(expandedNames.includes('search_session_transcripts'));
      assert.equal(expandedNames.includes('orchestrator_capabilities'), false);

      // Leaf delegated worker (depth === maxDepth) exposes only 2 minimal tools
      const leaf = service.prepareSessionInjection({
        tabSessionId: 'sess-leaf-worker',
        adapterId: 'agent-agy',
        cwd: '/tmp/ws',
        mode: 'auto',
        delegatedFrom: {
          taskId: 'task-leaf-1',
          parentSessionId: 'sess-cache-lazy',
          parentAdapterId: 'agent-agy',
          parentMode: 'auto',
          role: 'coder',
          depth: 3,
          maxDepth: 3,
          isUnattended: true,
          priority: 'work',
        },
      });
      assert.ok(leaf);
      const leafListRes = await httpPostRaw(
        service.mcpEndpointUrl,
        JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' }),
        { Authorization: leaf.mcpServer.http!.headers!.Authorization! }
      );
      const leafNames = JSON.parse(leafListRes.body).result.tools.map((t: { name: string }) => t.name);
      assert.deepEqual(leafNames, ['task_status', 'send_message']);
    } finally {
      await service.dispose();
    }
  });

  it('emits one-shot turnDirective on mode activation/change, skips repeat/slash/child turns, and cleans up SYSTEM_MESSAGE', async () => {
    const { registry } = makeHealthyRegistry(() => {});

    const cfg: OrchestratorPluginConfig = {
      ...DEFAULT_ORCHESTRATOR_CONFIG,
      orchestrationMode: 'solo',
      moonshotBoost: false,
    };

    const service = new OrchestratorCoreService({
      adapters: registry,
      getConfig: () => cfg,
      stdioBridgePath: resolveBuiltStdioBridgePath(),
    });
    await service.start();

    try {
      // 1. Fresh solo session: null injection AND no noisy solo transition directive
      const freshSolo = service.prepareSessionInjection({
        tabSessionId: 'sess-dir',
        adapterId: 'agent-agy',
        cwd: '/tmp/ws',
        mode: 'auto',
        orchestrationMode: 'solo',
      });
      assert.equal(freshSolo, null);
      assert.equal(service.consumePendingTurnDirective('sess-dir'), null);

      // 2. Switching solo -> efficiency emits one-shot turnDirective + hashed agy tool hint
      const eff1 = service.prepareSessionInjection({
        tabSessionId: 'sess-dir',
        adapterId: 'agent-agy',
        cwd: '/tmp/ws',
        mode: 'auto',
        orchestrationMode: 'efficiency',
      });
      assert.ok(eff1);
      assert.match(eff1.systemPromptAppend ?? '', /mcp_agy-desk-orchestrator_<hash>_delegate_parallel/);
      assert.match(eff1.systemPromptAppend ?? '', /Active Delegation Policy/);
      assert.ok(eff1.turnDirective);
      assert.match(eff1.turnDirective, /Active Mode: EFFICIENCY/);
      assert.match(eff1.turnDirective, /mcp_agy-desk-orchestrator_<hash>_delegate_parallel/);

      // 3. Repeat turn in same mode emits NO turnDirective (keeps prompt cache untouched)
      const eff2 = service.prepareSessionInjection({
        tabSessionId: 'sess-dir',
        adapterId: 'agent-agy',
        cwd: '/tmp/ws',
        mode: 'auto',
        orchestrationMode: 'efficiency',
      });
      assert.ok(eff2);
      assert.equal(eff2.turnDirective, undefined);

      // 4. Slash command during switch to performance does NOT consume the transition directive
      const perfSlash = service.prepareSessionInjection({
        tabSessionId: 'sess-dir',
        adapterId: 'agent-agy',
        cwd: '/tmp/ws',
        mode: 'auto',
        orchestrationMode: 'performance',
        skipTurnDirective: true,
      });
      assert.ok(perfSlash);
      assert.equal(perfSlash.turnDirective, undefined);

      // Next real prompt after the slash command receives the performance turnDirective
      const perfReal = service.prepareSessionInjection({
        tabSessionId: 'sess-dir',
        adapterId: 'agent-agy',
        cwd: '/tmp/ws',
        mode: 'auto',
        orchestrationMode: 'performance',
      });
      assert.ok(perfReal?.turnDirective);
      assert.match(perfReal.turnDirective, /Active Mode: PERFORMANCE/);

      // 5. Child worker (depth > 0) NEVER receives a root turnDirective
      const childInj = service.prepareSessionInjection({
        tabSessionId: 'sess-dir-child',
        adapterId: 'agent-codex',
        cwd: '/tmp/ws',
        mode: 'auto',
        orchestrationMode: 'performance',
        delegatedFrom: {
          taskId: 'task-child-1',
          parentSessionId: 'sess-dir',
          parentAdapterId: 'agent-agy',
          parentMode: 'auto',
          role: 'coder',
          depth: 1,
          maxDepth: 3,
          isUnattended: true,
          priority: 'work',
        },
      });
      assert.ok(childInj);
      assert.equal(childInj.turnDirective, undefined);

      // 6. Switching performance -> solo returns null injection AND queues a one-shot SOLO directive
      const backToSolo = service.prepareSessionInjection({
        tabSessionId: 'sess-dir',
        adapterId: 'agent-agy',
        cwd: '/tmp/ws',
        mode: 'auto',
        orchestrationMode: 'solo',
      });
      assert.equal(backToSolo, null);
      const soloDirective = service.consumePendingTurnDirective('sess-dir');
      assert.ok(soloDirective);
      assert.match(soloDirective, /Active Mode: SOLO/);
      assert.equal(service.consumePendingTurnDirective('sess-dir'), null, 'solo directive must be one-shot');

      // 7. Helper formatting & transcript stripping preserve user prefix and skip slash commands
      const wrapped = applyOrchestratorTurnDirective('D4ML 프로젝트 구현해줘', eff1.turnDirective);
      assert.ok(wrapped.startsWith('D4ML 프로젝트 구현해줘\n\n<SYSTEM_MESSAGE>\n'));
      assert.ok(wrapped.endsWith('\n</SYSTEM_MESSAGE>'));
      assert.equal(applyOrchestratorTurnDirective('/compact', eff1.turnDirective), '/compact');
      assert.equal(stripInjectedSystemMessages(wrapped), 'D4ML 프로젝트 구현해줘');
      assert.equal(
        stripInjectedSystemMessages('짧은 제목\n\n<SYSTEM_MESSAGE>\n[agy-desk Multi-Model'),
        '짧은 제목'
      );
    } finally {
      await service.dispose();
    }
  });

  it('syncs unpinned & empty chat tabs with global mode changes while preserving pinned per-session overrides and resolving focused chat mode', () => {
    // 1. Untouched empty chat tab with legacy stamped `solo` follows global change solo -> efficiency
    const emptyLegacyTab = computeGlobalSyncTabPatch(
      { sessionId: 's-empty', orchestrationMode: 'solo', moonshotBoost: false },
      { prevGlobalMode: 'solo', prevGlobalMoonshot: false, nextMode: 'efficiency' }
    );
    assert.deepEqual(emptyLegacyTab.patch, { orchestrationMode: 'efficiency' });
    assert.equal(emptyLegacyTab.nextTabMode, 'efficiency');

    // 2. Active conversation pinned to `performance` via composer toggle is NOT overwritten by normal global change
    const pinnedTab = computeGlobalSyncTabPatch(
      {
        sessionId: 's-pinned',
        externalSessionId: 'conv-1',
        orchestrationMode: 'performance',
        orchestrationModePinned: true,
        moonshotBoost: true,
        moonshotBoostPinned: true,
      },
      { prevGlobalMode: 'solo', prevGlobalMoonshot: false, nextMode: 'efficiency', nextMoonshot: false }
    );
    assert.deepEqual(pinnedTab.patch, {});
    assert.equal(pinnedTab.nextTabMode, 'performance');
    assert.equal(pinnedTab.nextTabMoonshot, true);

    // 3. `forceAll: true` ("열린 채팅에도 적용") updates even pinned tabs and clears pin flags
    const forcedTab = computeGlobalSyncTabPatch(
      {
        sessionId: 's-pinned',
        externalSessionId: 'conv-1',
        orchestrationMode: 'performance',
        orchestrationModePinned: true,
        moonshotBoost: true,
        moonshotBoostPinned: true,
      },
      {
        prevGlobalMode: 'efficiency',
        prevGlobalMoonshot: false,
        nextMode: 'efficiency',
        nextMoonshot: false,
        forceAll: true,
      }
    );
    assert.deepEqual(forcedTab.patch, {
      orchestrationMode: 'efficiency',
      orchestrationModePinned: false,
      moonshotBoost: false,
      moonshotBoostPinned: false,
    });

    // 4. Focused chat resolution reflects active chat tab for sidebar/titlebar/routing and falls back to global on non-chat pane
    const groups = {
      g1: {
        activeTabId: 'tab-chat-1',
        tabs: [
          {
            id: 'tab-chat-1',
            paneType: 'chat',
            title: '채팅 1',
            state: { sessionId: 's1', orchestrationMode: 'performance', moonshotBoost: true },
          },
          {
            id: 'tab-orch',
            paneType: 'orchestrator',
            title: '멀티모델 협업',
            state: {},
          },
        ],
      },
    };
    const onChat = resolveFocusedChatOrchestration(groups, 'g1', {
      orchestrationMode: 'solo',
      moonshotBoost: false,
    });
    assert.equal(onChat.mode, 'performance');
    assert.equal(onChat.moonshotBoost, true);
    assert.equal(countDivergentChatTabs(groups, 'solo', false), 1);
    assert.equal(countDivergentChatTabs(groups, 'performance', true), 0);

    const onOrchPane = resolveFocusedChatOrchestration(
      { g1: { ...groups.g1, activeTabId: 'tab-orch' } },
      'g1',
      { orchestrationMode: 'solo', moonshotBoost: false }
    );
    assert.equal(onOrchPane.mode, 'solo');
    assert.equal(onOrchPane.moonshotBoost, false);
  });

  it('reclaims child worker sessions via adapter.closeSession() on completion, fallback hop, and parent tab disposal', async () => {
    const closedSessions: Array<{ adapterId: string; sessionId: string }> = [];
    let svcRef: OrchestratorCoreService | null = null;
    let codexFailOnce = true;

    const makeReclaimAdapter = (
      id: AgentAdapterId,
      model: string,
      onSend: (req: AgentSendPromptRequest) => void
    ): AgentAdapterHostService => ({
      id,
      displayName: id,
      capabilities: {
        quota: true,
        runtimeAssets: false,
        sessionHistory: false,
        interactiveApproval: true,
        userQuestions: false,
        steering: true,
      },
      sendPrompt(req) {
        onSend(req);
        return { ok: true, turnId: `t-${req.tabSessionId}` };
      },
      cancelTurn() {},
      closeSession(tabSessionId) {
        closedSessions.push({ adapterId: id, sessionId: tabSessionId });
      },
      respondPermission: () => true,
      listSessions: () => [],
      loadSession: () => ({ messages: [], metrics: null }),
      getQuota: async () => ({
        adapterId: id,
        buckets: [{ label: id, usedPercent: 10, resetAt: null, scope: id === 'agent-claude' ? 'claude' : id === 'agent-codex' ? 'codex' : 'gemini' }],
        updatedAt: Date.now(),
      }),
      listModels: async () => [{ value: model, label: model, isDefault: true }],
      getRuntimeInfo: () => ({
        appVersion: '0.1.6',
        cliVersion: '1.5.22',
        hostname: 'localhost',
        email: null,
        planTier: null,
      }),
    });

    const pendingAsyncChildren: Array<{ adapterId: AgentAdapterId; tabSessionId: string }> = [];

    const adapters: AgentAdapterHostService[] = [
      makeReclaimAdapter('agent-agy', 'gemini-4-neon-high', (req) => {
        setTimeout(() => {
          svcRef?.onAgentEvent({ type: 'text_delta', adapterId: 'agent-agy', tabSessionId: req.tabSessionId, delta: 'agy done' });
          svcRef?.onAgentEvent({ type: 'done', adapterId: 'agent-agy', tabSessionId: req.tabSessionId, exitCode: 0 });
        }, 15);
      }),
      makeReclaimAdapter('agent-codex', 'gpt-6.2-astra', (req) => {
        if (req.prompt.includes('HOLD_OPEN')) {
          pendingAsyncChildren.push({ adapterId: 'agent-codex', tabSessionId: req.tabSessionId });
          return;
        }
        if (req.prompt.includes('FAIL_HOP') && codexFailOnce) {
          codexFailOnce = false;
          setTimeout(() => {
            svcRef?.onAgentEvent({
              type: 'done',
              adapterId: 'agent-codex',
              tabSessionId: req.tabSessionId,
              exitCode: 1,
              error: 'rate limit exceeded (429)',
              errorClass: 'rate_limited',
            });
          }, 10);
          return;
        }
        setTimeout(() => {
          svcRef?.onAgentEvent({ type: 'text_delta', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, delta: 'codex done' });
          svcRef?.onAgentEvent({ type: 'done', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, exitCode: 0 });
        }, 15);
      }),
      makeReclaimAdapter('agent-claude', 'opus', (req) => {
        setTimeout(() => {
          svcRef?.onAgentEvent({ type: 'text_delta', adapterId: 'agent-claude', tabSessionId: req.tabSessionId, delta: 'claude done' });
          svcRef?.onAgentEvent({ type: 'done', adapterId: 'agent-claude', tabSessionId: req.tabSessionId, exitCode: 0 });
        }, 15);
      }),
    ];

    const registry: AdapterRegistryLike = {
      getAdapters: () => adapters,
      getAdapter: (id) => adapters.find((a) => a.id === id),
    };

    const service = new OrchestratorCoreService({
      adapters: registry,
      getConfig: () => ({ ...DEFAULT_ORCHESTRATOR_CONFIG, orchestrationMode: 'efficiency' }),
      stdioBridgePath: resolveBuiltStdioBridgePath(),
    });
    svcRef = service;
    await service.refreshAdapterModels();

    try {
      // 1. Completed delegated task immediately closes its child session
      const res1 = await service.delegateFromHost(
        { tabSessionId: 'parent-tab-1', adapterId: 'agent-agy', cwd: '/tmp', mode: 'auto' },
        { role: 'coder', prompt: 'complete cleanly', waitMode: 'wait' }
      );
      assert.equal(res1.ok, true);
      assert.ok(
        closedSessions.some((c) => c.adapterId === res1.adapterId && c.sessionId === res1.childSessionId),
        'completed child worker session must be closed immediately'
      );

      // 2. Fallback hop closes previous failed adapter session AND final adapter session on completion
      const res2 = await service.delegateFromHost(
        { tabSessionId: 'parent-tab-1', adapterId: 'agent-agy', cwd: '/tmp', mode: 'auto' },
        { role: 'coder', prompt: 'FAIL_HOP then succeed', waitMode: 'wait' }
      );
      assert.equal(res2.ok, true);
      assert.ok(
        closedSessions.some((c) => c.adapterId === 'agent-codex' && c.sessionId === res2.childSessionId),
        'failed pre-hop adapter session must be closed before hopping'
      );
      assert.ok(
        closedSessions.some((c) => c.adapterId === res2.adapterId && c.sessionId === res2.childSessionId),
        'post-hop adapter session must be closed on completion'
      );

      // 3. Closing parent tab (clearSessionMode) cancels & reclaims orphan running child tasks
      service.clearCooldowns();
      const res3 = await service.delegateFromHost(
        { tabSessionId: 'parent-tab-2', adapterId: 'agent-agy', cwd: '/tmp', mode: 'auto' },
        { role: 'coder', prompt: 'HOLD_OPEN forever', waitMode: 'async' }
      );
      assert.equal(res3.ok, true);
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(pendingAsyncChildren.length, 1);

      service.clearSessionMode('parent-tab-2');
      await new Promise((r) => setTimeout(r, 30));
      assert.ok(
        closedSessions.some((c) => c.sessionId === res3.childSessionId),
        'closing parent tab must cancel & close orphan child sessions'
      );
    } finally {
      await service.dispose();
    }
  });

  it('patches Pareto prompt triage, clamps efficiency over-effort, and preserves calibrated effort across fallback hops', async () => {
    // 1. Prompt guidance explicitly prevents over-reasoning and over-delegating on simple questions
    const effSys = buildOrchestratorSystemPromptAppend({
      depth: 0,
      maxDepth: 3,
      parentTaskId: null,
      callerAdapterId: 'agent-agy',
      orchestrationMode: 'efficiency',
    });
    assert.match(effSys, /Pareto Complexity Triage/i);
    assert.match(effSys, /Simple \/ Direct/i);
    assert.match(effSys, /DO NOT spawn workers/i);

    const effTurn = buildOrchestratorTurnDirective({
      orchestrationMode: 'efficiency',
      callerAdapterId: 'agent-agy',
    });
    assert.match(effTurn, /Pareto rule/i);
    assert.match(effTurn, /simple question/i);

    // 2. Calibrated worker effort clamps runaway xhigh/max in efficiency mode (non-moonshot)
    assert.equal(
      resolveCalibratedWorkerEffort({ role: 'coder', orchestrationMode: 'efficiency', explicitEffort: 'xhigh' }),
      'high'
    );
    assert.equal(
      resolveCalibratedWorkerEffort({ role: 'coder', orchestrationMode: 'efficiency', moonshotBoost: true, explicitEffort: 'xhigh' }),
      'xhigh'
    );
    assert.equal(
      resolveCalibratedWorkerEffort({ role: 'fast', orchestrationMode: 'performance', explicitEffort: 'high' }),
      'low'
    );
    assert.equal(
      resolveCalibratedWorkerEffort({ role: 'coder', orchestrationMode: 'efficiency' }),
      'medium'
    );

    // 3. Fallback hop preserves efficiency calibrated effort ('medium') instead of resetting to 'default'
    let serviceRef: OrchestratorCoreService | null = null;
    const seenEfforts: Array<{ adapter: string; effort: string }> = [];
    const { registry, codex, claude } = makeHealthyRegistry((ev) => serviceRef?.onAgentEvent(ev));

    codex.setHandler(async (req) => {
      seenEfforts.push({ adapter: 'agent-codex', effort: req.effort || '' });
      setTimeout(() => {
        serviceRef?.onAgentEvent({
          type: 'done',
          tabSessionId: req.tabSessionId,
          exitCode: 1,
          error: '429 rate limit exceeded',
        });
      }, 15);
      return { ok: true };
    });

    claude.setHandler(async (req) => {
      seenEfforts.push({ adapter: 'agent-claude', effort: req.effort || '' });
      setTimeout(() => {
        serviceRef?.onAgentEvent({
          type: 'tool_use',
          tabSessionId: req.tabSessionId,
          tool: { id: 't-1', name: 'Read', status: 'running' },
        });
        serviceRef?.onAgentEvent({
          type: 'text_delta',
          tabSessionId: req.tabSessionId,
          delta: 'hop ok',
        });
        serviceRef?.onAgentEvent({
          type: 'done',
          tabSessionId: req.tabSessionId,
          exitCode: 0,
        });
      }, 15);
      return { ok: true };
    });

    const service = new OrchestratorCoreService({
      adapters: registry,
      getConfig: () => ({ ...DEFAULT_ORCHESTRATOR_CONFIG, orchestrationMode: 'efficiency' }),
      stdioBridgePath: resolveBuiltStdioBridgePath(),
      quotaHeartbeatIntervalMs: 0,
    });
    serviceRef = service;
    await service.refreshAdapterModels();

    try {
      const res = await service.delegateFromHost(
        { tabSessionId: 'hop-parent', adapterId: 'agent-agy', cwd: '/tmp', mode: 'auto' },
        { role: 'coder', prompt: 'test fallback effort', waitMode: 'wait' }
      );
      assert.equal(res.ok, true);
      assert.equal(res.adapterId, 'agent-claude');
      assert.deepEqual(seenEfforts, [
        { adapter: 'agent-codex', effort: 'medium' },
        { adapter: 'agent-claude', effort: 'medium' },
      ]);
    } finally {
      await service.dispose();
    }
  });

  it('runs lightweight 20-min quota heartbeat, skips fresh/uninstalled adapters, and auto-routes efficiency delegate_parallel to surplus Opus', async () => {
    let nowMs = Date.parse('2026-12-03T12:48:00Z');
    let serviceRef: OrchestratorCoreService | null = null;
    const quotaCalls: Record<string, number> = { 'agent-agy': 0, 'agent-claude': 0, 'agent-codex': 0 };
    const dispatchedAdapters: string[] = [];

    const { registry, agy, claude, codex } = makeHealthyRegistry((ev) => serviceRef?.onAgentEvent(ev));

    agy.service.getQuota = async () => {
      quotaCalls['agent-agy'] += 1;
      return {
        adapterId: 'agent-agy',
        updatedAt: new Date(nowMs).toISOString(),
        buckets: [
          {
            id: 'gemini-5h',
            group: 'gemini',
            window: '5h',
            remainingFraction: 0.76,
            resetInSeconds: 6000,
            resetTime: new Date(nowMs + 6_000_000).toISOString(),
          },
          {
            id: 'gemini-weekly',
            group: 'gemini',
            window: 'weekly',
            remainingFraction: 0.40,
            resetInSeconds: 400_000,
            resetTime: new Date(nowMs + 400_000_000).toISOString(),
          },
        ],
      };
    };
    claude.service.getQuota = async () => {
      quotaCalls['agent-claude'] += 1;
      return {
        adapterId: 'agent-claude',
        updatedAt: new Date(nowMs).toISOString(),
        buckets: [
          {
            id: 'claude-5h',
            group: 'claude',
            window: '5h',
            remainingFraction: 0.94,
            resetInSeconds: 6000,
            resetTime: new Date(nowMs + 6_000_000).toISOString(),
          },
          {
            id: 'claude-weekly',
            group: 'claude',
            window: 'weekly',
            remainingFraction: 0.55,
            resetInSeconds: 108_000,
            resetTime: new Date(nowMs + 108_000_000).toISOString(),
          },
        ],
      };
    };
    codex.service.getQuota = async () => {
      quotaCalls['agent-codex'] += 1;
      return {
        adapterId: 'agent-codex',
        updatedAt: new Date(nowMs).toISOString(),
        buckets: [
          {
            id: 'codex-5h',
            group: 'codex',
            window: '5h',
            remainingFraction: 0.95,
            resetInSeconds: 16_000,
            resetTime: new Date(nowMs + 16_000_000).toISOString(),
          },
          {
            id: 'codex-weekly',
            group: 'codex',
            window: 'weekly',
            remainingFraction: 0.87,
            resetInSeconds: 588_000,
            resetTime: new Date(nowMs + 588_000_000).toISOString(),
          },
        ],
      };
    };

    const completeQuickly = (adapterId: string) => async (req: AgentSendPromptRequest) => {
      dispatchedAdapters.push(adapterId);
      setTimeout(() => {
        serviceRef?.onAgentEvent({
          type: 'tool_use',
          tabSessionId: req.tabSessionId,
          tool: { id: `t-${req.tabSessionId}`, name: 'Edit', status: 'running' },
        });
        serviceRef?.onAgentEvent({
          type: 'text_delta',
          tabSessionId: req.tabSessionId,
          delta: `DONE:${adapterId}`,
        });
        serviceRef?.onAgentEvent({
          type: 'done',
          tabSessionId: req.tabSessionId,
          exitCode: 0,
        });
      }, 20);
      return { ok: true };
    };
    claude.setHandler(completeQuickly('agent-claude'));
    codex.setHandler(completeQuickly('agent-codex'));

    const service = new OrchestratorCoreService({
      adapters: registry,
      getConfig: () => ({
        ...DEFAULT_ORCHESTRATOR_CONFIG,
        orchestrationMode: 'efficiency',
        quotaAutoOptimize: true,
        quotaHeartbeatIntervalMin: 20,
      }),
      stdioBridgePath: resolveBuiltStdioBridgePath(),
      now: () => nowMs,
    });
    serviceRef = service;
    await service.refreshAdapterModels();

    try {
      // 1. Clicking 효율 triggers non-blocking freshness heartbeat when snapshots are missing
      service.setSessionMode('eff-tab', { orchestrationMode: 'efficiency' });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(quotaCalls['agent-agy'], 1);
      assert.equal(quotaCalls['agent-claude'], 1);
      assert.equal(quotaCalls['agent-codex'], 1);

      const snap = service.getStatusSnapshot();
      assert.equal(snap.quotaHeartbeat?.enabled, true);
      assert.equal(snap.quotaHeartbeat?.intervalMs, 20 * 60_000);
      assert.equal(snap.optimalPlansByMode?.efficiency?.activeRecipeId, 'performance_opus');
      assert.equal(snap.optimalPlansByMode?.efficiency?.dynamicApplied, true);

      // 2. Non-forced heartbeat within freshness window (5 min later) skips spawning probes
      nowMs += 5 * 60_000;
      await service.runQuotaHeartbeat({ force: false });
      assert.equal(quotaCalls['agent-claude'], 1, 'fresh snapshot (<15m) must skip probe');

      // 3. After 20 min, non-forced heartbeat re-measures cleanly
      nowMs += 20 * 60_000;
      await service.runQuotaHeartbeat({ force: false });
      assert.equal(quotaCalls['agent-claude'], 2, 'stale snapshot (>=15m) must re-measure');

      // 4. delegate_parallel([{role:'coder'}, {role:'coder'}]) in efficiency mode routes BOTH to surplus Opus!
      const scope = service.issueCallerScope({
        tabSessionId: 'eff-tab',
        adapterId: 'agent-agy',
        cwd: '/tmp',
        mode: 'auto',
        orchestrationMode: 'efficiency',
      });
      const batch = await service.delegateParallel(scope, {
        tasks: [
          { role: 'coder', title: 'part-1', prompt: 'build part 1' },
          { role: 'coder', title: 'part-2', prompt: 'build part 2' },
        ],
        waitMode: 'wait',
      });
      assert.equal(batch.ok, true);
      assert.equal(batch.succeeded, 2);
      assert.deepEqual(dispatchedAdapters, ['agent-claude', 'agent-claude']);
    } finally {
      await service.dispose();
    }
  });
});

it('delegates AGY as lean and distributes concurrent Codex tasks by canonical home and quota', async () => {
  const { agy, codex, registry } = makeHealthyRegistry(ev => service.onAgentEvent(ev));
  const service = new OrchestratorCoreService({
    adapters: registry, getConfig: () => DEFAULT_ORCHESTRATOR_CONFIG,
    stdioBridgePath: resolveBuiltStdioBridgePath(), nodeExecPath: process.execPath,
    watchdogSweepIntervalMs: 0,
  });
  const caller = { tabSessionId: 'parent', adapterId: 'agent-claude', cwd: process.cwd(), mode: 'auto' as const };
  const homes = ['.', 'src', 'tests'];
  const workers = homes.map((home, i) => ({
    id: String(i + 1).repeat(24), label: 'opaque', homePath: fs.realpathSync(home), planTier: 'plus', email: null,
  }));
  codex.service.listProfiles = async () => [
    { id: '0'.repeat(24), label: 'default', homePath: '/home/.codex', planTier: 'free', email: null },
    ...workers,
  ];
  await service.refreshAdapterModels();
  try {
    const result = await service.delegateFromHost(caller, {
      role: 'fast', targetAdapter: 'agent-agy', prompt: 'Inspect docs', waitMode: 'wait', timeoutMs: 5000,
    });
    assert.ok(result.ok);
    assert.equal(agy.sentPrompts[0]?.agentProfile, 'lean');
    service.onQuotaUpdated('agent-codex', {
      updatedAt: new Date().toISOString(),
      buckets: ['mon1', 'mui2', 'pil3', 'default'].map((accountId, i) => ({
        id: 'codex-5h', group: 'codex', accountId, accountHome: homes[i] ?? '/home/.codex',
        remainingFraction: [0.7, 0.95, 0.85, 1][i], resetTime: null, resetInSeconds: null,
      })),
    });
    const results = await Promise.all(workers.map((_, i) => service.delegateFromHost(caller, {
      role: 'coder', prompt: 'Implement helper ' + i, waitMode: 'wait', timeoutMs: 5000,
    })));
    assert.ok(results.every(r => r.ok));
    assert.deepEqual(codex.sentPrompts.map(p => p.profileId), [workers[1].id, workers[2].id, workers[0].id]);
  } finally {
    await service.dispose();
  }
});

it('pins the healthy Pi profile and edit approval mode through a plan continuation', async () => {
  const pi = createMockAdapter('agent-pi', 'Pi', [{ value: 'gpt-6.3-astra', label: 'Astra', isDefault: true }],
    ev => service.onAgentEvent(ev));
  const service = new OrchestratorCoreService({
    adapters: { getAdapters: () => [pi.service], getAdapter: id => id === 'agent-pi' ? pi.service : undefined },
    getConfig: () => ({ ...DEFAULT_ORCHESTRATOR_CONFIG, enablePlanOnlyContinuation: true }),
    stdioBridgePath: resolveBuiltStdioBridgePath(), nodeExecPath: process.execPath, watchdogSweepIntervalMs: 0,
  });
  const profiles = ['empty', 'full'].map(id => ({ id, label: id, homePath: '/tmp/' + id, email: null, planTier: null }));
  let discoveries = 0;
  pi.service.listProfiles = async () => ++discoveries === 1 ? profiles : profiles.slice(0, 1);
  pi.setHandler((req, emit) => {
    const base = { adapterId: 'agent-pi', tabSessionId: req.tabSessionId };
    setTimeout(() => {
      emit({ ...base, type: 'session_init', agyConversationId: 'pi1:full:chat' });
      emit({ ...base, type: 'text_delta', delta: pi.sentPrompts.length === 1 ? '먼저 테스트 파일을 확인하겠습니다.' : '구현 완료했습니다.' });
      emit({ ...base, type: 'done', exitCode: 0 });
    }, 5);
    return { ok: true };
  });
  try {
    await service.refreshAdapterModels();
    service.onQuotaUpdated('agent-pi', {
      updatedAt: new Date().toISOString(),
      buckets: profiles.map(({ id }, i) => ({ id: 'codex-5h', group: 'codex', accountId: id,
        remainingFraction: i, resetTime: null, resetInSeconds: null })),
    });
    const result = await service.delegateFromHost(
      { tabSessionId: 'parent', adapterId: 'agent-agy', cwd: process.cwd(), mode: 'auto' },
      { role: 'coder', targetAdapter: 'agent-pi', mode: 'accept-edits', prompt: 'Fix parser', waitMode: 'wait', timeoutMs: 5000 }
    );
    assert.ok(result.ok, result.error);
    assert.equal(discoveries, 1);
    assert.deepEqual(pi.sentPrompts.map(p => [p.profileId, p.mode]), [['full', 'auto'], ['full', 'auto']]);
  } finally {
    await service.dispose();
  }
});

it('shares Codex depletion and occupancy between default and worker aliases', async () => {
  const { codex, registry } = makeHealthyRegistry(ev => service.onAgentEvent(ev));
  const service = new OrchestratorCoreService({
    adapters: registry, getConfig: () => DEFAULT_ORCHESTRATOR_CONFIG,
    stdioBridgePath: resolveBuiltStdioBridgePath(), nodeExecPath: process.execPath, watchdogSweepIntervalMs: 0,
  });
  const profiles = ['default', 'worker', 'other'].map((id, i) => ({
    id, label: 'opaque', homePath: '/tmp/' + id, planTier: 'plus',
    email: ['SAME@example.com', 'same@example.com', 'other@example.com'][i],
  }));
  codex.service.listProfiles = async () => profiles;
  const send = (prompt: string) => service.delegateFromHost(
    { tabSessionId: 'parent', adapterId: 'agent-agy', cwd: process.cwd(), mode: 'auto' },
    { role: 'coder', targetAdapter: 'agent-codex', prompt, waitMode: 'wait', timeoutMs: 5000 }
  );
  try {
    await service.refreshAdapterModels();
    for (const remaining of [0, 1]) {
      service.onQuotaUpdated('agent-codex', {
        updatedAt: new Date().toISOString(),
        buckets: profiles.slice(1).map((p, i) => ({
          id: 'codex-5h', group: 'codex', accountId: p.id, accountHome: p.homePath,
          remainingFraction: i ? 0.75 : remaining, resetTime: null, resetInSeconds: null,
        })),
      });
      const results = await Promise.all([send('Fix A'), send('Fix B')]);
      assert.ok(results.every(r => r.ok));
      const ids = codex.sentPrompts.slice(-2).map(p => p.profileId);
      assert.equal(ids.filter(id => id === 'other').length, remaining ? 1 : 2);
    }
  } finally {
    await service.dispose();
  }
});
