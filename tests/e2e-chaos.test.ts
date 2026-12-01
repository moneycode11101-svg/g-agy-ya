import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { describe, it } from 'node:test';

import {
  type AgentAdapterHostService,
  type AgentAdapterId,
  type AgentDeliveryMode,
  type AgentModelOption,
  type AgentSendPromptRequest,
  type AgentSendPromptResult,
  type AgentTargetRuntimeState,
  type ClientAgentAdapterDescriptor,
} from '../src/shared/agentProtocol';
import type { AgentEvent, AgyEvent, ChatMode } from '../src/shared/types';
import {
  DEFAULT_ORCHESTRATOR_CONFIG,
  OrchestratorCoreService,
  type AdapterRegistryLike,
} from '../electron/plugins/agent-orchestrator/service';
import { OrchestratorMcpServer } from '../electron/plugins/agent-orchestrator/mcpServer';
import {
  AgentAwaits,
  DelegationEdgeStore,
  YieldQueue,
  parseTrailingEnvelopes,
} from '../electron/plugins/agent-orchestrator/inbox';
import {
  AutomaticRunBrake,
  MultiClockWatchdog,
} from '../electron/plugins/agent-orchestrator/watchdog';
import {
  ProviderSlotBroker,
  ResizableSemaphore,
} from '../electron/plugins/agent-orchestrator/slotBroker';
import {
  evaluateMcpToolGate,
  resolveDelegatedChatMode,
} from '../electron/plugins/agent-orchestrator/security';
import {
  AGY_DESK_OWNERS_FIELD,
  computeSharedMcpEntryKey,
  pruneStaleMcpEntries,
  registerSharedMcpServers,
  unregisterSharedMcpServers,
} from '../electron/plugins/agent-agy/mcpConfigSync';
import { AgyPluginBridge, ONE_SHOT_TIMEOUT_MS } from '../electron/plugins/agent-agy/bridge';
import { AgyQuotaService } from '../electron/plugins/agent-agy/quota';
import { ClaudePluginBridge } from '../electron/plugins/agent-claude/bridge';
import type { ClaudeQuotaService } from '../electron/plugins/agent-claude/quota';
import type { OrchestratorPluginConfig } from '../src/plugins/agent-orchestrator/types';
import {
  useChatSessionStore,
  type ChatTabState,
} from '../src/plugins/pane-chat/chatStore';
import { decideDelivery } from '../src/plugins/pane-chat/deliveryMatrix';

// ============================================================================
// Shared Test Helpers
// ============================================================================

function resolveBuiltStdioBridgePath(): string {
  const candidates = [
    path.resolve(process.cwd(), 'dist-electron/mcp-stdio-bridge.cjs'),
    path.resolve('/Users/lee/.gemini/antigravity/scratch/agy-desk/dist-electron/mcp-stdio-bridge.cjs'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return candidates[0];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(onTimeout());
    }, ms);
    timer.unref?.();
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function waitFor<T>(
  predicate: () => T | undefined | false,
  timeoutMs = 5_000,
  label = 'condition'
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = predicate();
    if (val !== undefined && val !== false) return val;
    await sleep(10);
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms waiting for ${label}`);
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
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

async function callMcpToolHttp(
  url: string,
  token: string,
  id: number,
  name: string,
  args: Record<string, unknown>
): Promise<{ httpStatus: number; rpc: Record<string, unknown>; payload: Record<string, unknown> | null }> {
  const res = await httpPostRaw(
    url,
    JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    }),
    { Authorization: `Bearer ${token}` }
  );
  let rpc: Record<string, unknown> = {};
  let payload: Record<string, unknown> | null = null;
  try {
    rpc = JSON.parse(res.body) as Record<string, unknown>;
    const resultObj = rpc.result as { content?: Array<{ text?: string }> } | undefined;
    const text = resultObj?.content?.[0]?.text;
    if (typeof text === 'string') {
      payload = JSON.parse(text) as Record<string, unknown>;
    }
  } catch {
    // non-JSON or auth rejection body
  }
  return { httpStatus: res.status, rpc, payload };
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
      emit({
        type: 'session_init',
        adapterId: id,
        tabSessionId: req.tabSessionId,
        agyConversationId: `ext-${req.tabSessionId}`,
      });
      emit({
        type: 'text_delta',
        adapterId: id,
        tabSessionId: req.tabSessionId,
        delta: `[${id}:${req.model}] completed`,
      });
      emit({ type: 'done', adapterId: id, tabSessionId: req.tabSessionId, exitCode: 0 });
    }, 5);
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

function makeRegistry(emitEvent: (ev: AgentEvent) => void) {
  const agy = createMockAdapter(
    'agent-agy',
    'Antigravity (agy)',
    [
      { value: 'gemini-4-neon-high', label: 'Gemini 4 Neon High', isDefault: true },
      { value: 'gemini-3.8-flash-medium', label: 'Gemini 3.8 Flash Medium' },
    ],
    emitEvent
  );
  const claude = createMockAdapter(
    'agent-claude',
    'Claude Code',
    [
      { value: 'fable', label: 'Claude Fable', isDefault: true },
      { value: 'sonnet', label: 'Claude Sonnet' },
    ],
    emitEvent
  );
  const codex = createMockAdapter(
    'agent-codex',
    'Codex CLI',
    [{ value: 'gpt-6.2-sol', label: 'GPT 6.2 Sol', isDefault: true }],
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
// Chaos-1: 동시성 폭주 & 라이브 리사이즈 & Abort 누수 & #3749 중첩 스폰
// ============================================================================

describe('Chaos-1: Concurrency storm, live resize(2->4->1), AbortSignal cancellation, and #3749 nested spawn', () => {
  it('handles 20 concurrent delegate_task calls (maxConcurrent=2) with live resize(2->4->1), 6 queue aborts, and zero slot leaks', async () => {
    let serviceRef: OrchestratorCoreService | null = null;
    const emit = (ev: AgentEvent) => serviceRef?.onAgentEvent(ev);
    const { codex, registry } = makeRegistry(emit);

    const config: OrchestratorPluginConfig = {
      ...DEFAULT_ORCHESTRATOR_CONFIG,
      codexMaxConcurrency: 2,
      maxDelegationDepth: 4,
    };

    const service = new OrchestratorCoreService({
      adapters: registry,
      getConfig: () => config,
      stdioBridgePath: resolveBuiltStdioBridgePath(),
      nodeExecPath: process.execPath,
      inboxBatchDelayMs: 10,
      inboxMaxBatchWaitMs: 30,
      watchdogSweepIntervalMs: 0,
    });
    serviceRef = service;
    await service.start();

    try {
      // Controllable worker gate so we can deterministically observe active/queued counts and resize mid-flight.
      let concurrentNow = 0;
      let peakActiveBeforeResizeUp = 0;
      let peakActiveAtLimit4 = 0;
      let currentPhase: 'lim2' | 'lim4' | 'lim1' = 'lim2';
      const pendingFinishers = new Map<string, () => void>();
      let autoComplete = false;

      codex.setHandler((req, emitEv) => {
        concurrentNow += 1;
        if (currentPhase === 'lim2') {
          peakActiveBeforeResizeUp = Math.max(peakActiveBeforeResizeUp, concurrentNow);
        } else if (currentPhase === 'lim4') {
          peakActiveAtLimit4 = Math.max(peakActiveAtLimit4, concurrentNow);
        }

        emitEv({
          type: 'session_init',
          adapterId: 'agent-codex',
          tabSessionId: req.tabSessionId,
          agyConversationId: `ext-${req.tabSessionId}`,
        });

        const finish = () => {
          pendingFinishers.delete(req.tabSessionId);
          concurrentNow = Math.max(0, concurrentNow - 1);
          emitEv({
            type: 'text_delta',
            adapterId: 'agent-codex',
            tabSessionId: req.tabSessionId,
            delta: `ok:${req.prompt}`,
          });
          emitEv({
            type: 'done',
            adapterId: 'agent-codex',
            tabSessionId: req.tabSessionId,
            exitCode: 0,
          });
        };

        if (autoComplete) {
          setTimeout(finish, 8);
        } else {
          pendingFinishers.set(req.tabSessionId, finish);
        }
        return { ok: true };
      });

      // Fire 20 concurrent async delegate_task calls targeting agent-codex (initial limit = 2).
      const launched = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          service.delegateFromHost(
            { tabSessionId: 'chaos1-root', adapterId: 'agent-agy', cwd: process.cwd(), mode: 'auto' },
            {
              role: 'coder',
              targetAdapter: 'agent-codex',
              prompt: `storm-task-${i + 1}`,
              waitMode: 'async',
            }
          )
        )
      );

      for (const r of launched) {
        assert.equal(r.ok, true, `expected task launch ok, got ${JSON.stringify(r)}`);
        assert.ok(r.taskId);
      }

      // Wait until initial 2 slots are active and 18 are queued.
      await waitFor(() => {
        const snap = service.getSlotBroker().getSnapshots(['agent-codex'])[0];
        return snap.active === 2 && snap.queued === 18 && pendingFinishers.size === 2;
      }, 3000, 'initial 2 active / 18 queued');
      assert.equal(peakActiveBeforeResizeUp, 2, 'must not exceed maxConcurrent=2 before resize');

      // Live resize UP: 2 -> 4 -> must immediately admit 2 more queued tasks (active === 4, queued === 16).
      currentPhase = 'lim4';
      config.codexMaxConcurrency = 4;
      service.applyConfig({ codexMaxConcurrency: 4 });

      await waitFor(() => {
        const snap = service.getSlotBroker().getSnapshots(['agent-codex'])[0];
        return snap.active === 4 && snap.queued === 16 && pendingFinishers.size === 4;
      }, 3000, 'resize up 2->4 immediate admit');
      assert.equal(peakActiveAtLimit4, 4, 'resize(2->4) must admit up to 4 concurrent workers');

      // Abort 6 queued tasks while waiting in semaphore queue (triggers task.abortController.abort()).
      const queuedTasks = service
        .listTasks({ status: 'queued', limit: 50 })
        .filter((t) => t.parentSessionId === 'chaos1-root');
      assert.equal(queuedTasks.length, 16, 'expected 16 queued tasks before cancelling 6');

      const toCancel = queuedTasks.slice(0, 6);
      const cancelResults = await Promise.all(
        toCancel.map((t) => service.cancelTask(t.taskId, 'chaos1-queue-abort'))
      );
      for (const c of cancelResults) {
        assert.equal(c.ok, true);
      }

      await waitFor(() => {
        const snap = service.getSlotBroker().getSnapshots(['agent-codex'])[0];
        return snap.active === 4 && snap.queued === 10;
      }, 3000, '6 queued aborts spliced out cleanly');

      // Live resize DOWN: 4 -> 1 while 4 slots are active (must NOT kill active, must drain naturally!).
      currentPhase = 'lim1';
      config.codexMaxConcurrency = 1;
      service.applyConfig({ codexMaxConcurrency: 1 });
      const snapAfterDown = service.getSlotBroker().getSnapshots(['agent-codex'])[0];
      assert.equal(snapAfterDown.limit, 1);
      assert.equal(snapAfterDown.active, 4, 'downward resize must let 4 active slots drain naturally');
      assert.equal(snapAfterDown.queued, 10);

      // Finish 3 of the 4 active tasks -> active drops 4 -> 3 -> 2 -> 1; STILL >= 1 so 0 queued admitted!
      const initial4 = [...pendingFinishers.entries()];
      initial4[0][1]();
      initial4[1][1]();
      initial4[2][1]();
      await waitFor(() => {
        const snap = service.getSlotBroker().getSnapshots(['agent-codex'])[0];
        return snap.active === 1 && snap.queued === 10;
      }, 3000, 'natural drain down to limit=1 without admitting queued');

      // Now enable autoComplete and finish the 4th active task -> remaining 10 run 1-by-1 with limit=1!
      autoComplete = true;
      initial4[3][1]();

      // Wait until all 20 tasks reach terminal status (14 completed, 6 cancelled).
      await waitFor(() => {
        const all = service.listTasks({ parentSessionId: 'chaos1-root', limit: 50 });
        return all.length === 20 && all.every((t) => t.status === 'completed' || t.status === 'cancelled');
      }, 5000, 'all 20 storm tasks settled');

      const finalTasks = service.listTasks({ parentSessionId: 'chaos1-root', limit: 50 });
      assert.equal(finalTasks.filter((t) => t.status === 'completed').length, 14);
      assert.equal(finalTasks.filter((t) => t.status === 'cancelled').length, 6);

      // Zero slot leaks across ALL providers!
      for (const slot of service.getStatusSnapshot().slots) {
        assert.equal(slot.active, 0, `slot leak on ${slot.adapterId}: active=${slot.active}`);
        assert.equal(slot.queued, 0, `queue leak on ${slot.adapterId}: queued=${slot.queued}`);
      }
    } finally {
      await service.dispose();
    }
  });

  it('prevents #3749 nested parent->child slot deadlock when maxConcurrent=1 and parent waits on child on same provider', async () => {
    let serviceRef: OrchestratorCoreService | null = null;
    const emit = (ev: AgentEvent) => serviceRef?.onAgentEvent(ev);
    const { codex, registry } = makeRegistry(emit);

    const config: OrchestratorPluginConfig = {
      ...DEFAULT_ORCHESTRATOR_CONFIG,
      codexMaxConcurrency: 1, // Tightest possible ceiling: 1 slot!
      maxDelegationDepth: 4,
    };

    const service = new OrchestratorCoreService({
      adapters: registry,
      getConfig: () => config,
      stdioBridgePath: resolveBuiltStdioBridgePath(),
      nodeExecPath: process.execPath,
      inboxBatchDelayMs: 10,
      inboxMaxBatchWaitMs: 30,
      watchdogSweepIntervalMs: 0,
    });
    serviceRef = service;
    const bound = await service.start();

    try {
      let childCompletedOutput: string | null = null;
      let childWasPromotedToAsync = false;

      // Depth-1 parent runs on agent-codex (holding the ONLY slot on agent-codex!), then invokes
      // MCP `delegate_task` with `waitMode: "wait"` targeting the SAME `agent-codex` adapter!
      codex.setHandler((req, emitEv) => {
        const depth = req.delegatedFrom?.depth ?? 0;
        const mcpToken = req.mcpServers?.[0]?.http?.headers?.Authorization?.replace(/^Bearer\s+/i, '') ?? '';

        if (depth === 1) {
          void (async () => {
            emitEv({
              type: 'session_init',
              adapterId: 'agent-codex',
              tabSessionId: req.tabSessionId,
              agyConversationId: `parent-${req.tabSessionId}`,
            });
            const childCall = await callMcpToolHttp(bound.url, mcpToken, 101, 'delegate_task', {
              role: 'coder',
              targetAdapter: 'agent-codex',
              prompt: 'nested-child-on-same-provider',
              waitMode: 'wait',
              timeoutMs: 1_500,
            });
            const childRes = childCall.payload as Record<string, unknown> | null;
            childWasPromotedToAsync = Boolean(childRes?.promotedToAsync);
            childCompletedOutput = typeof childRes?.output === 'string' ? childRes.output : null;

            emitEv({
              type: 'text_delta',
              adapterId: 'agent-codex',
              tabSessionId: req.tabSessionId,
              delta: `parent-got:${childCompletedOutput ?? 'NONE'}`,
            });
            emitEv({
              type: 'done',
              adapterId: 'agent-codex',
              tabSessionId: req.tabSessionId,
              exitCode: 0,
            });
          })();
          return { ok: true };
        }

        // Depth-2 nested child completes quickly once it acquires a slot.
        setTimeout(() => {
          emitEv({
            type: 'session_init',
            adapterId: 'agent-codex',
            tabSessionId: req.tabSessionId,
            agyConversationId: `child-${req.tabSessionId}`,
          });
          emitEv({
            type: 'text_delta',
            adapterId: 'agent-codex',
            tabSessionId: req.tabSessionId,
            delta: 'nested-child-ok',
          });
          emitEv({
            type: 'done',
            adapterId: 'agent-codex',
            tabSessionId: req.tabSessionId,
            exitCode: 0,
          });
        }, 15);
        return { ok: true };
      });

      const parentRes = await service.delegateFromHost(
        { tabSessionId: 'root-3749', adapterId: 'agent-agy', cwd: process.cwd(), mode: 'auto' },
        {
          role: 'coder',
          targetAdapter: 'agent-codex',
          prompt: 'depth1-parent-spawns-child',
          waitMode: 'wait',
          timeoutMs: 3_000,
        }
      );

      assert.equal(parentRes.ok, true);
      assert.equal(parentRes.status, 'completed');
      assert.equal(
        childWasPromotedToAsync,
        false,
        '#3749 deadlock: nested child timed out waiting for parent slot instead of completing inline!'
      );
      assert.equal(childCompletedOutput, 'nested-child-ok');
      assert.equal(parentRes.output, 'parent-got:nested-child-ok');

      // Zero slot leaks after nested completion.
      for (const slot of service.getStatusSnapshot().slots) {
        assert.equal(slot.active, 0, `slot leak on ${slot.adapterId}: active=${slot.active}`);
        assert.equal(slot.queued, 0, `queue leak on ${slot.adapterId}: queued=${slot.queued}`);
      }
    } finally {
      await service.dispose();
    }
  });

  it('stress-tests ResizableSemaphore & ProviderSlotBroker directly with 20 waiters, resize(2->4->1), and 6 AbortSignals', async () => {
    const broker = new ProviderSlotBroker({ 'agent-codex': 2 });
    const controllers = Array.from({ length: 20 }, () => new AbortController());
    const priorities = ['recovery', 'work', 'person'] as const;

    const results = new Map<number, 'admitted' | 'aborted'>();
    const leases: Array<() => void> = [];

    const promises = controllers.map((ac, i) =>
      broker
        .acquire('agent-codex', priorities[i % 3], ac.signal)
        .then((lease) => {
          results.set(i, 'admitted');
          leases.push(() => lease.release());
        })
        .catch(() => {
          results.set(i, 'aborted');
        })
    );

    await sleep(5);
    assert.deepEqual(broker.getSnapshots(['agent-codex'])[0], {
      adapterId: 'agent-codex',
      active: 2,
      limit: 2,
      queued: 18,
    });

    // Resize 2 -> 4
    broker.setLimit('agent-codex', 4);
    await sleep(5);
    assert.deepEqual(broker.getSnapshots(['agent-codex'])[0], {
      adapterId: 'agent-codex',
      active: 4,
      limit: 4,
      queued: 16,
    });

    // Abort 6 still-queued waiters
    const pendingIndices = controllers
      .map((_, i) => i)
      .filter((i) => !results.has(i))
      .slice(0, 6);
    assert.equal(pendingIndices.length, 6);
    for (const idx of pendingIndices) {
      controllers[idx].abort(new Error(`abort-${idx}`));
    }
    await sleep(5);
    assert.equal(broker.getSnapshots(['agent-codex'])[0].queued, 10);

    // Resize 4 -> 1 and drain all admitted leases (including double-release idempotency)
    broker.setLimit('agent-codex', 1);
    while (results.size < 20 || leases.length > 0) {
      const rel = leases.shift();
      if (rel) {
        rel();
        rel(); // idempotent double release
      }
      await sleep(2);
    }

    await Promise.all(promises);
    assert.equal([...results.values()].filter((v) => v === 'admitted').length, 14);
    assert.equal([...results.values()].filter((v) => v === 'aborted').length, 6);

    const finalSnap = broker.getSnapshots(['agent-codex'])[0];
    assert.equal(finalSnap.active, 0);
    assert.equal(finalSnap.queued, 0);

    // Direct ResizableSemaphore sanity check for simultaneous abort & release race
    const sem = new ResizableSemaphore(1);
    const r0 = await sem.acquire('work');
    const raceAc = new AbortController();
    const raceP = sem.acquire('person', raceAc.signal).catch(() => 'aborted');
    raceAc.abort();
    r0();
    assert.equal(await raceP, 'aborted');
    assert.equal(sem.activeCount, 0);
    assert.equal(sem.queuedCount, 0);
  });
});

// ============================================================================
// Chaos-2: 교착 · 깊이(1->2->3->4 vs 5) · 자기 위임 차단 · 권한 하향 강제 · 401 거부
// ============================================================================

describe('Chaos-2: Circular deadlock A->B->C->A, depth 1..4 vs 5, self-delegation block, mode ceiling, and HTTP 401 auth', () => {
  it('detects A->B->C->A circular wait via AgentAwaits & live MCP send_message deadlock_detected', async () => {
    let serviceRef: OrchestratorCoreService | null = null;
    const emit = (ev: AgentEvent) => serviceRef?.onAgentEvent(ev);
    const { codex, registry } = makeRegistry(emit);

    const config: OrchestratorPluginConfig = {
      ...DEFAULT_ORCHESTRATOR_CONFIG,
      codexMaxConcurrency: 4,
      maxDelegationDepth: 4,
    };
    const service = new OrchestratorCoreService({
      adapters: registry,
      getConfig: () => config,
      stdioBridgePath: resolveBuiltStdioBridgePath(),
      nodeExecPath: process.execPath,
      watchdogSweepIntervalMs: 0,
    });
    serviceRef = service;
    const bound = await service.start();

    try {
      // 1. Direct AgentAwaits cycle detection A -> B -> C -> A
      const awaits = new AgentAwaits();
      const relAB = awaits.hold('A', ['B'], { interruptible: false });
      const relBC = awaits.hold('B', ['C'], { interruptible: false });
      assert.deepEqual(awaits.wouldCreateCycle('C', 'A'), ['B']);
      assert.deepEqual(awaits.blockedVia('A', 'C'), ['B']);
      assert.equal(awaits.wouldCreateCycle('A', 'A')?.length, 0);
      relAB();
      relBC();
      assert.equal(awaits.wouldCreateCycle('C', 'A'), undefined);

      // 2. Live 3-hop chain A (root) -> B (depth 1) -> C (depth 2) via MCP; C attempting to message A triggers deadlock_detected!
      let cToADeadlockResult: Record<string, unknown> | null = null;
      let cToSelfResult: Record<string, unknown> | null = null;

      codex.setHandler((req, emitEv) => {
        const depth = req.delegatedFrom?.depth ?? 0;
        const token = req.mcpServers?.[0]?.http?.headers?.Authorization?.replace(/^Bearer\s+/i, '') ?? '';

        void (async () => {
          emitEv({
            type: 'session_init',
            adapterId: 'agent-codex',
            tabSessionId: req.tabSessionId,
            agyConversationId: `s-${req.tabSessionId}`,
          });

          if (depth === 1) {
            // B delegates synchronously to C
            await callMcpToolHttp(bound.url, token, 201, 'delegate_task', {
              role: 'coder',
              targetAdapter: 'agent-codex',
              prompt: 'hop-C-task',
              waitMode: 'wait',
              timeoutMs: 3_000,
            });
          } else if (depth === 2) {
            // C tries to send_message back to A (circular wait: A -> B -> C -> A)!
            const cycleCall = await callMcpToolHttp(bound.url, token, 202, 'send_message', {
              targetSessionId: 'session-A',
              message: 'Wait for me, A!',
            });
            cToADeadlockResult = cycleCall.payload;

            // C tries to send_message to itself -> self_recursion_denied!
            const selfCall = await callMcpToolHttp(bound.url, token, 203, 'send_message', {
              targetSessionId: req.tabSessionId,
              message: 'talking to myself',
            });
            cToSelfResult = selfCall.payload;
          }

          emitEv({ type: 'text_delta', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, delta: `depth-${depth}-done` });
          emitEv({ type: 'done', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, exitCode: 0 });
        })();

        return { ok: true };
      });

      const res = await service.delegateFromHost(
        { tabSessionId: 'session-A', adapterId: 'agent-agy', cwd: process.cwd(), mode: 'auto' },
        { role: 'coder', targetAdapter: 'agent-codex', prompt: 'hop-B-task', waitMode: 'wait', timeoutMs: 4_000 }
      );

      assert.equal(res.ok, true);
      assert.ok(cToADeadlockResult);
      assert.equal((cToADeadlockResult as Record<string, unknown>).ok, false);
      assert.equal((cToADeadlockResult as Record<string, unknown>).errorCode, 'deadlock_detected');
      assert.ok(Array.isArray((cToADeadlockResult as Record<string, unknown>).via));

      assert.ok(cToSelfResult);
      assert.equal((cToSelfResult as Record<string, unknown>).ok, false);
      assert.equal((cToSelfResult as Record<string, unknown>).errorCode, 'self_recursion_denied');
    } finally {
      await service.dispose();
    }
  });

  it('allows nested delegation depth 1->2->3->4 and strictly blocks depth 5 + duplicate self-delegation', async () => {
    let serviceRef: OrchestratorCoreService | null = null;
    const emit = (ev: AgentEvent) => serviceRef?.onAgentEvent(ev);
    const { codex, registry } = makeRegistry(emit);

    const config: OrchestratorPluginConfig = {
      ...DEFAULT_ORCHESTRATOR_CONFIG,
      codexMaxConcurrency: 6,
      maxDelegationDepth: 99, // Even an oversized config must be hard-capped at 4!
    };
    const service = new OrchestratorCoreService({
      adapters: registry,
      getConfig: () => config,
      stdioBridgePath: resolveBuiltStdioBridgePath(),
      nodeExecPath: process.execPath,
      watchdogSweepIntervalMs: 0,
    });
    serviceRef = service;
    const bound = await service.start();

    try {
      const reachedDepths: number[] = [];
      let depth5Response: Record<string, unknown> | null = null;

      codex.setHandler((req, emitEv) => {
        const depth = req.delegatedFrom?.depth ?? 0;
        const token = req.mcpServers?.[0]?.http?.headers?.Authorization?.replace(/^Bearer\s+/i, '') ?? '';
        reachedDepths.push(depth);

        void (async () => {
          emitEv({
            type: 'session_init',
            adapterId: 'agent-codex',
            tabSessionId: req.tabSessionId,
            agyConversationId: `d-${depth}`,
          });

          if (depth < 4) {
            const nextCall = await callMcpToolHttp(bound.url, token, 300 + depth, 'delegate_task', {
              role: 'coder',
              targetAdapter: 'agent-codex',
              prompt: `chain-to-depth-${depth + 1}`,
              waitMode: 'wait',
              timeoutMs: 4_000,
            });
            assert.equal(nextCall.httpStatus, 200);
            assert.equal(nextCall.payload?.ok, true, `depth ${depth}->${depth + 1} must be allowed`);
          } else if (depth === 4) {
            // Attempting depth 4 -> depth 5 MUST be rejected with max_depth_exceeded!
            const blockedCall = await callMcpToolHttp(bound.url, token, 305, 'delegate_task', {
              role: 'coder',
              targetAdapter: 'agent-codex',
              prompt: 'forbidden-depth-5',
              waitMode: 'wait',
              timeoutMs: 2_000,
            });
            depth5Response = blockedCall.payload;
          }

          emitEv({ type: 'text_delta', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, delta: `ok-d${depth}` });
          emitEv({ type: 'done', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, exitCode: 0 });
        })();

        return { ok: true };
      });

      const rootRes = await service.delegateFromHost(
        { tabSessionId: 'depth-root', adapterId: 'agent-agy', cwd: process.cwd(), mode: 'auto' },
        { role: 'coder', targetAdapter: 'agent-codex', prompt: 'chain-to-depth-1', waitMode: 'wait', timeoutMs: 5_000 }
      );

      assert.equal(rootRes.ok, true);
      assert.deepEqual(reachedDepths, [1, 2, 3, 4], 'depths 1, 2, 3, 4 must execute; depth 5 must never spawn');
      assert.ok(depth5Response);
      assert.equal((depth5Response as Record<string, unknown>).ok, false);
      assert.equal((depth5Response as Record<string, unknown>).errorCode, 'max_depth_exceeded');

      // Self-delegation duplicate guard: same session issuing identical active prompt (whitespace-normalized) -> blocked!
      let releaseHold: (() => void) | null = null;
      codex.setHandler((req, emitEv) => {
        releaseHold = () => {
          emitEv({ type: 'text_delta', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, delta: 'done' });
          emitEv({ type: 'done', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, exitCode: 0 });
        };
        return { ok: true };
      });

      const dupScope = service.issueCallerScope({
        tabSessionId: 'dup-caller',
        adapterId: 'agent-agy',
        cwd: process.cwd(),
        mode: 'auto',
      });
      const first = await callMcpToolHttp(bound.url, dupScope.token, 401, 'delegate_task', {
        role: 'coder',
        targetAdapter: 'agent-codex',
        prompt: 'Analyze   module   alpha',
        waitMode: 'async',
      });
      assert.equal(first.payload?.ok, true);

      const duplicate = await callMcpToolHttp(bound.url, dupScope.token, 402, 'delegate_task', {
        role: 'coder',
        targetAdapter: 'agent-codex',
        prompt: '  Analyze module alpha  ',
        waitMode: 'async',
      });
      assert.equal(duplicate.payload?.ok, false);
      assert.equal(duplicate.payload?.errorCode, 'self_recursion_denied');

      (releaseHold as (() => void) | null)?.();
      await sleep(20);
    } finally {
      await service.dispose();
    }
  });

  it('enforces strict/plan downward-only mode ceiling and rejects invalid/revoked/cross-server tokens with HTTP 401', async () => {
    let serviceRef: OrchestratorCoreService | null = null;
    const emit = (ev: AgentEvent) => serviceRef?.onAgentEvent(ev);
    const { codex, registry } = makeRegistry(emit);

    const config: OrchestratorPluginConfig = { ...DEFAULT_ORCHESTRATOR_CONFIG };
    const service = new OrchestratorCoreService({
      adapters: registry,
      getConfig: () => config,
      stdioBridgePath: resolveBuiltStdioBridgePath(),
      nodeExecPath: process.execPath,
      watchdogSweepIntervalMs: 0,
    });
    serviceRef = service;
    const bound = await service.start();

    // Secondary MCP server instance to produce an authentic token belonging to a different session/server.
    const foreignServer = new OrchestratorMcpServer({
      callTool: () => ({ data: { ok: true } }),
    });
    await foreignServer.start();

    try {
      const strictScope = service.issueCallerScope({
        tabSessionId: 'strict-parent',
        adapterId: 'agent-agy',
        cwd: process.cwd(),
        mode: 'strict',
      });
      const planScope = service.issueCallerScope({
        tabSessionId: 'plan-parent',
        adapterId: 'agent-claude',
        cwd: process.cwd(),
        mode: 'plan',
      });

      // strict parent cannot escalate to turbo, auto, accept-edits, or plan
      for (const escalated of ['turbo', 'auto', 'accept-edits', 'plan'] as const) {
        const res = await callMcpToolHttp(bound.url, strictScope.token, 501, 'delegate_task', {
          role: 'coder',
          targetAdapter: 'agent-codex',
          prompt: `escalate-strict-to-${escalated}`,
          mode: escalated,
        });
        assert.equal(res.httpStatus, 200);
        assert.equal(res.payload?.ok, false);
        assert.equal(res.payload?.errorCode, 'forbidden_tool');
        assert.match(String(res.payload?.error ?? ''), /mode_escalation_denied/);
      }

      // strict parent with omitted mode inherits strict (forced ceiling)
      const strictInherit = await callMcpToolHttp(bound.url, strictScope.token, 502, 'delegate_task', {
        role: 'coder',
        targetAdapter: 'agent-codex',
        prompt: 'strict-inherit-work',
        waitMode: 'wait',
        timeoutMs: 3_000,
      });
      assert.equal(strictInherit.payload?.ok, true);
      assert.equal(strictInherit.payload?.mode, 'strict');
      assert.equal(codex.sentPrompts.at(-1)?.mode, 'strict');

      // plan parent cannot escalate to turbo or auto, but CAN delegate to plan or strict
      for (const escalated of ['turbo', 'auto', 'accept-edits'] as const) {
        const res = await callMcpToolHttp(bound.url, planScope.token, 503, 'delegate_task', {
          role: 'coder',
          targetAdapter: 'agent-codex',
          prompt: `escalate-plan-to-${escalated}`,
          mode: escalated,
        });
        assert.equal(res.payload?.ok, false);
        assert.match(String(res.payload?.error ?? ''), /mode_escalation_denied/);
      }

      const planToStrict = await callMcpToolHttp(bound.url, planScope.token, 504, 'delegate_task', {
        role: 'coder',
        targetAdapter: 'agent-codex',
        prompt: 'plan-downward-to-strict',
        mode: 'strict',
        waitMode: 'wait',
        timeoutMs: 3_000,
      });
      assert.equal(planToStrict.payload?.ok, true);
      assert.equal(planToStrict.payload?.mode, 'strict');

      // Verify pure resolveDelegatedChatMode and evaluateMcpToolGate parity
      assert.equal(resolveDelegatedChatMode('strict', 'turbo').ok, false);
      assert.equal(resolveDelegatedChatMode('plan', 'auto').ok, false);
      assert.deepEqual(resolveDelegatedChatMode('plan', 'strict'), { ok: true, mode: 'strict' });
      assert.equal(
        evaluateMcpToolGate({ scope: strictScope, toolName: 'delegate_task', args: { prompt: 'x', mode: 'auto' } })
          .allowed,
        false
      );

      // HTTP 401 checks:
      // (a) Missing Authorization header
      const noAuth = await httpPostRaw(bound.url, JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }));
      assert.equal(noAuth.status, 401);

      // (b) Malformed / wrong Bearer token
      const badToken = await httpPostRaw(bound.url, JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }), {
        Authorization: 'Bearer totally-wrong-secret',
      });
      assert.equal(badToken.status, 401);

      // (c) Non-Bearer scheme
      const basicScheme = await httpPostRaw(bound.url, JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }), {
        Authorization: `Basic ${strictScope.token}`,
      });
      assert.equal(basicScheme.status, 401);

      // (d) Foreign/other-session server token -> HTTP 401
      const foreignScope = foreignServer.issueScope({
        tabSessionId: 'foreign-tab',
        adapterId: 'agent-agy',
        cwd: process.cwd(),
        mode: 'turbo',
      });
      const foreignAuth = await httpPostRaw(bound.url, JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'ping' }), {
        Authorization: `Bearer ${foreignScope.token}`,
      });
      assert.equal(foreignAuth.status, 401);

      // (e) Rotated/revoked session token after prepareSessionInjection mode downgrade (auto -> strict) -> HTTP 401!
      const injAuto = service.prepareSessionInjection({
        tabSessionId: 'rotatable-tab',
        adapterId: 'agent-agy',
        cwd: process.cwd(),
        mode: 'auto',
      });
      assert.ok(injAuto?.mcpServer.http?.headers?.Authorization);
      const oldTokenHeader = injAuto.mcpServer.http.headers.Authorization;

      // Rotate session mode to strict -> old auto token MUST be revoked immediately -> HTTP 401!
      service.prepareSessionInjection({
        tabSessionId: 'rotatable-tab',
        adapterId: 'agent-agy',
        cwd: process.cwd(),
        mode: 'strict',
      });
      const staleSessionToken = await httpPostRaw(
        bound.url,
        JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'ping' }),
        { Authorization: oldTokenHeader }
      );
      assert.equal(staleSessionToken.status, 401, 'old token from rotated session must be rejected with HTTP 401');

      // (f) Completed child task's revoked token -> HTTP 401!
      const childToken = codex.sentPrompts.at(-1)?.mcpServers?.[0]?.http?.headers?.Authorization;
      assert.ok(childToken, 'completed child must have received an MCP token');
      const deadChildAuth = await httpPostRaw(
        bound.url,
        JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'ping' }),
        { Authorization: childToken }
      );
      assert.equal(deadChildAuth.status, 401, 'completed child token must be revoked and return HTTP 401');
    } finally {
      await foreignServer.stop();
      await service.dispose();
    }
  });
});

// ============================================================================
// Chaos-3: Real Subprocess `dist-electron/mcp-stdio-bridge.cjs` Chaos
// ============================================================================

describe('Chaos-3: Real dist-electron/mcp-stdio-bridge.cjs subprocess chaos', () => {
  const spawnBridge = (url: string, token: string): ChildProcess => {
    const bridgePath = resolveBuiltStdioBridgePath();
    assert.ok(fs.existsSync(bridgePath), `Expected built stdio bridge at ${bridgePath}`);
    return spawn(process.execPath, [bridgePath], {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        AGY_ORCH_MCP_URL: url,
        AGY_ORCH_MCP_TOKEN: token,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  };

  it('survives broken JSON, 256KB payload round-trip, and 50 concurrent pipelined requests with zero truncation on stdin EOF', async () => {
    const server = new OrchestratorMcpServer({
      callTool: async (_scope, toolName, args) => {
        const seq = typeof args.seq === 'number' ? args.seq : 0;
        const blob = typeof args.blob === 'string' ? args.blob : '';
        if (seq > 0 && seq % 7 === 0) {
          await sleep(15);
        }
        return {
          data: {
            ok: true,
            tool: toolName,
            seq,
            echoLen: blob.length,
            echo: blob,
          },
        };
      },
    });
    const bound = await server.start();

    try {
      const scope = server.issueScope({
        tabSessionId: 'chaos3-tab',
        adapterId: 'agent-agy',
        cwd: process.cwd(),
        mode: 'auto',
      });

      const child = spawnBridge(bound.url, scope.token);
      const pid = child.pid!;
      const stdoutLines: string[] = [];
      let stderrBuf = '';
      child.stderr?.on('data', (c: Buffer) => {
        stderrBuf += c.toString('utf8');
      });

      const rl = readline.createInterface({ input: child.stdout! });
      const rlClosed = new Promise<void>((resolve) => rl.once('close', () => resolve()));
      rl.on('line', (line) => {
        if (line.trim()) stdoutLines.push(line);
      });

      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        child.once('exit', (code, signal) => resolve({ code, signal }));
      });

      // 1. Throw garbage / malformed JSON frames at the bridge
      child.stdin!.write('{broken json\n');
      child.stdin!.write('not-json-at-all\n');
      child.stdin!.write('[]\n');
      child.stdin!.write('null\n');
      child.stdin!.write('   \n');

      // 2. Send a massive 256KB payload request & expect full 256KB echo back without truncation!
      const hugeBlob = 'A'.repeat(256 * 1024);
      child.stdin!.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'huge-256k',
          method: 'tools/call',
          params: {
            name: 'task_status',
            arguments: { taskId: 'huge', blob: hugeBlob },
          },
        }) + '\n'
      );

      // 3. Pipeline 50 concurrent requests back-to-back, then immediately close stdin (EOF)!
      for (let i = 1; i <= 50; i += 1) {
        child.stdin!.write(
          JSON.stringify({
            jsonrpc: '2.0',
            id: i,
            method: 'tools/call',
            params: {
              name: 'orchestrator_capabilities',
              arguments: { seq: i, blob: `payload-${i}-${'Z'.repeat(512)}` },
            },
          }) + '\n'
        );
      }
      child.stdin!.end();

      const [exitInfo] = await withTimeout(
        Promise.all([exitPromise, rlClosed]),
        10_000,
        () => {
          child.kill('SIGKILL');
          return new Error(`mcp-stdio-bridge hung on 256KB + 50 pipelined requests (stderr=${stderrBuf})`);
        }
      );

      assert.equal(exitInfo.code, 0, `expected clean exit 0, got code=${exitInfo.code} signal=${exitInfo.signal} stderr=${stderrBuf}`);
      assert.equal(isProcessAlive(pid), false, 'bridge process must not remain alive as zombie');

      // Parse every single response line — zero truncated JSON lines allowed!
      const parsedById = new Map<string | number, Record<string, unknown>>();
      for (const raw of stdoutLines) {
        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(raw) as Record<string, unknown>;
        } catch (err) {
          assert.fail(
            `Truncated or corrupted JSON frame from mcp-stdio-bridge (len=${raw.length}): ${String(err)}`
          );
        }
        if (obj.id !== undefined && obj.id !== null) {
          parsedById.set(obj.id as string | number, obj);
        }
      }

      // Verify 256KB payload round-tripped completely intact
      const hugeRes = parsedById.get('huge-256k');
      assert.ok(hugeRes, '256KB response frame missing (likely truncated before stdout drain on process.exit)');
      const hugeText = (hugeRes.result as { content: Array<{ text: string }> }).content[0].text;
      const hugeInner = JSON.parse(hugeText) as { echoLen: number; echo: string };
      assert.equal(hugeInner.echoLen, 256 * 1024);
      assert.equal(hugeInner.echo.length, 256 * 1024);

      // Verify all 50 pipelined responses arrived cleanly
      for (let i = 1; i <= 50; i += 1) {
        const res = parsedById.get(i);
        assert.ok(res, `missing pipelined response id=${i} (received ${parsedById.size} responses)`);
        const inner = JSON.parse(
          (res.result as { content: Array<{ text: string }> }).content[0].text
        ) as { ok: boolean; seq: number };
        assert.equal(inner.ok, true);
        assert.equal(inner.seq, i);
      }

      // 4. Standalone 256KB response immediately followed by stdin EOF (must drain stdout before process.exit(0)!)
      const childHuge = spawnBridge(bound.url, scope.token);
      const pidHuge = childHuge.pid!;
      let hugeRawOut = '';
      const hugeStdoutEnd = new Promise<void>((resolve) => childHuge.stdout!.once('end', () => resolve()));
      childHuge.stdout!.on('data', (chunk: Buffer) => {
        hugeRawOut += chunk.toString('utf8');
      });
      const hugeExitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
        childHuge.once('exit', (code, signal) => resolve({ code, signal }));
      });
      childHuge.stdin!.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'huge-eof-drain',
          method: 'tools/call',
          params: { name: 'task_status', arguments: { taskId: 'huge-eof', blob: hugeBlob } },
        }) + '\n'
      );
      const [hugeExit] = await withTimeout(
        Promise.all([hugeExitPromise, hugeStdoutEnd]),
        5_000,
        () => {
          childHuge.kill('SIGKILL');
          return new Error('mcp-stdio-bridge hung on standalone 256KB EOF drain test');
        }
      );
      assert.equal(hugeExit.code, 0);
      assert.equal(isProcessAlive(pidHuge), false);
      let hugeEofParsed: Record<string, unknown>;
      try {
        hugeEofParsed = JSON.parse(hugeRawOut.trim()) as Record<string, unknown>;
      } catch (err) {
        assert.fail(
          `256KB response truncated on stdin EOF (got ${hugeRawOut.length} bytes, expected >262144; process.exit(0) fired before stdout drained): ${String(err)}`
        );
      }
      assert.equal(hugeEofParsed.id, 'huge-eof-drain');
      const hugeEofInner = JSON.parse(
        (hugeEofParsed.result as { content: Array<{ text: string }> }).content[0].text
      ) as { echoLen: number };
      assert.equal(hugeEofInner.echoLen, 256 * 1024);
    } finally {
      await server.stop();
    }
  });

  it('handles abrupt server shutdown (ECONNREFUSED & mid-response socket drop) and SIGTERM bursts with 0 hang / 0 zombies', async () => {
    // Part A: Server abrupt stop mid-flight & ECONNREFUSED after stop
    const server = new OrchestratorMcpServer({
      callTool: async () => {
        await sleep(5_000); // intentionally slow so server.stop() kills active socket mid-flight
        return { data: { ok: true } };
      },
    });
    const bound = await server.start();
    const scope = server.issueScope({
      tabSessionId: 'chaos3-drop',
      adapterId: 'agent-agy',
      cwd: process.cwd(),
      mode: 'auto',
    });

    const childA = spawnBridge(bound.url, scope.token);
    const pidA = childA.pid!;
    const framesA: Array<Record<string, unknown>> = [];
    const rlA = readline.createInterface({ input: childA.stdout! });
    rlA.on('line', (l) => {
      if (l.trim()) framesA.push(JSON.parse(l) as Record<string, unknown>);
    });

    childA.stdin!.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'inflight-drop',
        method: 'tools/call',
        params: { name: 'orchestrator_capabilities', arguments: {} },
      }) + '\n'
    );
    await sleep(40);

    // Kill HTTP server abruptly while request is in flight!
    await server.stop();

    // Also send a post-shutdown request hitting ECONNREFUSED, then EOF!
    childA.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id: 'after-stop', method: 'ping' }) + '\n');
    childA.stdin!.end();

    const exitA = await withTimeout(
      new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
        childA.once('exit', (code, signal) => resolve({ code, signal }))
      ),
      4_000,
      () => {
        childA.kill('SIGKILL');
        return new Error('mcp-stdio-bridge hung after server stop / ECONNREFUSED');
      }
    );
    await waitFor(() => framesA.length >= 2, 1000, '2 fallback error frames');
    assert.equal(exitA.code, 0);
    assert.equal(isProcessAlive(pidA), false);
    assert.ok(framesA.some((f) => f.id === 'inflight-drop' && (f.error as { code: number })?.code === -32603));
    assert.ok(framesA.some((f) => f.id === 'after-stop' && (f.error as { code: number })?.code === -32603));

    // Part B: Abrupt socket destroy AFTER sending HTTP 200 headers (partial body reset -> must NOT hang!)
    const partialDropServer = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' });
      res.write('{"jsonrpc":"2.0","id":"partial"'); // incomplete body
      setTimeout(() => {
        res.socket?.destroy(); // abrupt TCP RST after headers!
      }, 25);
    });
    await new Promise<void>((resolve) => partialDropServer.listen(0, '127.0.0.1', () => resolve()));
    const dropPort = (partialDropServer.address() as { port: number }).port;

    let childB: ChildProcess | null = null;
    try {
      childB = spawnBridge(`http://127.0.0.1:${dropPort}/mcp`, 'tok-partial');
      const pidB = childB.pid!;
      const framesB: Array<Record<string, unknown>> = [];
      const rlB = readline.createInterface({ input: childB.stdout! });
      const rlBClosed = new Promise<void>((resolve) => rlB.once('close', () => resolve()));
      rlB.on('line', (l) => {
        if (l.trim()) framesB.push(JSON.parse(l) as Record<string, unknown>);
      });

      // Keep stdin open like a real `agy acp` session while server drops the socket mid-response!
      childB.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id: 'partial', method: 'ping' }) + '\n');

      await waitFor(
        () => framesB.some((f) => f.id === 'partial' && (f.error as { code: number })?.code === -32603),
        1_500,
        'JSON-RPC -32603 error frame on mid-response socket drop while stdin is open'
      );

      childB.stdin!.end();
      const [exitB] = await withTimeout(
        Promise.all([
          new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
            childB!.once('exit', (code, signal) => resolve({ code, signal }))
          ),
          rlBClosed,
        ]),
        2_000,
        () => {
          childB?.kill('SIGKILL');
          return new Error('mcp-stdio-bridge hung on EOF after mid-response socket drop!');
        }
      );
      assert.equal(exitB.code, 0, 'bridge must exit cleanly after mid-response socket drop');
      assert.equal(isProcessAlive(pidB), false);
    } finally {
      if (childB && childB.exitCode === null && childB.signalCode === null) {
        try {
          childB.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
      await new Promise<void>((resolve) => {
        partialDropServer.closeAllConnections?.();
        partialDropServer.close(() => resolve());
      });
    }

    // Part C: SIGTERM burst while bridge has open stdin & in-flight call -> rapid clean termination, 0 zombies!
    const hangServer = http.createServer((_req, _res) => {
      // Never replies until closed
    });
    await new Promise<void>((resolve) => hangServer.listen(0, '127.0.0.1', () => resolve()));
    const hangPort = (hangServer.address() as { port: number }).port;

    try {
      const childC = spawnBridge(`http://127.0.0.1:${hangPort}/mcp`, 'tok-term');
      const pidC = childC.pid!;
      childC.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id: 'sigterm-req', method: 'ping' }) + '\n');
      await sleep(30);

      // Fire 5 rapid SIGTERM signals
      for (let i = 0; i < 5; i += 1) {
        try {
          childC.kill('SIGTERM');
        } catch {
          // already dead
        }
      }

      const exitC = await withTimeout(
        new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
          childC.once('exit', (code, signal) => resolve({ code, signal }))
        ),
        3_000,
        () => {
          childC.kill('SIGKILL');
          return new Error('mcp-stdio-bridge failed to exit on SIGTERM burst');
        }
      );
      assert.ok(exitC.signal === 'SIGTERM' || exitC.code === 0, `unexpected exit: ${JSON.stringify(exitC)}`);
      assert.equal(isProcessAlive(pidC), false, 'SIGTERM target must not linger as zombie');
    } finally {
      await new Promise<void>((resolve) => {
        hangServer.closeAllConnections?.();
        hangServer.close(() => resolve());
      });
    }
  });
});

// ============================================================================
// Chaos-4: 인박스 레이스(5연속 FIFO) · 한/영 plan_only · 서킷 브레이크 · 3-창 1회 정산
// ============================================================================

describe('Chaos-4: Inbox 5x steerRefused FIFO race, KO/EN plan_only cap, circuit breaker, and 3-window YieldQueue idempotency', () => {
  it('buffers 5 sequential DelegationEdge completions during parent inTurn (including async steerRefused vs done race) and redelivers in strict FIFO order with 0 loss', async () => {
    let serviceRef: OrchestratorCoreService | null = null;
    const emit = (ev: AgentEvent) => serviceRef?.onAgentEvent(ev);
    const { agy, codex, registry } = makeRegistry(emit);

    const config: OrchestratorPluginConfig = {
      ...DEFAULT_ORCHESTRATOR_CONFIG,
      codexMaxConcurrency: 6,
    };
    const service = new OrchestratorCoreService({
      adapters: registry,
      getConfig: () => config,
      stdioBridgePath: resolveBuiltStdioBridgePath(),
      nodeExecPath: process.execPath,
      inboxBatchDelayMs: 12,
      inboxMaxBatchWaitMs: 25,
      watchdogSweepIntervalMs: 0,
    });
    serviceRef = service;
    await service.start();

    try {
      let parentBusy = true;
      const deliveredPrompts: AgentSendPromptRequest[] = [];

      agy.setHandler((req) => {
        if (req.tabSessionId === 'busy-parent-5x') {
          if (parentBusy) {
            return { ok: false, steerRefused: 'not_steerable' };
          }
          deliveredPrompts.push(req);
          return { ok: true };
        }
        return { ok: true };
      });

      const childFinishers = new Map<string, () => void>();
      codex.setHandler((req, emitEv) => {
        childFinishers.set(req.prompt, () => {
          emitEv({
            type: 'session_init',
            adapterId: 'agent-codex',
            tabSessionId: req.tabSessionId,
            agyConversationId: `c-${req.prompt}`,
          });
          emitEv({
            type: 'text_delta',
            adapterId: 'agent-codex',
            tabSessionId: req.tabSessionId,
            delta: `PAYLOAD-${req.prompt}`,
          });
          emitEv({
            type: 'done',
            adapterId: 'agent-codex',
            tabSessionId: req.tabSessionId,
            exitCode: 0,
          });
        });
        return { ok: true };
      });

      // Spawn 5 async child tasks while parent is busy inTurn.
      for (let i = 1; i <= 5; i += 1) {
        const r = await service.delegateFromHost(
          { tabSessionId: 'busy-parent-5x', adapterId: 'agent-agy', cwd: process.cwd(), mode: 'auto' },
          { role: 'coder', targetAdapter: 'agent-codex', prompt: `EDGE-${i}`, waitMode: 'async' }
        );
        assert.equal(r.ok, true);
      }

      await waitFor(() => childFinishers.size === 5, 2000, 'all 5 child tasks dispatched');

      // Complete all 5 edges sequentially with spacing > inboxBatchDelayMs so each hits deliverInboxBatch as a separate deferred batch!
      for (let i = 1; i <= 5; i += 1) {
        childFinishers.get(`EDGE-${i}`)!();
        await sleep(35);
      }

      assert.equal(deliveredPrompts.length, 0, 'must never interrupt parent while inTurn');
      assert.equal(
        service.getDeferredInboxCount('busy-parent-5x'),
        5,
        'all 5 batches must be held in deferred FIFO queue'
      );

      // Parent finishes turn -> done triggers redelivery of all 5 batches in strict FIFO order!
      parentBusy = false;
      service.onAgentEvent({
        type: 'done',
        adapterId: 'agent-agy',
        tabSessionId: 'busy-parent-5x',
        exitCode: 0,
      });

      await waitFor(() => deliveredPrompts.length === 1, 2000, 'redelivery of 5 deferred batches');
      assert.equal(service.getDeferredInboxCount('busy-parent-5x'), 0);
      assert.equal(deliveredPrompts[0].deliveryMode, 'follow_up');

      const envelopes = parseTrailingEnvelopes(deliveredPrompts[0].prompt);
      assert.ok(envelopes, 'redelivered combined payload must parse cleanly as trailing envelopes');
      assert.equal(envelopes.length, 5, 'must preserve all 5 envelopes with zero loss');
      for (let i = 1; i <= 5; i += 1) {
        assert.ok(
          envelopes[i - 1].text.includes(`PAYLOAD-EDGE-${i}`),
          `FIFO order violated at index ${i - 1}: got "${envelopes[i - 1].text}"`
        );
      }

      // Now test the subtle ASYNC race: `deliverInboxBatch` awaits an async `sendPrompt` that will return
      // `steerRefused`, and parent emits `done` WHILE that `sendPrompt` promise is still in flight!
      const raceDelivered: AgentSendPromptRequest[] = [];
      let resolveFirstRefusal: ((res: AgentSendPromptResult) => void) | null = null;
      let raceFirstAttempt = true;

      agy.setHandler((req) => {
        if (req.tabSessionId === 'race-parent') {
          if (raceFirstAttempt) {
            raceFirstAttempt = false;
            return new Promise<AgentSendPromptResult>((resolve) => {
              resolveFirstRefusal = resolve;
            });
          }
          raceDelivered.push(req);
          return { ok: true };
        }
        return { ok: true };
      });

      codex.setHandler((req, emitEv) => {
        setTimeout(() => {
          emitEv({ type: 'text_delta', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, delta: 'RACE-PAYLOAD' });
          emitEv({ type: 'done', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, exitCode: 0 });
        }, 5);
        return { ok: true };
      });

      await service.delegateFromHost(
        { tabSessionId: 'race-parent', adapterId: 'agent-agy', cwd: process.cwd(), mode: 'auto' },
        { role: 'coder', targetAdapter: 'agent-codex', prompt: 'RACE-EDGE', waitMode: 'async' }
      );

      // Wait until deliverInboxBatch is mid-await on async sendPrompt
      await waitFor(() => resolveFirstRefusal !== null, 2000, 'async deliverInboxBatch in flight');

      // Parent finishes its turn and emits `done` BEFORE the in-flight sendPrompt resolves with steerRefused!
      service.onAgentEvent({
        type: 'done',
        adapterId: 'agent-agy',
        tabSessionId: 'race-parent',
        exitCode: 0,
      });

      // Now the stale in-flight sendPrompt resolves with steerRefused!
      (resolveFirstRefusal as unknown as (res: AgentSendPromptResult) => void)({
        ok: false,
        steerRefused: 'not_steerable',
      });

      // The deferred batch MUST NOT be stranded forever — it must be delivered once the parent is idle!
      await waitFor(() => raceDelivered.length === 1, 1500, 'race-deferred batch must not be orphaned after done');
      assert.ok(raceDelivered[0].prompt.includes('RACE-PAYLOAD'));
      assert.equal(service.getDeferredInboxCount('race-parent'), 0);
    } finally {
      await service.dispose();
    }
  });

  it('caps Korean & English plan_only loops at exactly 2 auto-continuations and settles with needs_followup', async () => {
    let serviceRef: OrchestratorCoreService | null = null;
    const emit = (ev: AgentEvent) => serviceRef?.onAgentEvent(ev);
    const { codex, registry } = makeRegistry(emit);

    const config: OrchestratorPluginConfig = { ...DEFAULT_ORCHESTRATOR_CONFIG };
    const service = new OrchestratorCoreService({
      adapters: registry,
      getConfig: () => config,
      stdioBridgePath: resolveBuiltStdioBridgePath(),
      nodeExecPath: process.execPath,
      watchdogSweepIntervalMs: 0,
    });
    serviceRef = service;
    await service.start();

    try {
      // Case A: Korean plan_only narrations (initial + 2 continuations = 3 turns -> needs_followup)
      let koTurns = 0;
      codex.setHandler((req, emitEv) => {
        koTurns += 1;
        setTimeout(() => {
          emitEv({ type: 'session_init', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, agyConversationId: 'ko-plan' });
          emitEv({
            type: 'text_delta',
            adapterId: 'agent-codex',
            tabSessionId: req.tabSessionId,
            delta: koTurns === 1 ? '먼저 코드를 살펴보겠습니다.' : `다음 단계:\n- 항목 ${koTurns} 수정하겠습니다`,
          });
          emitEv({ type: 'done', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, exitCode: 0 });
        }, 5);
        return { ok: true };
      });

      const koRes = await service.delegateFromHost(
        { tabSessionId: 'plan-ko-parent', adapterId: 'agent-agy', cwd: process.cwd(), mode: 'auto' },
        { role: 'coder', targetAdapter: 'agent-codex', prompt: 'Fix Korean bug', waitMode: 'wait', timeoutMs: 3_000 }
      );
      assert.equal(koRes.ok, true);
      assert.equal(koTurns, 3, 'Korean plan_only must stop after initial + 2 continuations (no infinite loop)');
      const koTask = service.listTasks({ limit: 10 }).find((t) => t.taskId === koRes.taskId);
      assert.equal(koTask?.planOnlyContinuations, 2);
      assert.equal(koTask?.terminalReason, 'needs_followup');

      // Case B: English plan_only narrations (initial + 2 continuations = 3 turns -> needs_followup)
      let enTurns = 0;
      codex.setHandler((req, emitEv) => {
        enTurns += 1;
        setTimeout(() => {
          emitEv({ type: 'session_init', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, agyConversationId: 'en-plan' });
          emitEv({
            type: 'text_delta',
            adapterId: 'agent-codex',
            tabSessionId: req.tabSessionId,
            delta: enTurns === 1 ? "I'll first inspect the auth handler." : "Next, I will update the schema.",
          });
          emitEv({ type: 'done', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, exitCode: 0 });
        }, 5);
        return { ok: true };
      });

      const enRes = await service.delegateFromHost(
        { tabSessionId: 'plan-en-parent', adapterId: 'agent-agy', cwd: process.cwd(), mode: 'auto' },
        { role: 'coder', targetAdapter: 'agent-codex', prompt: 'Fix English bug', waitMode: 'wait', timeoutMs: 3_000 }
      );
      assert.equal(enRes.ok, true);
      assert.equal(enTurns, 3, 'English plan_only must stop after initial + 2 continuations (no infinite loop)');
      const enTask = service.listTasks({ limit: 10 }).find((t) => t.taskId === enRes.taskId);
      assert.equal(enTask?.planOnlyContinuations, 2);
      assert.equal(enTask?.terminalReason, 'needs_followup');
    } finally {
      await service.dispose();
    }
  });

  it('transitions AutomaticRunBrake closed->open->half_open->closed on 3 consecutive failures and never leaks probeInFlight on aborted/unrouted probes', async () => {
    // Part A: Exact 3-consecutive-failure circuit breaker state machine
    let clock = 50_000;
    const transitions: string[] = [];
    const brake = new AutomaticRunBrake({
      now: () => clock,
      consecutiveProviderRefusals: 3,
      minOpenMs: 60_000,
      probeIntervalMs: 10_000,
      probeSuccessesToClose: 2,
      onChange: (state) => transitions.push(state),
    });

    assert.equal(brake.getState().state, 'closed');
    brake.recordOutcome({ priority: 'work', outcome: 'provider_refusal', nowMs: clock });
    brake.recordOutcome({ priority: 'work', outcome: 'provider_refusal', nowMs: (clock += 100) });
    assert.equal(brake.getState().state, 'closed', '2 failures must not trip threshold=3');
    brake.recordOutcome({ priority: 'work', outcome: 'provider_refusal', nowMs: (clock += 100) });
    assert.equal(brake.getState().state, 'open', '3rd consecutive failure must trip closed -> open');
    assert.equal(brake.canAdmit('work', clock).allowed, false);
    assert.equal(brake.canAdmit('person', clock).allowed, true, 'person priority must stay exempt');

    // Advance past minOpenMs -> open -> half_open
    clock += 60_000;
    const p1 = brake.canAdmit('work', clock);
    assert.equal(p1.allowed, true);
    assert.equal(p1.isProbe, true);
    assert.equal(brake.getState().state, 'half_open');

    // Failed probe reopens half_open -> open
    brake.recordOutcome({ priority: 'work', outcome: 'provider_refusal', isProbe: true, nowMs: clock });
    assert.equal(brake.getState().state, 'open');

    // Wait minOpenMs again -> half_open -> 2 healthy probes -> closed!
    clock += 60_000;
    assert.equal(brake.canAdmit('work', clock).isProbe, true);
    assert.equal(brake.getState().state, 'half_open');
    brake.recordOutcome({ priority: 'work', outcome: 'healthy', isProbe: true, nowMs: clock });
    assert.equal(brake.getState().state, 'half_open');

    clock += 10_000;
    assert.equal(brake.canAdmit('work', clock).isProbe, true);
    brake.recordOutcome({ priority: 'work', outcome: 'healthy', isProbe: true, nowMs: clock });
    assert.equal(brake.getState().state, 'closed');
    assert.deepEqual(transitions, ['open', 'half_open', 'open', 'half_open', 'closed']);

    // Part B: OrchestratorCoreService integrated probeInFlight leak guard!
    // If a half_open probe hits `no_route_available` OR gets cancelled via `cancelTask`,
    // the brake MUST NOT stay permanently stuck with `probeInFlight === true`!
    let svcClock = 1_000_000;
    let serviceRef: OrchestratorCoreService | null = null;
    const emit = (ev: AgentEvent) => serviceRef?.onAgentEvent(ev);
    const { codex, registry } = makeRegistry(emit);
    const config: OrchestratorPluginConfig = { ...DEFAULT_ORCHESTRATOR_CONFIG };
    const service = new OrchestratorCoreService({
      adapters: registry,
      getConfig: () => config,
      stdioBridgePath: resolveBuiltStdioBridgePath(),
      nodeExecPath: process.execPath,
      now: () => svcClock,
      watchdogSweepIntervalMs: 0,
    });
    serviceRef = service;
    await service.start();

    try {
      // Trip service brake open (default 5 consecutive provider refusals)
      for (let i = 0; i < 5; i += 1) {
        service.getBrake().recordOutcome({
          priority: 'work',
          outcome: 'provider_refusal',
          nowMs: svcClock + i * 100,
        });
      }
      assert.equal(service.getBrake().getState().state, 'open');

      // Advance past minOpenMs (2 min) and send a probe that fails routing (`no_route_available` via pinDirect non-existent model)
      svcClock += 130_000;
      const badProbe = await service.delegateFromHost(
        { tabSessionId: 'brake-tab', adapterId: 'agent-agy', cwd: process.cwd(), mode: 'auto' },
        {
          targetAdapter: 'agent-codex',
          targetModel: 'nonexistent-model-xyz',
          pinDirect: true,
          prompt: 'probe that fails route resolution',
          waitMode: 'wait',
        }
      );
      assert.equal(badProbe.ok, false);
      assert.equal(badProbe.errorCode, 'no_route_available');

      // Advance past probe interval (or minOpenMs) and send a valid probe — MUST NOT be stuck in "probe is currently in flight"!
      svcClock += 130_000;
      codex.setHandler((req, emitEv) => {
        setTimeout(() => {
          emitEv({ type: 'text_delta', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, delta: 'healthy-probe' });
          emitEv({ type: 'done', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, exitCode: 0 });
        }, 5);
        return { ok: true };
      });
      const recoveryProbe1 = await service.delegateFromHost(
        { tabSessionId: 'brake-tab', adapterId: 'agent-agy', cwd: process.cwd(), mode: 'auto' },
        { role: 'coder', targetAdapter: 'agent-codex', prompt: 'recovery probe 1', waitMode: 'wait', timeoutMs: 2_000 }
      );
      assert.equal(
        recoveryProbe1.ok,
        true,
        `brake got permanently wedged with probeInFlight=true after unrouted probe: ${JSON.stringify(recoveryProbe1)}`
      );

      // Next probe cancelled mid-flight must also release probeInFlight so a later probe can close the brake!
      svcClock += 70_000;
      codex.setHandler(() => ({ ok: true })); // stays running until cancelled
      const cancelProbe = await service.delegateFromHost(
        { tabSessionId: 'brake-tab', adapterId: 'agent-agy', cwd: process.cwd(), mode: 'auto' },
        { role: 'coder', targetAdapter: 'agent-codex', prompt: 'probe to cancel', waitMode: 'async' }
      );
      assert.equal(cancelProbe.ok, true);
      await sleep(15);
      await service.cancelTask(cancelProbe.taskId!, 'abort probe');

      svcClock += 130_000;
      codex.setHandler((req, emitEv) => {
        setTimeout(() => {
          emitEv({ type: 'text_delta', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, delta: 'healthy-probe-final' });
          emitEv({ type: 'done', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, exitCode: 0 });
        }, 5);
        return { ok: true };
      });
      const recoveryProbe2 = await service.delegateFromHost(
        { tabSessionId: 'brake-tab', adapterId: 'agent-agy', cwd: process.cwd(), mode: 'auto' },
        { role: 'coder', targetAdapter: 'agent-codex', prompt: 'recovery probe 2', waitMode: 'wait', timeoutMs: 2_000 }
      );
      assert.equal(
        recoveryProbe2.ok,
        true,
        `brake got permanently wedged after cancelled probe: ${JSON.stringify(recoveryProbe2)}`
      );
    } finally {
      await service.dispose();
    }
  });

  it('settles 3-window duplicate completion notifications strictly once via DelegationEdgeStore + YieldQueue + MultiClockWatchdog', async () => {
    let serviceRef: OrchestratorCoreService | null = null;
    const emit = (ev: AgentEvent) => serviceRef?.onAgentEvent(ev);
    const { agy, codex, registry } = makeRegistry(emit);

    let clock = 500_000;
    const config: OrchestratorPluginConfig = { ...DEFAULT_ORCHESTRATOR_CONFIG };
    const service = new OrchestratorCoreService({
      adapters: registry,
      getConfig: () => config,
      stdioBridgePath: resolveBuiltStdioBridgePath(),
      nodeExecPath: process.execPath,
      now: () => clock,
      inboxBatchDelayMs: 15,
      inboxMaxBatchWaitMs: 30,
      watchdogSweepIntervalMs: 0,
    });
    serviceRef = service;
    await service.start();

    try {
      const parentNotifications: AgentSendPromptRequest[] = [];
      agy.setHandler((req) => {
        if (req.tabSessionId === 'dedup-parent') {
          parentNotifications.push(req);
        }
        return { ok: true };
      });

      let childSession = '';
      codex.setHandler((req, emitEv) => {
        childSession = req.tabSessionId;
        emitEv({ type: 'session_init', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, agyConversationId: 'c-3win' });
        emitEv({ type: 'text_delta', adapterId: 'agent-codex', tabSessionId: req.tabSessionId, delta: 'partial-3win' });
        return { ok: true };
      });

      const taskRes = await service.delegateFromHost(
        { tabSessionId: 'dedup-parent', adapterId: 'agent-agy', cwd: process.cwd(), mode: 'auto' },
        { role: 'coder', targetAdapter: 'agent-codex', prompt: '3-window-race', waitMode: 'async' }
      );
      assert.equal(taskRes.ok, true);
      await waitFor(() => childSession.length > 0, 2000, 'child dispatched');

      // Fire ALL 3 settlement windows simultaneously:
      // 1) Watchdog stall sweep (advance clock beyond 300s idleStaleMs)
      // 2) Child emits `done` (terminal)
      // 3) Caller calls `cancelTask` (cancelled)
      clock += 400_000;
      const sweepPromise = service.getWatchdog().sweep(clock);
      service.onAgentEvent({
        type: 'done',
        adapterId: 'agent-codex',
        tabSessionId: childSession,
        exitCode: 0,
      });
      const cancelPromise = service.cancelTask(taskRes.taskId!, 'concurrent cancel');
      await Promise.all([sweepPromise, cancelPromise]);

      // Wait for YieldQueue + AgentInbox flush
      await sleep(80);

      // Must deliver AT MOST ONCE (strictly 1 notification, zero duplicate envelopes!)
      const allEnvelopes = parentNotifications.flatMap((p) => parseTrailingEnvelopes(p.prompt) ?? []);
      assert.equal(
        allEnvelopes.filter((e) => e.taskId === taskRes.taskId).length,
        1,
        `expected strictly 1 settlement notification across 3 concurrent windows, got ${allEnvelopes.length}`
      );

      // Direct DelegationEdgeStore + YieldQueue + MultiClockWatchdog verification
      const edges = new DelegationEdgeStore();
      let settledCalls = 0;
      const trackedEdges = new DelegationEdgeStore({
        onSettled: () => {
          settledCalls += 1;
        },
      });
      trackedEdges.openEdge({ taskId: 't-x', parentSessionId: 'p', childSessionId: 'c', waitMode: 'async' });
      assert.equal(trackedEdges.reconcileOnce('t-x', { window: 'terminal', nextState: 'auto_forwarded', output: 'ok' }).settled, true);
      assert.equal(trackedEdges.reconcileOnce('t-x', { window: 'cancelled', nextState: 'cancelled' }).settled, false);
      assert.equal(trackedEdges.reconcileOnce('t-x', { window: 'watchdog_partial', nextState: 'failed' }).settled, false);
      assert.equal(settledCalls, 1);

      // YieldQueue drops stale receipts and resolves fresh ones exactly once
      const staleIds = new Set(['t-consumed']);
      const deliveredMsgs: string[] = [];
      const yq = new YieldQueue<string>({
        isStreaming: () => false,
        injectIdle: (msgs) => {
          deliveredMsgs.push(...msgs);
        },
        scheduleIdleFlush: () => {},
      });
      yq.register<{ id: string; text: string }>('k', {
        isStale: (e) => staleIds.has(e.id),
        build: (items) => items.map((i) => i.text).join(','),
      });
      const staleReceipt = yq.enqueueWithReceipt('k', { id: 't-consumed', text: 'drop' }).catch((e: Error) => e.message);
      const freshReceipt = yq.enqueueWithReceipt('k', { id: 't-fresh', text: 'keep' }).then(() => 'ok');
      await yq.flush('idle');
      assert.match(String(await staleReceipt), /stale/i);
      assert.equal(await freshReceipt, 'ok');
      assert.deepEqual(deliveredMsgs, ['keep']);
      assert.equal(edges.getEdge('missing'), undefined);

      // MultiClockWatchdog sanity: manual sweep fires once per stalled entry
      let wdClock = 1000;
      const wdStalls: string[] = [];
      const wd = new MultiClockWatchdog({
        now: () => wdClock,
        sweepIntervalMs: 0,
        onStall: (id) => {
          wdStalls.push(id);
        },
      });
      wd.register({ taskId: 'wd-1', role: 'fast', isUnattended: true });
      wdClock += 70_000;
      await wd.sweep(wdClock);
      await wd.sweep(wdClock + 70_000);
      assert.deepEqual(wdStalls, ['wd-1']);
      wd.dispose();
    } finally {
      await service.dispose();
    }
  });
});

// ============================================================================
// Chaos-5: mcp_config.json 10x 경합 + agy -p #76 SIGKILL/empty exit-0 + chatStore 15-셀/steerRefused/RED-978
// ============================================================================

describe('Chaos-5: mcp_config.json 10x race, agy -p #76 real SIGKILL & empty exit-0, and chatStore 15-cell/steerRefused/RED-978', () => {
  it('survives 10 concurrent acquire/release waves on mcp_config.json with 0 corruption, user preservation, and refcount->0 cleanup', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-chaos-mcp-'));
    const configPath = path.join(tmpDir, 'mcp_config.json');

    try {
      // Seed a user-owned server and restrictive file permissions (0o600)
      fs.writeFileSync(
        configPath,
        JSON.stringify(
          {
            mcpServers: {
              'user-personal-server': {
                command: '/usr/local/bin/my-mcp',
                args: ['--serve'],
                env: { USER_KEY: 'keep-me' },
              },
            },
            customTopLevelKey: 'preserve-me',
          },
          null,
          2
        ) + '\n',
        { mode: 0o600 }
      );

      const sharedEntry = {
        command: process.execPath,
        args: ['/app/dist-electron/mcp-stdio-bridge.cjs'],
        env: {
          ELECTRON_RUN_AS_NODE: '1',
          AGY_ORCH_MCP_URL: 'http://127.0.0.1:45555/mcp',
          AGY_ORCH_MCP_TOKEN: 'per-session-secret-must-strip',
        },
      };
      const expectedKey = computeSharedMcpEntryKey('agy-desk-orchestrator', sharedEntry, ['AGY_ORCH_MCP_TOKEN']);

      // Wave 1: 10 concurrent registrations sharing the exact same canonical server entry
      const ownerIds = Array.from({ length: 10 }, (_, i) => `worker-owner-${i + 1}`);
      const regResults = await Promise.all(
        ownerIds.map((ownerId, idx) =>
          registerSharedMcpServers({
            ownerId,
            configPath,
            stripEnvKeys: ['AGY_ORCH_MCP_TOKEN'],
            servers: {
              'agy-desk-orchestrator': {
                ...sharedEntry,
                env: {
                  ...sharedEntry.env,
                  AGY_ORCH_MCP_TOKEN: `secret-token-${idx}`,
                },
              },
            },
          })
        )
      );
      for (const keys of regResults) {
        assert.deepEqual(keys, [expectedKey]);
      }

      // Inspect mid-flight file: valid JSON, all 10 owners refcounted, secret stripped, user entry intact
      const midParsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
        mcpServers: Record<string, Record<string, unknown>>;
        customTopLevelKey: string;
      };
      assert.equal(midParsed.customTopLevelKey, 'preserve-me');
      assert.ok(midParsed.mcpServers['user-personal-server']);
      const managedMid = midParsed.mcpServers[expectedKey];
      assert.ok(managedMid);
      assert.equal((managedMid[AGY_DESK_OWNERS_FIELD] as string[]).length, 10);
      assert.equal((managedMid.env as Record<string, string>)?.AGY_ORCH_MCP_TOKEN, undefined);

      // Wave 2: Interleaved concurrent acquire/release/prune chaos (owners 1..8 release, owners 11..13 join & leave, owners 9..10 pruned as dead)
      await Promise.all([
        ...ownerIds.slice(0, 8).map((ownerId) =>
          unregisterSharedMcpServers({ ownerId, keys: [expectedKey], configPath })
        ),
        ...['extra-11', 'extra-12', 'extra-13'].map(async (ownerId) => {
          await registerSharedMcpServers({
            ownerId,
            configPath,
            stripEnvKeys: ['AGY_ORCH_MCP_TOKEN'],
            servers: { 'agy-desk-orchestrator': sharedEntry },
          });
          await unregisterSharedMcpServers({ ownerId, keys: [expectedKey], configPath });
        }),
      ]);

      // Owners 9 & 10 still hold refcount = 2 -> entry must still exist!
      const beforePrune = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
        mcpServers: Record<string, Record<string, unknown>>;
      };
      assert.deepEqual(
        (beforePrune.mcpServers[expectedKey]?.[AGY_DESK_OWNERS_FIELD] as string[]).sort(),
        ['worker-owner-10', 'worker-owner-9']
      );

      // Prune remaining 2 crashed owners -> refcount drops to 0 -> managed entry cleanly deleted!
      const pruned = await pruneStaleMcpEntries({
        configPath,
        isOwnerAlive: () => false,
      });
      assert.deepEqual(pruned.prunedKeys, [expectedKey]);

      const finalRaw = fs.readFileSync(configPath, 'utf8');
      const finalParsed = JSON.parse(finalRaw) as {
        mcpServers: Record<string, Record<string, unknown>>;
        customTopLevelKey: string;
      };
      assert.equal(finalParsed.mcpServers[expectedKey], undefined, 'managed entry must be removed at refcount 0');
      assert.deepEqual(finalParsed.mcpServers['user-personal-server'], {
        command: '/usr/local/bin/my-mcp',
        args: ['--serve'],
        env: { USER_KEY: 'keep-me' },
      });
      assert.equal(finalParsed.customTopLevelKey, 'preserve-me');

      // Verify permissions preserved (0o600) and zero stray .tmp.* files!
      const mode = fs.statSync(configPath).mode & 0o777;
      assert.equal(mode, 0o600, `expected mode 0600 preserved, got 0${mode.toString(8)}`);
      const leftoverTmps = fs.readdirSync(tmpDir).filter((f) => f.includes('.tmp.'));
      assert.deepEqual(leftoverTmps, [], `leftover temp files found: ${leftoverTmps.join(', ')}`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces agy -p #76 real-process SIGKILL timeout (ignoring SIGTERM) and empty exit-0 failure promotion', async (t) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-chaos-76-'));
    const fakeBin = path.join(tmpDir, 'fake-agy-76.mjs');
    const pidFile = path.join(tmpDir, 'hang.pid');

    // Real executable script simulating:
    //  - `/help` -> exits 0 silently with empty output (`#76` empty exit-0 guard)
    //  - `/usage` -> traps SIGTERM (cannot be killed softly!) and hangs forever until SIGKILL!
    fs.writeFileSync(
      fakeBin,
      `#!${process.execPath}
import fs from 'node:fs';
const args = process.argv.slice(2);
const pIdx = args.indexOf('-p');
const prompt = pIdx >= 0 ? args[pIdx + 1] : '';
if (prompt === '/help') {
  process.exit(0);
}
if (prompt === '/usage') {
  process.on('SIGTERM', () => {
    // Deliberately ignore SIGTERM like a hung non-TTY agy CLI!
  });
  fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');
  setInterval(() => {}, 60_000);
}
`,
      { mode: 0o755 }
    );

    const events: AgyEvent[] = [];
    const quota = new AgyQuotaService();
    const bridge = new AgyPluginBridge({
      getConfig: () => ({
        defaultModel: 'default',
        defaultEffort: 'default',
        defaultMode: 'auto',
        localPermission: 'auto',
        allowedCommands: [],
      }),
      quota,
      emit: (ev) => events.push(ev),
      resolveBinary: () => fakeBin,
      persistSideEffects: false,
    });

    try {
      // 1. Empty exit 0 -> promoted to exitCode=1 failure
      const emptyRes = await bridge.sendPrompt({
        tabSessionId: 'tab-76-empty',
        agyConversationId: null,
        prompt: '/help',
        cwd: tmpDir,
        model: 'default',
        effort: 'default',
        mode: 'auto',
      });
      assert.equal(emptyRes.ok, true);
      const emptyDone = await waitFor(
        () => events.find((e) => e.type === 'done' && e.tabSessionId === 'tab-76-empty'),
        3000,
        'empty exit-0 done event'
      );
      assert.equal(emptyDone.type, 'done');
      assert.equal(emptyDone.exitCode, 1);
      assert.match(emptyDone.error ?? '', /exit 0 empty output guard/);

      // 2. Real hanging SIGTERM-ignoring process -> 300s SIGKILL timeout (fast-forwarded deterministically via mock.timers!)
      events.length = 0;
      t.mock.timers.enable({ apis: ['setTimeout'] });
      try {
        const hangRes = await bridge.sendPrompt({
          tabSessionId: 'tab-76-hang',
          agyConversationId: null,
          prompt: '/usage',
          cwd: tmpDir,
          model: 'default',
          effort: 'default',
          mode: 'auto',
        });
        assert.equal(hangRes.ok, true);

        const realPid = bridge.getProcessPid('tab-76-hang');
        assert.ok(typeof realPid === 'number' && realPid > 1, 'expected real hanging OS child PID');

        // Spin briefly on real wall-clock via fs check until child script has installed SIGTERM trap & written pidFile
        const deadline = Date.now() + 2000;
        while (!fs.existsSync(pidFile) && Date.now() < deadline) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
        assert.ok(fs.existsSync(pidFile), 'fake hang script must have booted and trapped SIGTERM');
        assert.equal(Number(fs.readFileSync(pidFile, 'utf8').trim()), realPid);
        assert.equal(isProcessAlive(realPid), true);

        // Fast-forward mocked setTimeout to ONE_SHOT_TIMEOUT_MS (300_000ms) -> triggers real child.kill('SIGKILL')!
        t.mock.timers.tick(ONE_SHOT_TIMEOUT_MS);

        const hangDone = events.find((e) => e.type === 'done' && e.tabSessionId === 'tab-76-hang');
        assert.ok(hangDone && hangDone.type === 'done', 'expected done event on #76 SIGKILL timeout');
        assert.equal(hangDone.exitCode, 1);
        assert.equal(hangDone.errorClass, 'watchdog_stalled');
        assert.match(hangDone.error ?? '', /300s/);

        // Restore real timers and verify the real SIGTERM-ignoring process is actually dead (SIGKILL worked)!
        t.mock.timers.reset();
        await waitFor(() => !isProcessAlive(realPid), 2000, `SIGKILL termination of PID ${realPid}`);
        assert.equal(isProcessAlive(realPid), false, 'hung process must be dead after SIGKILL');
      } finally {
        t.mock.timers.reset();
      }
    } finally {
      bridge.dispose();
      quota.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('hammers chatStore + deliveryMatrix across all 15 cells, verifies lossless steerRefused downgrade, and verifies RED-978 sessionInvalidated recovery', async () => {
    const store = useChatSessionStore;
    const rpcCalls: Array<{ method: string; payload: Record<string, unknown> }> = [];
    const tabStates = new Map<string, ChatTabState>();
    let rpcResponder: (method: string, payload: Record<string, unknown>) => Promise<unknown> | unknown = () => ({
      ok: true,
      turnId: 'turn-live-1',
    });

    const steerCapableAdapters: ClientAgentAdapterDescriptor[] = [
      {
        id: 'agent-claude',
        displayName: 'Claude Code',
        shortLabel: '클로드',
        capabilities: {
          quota: true,
          runtimeAssets: true,
          sessionHistory: true,
          interactiveApproval: true,
          userQuestions: true,
          steering: true,
        },
      },
    ];

    store.getState().setCallbacks({
      invokeRpc: async <TRes = unknown>(method: string, payload?: unknown) => {
        const rec = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
        rpcCalls.push({ method, payload: rec });
        return (await rpcResponder(method, rec)) as TRes;
      },
      getPendingMessageMode: () => 'auto',
      updateTabStateBySession: (sid, patch) => {
        const cur = tabStates.get(sid);
        if (cur) tabStates.set(sid, { ...cur, ...patch });
      },
      updateTabTitleIfDefault: () => {},
      updateTabTitleBySession: () => {},
      findTabBySessionId: (sid) => {
        const st = tabStates.get(sid);
        return st ? { groupId: 'g1', tabId: `tab-${sid}`, state: st } : null;
      },
    });
    store.getState().setAvailableAdapters(steerCapableAdapters);

    const makeTab = (sessionId: string, extId: string | null = null): ChatTabState => {
      const st: ChatTabState = {
        sessionId,
        adapterId: 'agent-claude',
        externalSessionId: extId,
        agyConversationId: extId,
        cwd: process.cwd(),
        model: 'sonnet',
        effort: 'medium',
        mode: 'auto',
      };
      tabStates.set(sessionId, st);
      return st;
    };

    try {
      // 1. Hammer ALL 15 (runtimeState x deliveryMode) cells directly through useChatSessionStore.sendPrompt!
      const states: readonly AgentTargetRuntimeState[] = [
        'idle',
        'mid_turn',
        'waiting_question',
        'compacting',
        'offline',
      ];
      const modes: readonly AgentDeliveryMode[] = ['auto', 'steer', 'follow_up'];

      let cellCount = 0;
      for (const st of states) {
        for (const mode of modes) {
          cellCount += 1;
          const sid = `cell-${st}-${mode}`;
          const tab = makeTab(sid);
          store.getState().cleanupSession(sid);
          rpcCalls.length = 0;

          // Configure exact runtime state in Zustand store
          if (st === 'offline') {
            store.getState().setAvailableAdapters([]);
            store.getState().setAdapterAvailable(false);
          } else {
            store.getState().setAvailableAdapters(steerCapableAdapters);
            store.getState().setAdapterAvailable(true);
          }

          if (st === 'mid_turn' || st === 'waiting_question' || st === 'compacting') {
            useChatSessionStore.setState((prev) => ({
              runningSessions: { ...prev.runningSessions, [sid]: true },
              activeTurnIdBySession: { ...prev.activeTurnIdBySession, [sid]: 'turn-live-1' },
              compactingSessions: { ...prev.compactingSessions, [sid]: st === 'compacting' },
              questionPrompts:
                st === 'waiting_question'
                  ? {
                      ...prev.questionPrompts,
                      [sid]: { requestId: 'q1', questions: [{ id: 'q', header: 'Q', question: 'Choose?' }] },
                    }
                  : prev.questionPrompts,
            }));
          }

          const expected = decideDelivery({
            state: st,
            mode,
            expectedTurnId: 'turn-live-1',
            activeTurnId: st === 'idle' || st === 'offline' ? null : 'turn-live-1',
            adapterSupportsSteering: true,
          });

          await store.getState().sendPrompt('g1', `tab-${sid}`, tab, `msg-${sid}`, undefined, mode, 'turn-live-1');

          const queued = store.getState().queuedPromptsBySession[sid] || [];
          const msgs = store.getState().messagesBySession[sid] || [];

          if (expected.kind === 'queued_offline' || expected.kind === 'refuse') {
            assert.equal(rpcCalls.length, 0, `(${st}, ${mode}) must not invoke RPC`);
            assert.equal(queued.length, 1, `(${st}, ${mode}) must queue prompt losslessly`);
            assert.equal(queued[0].prompt, `msg-${sid}`);
          } else if (expected.deliverAs === 'follow_up' && expected.expect === 'queued') {
            assert.equal(rpcCalls.length, 0, `(${st}, ${mode}) must queue locally without interrupting`);
            assert.equal(queued.length, 1);
            assert.equal(queued[0].prompt, `msg-${sid}`);
          } else if (expected.deliverAs === 'steer') {
            assert.equal(rpcCalls.length, 1);
            assert.equal(rpcCalls[0].payload.deliveryMode, 'steer');
            assert.equal(queued.length, 0);
            assert.equal(msgs.at(-1)?.steered, true);
          } else {
            // idle -> start fresh turn
            assert.equal(rpcCalls.length, 1);
            assert.equal(rpcCalls[0].payload.deliveryMode, 'follow_up');
            assert.equal(store.getState().runningSessions[sid], true);
          }

          store.getState().cleanupSession(sid);
        }
      }
      assert.equal(cellCount, 15);
      store.getState().setAvailableAdapters(steerCapableAdapters);
      store.getState().setAdapterAvailable(true);

      // 2. Lossless `steerRefused` queue downgrade during mid-turn steer burst + automatic FIFO drain on `done`!
      const sidSteer = 'sess-steer-downgrade';
      const tabSteer = makeTab(sidSteer);
      store.getState().cleanupSession(sidSteer);
      rpcCalls.length = 0;

      // Turn 1 active
      useChatSessionStore.setState((prev) => ({
        runningSessions: { ...prev.runningSessions, [sidSteer]: true },
        activeTurnIdBySession: { ...prev.activeTurnIdBySession, [sidSteer]: 'turn-A' },
      }));

      // Adapter refuses mid-turn steer with turn_conflict & not_steerable
      let acceptFollowUp = false;
      rpcResponder = (_method, payload) => {
        if (payload.deliveryMode === 'steer') {
          return { ok: false, steerRefused: payload.prompt === 'steer-1' ? 'turn_conflict' : 'not_steerable' };
        }
        if (acceptFollowUp) {
          return { ok: true, turnId: `turn-drained-${payload.prompt}` };
        }
        return { ok: false, steerRefused: 'not_steerable' };
      };

      await store.getState().sendPrompt('g1', `tab-${sidSteer}`, tabSteer, 'steer-1', undefined, 'auto');
      await store.getState().sendPrompt('g1', `tab-${sidSteer}`, tabSteer, 'steer-2', undefined, 'steer', 'turn-A');
      await store.getState().sendPrompt('g1', `tab-${sidSteer}`, tabSteer, 'followup-3', undefined, 'follow_up');

      const queuedBeforeDone = store.getState().queuedPromptsBySession[sidSteer] || [];
      assert.deepEqual(
        queuedBeforeDone.map((q) => q.prompt),
        ['steer-1', 'steer-2', 'followup-3'],
        'steerRefused must downgrade losslessly to queue preserving exact FIFO order'
      );

      // Turn finishes -> done drains queue item-by-item in FIFO order!
      acceptFollowUp = true;
      const drainedOrder: string[] = [];
      rpcResponder = (_method, payload) => {
        drainedOrder.push(String(payload.prompt));
        return { ok: true, turnId: `turn-${drainedOrder.length}` };
      };

      store.getState().handleAgentEvent({ type: 'done', adapterId: 'agent-claude', tabSessionId: sidSteer, exitCode: 0 });
      await waitFor(() => drainedOrder.length === 1, 1000, 'drain steer-1');
      store.getState().handleAgentEvent({ type: 'done', adapterId: 'agent-claude', tabSessionId: sidSteer, exitCode: 0 });
      await waitFor(() => drainedOrder.length === 2, 1000, 'drain steer-2');
      store.getState().handleAgentEvent({ type: 'done', adapterId: 'agent-claude', tabSessionId: sidSteer, exitCode: 0 });
      await waitFor(() => drainedOrder.length === 3, 1000, 'drain followup-3');
      store.getState().handleAgentEvent({ type: 'done', adapterId: 'agent-claude', tabSessionId: sidSteer, exitCode: 0 });

      assert.deepEqual(drainedOrder, ['steer-1', 'steer-2', 'followup-3']);
      assert.equal((store.getState().queuedPromptsBySession[sidSteer] || []).length, 0);
      store.getState().cleanupSession(sidSteer);

      // 3. Full RED-978 `sessionInvalidated` recovery: ClaudePluginBridge + useChatSessionStore end-to-end!
      const sidRed = 'sess-red-978';
      const tabRed = makeTab(sidRed, 'poisoned-claude-sid-978');
      store.getState().cleanupSession(sidRed);

      const mockRuns: Array<{
        options: Record<string, unknown>;
        emitSdkMessage: (msg: Record<string, unknown>) => void;
        closed: boolean;
      }> = [];

      const mockSdk = {
        query({ prompt, options }: { prompt: AsyncIterable<unknown>; options: Record<string, unknown> }) {
          void (async () => {
            for await (const _item of prompt) {
              // drain
            }
          })();
          const msgQueue: Array<Record<string, unknown>> = [];
          let waiter: ((res: IteratorResult<Record<string, unknown>>) => void) | null = null;
          let ended = false;
          const run = {
            options,
            closed: false,
            emitSdkMessage(msg: Record<string, unknown>) {
              if (waiter) {
                const w = waiter;
                waiter = null;
                w({ value: msg, done: false });
              } else {
                msgQueue.push(msg);
              }
            },
          };
          mockRuns.push(run);
          return {
            async initializationResult() {
              return { models: [] };
            },
            close() {
              run.closed = true;
              ended = true;
              if (waiter) {
                const w = waiter;
                waiter = null;
                w({ value: undefined as unknown as Record<string, unknown>, done: true });
              }
            },
            [Symbol.asyncIterator]() {
              return {
                async next(): Promise<IteratorResult<Record<string, unknown>>> {
                  if (msgQueue.length > 0) return { value: msgQueue.shift()!, done: false };
                  if (ended) return { value: undefined as unknown as Record<string, unknown>, done: true };
                  return new Promise((resolve) => {
                    waiter = resolve;
                  });
                },
              };
            },
          };
        },
      };

      const fakeQuota = {
        getCachedSnapshot: () => ({ adapterId: 'agent-claude', buckets: [], updatedAt: null }),
        getInflightModelsPromise: () => null,
        applyStreamRateLimitEvent: () => {},
        fetchLiveQuota: async () => ({ adapterId: 'agent-claude', buckets: [], updatedAt: null }),
      } as unknown as ClaudeQuotaService;

      const claudeBridge = new ClaudePluginBridge({
        getConfig: () => ({
          defaultModel: 'default',
          defaultEffort: 'default',
          localPermission: 'auto',
          configDir: '',
          cliPath: '',
        }),
        quota: fakeQuota,
        emit: (ev) => store.getState().handleAgentEvent(ev),
        sdkLoader: async () => mockSdk,
      });

      try {
        rpcResponder = async (_method, payload) =>
          claudeBridge.sendPrompt(payload as unknown as AgentSendPromptRequest);

        // Turn 1: resumes poisoned session -> hits RED-978 error -> bridge closes worker & emits sessionInvalidated: true
        await store.getState().sendPrompt('g1', `tab-${sidRed}`, tabRed, 'trigger RED-978');
        assert.equal(mockRuns.length, 1);
        assert.equal(mockRuns[0].options.resume, 'poisoned-claude-sid-978');

        mockRuns[0].emitSdkMessage({
          type: 'result',
          subtype: 'error_during_execution',
          is_error: true,
          errors: [
            'API Error: 400 {"error":{"message":"diagnostics.previous_message_id: String should match pattern that starts with `msg_`"}}',
          ],
        });

        await waitFor(() => !store.getState().runningSessions[sidRed], 2000, 'RED-978 done handled');
        assert.equal(mockRuns[0].closed, true, 'poisoned worker must be closed');
        assert.equal(
          tabStates.get(sidRed)?.externalSessionId,
          null,
          'chatStore must clear externalSessionId on sessionInvalidated: true'
        );
        assert.equal(
          tabStates.get(sidRed)?.agyConversationId,
          null,
          'chatStore must clear agyConversationId on sessionInvalidated: true'
        );

        // Turn 2: using updated tab state (null externalSessionId) -> spawns fresh clean worker WITHOUT resume!
        const freshTabState = tabStates.get(sidRed)!;
        await store.getState().sendPrompt('g1', `tab-${sidRed}`, freshTabState, 'recover on clean session');
        assert.equal(mockRuns.length, 2);
        assert.equal(mockRuns[1].options.resume, undefined, 'recovered turn must start fresh session without poisoned resume ID');

        mockRuns[1].emitSdkMessage({
          type: 'assistant',
          message: { id: 'msg_ok_1', content: [{ type: 'text', text: 'recovered cleanly!' }] },
        });
        mockRuns[1].emitSdkMessage({
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: 'recovered cleanly!',
        });

        await waitFor(() => !store.getState().runningSessions[sidRed], 2000, 'clean recovery turn done');
        const finalMsgs = store.getState().messagesBySession[sidRed] || [];
        assert.ok(finalMsgs.some((m) => m.role === 'assistant' && m.text.includes('recovered cleanly!')));
      } finally {
        claudeBridge.dispose();
        store.getState().cleanupSession(sidRed);
      }
    } finally {
      store.getState().setCallbacks(null);
    }
  });
});
