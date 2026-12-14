import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { CONTEXT_CONTINUE_MESSAGE } from '../electron/plugins/agent-core/contextRecovery.ts';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  bypassApprovesAsk,
  isPoisonedPreviousMessageIdError,
} from '../electron/plugins/agent-claude/bypassApproval.ts';
import {
  CodexUsageLimitTracker,
  computeAutoResumeResetsAt,
  extractCodexUsageLimitResetAtMs,
  isCodexUsageLimitError,
} from '../electron/plugins/agent-codex/usageLimitTracker.ts';
import type { AgentEvent } from '../src/shared/types.ts';
import {
  applyOrchestratorTurnDirective,
  type AgentSendPromptRequest,
  type McpServerInjection,
} from '../src/shared/agentProtocol.ts';
import {
  listRecentClaudeSessions,
  loadClaudeTranscript,
} from '../electron/plugins/agent-claude/transcript.ts';

// Allow direct `node --test tests/agent-claude-codex.test.ts` execution on Node 24 by
// resolving bundler-style extensionless relative `.ts` imports inside `electron/` and `src/`.
// When bundled with esbuild, these modules are already inlined and the hook is a no-op.
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (typeof registerHooks === 'function') {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (
        (specifier.startsWith('./') || specifier.startsWith('../')) &&
        context.parentURL?.startsWith('file://')
      ) {
        const parentDir = path.dirname(fileURLToPath(context.parentURL));
        if (parentDir.startsWith(REPO_ROOT) && !path.extname(specifier)) {
          const base = path.resolve(parentDir, specifier);
          for (const candidate of [`${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')]) {
            if (fs.existsSync(candidate)) {
              return { url: pathToFileURL(candidate).href, shortCircuit: true };
            }
          }
        }
      }
      return nextResolve(specifier, context);
    },
  });
}

const claudeBridgeMod = await import('../electron/plugins/agent-claude/bridge.ts');
const claudeEnvMod = await import('../electron/plugins/agent-claude/env.ts');
const codexBridgeMod = await import('../electron/plugins/agent-codex/bridge.ts');
const codexQuotaMod = await import('../electron/plugins/agent-codex/quota.ts');
const codexRpcMod = await import('../electron/plugins/agent-codex/rpcClient.ts');
const quotaModelMod = await import('../src/plugins/hud-token-bar/quotaModel.ts');

const { ClaudePluginBridge, buildClaudeMcpServersConfig } = claudeBridgeMod;
const {
  DEFAULT_CLAUDE_MCP_TOOL_TIMEOUT_MS,
  buildClaudeSpawnEnv,
  isClaudeSemverAtLeast,
  parseClaudeSemver,
  resolveBundledClaudeBinary,
  resolveClaudeBinary,
  supportsInitializeMcpDelivery,
} = claudeEnvMod;
const {
  CodexPluginBridge,
  buildCodexThreadConfig,
  classifyCodexSteerRefusal,
  isInternalOrchestratorElicitation,
} = codexBridgeMod;
const {
  CodexQuotaService,
  discoverCodexQuotaAccounts,
  readCodexAuthMeta,
} = codexQuotaMod;
const { CodexRpcError } = codexRpcMod;
const { buildGlobalProviderSummaries, selectHudQuotaView } = quotaModelMod;

// ============================================================================
// 1. Claude bypassApprovesAsk & RED-978 Unit Tests
// ============================================================================

describe('Claude bypassApprovesAsk (permissions.ask preservation)', () => {
  it('always returns false for interactive question/plan tools even with Claude own check types', () => {
    assert.equal(bypassApprovesAsk('AskUserQuestion', { decisionReasonType: 'safetyCheck' }), false);
    assert.equal(bypassApprovesAsk('ExitPlanMode', { decisionReasonType: 'mode' }), false);
  });

  it('always returns false when user/org matchedAskRule is set', () => {
    assert.equal(
      bypassApprovesAsk('Bash', {
        decisionReasonType: 'safetyCheck',
        matchedAskRule: { toolName: 'Bash', ruleContent: 'git push*' },
      }),
      false
    );
  });

  it('always returns false when requiresUserInteraction is true', () => {
    assert.equal(
      bypassApprovesAsk('Bash', {
        decisionReasonType: 'classifier',
        requiresUserInteraction: true,
      }),
      false
    );
  });

  it('always returns false for configured ask codes (outside_reads_blocked, org_ask_ceiling)', () => {
    assert.equal(
      bypassApprovesAsk('Read', {
        decisionReasonType: 'workingDir',
        decisionReasonCode: 'outside_reads_blocked',
      }),
      false
    );
    assert.equal(
      bypassApprovesAsk('Bash', {
        decisionReasonType: 'mode',
        decisionReasonCode: 'org_ask_ceiling',
      }),
      false
    );
  });

  it('returns true only for Claude own internal check types without user overrides', () => {
    for (const reasonType of ['safetyCheck', 'workingDir', 'mode', 'classifier', 'asyncAgent']) {
      assert.equal(
        bypassApprovesAsk('Bash', { decisionReasonType: reasonType }),
        true,
        `expected ${reasonType} to be auto-approved in bypassPermissions`
      );
    }
  });

  it('fails closed (false) for missing, unknown, or container decisionReasonType', () => {
    assert.equal(bypassApprovesAsk('Bash', {}), false);
    assert.equal(bypassApprovesAsk('Bash', { decisionReasonType: 'subcommandResults' }), false);
    assert.equal(bypassApprovesAsk('Bash', { decisionReasonType: 'sandboxOverride' }), false);
    assert.equal(bypassApprovesAsk('Bash', { decisionReasonType: 'hook' }), false);
    assert.equal(bypassApprovesAsk('Bash', { decisionReasonType: 'unknown_future_reason' }), false);
  });
});

describe('Claude RED-978 isPoisonedPreviousMessageIdError', () => {
  it('detects poisoned diagnostics.previous_message_id error', () => {
    assert.equal(
      isPoisonedPreviousMessageIdError([
        'API Error: 400 {"error":{"message":"diagnostics.previous_message_id: String should match pattern that starts with `msg_`"}}',
      ]),
      true
    );
    assert.equal(
      isPoisonedPreviousMessageIdError([
        'normal error',
        '[ede_diagnostic] invalid diagnostics.previous_message_id: value must starts with `msg_`',
      ]),
      true
    );
  });

  it('does not false-positive on unrelated errors', () => {
    assert.equal(isPoisonedPreviousMessageIdError([]), false);
    assert.equal(isPoisonedPreviousMessageIdError(['rate limit exceeded', 'network timeout']), false);
    assert.equal(isPoisonedPreviousMessageIdError(['previous_message_id missing']), false);
  });
});

// ============================================================================
// 2. ClaudePluginBridge Integration Tests (Mock SDK)
// ============================================================================

interface MockSdkRun {
  options: Record<string, unknown>;
  pushedInputs: Array<Record<string, unknown>>;
  cancelledAsyncUuids: string[];
  interruptCalls: number;
  closed: boolean;
  emitSdkMessage: (msg: Record<string, unknown>) => void;
  endStream: () => void;
  failStream: (err: Error) => void;
}

function createMockClaudeSdk(extraMethods: Record<string, unknown> = {}) {
  const runs: MockSdkRun[] = [];

  const sdk = {
    query({ prompt, options }: { prompt: AsyncIterable<Record<string, unknown>>; options: Record<string, unknown> }) {
      const pushedInputs: Array<Record<string, unknown>> = [];
      const cancelledAsyncUuids: string[] = [];
      const msgQueue: Array<Record<string, unknown>> = [];
      let waiter: ((res: IteratorResult<Record<string, unknown>>) => void) | null = null;
      let streamError: Error | null = null;
      let ended = false;

      // Continuously drain input AsyncIterable into pushedInputs
      void (async () => {
        for await (const item of prompt) {
          pushedInputs.push(item);
        }
      })();

      const run: MockSdkRun = {
        options,
        pushedInputs,
        cancelledAsyncUuids,
        interruptCalls: 0,
        closed: false,
        emitSdkMessage(msg) {
          if (waiter) {
            const w = waiter;
            waiter = null;
            w({ value: msg, done: false });
          } else {
            msgQueue.push(msg);
          }
        },
        endStream() {
          ended = true;
          if (waiter) {
            const w = waiter;
            waiter = null;
            w({ value: undefined as unknown as Record<string, unknown>, done: true });
          }
        },
        failStream(err) {
          streamError = err;
          if (waiter) {
            const w = waiter;
            waiter = null;
            // Signal rejection via rejected promise in next()
            w({ value: { __reject: err } as unknown as Record<string, unknown>, done: false });
          }
        },
      };
      runs.push(run);

      const queryObj = {
        ...extraMethods,
        async initializationResult() {
          return { models: [] };
        },
        async interrupt() {
          run.interruptCalls += 1;
        },
        async cancelAsyncMessage(uuid: string) {
          cancelledAsyncUuids.push(uuid);
          return true;
        },
        close() {
          run.closed = true;
          run.endStream();
        },
        [Symbol.asyncIterator]() {
          return {
            async next(): Promise<IteratorResult<Record<string, unknown>>> {
              if (msgQueue.length > 0) {
                return { value: msgQueue.shift()!, done: false };
              }
              if (streamError) {
                const err = streamError;
                streamError = null;
                throw err;
              }
              if (ended) {
                return { value: undefined as unknown as Record<string, unknown>, done: true };
              }
              const res = await new Promise<IteratorResult<Record<string, unknown>>>((resolve) => {
                waiter = resolve;
              });
              if (!res.done && res.value && '__reject' in res.value) {
                throw (res.value as unknown as { __reject: Error }).__reject;
              }
              return res;
            },
          };
        },
      };
      return queryObj;
    },
  };

  return { sdk, runs };
}

function makeFakeClaudeQuota() {
  return {
    getCachedSnapshot: () => ({ adapterId: 'agent-claude', buckets: [], updatedAt: null }),
    getInflightModelsPromise: () => null,
    applyStreamRateLimitEvent: () => {},
    fetchLiveQuota: async () => ({ adapterId: 'agent-claude', buckets: [], updatedAt: null }),
  } as unknown as import('../electron/plugins/agent-claude/quota.ts').ClaudeQuotaService;
}

function makeBaseReq(overrides: Partial<AgentSendPromptRequest> = {}): AgentSendPromptRequest {
  return {
    tabSessionId: 'tab-1',
    agyConversationId: null,
    prompt: 'hello',
    cwd: process.cwd(),
    model: 'sonnet',
    effort: 'medium',
    mode: 'auto',
    ...overrides,
  };
}

const flushMicrotasks = () => new Promise<void>((r) => setTimeout(r, 10));

describe('ClaudePluginBridge L2 steering, bypassApproval, RED-978, and MCP injection', () => {
  it('maps HTTP and stdio McpServerInjection into Claude SDK mcpServers config', () => {
    const servers: McpServerInjection[] = [
      {
        name: 'agy-desk-orchestrator',
        http: {
          type: 'http',
          url: 'http://127.0.0.1:4321/mcp',
          headers: { Authorization: 'Bearer secret-tok' },
        },
        internalOrchestrator: true,
      },
      {
        name: 'local-tool',
        stdio: {
          type: 'stdio',
          command: '/usr/bin/node',
          args: ['bridge.cjs'],
          env: { MODE: '1' },
        },
      },
    ];
    const mapped = buildClaudeMcpServersConfig(servers);
    assert.deepEqual(mapped, {
      'agy-desk-orchestrator': {
        type: 'http',
        url: 'http://127.0.0.1:4321/mcp',
        headers: { Authorization: 'Bearer secret-tok' },
      },
      'local-tool': {
        command: '/usr/bin/node',
        args: ['bridge.cjs'],
        env: { MODE: '1' },
      },
    });
  });

  it('wires priority:"next" steering, expectedTurnId check, slash refusal, and cancelAsyncMessage withdrawal', async () => {
    const { sdk, runs } = createMockClaudeSdk();
    const events: AgentEvent[] = [];
    const bridge = new ClaudePluginBridge({
      getConfig: () => ({ defaultModel: 'default', defaultEffort: 'default', localPermission: 'auto', configDir: '', cliPath: '' }),
      quota: makeFakeClaudeQuota(),
      emit: (ev) => events.push(ev),
      sdkLoader: async () => sdk,
    });

    try {
      // Explicit steer while idle must refuse without spawning worker
      const idleSteer = await bridge.sendPrompt(makeBaseReq({ deliveryMode: 'steer', prompt: 'steer idle' }));
      assert.equal(idleSteer.ok, false);
      assert.equal(idleSteer.steerRefused, 'not_steerable');
      assert.equal(runs.length, 0);

      // Start a real turn with MCP + systemPromptAppend
      const startRes = await bridge.sendPrompt(
        makeBaseReq({
          prompt: 'initial prompt',
          systemPromptAppend: 'Use orchestrator tools when helpful.',
          mcpServers: [
            {
              name: 'agy-desk-orchestrator',
              http: { type: 'http', url: 'http://127.0.0.1:9999/mcp', headers: { Authorization: 'Bearer tok-1' } },
            },
          ],
        })
      );
      assert.equal(startRes.ok, true);
      assert.ok(startRes.turnId);
      assert.equal(bridge.getActiveTurnId('tab-1'), startRes.turnId);
      assert.equal(runs.length, 1);

      // Verify MCP & systemPromptAppend injection
      const opts = runs[0].options;
      assert.deepEqual(opts.systemPrompt, {
        type: 'preset',
        preset: 'claude_code',
        append: 'Use orchestrator tools when helpful.',
      });
      assert.deepEqual(opts.mcpServers, {
        'agy-desk-orchestrator': {
          type: 'http',
          url: 'http://127.0.0.1:9999/mcp',
          headers: { Authorization: 'Bearer tok-1' },
        },
      });
      assert.equal(opts.mcpServersDelivery, 'initialize');
      assert.ok(events.some((e) => e.type === 'turn_state' && e.phase === 'started' && e.turnId === startRes.turnId));

      // Mid-turn slash command must be refused
      const slashSteer = await bridge.sendPrompt(
        makeBaseReq({ deliveryMode: 'steer', expectedTurnId: startRes.turnId, prompt: '/compact' })
      );
      assert.deepEqual(slashSteer, { ok: false, steerRefused: 'not_steerable' });

      // Mid-turn mismatched expectedTurnId must return turn_conflict
      const wrongTurn = await bridge.sendPrompt(
        makeBaseReq({ deliveryMode: 'steer', expectedTurnId: 'other-turn', prompt: 'change plan' })
      );
      assert.deepEqual(wrongTurn, { ok: false, steerRefused: 'turn_conflict' });

      // Mid-turn follow_up must not steer
      const followUp = await bridge.sendPrompt(makeBaseReq({ deliveryMode: 'follow_up', prompt: 'next thing' }));
      assert.deepEqual(followUp, { ok: false, steerRefused: 'not_steerable' });

      // Mark initial prompt as started via message_start
      runs[0].emitSdkMessage({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_1' } } });
      await flushMicrotasks();

      // Valid mid-turn steer with priority: "next"
      const steerRes = await bridge.sendPrompt(
        makeBaseReq({ deliveryMode: 'steer', expectedTurnId: startRes.turnId, prompt: 'focus on tests only' })
      );
      assert.equal(steerRes.ok, true);
      assert.equal(steerRes.steered, true);
      assert.equal(steerRes.turnId, startRes.turnId);
      assert.equal(runs.length, 1, 'must reuse existing worker without respawn');
      await flushMicrotasks();

      const steerInput = runs[0].pushedInputs.at(-1);
      assert.ok(steerInput);
      assert.equal(steerInput.priority, 'next');
      const steerUuid = String(steerInput.uuid);
      assert.ok(steerUuid.length > 0);

      // Compaction status emits turn_state('compacting') and compact_boundary emits turn_state('compacted')
      runs[0].emitSdkMessage({ type: 'system', subtype: 'status', status: 'compacting' });
      runs[0].emitSdkMessage({ type: 'system', subtype: 'compact_boundary', compact_metadata: { post_tokens: 12000 } });
      await flushMicrotasks();
      assert.ok(events.some((e) => e.type === 'turn_state' && e.phase === 'compacting'));
      assert.ok(events.some((e) => e.type === 'turn_state' && e.phase === 'compacted'));

      // Cancelling turn withdraws unstarted steer UUID via cancelAsyncMessage (initial prompt already started!)
      await bridge.cancelTurn('tab-1');
      assert.deepEqual(runs[0].cancelledAsyncUuids, [steerUuid]);
      assert.equal(runs[0].interruptCalls, 1);
    } finally {
      bridge.dispose();
    }
  });

  it('enforces bypassApprovesAsk in turbo mode: auto-allows safetyCheck but prompts on matchedAskRule', async () => {
    const { sdk, runs } = createMockClaudeSdk();
    const events: AgentEvent[] = [];
    const bridge = new ClaudePluginBridge({
      getConfig: () => ({ defaultModel: 'default', defaultEffort: 'default', localPermission: 'turbo', configDir: '', cliPath: '' }),
      quota: makeFakeClaudeQuota(),
      emit: (ev) => events.push(ev),
      sdkLoader: async () => sdk,
    });

    try {
      await bridge.sendPrompt(makeBaseReq({ mode: 'turbo', prompt: 'run check' }));
      const canUseTool = runs[0].options.canUseTool as (
        name: string,
        input: Record<string, unknown>,
        opts: Record<string, unknown>
      ) => Promise<Record<string, unknown>>;

      const ac = new AbortController();
      // Claude own check -> auto allowed
      const allowRes = await canUseTool(
        'Bash',
        { command: 'ls -la' },
        { signal: ac.signal, toolUseID: 'tu-1', decisionReasonType: 'safetyCheck' }
      );
      assert.equal(allowRes.behavior, 'allow');

      // User matchedAskRule -> must emit interactive permission_request and wait for user
      const askPromise = canUseTool(
        'Bash',
        { command: 'git push origin main' },
        {
          signal: ac.signal,
          toolUseID: 'tu-2',
          decisionReasonType: 'safetyCheck',
          matchedAskRule: { toolName: 'Bash', ruleContent: 'git push*' },
        }
      );
      await flushMicrotasks();
      const permEv = events.find((e) => e.type === 'permission_request');
      assert.ok(permEv && permEv.type === 'permission_request');
      bridge.respondPermission('tab-1', permEv.request.requestId, 'decline');

      const denyRes = await askPromise;
      assert.equal(denyRes.behavior, 'deny');
    } finally {
      bridge.dispose();
    }
  });

  it('drops poisoned RED-978 session automatically and emits sessionInvalidated', async () => {
    const { sdk, runs } = createMockClaudeSdk();
    const events: AgentEvent[] = [];
    const bridge = new ClaudePluginBridge({
      getConfig: () => ({ defaultModel: 'default', defaultEffort: 'default', localPermission: 'auto', configDir: '', cliPath: '' }),
      quota: makeFakeClaudeQuota(),
      emit: (ev) => events.push(ev),
      sdkLoader: async () => sdk,
    });

    try {
      await bridge.sendPrompt(makeBaseReq({ prompt: 'resume broken session', externalSessionId: 'old-poisoned-sid' }));
      assert.equal(runs.length, 1);

      runs[0].emitSdkMessage({
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        errors: ['diagnostics.previous_message_id must starts with `msg_`'],
      });
      await flushMicrotasks();

      const doneEv = events.find((e) => e.type === 'done');
      assert.ok(doneEv && doneEv.type === 'done');
      assert.equal(doneEv.exitCode, 1);
      assert.equal(doneEv.errorClass, 'session_invalidated');
      assert.equal(doneEv.sessionInvalidated, true);
      assert.ok(events.some((e) => e.type === 'notice' && e.level === 'warn'));
      assert.equal(runs[0].closed, true, 'poisoned worker must be closed immediately');
      assert.equal(bridge.getActiveTurnId('tab-1'), null);

      // Next turn without externalSessionId spawns a clean fresh worker
      const nextRes = await bridge.sendPrompt(makeBaseReq({ prompt: 'fresh recovery turn' }));
      assert.equal(nextRes.ok, true);
      assert.equal(runs.length, 2);
    } finally {
      bridge.dispose();
    }
  });

  it('deduplicates streamed thinking (idx 0) + text (idx 1) against 1-element assistant messages (idx 0)', async () => {
    const { sdk, runs } = createMockClaudeSdk();
    const events: AgentEvent[] = [];
    const bridge = new ClaudePluginBridge({
      getConfig: () => ({ defaultModel: 'default', defaultEffort: 'default', localPermission: 'auto', configDir: '', cliPath: '' }),
      quota: makeFakeClaudeQuota(),
      emit: (ev) => events.push(ev),
      sdkLoader: async () => sdk,
    });

    try {
      const startRes = await bridge.sendPrompt(makeBaseReq({ prompt: 'list primes' }));
      assert.equal(startRes.ok, true);

      // Stream thinking at block index 0 and text at block index 1 (like real Claude Code 2.1.321)
      runs[0].emitSdkMessage({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_dedup_1' } } });
      runs[0].emitSdkMessage({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } });
      runs[0].emitSdkMessage({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Planning answer.' } } });
      runs[0].emitSdkMessage({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } });
      // Claude 2.1.321 sends 1-element assistant frame for thinking at array index 0
      runs[0].emitSdkMessage({ type: 'assistant', message: { id: 'msg_dedup_1', content: [{ type: 'thinking', thinking: 'Planning answer.' }] } });

      runs[0].emitSdkMessage({ type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } } });
      runs[0].emitSdkMessage({ type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '1. **2** is prime.' } } });
      runs[0].emitSdkMessage({ type: 'stream_event', event: { type: 'content_block_stop', index: 1 } });
      // Claude 2.1.321 sends 1-element assistant frame for text at array index 0 (mismatching stream index 1!)
      runs[0].emitSdkMessage({ type: 'assistant', message: { id: 'msg_dedup_1', content: [{ type: 'text', text: '1. **2** is prime.' }] } });
      runs[0].emitSdkMessage({ type: 'result', subtype: 'success', is_error: false, result: '1. **2** is prime.' });
      await new Promise((r) => setTimeout(r, 80));

      const fullText = events
        .filter((e): e is Extract<AgentEvent, { type: 'text_delta' }> => e.type === 'text_delta')
        .map((e) => e.delta)
        .join('');
      const fullThinking = events
        .filter((e): e is Extract<AgentEvent, { type: 'thinking_delta' }> => e.type === 'thinking_delta')
        .map((e) => e.delta)
        .join('');

      assert.equal(fullText, '1. **2** is prime.');
      assert.equal(fullThinking, 'Planning answer.');
    } finally {
      bridge.dispose();
    }
  });

  it('holds done and turn_state:idle across queued priority:"next" steer until steered follow-up result arrives', async () => {
    const { sdk, runs } = createMockClaudeSdk();
    const events: AgentEvent[] = [];
    const bridge = new ClaudePluginBridge({
      getConfig: () => ({ defaultModel: 'default', defaultEffort: 'default', localPermission: 'auto', configDir: '', cliPath: '' }),
      quota: makeFakeClaudeQuota(),
      emit: (ev) => events.push(ev),
      sdkLoader: async () => sdk,
    });

    try {
      const turn1 = await bridge.sendPrompt(makeBaseReq({ prompt: 'write long list' }));
      assert.equal(turn1.ok, true);
      const u1 = turn1.turnId!;

      runs[0].emitSdkMessage({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_t1' } } });
      runs[0].emitSdkMessage({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
      runs[0].emitSdkMessage({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Turn 1 partial' } } });
      runs[0].emitSdkMessage({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } });
      await flushMicrotasks();

      const steer = await bridge.sendPrompt(
        makeBaseReq({ deliveryMode: 'steer', expectedTurnId: u1, prompt: 'output STEER_CLAUDE_88' })
      );
      assert.equal(steer.ok, true);
      assert.equal(steer.steered, true);
      await flushMicrotasks();
      const u2 = String(runs[0].pushedInputs.at(-1)!.uuid);

      // Exact Claude 2.1.321 sequence: queued(u2) -> Turn 1 result -> completed(u1) -> started(u2) -> Turn 2 text -> Turn 2 result
      runs[0].emitSdkMessage({ type: 'command_lifecycle', state: 'queued', command_uuid: u2 });
      runs[0].emitSdkMessage({ type: 'result', subtype: 'success', is_error: false, result: 'Turn 1 partial' });
      await new Promise((r) => setTimeout(r, 80));

      assert.equal(events.filter((e) => e.type === 'done').length, 0, 'must NOT emit premature done before steered turn runs');
      assert.ok(bridge.getActiveTurnId('tab-1'), 'turn must remain active while queued steer is pending');

      runs[0].emitSdkMessage({ type: 'command_lifecycle', state: 'completed', command_uuid: u1 });
      runs[0].emitSdkMessage({ type: 'command_lifecycle', state: 'started', command_uuid: u2 });
      runs[0].emitSdkMessage({ type: 'stream_event', event: { type: 'message_start', message: { id: 'msg_t2' } } });
      runs[0].emitSdkMessage({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
      runs[0].emitSdkMessage({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'STEER_CLAUDE_88' } } });
      runs[0].emitSdkMessage({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } });
      runs[0].emitSdkMessage({ type: 'result', subtype: 'success', is_error: false, result: 'STEER_CLAUDE_88' });
      await new Promise((r) => setTimeout(r, 80));

      const doneEvents = events.filter((e) => e.type === 'done');
      assert.equal(doneEvents.length, 1, 'must emit exactly one final done event');
      const doneIdx = events.findIndex((e) => e.type === 'done');
      const textBeforeDone = events
        .slice(0, doneIdx)
        .filter((e): e is Extract<AgentEvent, { type: 'text_delta' }> => e.type === 'text_delta')
        .map((e) => e.delta)
        .join('');
      assert.ok(textBeforeDone.includes('Turn 1 partial'));
      assert.ok(textBeforeDone.includes('STEER_CLAUDE_88'), `expected STEER_CLAUDE_88 before done, got: ${textBeforeDone}`);
      assert.equal(bridge.getActiveTurnId('tab-1'), null);
    } finally {
      bridge.dispose();
    }
  });

  it('prefers SDK bundled Claude binary, checks >= 2.1.325 for mcpServersDelivery, and falls back to argv on old explicit cliPath (Bug 6)', async () => {
    const bundled = resolveBundledClaudeBinary();
    assert.ok(bundled && fs.existsSync(bundled), `Expected SDK bundled binary to exist, got: ${bundled}`);
    assert.ok(
      bundled.includes(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`),
      `Expected platform SDK binary path, got: ${bundled}`
    );

    // Empty configured cliPath must prefer bundled SDK binary over global ~/.local/bin/claude
    assert.equal(resolveClaudeBinary(''), bundled);
    assert.equal(resolveClaudeBinary(undefined), bundled);

    // Explicit existing custom path overrides bundled binary
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-claude-old-cli-'));
    const oldCliPath = path.join(tmpDir, 'claude-2.1.321');
    fs.writeFileSync(oldCliPath, '#!/bin/sh\necho "2.1.321 (Claude Code)"\n', { mode: 0o755 });

    try {
      assert.equal(resolveClaudeBinary(oldCliPath), oldCliPath);

      // Semver parsing & version gate checks
      assert.deepEqual(parseClaudeSemver('2.1.321 (Claude Code)'), [2, 1, 321]);
      assert.deepEqual(parseClaudeSemver('2.1.332 (Claude Code)'), [2, 1, 332]);
      assert.equal(isClaudeSemverAtLeast('2.1.321 (Claude Code)'), false);
      assert.equal(isClaudeSemverAtLeast('2.1.325 (Claude Code)'), true);
      assert.equal(isClaudeSemverAtLeast('2.1.332 (Claude Code)'), true);
      assert.equal(isClaudeSemverAtLeast('미설치'), false);

      // Bundled binary always supports 'initialize'
      assert.equal(supportsInitializeMcpDelivery(bundled), true);
      // Old explicit 2.1.321 binary must return false -> safe fallback to 'argv'
      assert.equal(
        supportsInitializeMcpDelivery('/custom/old-claude', {
          bundledBinary: bundled,
          detectVersion: () => '2.1.321 (Claude Code)',
        }),
        false
      );
      assert.equal(
        supportsInitializeMcpDelivery('/custom/new-claude', {
          bundledBinary: bundled,
          detectVersion: () => '2.1.325 (Claude Code)',
        }),
        true
      );
      assert.equal(supportsInitializeMcpDelivery(oldCliPath), false);

      // Bridge integration: old explicit cliPath falls back to mcpServersDelivery: 'argv'
      const { sdk, runs } = createMockClaudeSdk();
      const events: AgentEvent[] = [];
      const bridge = new ClaudePluginBridge({
        getConfig: () => ({
          defaultModel: 'default',
          defaultEffort: 'default',
          localPermission: 'auto',
          configDir: '',
          cliPath: oldCliPath,
        }),
        quota: makeFakeClaudeQuota(),
        emit: (ev) => events.push(ev),
        sdkLoader: async () => sdk,
      });
      try {
        const res = await bridge.sendPrompt(
          makeBaseReq({
            prompt: 'test old cli mcp delivery',
            mcpServers: [
              {
                name: 'agy-desk-orchestrator',
                http: { type: 'http', url: 'http://127.0.0.1:9999/mcp', headers: { Authorization: 'Bearer tok' } },
              },
            ],
          })
        );
        assert.equal(res.ok, true);
        assert.equal(runs[0].options.pathToClaudeCodeExecutable, oldCliPath);
        assert.equal(runs[0].options.mcpServersDelivery, 'argv');
      } finally {
        bridge.dispose();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('injects MCP_TOOL_TIMEOUT=660000 in buildClaudeSpawnEnv when unset or blank and preserves explicit values (Bug 7)', () => {
    const prev = process.env.MCP_TOOL_TIMEOUT;
    try {
      delete process.env.MCP_TOOL_TIMEOUT;
      const envUnset = buildClaudeSpawnEnv({});
      assert.equal(envUnset.MCP_TOOL_TIMEOUT, DEFAULT_CLAUDE_MCP_TOOL_TIMEOUT_MS);
      assert.equal(envUnset.MCP_TOOL_TIMEOUT, '660000');

      process.env.MCP_TOOL_TIMEOUT = '   ';
      const envBlank = buildClaudeSpawnEnv({});
      assert.equal(envBlank.MCP_TOOL_TIMEOUT, '660000');

      process.env.MCP_TOOL_TIMEOUT = '900000';
      const envExplicit = buildClaudeSpawnEnv({});
      assert.equal(envExplicit.MCP_TOOL_TIMEOUT, '900000');
    } finally {
      if (prev === undefined) {
        delete process.env.MCP_TOOL_TIMEOUT;
      } else {
        process.env.MCP_TOOL_TIMEOUT = prev;
      }
    }
  });

  it('registers pending permission/question handlers BEFORE emit (no sync listener race) and auto-allows internal orchestrator MCP in non-strict modes including plan (Bug 8)', async () => {
    const { sdk, runs } = createMockClaudeSdk();
    const syncRespondResults: Array<{ kind: string; ok: boolean }> = [];
    const emitted: AgentEvent[] = [];

    let bridge!: InstanceType<typeof ClaudePluginBridge>;
    bridge = new ClaudePluginBridge({
      getConfig: () => ({
        defaultModel: 'default',
        defaultEffort: 'default',
        localPermission: 'strict',
        configDir: '',
        cliPath: '',
      }),
      quota: makeFakeClaudeQuota(),
      emit: (ev) => {
        emitted.push(ev);
        // Synchronous listener responding inside `emit` MUST succeed without racing!
        if (ev.type === 'permission_request') {
          const ok = bridge.respondPermission(ev.tabSessionId, ev.request.requestId, 'accept');
          syncRespondResults.push({ kind: 'permission', ok });
        } else if (ev.type === 'question_request') {
          const ok = bridge.respondQuestion(ev.tabSessionId, ev.request.requestId, {
            'Which option?': 'Option A',
          });
          syncRespondResults.push({ kind: 'question', ok });
        }
      },
      sdkLoader: async () => sdk,
    });

    try {
      // 1. Strict mode: internal orchestrator MCP MUST still prompt (and sync listener resolves cleanly)
      await bridge.sendPrompt(makeBaseReq({ tabSessionId: 'tab-strict', mode: 'strict', prompt: 'strict check' }));
      const strictCanUseTool = runs[0].options.canUseTool as (
        name: string,
        input: Record<string, unknown>,
        opts: Record<string, unknown>
      ) => Promise<Record<string, unknown>>;
      const ac = new AbortController();

      const strictMcpRes = await strictCanUseTool(
        'mcp__agy-desk-orchestrator__delegate_task',
        { prompt: 'subtask' },
        { signal: ac.signal, toolUseID: 'tu-strict-mcp' }
      );
      assert.equal(strictMcpRes.behavior, 'allow');
      assert.equal(strictMcpRes.decisionClassification, 'user_temporary', 'strict mode must ask user rather than auto-allow');
      assert.deepEqual(syncRespondResults.at(-1), { kind: 'permission', ok: true });

      // 2. AskUserQuestion sync listener race test
      const qRes = await strictCanUseTool(
        'AskUserQuestion',
        { questions: [{ question: 'Which option?', header: 'Choice', options: [{ label: 'Option A' }] }] },
        { signal: ac.signal, toolUseID: 'tu-q-sync' }
      );
      assert.equal(qRes.behavior, 'allow');
      assert.deepEqual((qRes.updatedInput as { answers: Record<string, string> }).answers, {
        'Which option?': 'Option A',
      });
      assert.deepEqual(syncRespondResults.at(-1), { kind: 'question', ok: true });

      // 3. Plan mode (and accept-edits / auto): internal orchestrator MCP auto-allows WITHOUT emitting permission_request
      for (const mode of ['plan', 'accept-edits', 'auto'] as const) {
        const permCountBefore = emitted.filter((e) => e.type === 'permission_request').length;
        await bridge.sendPrompt(makeBaseReq({ tabSessionId: `tab-${mode}`, mode, prompt: `run in ${mode}` }));
        const canUseTool = runs.at(-1)!.options.canUseTool as (
          name: string,
          input: Record<string, unknown>,
          opts: Record<string, unknown>
        ) => Promise<Record<string, unknown>>;

        const allowRes = await canUseTool(
          'mcp__agy-desk-orchestrator__delegate_task',
          { prompt: 'plan review', role: 'reviewer' },
          { signal: ac.signal, toolUseID: `tu-${mode}-orch` }
        );
        assert.equal(allowRes.behavior, 'allow');
        assert.equal(allowRes.toolUseID, `tu-${mode}-orch`);
        assert.equal(
          emitted.filter((e) => e.type === 'permission_request').length,
          permCountBefore,
          `${mode} mode must auto-allow internal orchestrator MCP without prompting`
        );

        // Non-orchestrator external MCP tool in plan mode must still prompt!
        if (mode === 'plan') {
          const extRes = await canUseTool(
            'mcp__external-server__write_db',
            { sql: 'DROP TABLE x' },
            { signal: ac.signal, toolUseID: 'tu-plan-ext' }
          );
          assert.equal(extRes.decisionClassification, 'user_temporary');
          assert.equal(emitted.filter((e) => e.type === 'permission_request').length, permCountBefore + 1);
        }
      }
    } finally {
      bridge.dispose();
    }
  });
});

// ============================================================================
// 3. Codex CodexUsageLimitTracker Unit Tests
// ============================================================================

describe('CodexUsageLimitTracker (usage_limit restoration, ambiguity, systemError -> idle, AutoResumeResetsAt)', () => {
  it('captures 100% codex rateLimits/updated during turn and restores omitted error on turn/completed', () => {
    const tracker = new CodexUsageLimitTracker();
    const nowMs = Date.UTC(2026, 11, 1, 10, 0, 0);
    const primaryResetSec = Math.floor((nowMs + 2 * 3600_000) / 1000);
    const secondaryResetSec = Math.floor((nowMs + 5 * 24 * 3600_000) / 1000);

    // Rate limit notification BEFORE turn starts must be ignored
    tracker.onRateLimitsUpdated(
      { limitId: 'codex', primary: { usedPercent: 100, resetsAt: primaryResetSec } },
      nowMs
    );
    assert.equal(tracker.autoResumeResetsAt, null);

    tracker.onTurnStarted('thr-1', 'turn-1');
    tracker.onRateLimitsUpdated(
      {
        limitId: 'codex',
        primary: { usedPercent: 100, resetsAt: primaryResetSec },
        secondary: { usedPercent: 100, resetsAt: secondaryResetSec },
      },
      nowMs
    );
    // Latest exhausted window wins (secondary > primary)
    assert.equal(tracker.autoResumeResetsAt, new Date(secondaryResetSec * 1000).toISOString());

    const errRes = tracker.onTurnError('turn-1', 'You have hit your usage limit', 'usageLimitExceeded', nowMs);
    assert.equal(errRes.isUsageLimit, true);
    assert.equal(errRes.usageLimitResetAt, new Date(secondaryResetSec * 1000).toISOString());

    // Codex omits `turn.error` on `turn/completed`: tracker must restore both error & resetAt!
    const completed = tracker.resolveTurnCompleted('turn-1', 'failed', undefined, nowMs);
    assert.equal(completed.isUsageLimit, true);
    assert.equal(completed.errorClass, 'usage_limit');
    assert.equal(completed.errorMessage, 'You have hit your usage limit');
    assert.equal(completed.usageLimitResetAt, new Date(secondaryResetSec * 1000).toISOString());
  });

  it('marks turn ambiguous when a non-codex limitId arrives and suppresses misleading resetAt', () => {
    const tracker = new CodexUsageLimitTracker();
    const nowMs = Date.UTC(2026, 11, 1, 10, 0, 0);
    const futureSec = Math.floor((nowMs + 3600_000) / 1000);

    tracker.onTurnStarted('thr-1', 'turn-2');
    tracker.onRateLimitsUpdated(
      { limitId: 'codex', primary: { usedPercent: 100, resetsAt: futureSec } },
      nowMs
    );
    // Secondary bucket with different limitId makes turn ambiguous
    tracker.onRateLimitsUpdated(
      { limitId: 'gpt-5-spark', primary: { usedPercent: 100, resetsAt: futureSec + 7200 } },
      nowMs
    );
    assert.equal(tracker.isAmbiguous, true);
    assert.equal(tracker.autoResumeResetsAt, null);

    // Even a subsequent codex bucket in the same turn stays ambiguous
    tracker.onRateLimitsUpdated(
      { limitId: 'codex', primary: { usedPercent: 100, resetsAt: futureSec } },
      nowMs
    );
    assert.equal(tracker.autoResumeResetsAt, null);

    tracker.onTurnError('turn-2', 'Usage limit reached', 'usageLimitExceeded', nowMs);
    const completed = tracker.resolveTurnCompleted('turn-2', 'failed', undefined, nowMs);
    assert.equal(completed.isUsageLimit, true);
    assert.equal(completed.errorClass, 'usage_limit');
    assert.equal(completed.usageLimitResetAt, null);
  });

  it('masks systemError -> idle for quota refusals in both arrival orders and restores on non-quota error', () => {
    const tracker = new CodexUsageLimitTracker();
    const nowMs = Date.UTC(2026, 11, 1, 10, 0, 0);

    // Order A: systemError arrives BEFORE usageLimitExceeded error
    tracker.onTurnStarted('thr-1', 'turn-a');
    assert.deepEqual(tracker.onThreadStatusChanged('systemError'), {
      effectiveStatus: 'systemError',
      masked: false,
    });
    const errRes = tracker.onTurnError('turn-a', 'usage limit exceeded', 'usageLimitExceeded', nowMs);
    assert.equal(errRes.threadStatusCorrection, 'idle');
    assert.equal(tracker.isSystemErrorHidden, true);

    // Subsequent non-quota error restores hidden systemError
    const nonQuotaRes = tracker.onTurnError('turn-a', 'internal server crash', 'internalError', nowMs);
    assert.equal(nonQuotaRes.isUsageLimit, false);
    assert.equal(nonQuotaRes.threadStatusCorrection, 'systemError');
    assert.equal(tracker.isSystemErrorHidden, false);

    // Order B: usageLimitExceeded arrives BEFORE systemError
    tracker.onTurnStarted('thr-1', 'turn-b');
    tracker.onTurnError('turn-b', 'rate limit exceeded', 'usageLimitExceeded', nowMs);
    assert.deepEqual(tracker.onThreadStatusChanged('systemError'), {
      effectiveStatus: 'idle',
      masked: true,
    });
    assert.equal(tracker.isSystemErrorHidden, true);

    // Next turn clears quotaRefused / systemErrorHidden
    tracker.onTurnStarted('thr-1', 'turn-c');
    assert.equal(tracker.isQuotaRefused, false);
    assert.equal(tracker.isSystemErrorHidden, false);
  });

  it('computes AutoResumeResetsAt from full rateLimits envelope and rejects spend controls / partial / mismatches', () => {
    const nowMs = Date.UTC(2026, 11, 1, 12, 0, 0);
    const futureSec = Math.floor((nowMs + 7200_000) / 1000);

    assert.equal(
      computeAutoResumeResetsAt(
        {
          rateLimits: {
            limitId: 'codex',
            primary: { usedPercent: 100, resetsAt: futureSec },
            secondary: { usedPercent: 45, resetsAt: futureSec + 86400 },
          },
          rateLimitsByLimitId: {
            codex: {
              limitId: 'codex',
              primary: { usedPercent: 100, resetsAt: futureSec },
              secondary: { usedPercent: 45, resetsAt: futureSec + 86400 },
            },
          },
        },
        nowMs,
        false
      ),
      new Date(futureSec * 1000).toISOString()
    );

    // Partial snapshot rejected
    assert.equal(
      computeAutoResumeResetsAt(
        { rateLimits: { limitId: 'codex', primary: { usedPercent: 100, resetsAt: futureSec } } },
        nowMs,
        true
      ),
      null
    );

    // Spend control rejected
    assert.equal(
      extractCodexUsageLimitResetAtMs(
        { limitId: 'codex', spendControlReached: true, primary: { usedPercent: 100, resetsAt: futureSec } },
        nowMs
      ),
      null
    );

    // Extra non-codex bucket in map rejected
    assert.equal(
      computeAutoResumeResetsAt(
        {
          rateLimits: { limitId: 'codex', primary: { usedPercent: 100, resetsAt: futureSec } },
          rateLimitsByLimitId: {
            codex: { limitId: 'codex', primary: { usedPercent: 100, resetsAt: futureSec } },
            spark: { limitId: 'spark', primary: { usedPercent: 100, resetsAt: futureSec } },
          },
        },
        nowMs,
        false
      ),
      null
    );

    assert.equal(isCodexUsageLimitError('Usage limit reached', undefined), true);
    assert.equal(isCodexUsageLimitError('', 'usageLimitExceeded'), true);
    assert.equal(isCodexUsageLimitError('syntax error', 'invalidRequest'), false);
  });
});

// ============================================================================
// 4. CodexPluginBridge Integration Tests (Mock RPC Transport)
// ============================================================================

interface MockCodexRpcHarness {
  requests: Array<{ method: string; params: Record<string, unknown> }>;
  setHandler: (method: string, fn: (params: Record<string, unknown>) => unknown | Promise<unknown>) => void;
  notify: (method: string, params: Record<string, unknown>) => void;
  serverRequest: (
    method: string,
    params: Record<string, unknown>,
    requestId?: string | number,
    signal?: AbortSignal
  ) => Promise<unknown>;
}

function createMockCodexBridge(events: AgentEvent[], options: { recoveryDelayMs?: number; idleCompactionDelayMs?: number } = {}) {
  const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
  const handlers = new Map<string, (params: Record<string, unknown>) => unknown | Promise<unknown>>();
  let onNotificationRef: ((method: string, params: Record<string, unknown>) => void) | null = null;
  let onServerRequestRef:
    | ((
        method: string,
        params: Record<string, unknown>,
        requestId: string | number,
        signal: AbortSignal
      ) => Promise<unknown>)
    | null = null;

  handlers.set('config/read', () => ({ config: { model_reasoning_summary: 'auto', model: 'gpt-6.2-sol' } }));
  handlers.set('thread/start', () => ({ thread: { id: 'thr-100' }, model: 'gpt-6.2-sol' }));
  handlers.set('turn/start', () => ({ turn: { id: 'turn-100' } }));
  handlers.set('turn/steer', (p) => ({ turnId: p.expectedTurnId }));

  const bridge = new CodexPluginBridge({
    ...options,
    getConfig: () => ({ defaultModel: 'default', defaultEffort: 'xhigh', localPermission: 'auto', codexHome: '', cliPath: '' }),
    emit: (ev) => events.push(ev),
    createClient: (opts) => {
      onNotificationRef = opts.onNotification;
      onServerRequestRef = opts.onServerRequest;
      return {
        isAlive: true,
        async ensureStarted() {
          return {};
        },
        async request<T = unknown>(method: string, params?: unknown): Promise<T> {
          const p = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>;
          requests.push({ method, params: p });
          const fn = handlers.get(method);
          if (!fn) return {} as T;
          return (await fn(p)) as T;
        },
        dispose() {},
      } as unknown as import('../electron/plugins/agent-codex/rpcClient.ts').CodexAppServerClient;
    },
  });

  const harness: MockCodexRpcHarness = {
    requests,
    setHandler: (m, fn) => handlers.set(m, fn),
    notify: (m, p) => onNotificationRef?.(m, p),
    serverRequest: async (m, p, id = 'req-1', signal = new AbortController().signal) => {
      if (!onServerRequestRef) throw new Error('Codex mock serverRequest handler not initialized');
      return onServerRequestRef(m, p, id, signal);
    },
  };

  return { bridge, harness };
}

describe('CodexPluginBridge L2 turn/steer preconditions, MCP 600.0/deferred, and UsageLimitTracker', () => {
  it('injects MCP servers with tool_timeout_sec: 600.0, omit_tools_from: ["deferred"], and developerInstructions', async () => {
    const config = buildCodexThreadConfig([
      {
        name: 'agy-desk-orchestrator',
        http: {
          type: 'http',
          url: 'http://127.0.0.1:4567/mcp',
          headers: { Authorization: 'Bearer tok' },
        },
        internalOrchestrator: true,
      },
      {
        name: 'custom-stdio',
        stdio: {
          type: 'stdio',
          command: '/usr/bin/node',
          args: ['tool.cjs'],
          env: { FOO: 'bar' },
        },
        toolTimeoutSec: 300.5,
        omitToolsFrom: ['deferred', 'code_mode'],
      },
    ]);

    assert.deepEqual(config['mcp_servers.agy-desk-orchestrator'], {
      url: 'http://127.0.0.1:4567/mcp',
      http_headers: { Authorization: 'Bearer tok' },
      tool_timeout_sec: 600.0,
      omit_tools_from: ['deferred'],
    });
    assert.deepEqual(config['mcp_servers.custom-stdio'], {
      command: '/usr/bin/node',
      args: ['tool.cjs'],
      env: { FOO: 'bar' },
      tool_timeout_sec: 300.5,
      omit_tools_from: ['deferred', 'code_mode'],
    });

    const events: AgentEvent[] = [];
    const { bridge, harness } = createMockCodexBridge(events);
    try {
      const res = await bridge.sendPrompt(
        makeBaseReq({
          prompt: 'delegate test',
          systemPromptAppend: 'You can delegate subtasks via agy-desk-orchestrator.',
          mcpServers: [
            {
              name: 'agy-desk-orchestrator',
              http: { type: 'http', url: 'http://127.0.0.1:4567/mcp', headers: { Authorization: 'Bearer tok' } },
            },
          ],
        })
      );
      assert.equal(res.ok, true);
      const startCall = harness.requests.find((r) => r.method === 'thread/start');
      assert.ok(startCall);
      assert.equal(startCall.params.developerInstructions, 'You can delegate subtasks via agy-desk-orchestrator.');
      const cfg = startCall.params.config as Record<string, unknown>;
      assert.deepEqual(cfg['mcp_servers.agy-desk-orchestrator'], {
        url: 'http://127.0.0.1:4567/mcp',
        http_headers: { Authorization: 'Bearer tok' },
        tool_timeout_sec: 600.0,
        omit_tools_from: ['deferred'],
      });
    } finally {
      bridge.dispose();
    }
  });

  it('enforces turn/started precondition, expectedTurnId, compaction guard, and -32600 refusal downgrade', async () => {
    const events: AgentEvent[] = [];
    const { bridge, harness } = createMockCodexBridge(events);

    try {
      // 1. Start turn — `turn/start` returns id, but `turn/started` has NOT arrived yet
      const started = await bridge.sendPrompt(makeBaseReq({ prompt: 'build feature' }));
      assert.equal(started.ok, true);
      assert.equal(started.turnId, 'turn-100');
      assert.equal(bridge.getActiveTurnId('tab-1'), null, 'must not report steerable turn before turn/started');

      // Premature steer before `turn/started` must be refused locally (no `turn/steer` RPC sent!)
      const premature = await bridge.sendPrompt(
        makeBaseReq({ deliveryMode: 'steer', expectedTurnId: 'turn-100', prompt: 'too early' })
      );
      assert.deepEqual(premature, { ok: false, steerRefused: 'not_steerable' });
      assert.equal(harness.requests.filter((r) => r.method === 'turn/steer').length, 0);

      // 2. Deliver `turn/started` notification
      harness.notify('turn/started', { threadId: 'thr-100', turn: { id: 'turn-100' } });
      assert.equal(bridge.getActiveTurnId('tab-1'), 'turn-100');
      assert.ok(events.some((e) => e.type === 'turn_state' && e.phase === 'started' && e.turnId === 'turn-100'));

      // 3. `follow_up` mid-turn must refuse steering
      const followUp = await bridge.sendPrompt(makeBaseReq({ deliveryMode: 'follow_up', prompt: 'afterwards' }));
      assert.deepEqual(followUp, { ok: false, steerRefused: 'not_steerable' });

      // 4. Mismatched `expectedTurnId` must return `turn_conflict`
      const conflict = await bridge.sendPrompt(
        makeBaseReq({ deliveryMode: 'steer', expectedTurnId: 'turn-stale', prompt: 'wrong turn' })
      );
      assert.deepEqual(conflict, { ok: false, steerRefused: 'turn_conflict' });

      // 5. Valid steer succeeds
      const okSteer = await bridge.sendPrompt(
        makeBaseReq({ deliveryMode: 'steer', expectedTurnId: 'turn-100', prompt: 'also update docs' })
      );
      assert.deepEqual(okSteer, { ok: true, steered: true, turnId: 'turn-100' });

      // 6. Compaction blocks steering until item/completed
      harness.notify('item/started', { threadId: 'thr-100', item: { id: 'cmp-1', type: 'contextCompaction' } });
      assert.ok(events.some((e) => e.type === 'turn_state' && e.phase === 'compacting'));
      const duringCompact = await bridge.sendPrompt(
        makeBaseReq({ deliveryMode: 'steer', expectedTurnId: 'turn-100', prompt: 'during compact' })
      );
      assert.deepEqual(duringCompact, { ok: false, steerRefused: 'not_steerable' });

      harness.notify('item/completed', { threadId: 'thr-100', item: { id: 'cmp-1', type: 'contextCompaction' } });
      assert.ok(events.some((e) => e.type === 'turn_state' && e.phase === 'compacted'));

      // 7. Provider -32600 refusal downgrades safely without throwing
      harness.setHandler('turn/steer', () => {
        throw new CodexRpcError(-32600, 'no active turn to steer');
      });
      const raceConflict = await bridge.sendPrompt(
        makeBaseReq({ deliveryMode: 'steer', expectedTurnId: 'turn-100', prompt: 'race with finish' })
      );
      assert.deepEqual(raceConflict, { ok: false, steerRefused: 'turn_conflict' });

      harness.setHandler('turn/steer', () => {
        throw new CodexRpcError(-32600, 'cannot steer a compact turn', {
          codexErrorInfo: { activeTurnNotSteerable: { turnKind: 'compact' } },
        });
      });
      const compactRefusal = await bridge.sendPrompt(
        makeBaseReq({ deliveryMode: 'steer', expectedTurnId: 'turn-100', prompt: 'compact refusal' })
      );
      assert.deepEqual(compactRefusal, { ok: false, steerRefused: 'not_steerable' });

      // Non -32600 errors are not misclassified as steer refusals
      assert.equal(classifyCodexSteerRefusal(new CodexRpcError(-32603, 'internal error')), null);
    } finally {
      bridge.dispose();
    }
  });

  it('wires UsageLimitTracker end-to-end through notifications to done(errorClass: usage_limit, usageLimitResetAt)', async () => {
    const events: AgentEvent[] = [];
    const { bridge, harness } = createMockCodexBridge(events);
    const futureSec = Math.floor((Date.now() + 3 * 3600_000) / 1000);
    const expectedIso = new Date(futureSec * 1000).toISOString();

    try {
      await bridge.sendPrompt(makeBaseReq({ prompt: 'heavy task' }));
      harness.notify('turn/started', { threadId: 'thr-100', turn: { id: 'turn-100' } });
      harness.notify('account/rateLimits/updated', {
        rateLimits: {
          limitId: 'codex',
          primary: { usedPercent: 100, resetsAt: futureSec },
          secondary: { usedPercent: 30, resetsAt: futureSec + 86400 },
        },
      });
      // Codex emits systemError before error notification -> error must correct it to idle
      harness.notify('thread/status/changed', { threadId: 'thr-100', status: { type: 'systemError' } });
      harness.notify('error', {
        threadId: 'thr-100',
        turnId: 'turn-100',
        willRetry: false,
        error: { message: 'Usage limit reached for Codex', codexErrorInfo: 'usageLimitExceeded' },
      });
      // Codex omits turn.error on turn/completed
      harness.notify('turn/completed', {
        threadId: 'thr-100',
        turn: { id: 'turn-100', status: 'failed' },
      });

      const doneEv = events.find((e) => e.type === 'done');
      assert.ok(doneEv && doneEv.type === 'done');
      assert.equal(doneEv.exitCode, 1);
      assert.equal(doneEv.errorClass, 'usage_limit');
      assert.equal(doneEv.usageLimitResetAt, expectedIso);
      assert.equal(doneEv.error, 'Usage limit reached for Codex');
      assert.ok(events.some((e) => e.type === 'turn_state' && e.phase === 'idle'));
    } finally {
      bridge.dispose();
    }
  });

  it('auto-accepts internal agy-desk-orchestrator MCP elicitation in plan mode while cancelling external MCP servers (Bug 5)', async () => {
    assert.equal(isInternalOrchestratorElicitation({ serverName: 'agy-desk-orchestrator' }), true);
    assert.equal(isInternalOrchestratorElicitation({ mcpServer: 'agy-desk-orchestrator' }), true);
    assert.equal(isInternalOrchestratorElicitation({ server: 'agy-desk-orchestrator' }), true);
    assert.equal(isInternalOrchestratorElicitation({ server_name: 'agy-desk-orchestrator' }), true);
    assert.equal(isInternalOrchestratorElicitation({ server: { name: 'agy-desk-orchestrator' } }), true);
    assert.equal(isInternalOrchestratorElicitation({ serverName: 'external-mcp' }), false);
    assert.equal(isInternalOrchestratorElicitation({}), false);

    const events: AgentEvent[] = [];
    const { bridge, harness } = createMockCodexBridge(events);
    try {
      await bridge.sendPrompt(makeBaseReq({ mode: 'plan', prompt: 'plan and delegate' }));

      const internalVariants: Array<Record<string, unknown>> = [
        { threadId: 'thr-100', serverName: 'agy-desk-orchestrator', toolName: 'delegate_task' },
        { threadId: 'thr-100', mcpServer: 'agy-desk-orchestrator' },
        { threadId: 'thr-100', server: 'agy-desk-orchestrator' },
        { threadId: 'thr-100', server_name: 'agy-desk-orchestrator' },
      ];
      for (const params of internalVariants) {
        const res = await harness.serverRequest('mcpServer/elicitation/request', params);
        assert.deepEqual(res, { action: 'accept', content: {} });
      }

      // External MCP server elicitation MUST still return cancel (never accept or decline)
      const extRes = await harness.serverRequest('mcpServer/elicitation/request', {
        threadId: 'thr-100',
        serverName: 'third-party-github',
        message: 'Confirm external API call',
      });
      assert.deepEqual(extRes, { action: 'cancel' });
    } finally {
      bridge.dispose();
    }
  });

  it('clears developerInstructions on Codex efficiency -> solo switch and strips SYSTEM_MESSAGE from reloaded Codex/Claude transcripts', async () => {
    const events: AgentEvent[] = [];
    const { bridge, harness } = createMockCodexBridge(events);
    harness.setHandler('thread/resume', (p) => ({
      thread: { id: String(p.threadId || 'thr-100') },
      model: 'gpt-6.2-sol',
    }));
    harness.setHandler('thread/list', () => ({
      data: [
        {
          id: 'thr-100',
          preview: '리팩터링 해줘\n\n<SYSTEM_MESSAGE>\n[agy-desk Multi-Model',
          cwd: '/tmp/ws',
          updatedAt: Date.now(),
          model: 'gpt-6.2-sol',
        },
      ],
    }));
    harness.setHandler('thread/read', () => ({
      thread: {
        id: 'thr-100',
        model: 'gpt-6.2-sol',
        turns: [
          {
            id: 'turn-1',
            startedAt: Date.now(),
            items: [
              {
                id: 'u-1',
                type: 'userMessage',
                content: [
                  {
                    type: 'text',
                    text: applyOrchestratorTurnDirective(
                      '리팩터링 해줘',
                      '[agy-desk Multi-Model Orchestrator — Active Mode: EFFICIENCY]\nUse delegate_parallel.'
                    ),
                  },
                ],
              },
            ],
          },
        ],
      },
    }));

    try {
      // Turn 1: efficiency mode with MCP + developerInstructions
      await bridge.sendPrompt(
        makeBaseReq({
          prompt: 'start orchestrated',
          systemPromptAppend: 'Mode: EFFICIENCY',
          mcpServers: [
            {
              name: 'agy-desk-orchestrator',
              http: { type: 'http', url: 'http://127.0.0.1:4567/mcp', headers: { Authorization: 'Bearer tok' } },
            },
          ],
        })
      );
      harness.notify('turn/started', { threadId: 'thr-100', turn: { id: 'turn-100' } });
      harness.notify('turn/completed', { threadId: 'thr-100', turn: { id: 'turn-100', status: 'completed' } });

      // Turn 2: switch to solo -> thread/resume MUST explicitly clear developerInstructions to ''
      await bridge.sendPrompt(
        makeBaseReq({
          prompt: 'now solo',
          externalSessionId: 'thr-100',
        })
      );
      const resumeCall = harness.requests.find((r) => r.method === 'thread/resume');
      assert.ok(resumeCall, 'switching mode must trigger thread/resume');
      assert.equal(resumeCall.params.developerInstructions, '');

      // Reloaded Codex session & session list strip injected SYSTEM_MESSAGE blocks
      const listed = await bridge.listSessions(10);
      assert.equal(listed[0]?.title, '리팩터링 해줘');
      const loaded = await bridge.loadSession('thr-100');
      assert.equal(loaded.messages[0]?.text, '리팩터링 해줘');
    } finally {
      bridge.dispose();
    }

    // Claude transcript loader & title extractor also strip injected SYSTEM_MESSAGE blocks
    const tmpClaudeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-strip-test-'));
    try {
      const projDir = path.join(tmpClaudeDir, 'projects', 'demo-proj');
      fs.mkdirSync(projDir, { recursive: true });
      const sessFile = path.join(projDir, 'sess-claude-strip.jsonl');
      const wrappedPrompt = applyOrchestratorTurnDirective(
        '클로드 테스트 프롬프트',
        '[agy-desk Multi-Model Orchestrator — Active Mode: PERFORMANCE]\nUse delegate_parallel.'
      );
      fs.writeFileSync(
        sessFile,
        JSON.stringify({
          type: 'user',
          uuid: 'u-1',
          cwd: '/Users/demo/project',
          timestamp: new Date().toISOString(),
          message: { role: 'user', content: [{ type: 'text', text: wrappedPrompt }] },
        }) + '\n',
        'utf8'
      );

      const sessions = listRecentClaudeSessions(10, tmpClaudeDir);
      assert.equal(sessions.length, 1);
      assert.equal(sessions[0].title, '클로드 테스트 프롬프트');

      const transcript = loadClaudeTranscript('sess-claude-strip', undefined, tmpClaudeDir);
      assert.equal(transcript.messages.length, 1);
      assert.equal(transcript.messages[0].text, '클로드 테스트 프롬프트');
    } finally {
      fs.rmSync(tmpClaudeDir, { recursive: true, force: true });
    }
  });

  it('reclaims idle Claude workers after TTL with transparent resume + metrics carryover, and tears down immediately on closeSession()', async () => {
    const { sdk, runs } = createMockClaudeSdk();
    const events: AgentEvent[] = [];
    const bridge = new ClaudePluginBridge({
      getConfig: () => ({
        defaultModel: 'sonnet',
        defaultEffort: 'medium',
        localPermission: 'auto',
        configDir: '',
        cliPath: '',
      }),
      quota: makeFakeClaudeQuota(),
      emit: (ev) => events.push(ev),
      sdkLoader: async () => sdk,
      idleTtlMs: 60,
    });

    try {
      // 1. Start turn 1 -> must NOT be reaped while inTurn === true
      const r1 = await bridge.sendPrompt(makeBaseReq({ tabSessionId: 'tab-idle-claude', prompt: 'turn 1' }));
      assert.equal(r1.ok, true);
      assert.equal(runs.length, 1);
      assert.equal(bridge.getActiveWorkerCount(), 1);
      const sess1 = String(runs[0].options.sessionId);
      runs[0].emitSdkMessage({ type: 'system', subtype: 'init', session_id: sess1, model: 'claude-sonnet-4-6' });

      await new Promise((r) => setTimeout(r, 110));
      assert.equal(runs[0].closed, false, 'active in-turn Claude worker must never be idle-reaped');
      assert.equal(bridge.getActiveWorkerCount(), 1);

      // Complete turn 1 with usage metrics -> idle reaper fires after ~60ms
      runs[0].emitSdkMessage({
        type: 'result',
        subtype: 'success',
        is_error: false,
        num_turns: 1,
        usage: { input_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: 200, output_tokens: 300 },
      });
      await new Promise((r) => setTimeout(r, 140));
      assert.equal(runs[0].closed, true, 'idle Claude worker must close after idleTtlMs');
      assert.equal(bridge.getActiveWorkerCount(), 0);

      // 2. Follow-up turn transparently resumes evicted sessionId even when caller omits externalSessionId
      const r2 = await bridge.sendPrompt(makeBaseReq({ tabSessionId: 'tab-idle-claude', prompt: 'turn 2' }));
      assert.equal(r2.ok, true);
      assert.equal(runs.length, 2);
      assert.equal(runs[1].options.resume, sess1, 'must transparently resume evicted Claude session');

      runs[1].emitSdkMessage({
        type: 'result',
        subtype: 'success',
        is_error: false,
        num_turns: 1,
        usage: { input_tokens: 500, cache_creation_input_tokens: 0, cache_read_input_tokens: 100, output_tokens: 100 },
      });
      await flushMicrotasks();
      const metricsEvs = events.filter((e) => e.type === 'metrics' && e.tabSessionId === 'tab-idle-claude');
      const lastMetrics = metricsEvs[metricsEvs.length - 1];
      assert.ok(lastMetrics && lastMetrics.type === 'metrics');
      assert.equal(lastMetrics.metrics.invocations, 2, 'carried-over invocations must accumulate across idle reap');

      // 3. Explicit closeSession() tears down immediately and drops evicted resume state
      bridge.closeSession('tab-idle-claude');
      assert.equal(runs[1].closed, true);
      assert.equal(bridge.getActiveWorkerCount(), 0);

      const r3 = await bridge.sendPrompt(makeBaseReq({ tabSessionId: 'tab-idle-claude', prompt: 'fresh after close' }));
      assert.equal(r3.ok, true);
      assert.equal(runs.length, 3);
      assert.equal(runs[2].options.resume, undefined, 'explicit closeSession must not auto-resume old session');
    } finally {
      bridge.dispose();
    }
  });

  it('unsubscribes Codex threads on closeSession(), thread switch, and idle TTL with transparent thread/resume', async () => {
    const events: AgentEvent[] = [];
    const requests: Array<{ method: string; params: Record<string, unknown> }> = [];
    let onNotificationRef: ((method: string, params: Record<string, unknown>) => void) | null = null;
    let startSeq = 0;

    const bridge = new CodexPluginBridge({
      getConfig: () => ({ defaultModel: 'default', defaultEffort: 'xhigh', localPermission: 'auto', codexHome: '', cliPath: '' }),
      emit: (ev) => events.push(ev),
      idleTtlMs: 60,
      createClient: (opts) => {
        onNotificationRef = opts.onNotification;
        return {
          isAlive: true,
          async ensureStarted() {
            return {};
          },
          async request<T = unknown>(method: string, params?: unknown): Promise<T> {
            const p = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>;
            requests.push({ method, params: p });
            if (method === 'config/read') {
              return { config: { model_reasoning_summary: 'auto', model: 'gpt-6.2-sol' } } as T;
            }
            if (method === 'thread/start') {
              startSeq += 1;
              return { thread: { id: `thr-reap-${startSeq}` }, model: 'gpt-6.2-sol' } as T;
            }
            if (method === 'thread/resume') {
              return { thread: { id: String(p.threadId) }, model: 'gpt-6.2-sol' } as T;
            }
            if (method === 'turn/start') {
              return { turn: { id: `turn-${requests.length}` } } as T;
            }
            if (method === 'thread/unsubscribe') {
              return { status: 'unsubscribed' } as T;
            }
            return {} as T;
          },
          dispose() {},
        } as unknown as import('../electron/plugins/agent-codex/rpcClient.ts').CodexAppServerClient;
      },
    });

    try {
      // 1. Active turn must NOT be unsubscribed while running
      const s1 = await bridge.sendPrompt(makeBaseReq({ tabSessionId: 'tab-idle-codex', prompt: 'hello codex' }));
      assert.equal(s1.ok, true);
      assert.equal(bridge.getActiveThreadCount(), 1);
      onNotificationRef?.('turn/started', { threadId: 'thr-reap-1', turn: { id: s1.turnId } });

      await new Promise((r) => setTimeout(r, 110));
      assert.equal(
        requests.filter((r) => r.method === 'thread/unsubscribe').length,
        0,
        'active Codex turn must not be unsubscribed'
      );

      // Finish turn -> idle TTL unsubscribes `thr-reap-1`
      onNotificationRef?.('turn/completed', { threadId: 'thr-reap-1', turn: { id: s1.turnId, status: 'completed' } });
      await new Promise((r) => setTimeout(r, 140));
      assert.equal(bridge.getActiveThreadCount(), 0);
      assert.ok(
        requests.some((r) => r.method === 'thread/unsubscribe' && r.params.threadId === 'thr-reap-1'),
        'idle Codex thread must send thread/unsubscribe'
      );

      // 2. Follow-up turn transparently resumes `thr-reap-1` even without externalSessionId
      const s2 = await bridge.sendPrompt(makeBaseReq({ tabSessionId: 'tab-idle-codex', prompt: 'follow up' }));
      assert.equal(s2.ok, true);
      assert.ok(
        requests.some((r) => r.method === 'thread/resume' && r.params.threadId === 'thr-reap-1'),
        'follow-up after idle reap must transparently thread/resume'
      );
      onNotificationRef?.('turn/started', { threadId: 'thr-reap-1', turn: { id: s2.turnId } });
      onNotificationRef?.('turn/completed', { threadId: 'thr-reap-1', turn: { id: s2.turnId, status: 'completed' } });

      // 3. Switching to another thread unsubscribes the old thread cleanly
      const s3 = await bridge.sendPrompt(
        makeBaseReq({ tabSessionId: 'tab-idle-codex', externalSessionId: 'thr-other-99', prompt: 'switch thread' })
      );
      assert.equal(s3.ok, true);
      assert.equal(
        requests.filter((r) => r.method === 'thread/unsubscribe' && r.params.threadId === 'thr-reap-1').length,
        2,
        'switching to a different threadId must unsubscribe prior thread'
      );

      // 4. Explicit closeSession() interrupts active turn + sends thread/unsubscribe
      await bridge.closeSession('tab-idle-codex');
      assert.equal(bridge.getActiveThreadCount(), 0);
      assert.ok(
        requests.some((r) => r.method === 'turn/interrupt' && r.params.threadId === 'thr-other-99'),
        'closeSession on active turn must best-effort interrupt'
      );
      assert.ok(
        requests.some((r) => r.method === 'thread/unsubscribe' && r.params.threadId === 'thr-other-99'),
        'closeSession must send thread/unsubscribe'
      );
    } finally {
      bridge.dispose();
    }
  });
});

// ============================================================================
// 5. Codex Multi-Account Quota Discovery, Parallel Probe & Token Band Model
// ============================================================================

function makeFakeJwt(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
  return `${header}.${payload}.sig`;
}

function writeFakeCodexAuth(dir: string, opts: { email: string; plan: string; accountId: string }): void {
  fs.mkdirSync(dir, { recursive: true });
  const idToken = makeFakeJwt({
    email: opts.email,
    'https://api.openai.com/auth': {
      chatgpt_plan_type: opts.plan,
      chatgpt_account_id: opts.accountId,
    },
  });
  fs.writeFileSync(
    path.join(dir, 'auth.json'),
    JSON.stringify({ auth_mode: 'chatgpt', tokens: { id_token: idToken } }),
    'utf8'
  );
}

describe('Codex multi-account quota discovery, probing & Token Band projection', () => {
  it('discovers acct1/acct2 worker accounts in slot order and excludes free default ~/.codex noise', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-multi-'));
    try {
      const workersDir = path.join(tmpRoot, '.codex-workers');
      const defaultHome = path.join(tmpRoot, '.codex');

      writeFakeCodexAuth(path.join(workersDir, 'acct2'), {
        email: 'account2@example.com',
        plan: 'team',
        accountId: 'ws-team-1',
      });
      writeFakeCodexAuth(path.join(workersDir, 'acct1'), {
        email: 'account1@example.com',
        plan: 'team',
        accountId: 'ws-team-1',
      });
      writeFakeCodexAuth(defaultHome, {
        email: 'account1@example.com',
        plan: 'free',
        accountId: 'ws-free-personal',
      });

      const meta = readCodexAuthMeta(path.join(workersDir, 'acct1'));
      assert.equal(meta.email, 'account1@example.com');
      assert.equal(meta.planTier, 'team');

      const accounts = discoverCodexQuotaAccounts({ workersDir, defaultCodexHome: defaultHome });
      assert.equal(accounts.length, 2, 'must exclude free ~/.codex when paid worker accounts exist');
      assert.equal(accounts[0]!.id, 'acct1');
      assert.equal(accounts[0]!.label, '계정 1 (acct1)');
      assert.equal(accounts[0]!.email, 'account1@example.com');
      assert.equal(accounts[1]!.id, 'acct2');
      assert.equal(accounts[1]!.label, '계정 2 (acct2)');
      assert.equal(accounts[1]!.email, 'account2@example.com');

      // If ~/.codex has a distinct paid account, include it as account 3
      writeFakeCodexAuth(defaultHome, {
        email: 'third@example.com',
        plan: 'pro',
        accountId: 'ws-pro-3',
      });
      const withThird = discoverCodexQuotaAccounts({ workersDir, defaultCodexHome: defaultHome });
      assert.equal(withThird.length, 3);
      assert.equal(withThird[2]!.id, 'default');
      assert.equal(withThird[2]!.planTier, 'pro');

      // When no worker dir exists, fall back cleanly to single default account
      const single = discoverCodexQuotaAccounts({
        workersDir: path.join(tmpRoot, 'missing-workers'),
        defaultCodexHome: defaultHome,
      });
      assert.equal(single.length, 1);
      assert.equal(single[0]!.isDefaultSingle, true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('probes acct1 & acct2 in parallel, disposes ephemeral clients, isolates errors, and ignores untracked free sparse updates', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-probe-'));
    try {
      const workersDir = path.join(tmpRoot, '.codex-workers');
      const acct1Home = path.join(workersDir, 'acct1');
      const acct2Home = path.join(workersDir, 'acct2');
      const freeHome = path.join(tmpRoot, '.codex');
      fs.mkdirSync(acct1Home, { recursive: true });
      fs.mkdirSync(acct2Home, { recursive: true });
      fs.mkdirSync(freeHome, { recursive: true });

      const discovered = [
        {
          id: 'acct1',
          label: '계정 1 (acct1)',
          homePath: acct1Home,
          isDefaultSingle: false,
          email: 'account1@example.com',
          planTier: 'team',
          chatgptAccountId: 'ws-1',
        },
        {
          id: 'acct2',
          label: '계정 2 (acct2)',
          homePath: acct2Home,
          isDefaultSingle: false,
          email: 'account2@example.com',
          planTier: 'team',
          chatgptAccountId: 'ws-1',
        },
      ];

      const disposedHomes: string[] = [];
      let failAcct2 = false;
      const nowSec = Math.floor(Date.now() / 1000);

      const service = new CodexQuotaService({
        getClient: () => ({
          isAlive: false,
          ensureStarted: async () => ({}),
          request: async () => ({}) as never,
          dispose: () => {},
        }),
        getConfig: () => ({ codexHome: freeHome }),
        discoverAccounts: () => discovered,
        persistCache: false,
        createProbeClient: ({ codexHome }) => ({
          isAlive: true,
          ensureStarted: async () => ({}),
          request: async <T = unknown>(method: string): Promise<T> => {
            if (codexHome === acct2Home && failAcct2) {
              throw new Error('acct2 timeout');
            }
            if (method === 'account/read') {
              return {
                account: {
                  type: 'chatgpt',
                  email: codexHome === acct1Home ? 'account1@example.com' : 'account2@example.com',
                  planType: 'team',
                },
              } as T;
            }
            if (method === 'account/rateLimits/read') {
              const isAcct1 = codexHome === acct1Home;
              return {
                rateLimitsByLimitId: {
                  codex: {
                    limitId: 'codex',
                    planType: 'team',
                    primary: {
                      usedPercent: isAcct1 ? 100 : 25,
                      windowDurationMins: 300,
                      resetsAt: nowSec + 7200,
                    },
                    secondary: {
                      usedPercent: isAcct1 ? 36 : 38,
                      windowDurationMins: 10080,
                      resetsAt: nowSec + 360_000,
                    },
                  },
                },
              } as T;
            }
            return {} as T;
          },
          dispose: () => {
            disposedHomes.push(codexHome);
          },
        }),
      });

      const snap = await service.fetchLiveQuota(true);
      assert.equal(snap.accounts?.length, 2);
      assert.equal(snap.buckets.length, 4);
      assert.deepEqual(disposedHomes.sort(), [acct1Home, acct2Home].sort(), 'every ephemeral probe client must dispose');

      const acct1Buckets = snap.accounts![0]!.buckets;
      const acct2Buckets = snap.accounts![1]!.buckets;
      assert.equal(acct1Buckets[0]!.id, 'codex-acct1-5h');
      assert.equal(acct1Buckets[0]!.remainingFraction, 0);
      assert.equal(acct1Buckets[1]!.id, 'codex-acct1-weekly');
      assert.ok(Math.abs((acct1Buckets[1]!.remainingFraction ?? 0) - 0.64) < 1e-6);
      assert.equal(acct2Buckets[0]!.id, 'codex-acct2-5h');
      assert.ok(Math.abs((acct2Buckets[0]!.remainingFraction ?? 0) - 0.75) < 1e-6);

      // Untracked free ~/.codex sparse notification must NOT clobber tracked acct1/acct2 snapshot
      service.applySparseUpdate(
        {
          limitId: 'codex',
          planType: 'free',
          primary: { usedPercent: 0, windowDurationMins: 43200, resetsAt: nowSec + 2_592_000 },
        },
        freeHome
      );
      assert.equal(service.getCachedSnapshot().buckets.length, 4);
      assert.equal(service.getCachedSnapshot().accounts?.length, 2);

      // Matching acct1 sparse update updates ONLY acct1 while preserving acct2
      service.applySparseUpdate(
        {
          limitId: 'codex',
          planType: 'team',
          primary: { usedPercent: 50, windowDurationMins: 300, resetsAt: nowSec + 7200 },
        },
        acct1Home
      );
      const afterSparse = service.getCachedSnapshot();
      assert.equal(afterSparse.accounts![0]!.buckets[0]!.remainingFraction, 0.5);
      assert.ok(Math.abs((afterSparse.accounts![1]!.buckets[0]!.remainingFraction ?? 0) - 0.75) < 1e-6);

      // Partial failure preserves previous acct2 buckets while attaching error
      failAcct2 = true;
      const partial = await service.fetchLiveQuota(true);
      assert.equal(partial.accounts![0]!.error, undefined);
      assert.equal(partial.accounts![1]!.error, 'acct2 timeout');
      assert.equal(partial.accounts![1]!.buckets.length, 2, 'must preserve prior cached buckets on partial failure');

      // Token Band summary projection splits Codex into 2 pools and computes multi-account health accurately
      const summaries = buildGlobalProviderSummaries([], { 'agent-codex': snap });
      const codexCard = summaries.find((p) => p.adapterId === 'agent-codex')!;
      assert.equal(codexCard.pools.length, 2);
      assert.equal(codexCard.pools[0]!.label, '계정 1 (acct1)');
      assert.equal(codexCard.pools[1]!.label, '계정 2 (acct2)');
      assert.equal(codexCard.meta.sourceLabel, 'Codex app-server (2계정)');
      // acct1 is 100% (danger) while acct2 is 38% (healthy) -> not global danger, warning only
      assert.equal(codexCard.hasDanger, false);
      assert.equal(codexCard.hasWarning, true);
      assert.equal(codexCard.maxUsedPct, 38);

      const hudView = selectHudQuotaView({
        adapterId: 'agent-codex',
        accountQuotaByAdapter: { 'agent-codex': snap },
      });
      assert.equal(hudView.title, 'Codex 한도 (2계정)');
      assert.equal(hudView.accountGroups?.length, 2);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('Modern Claude and Codex bridge maintenance', () => {
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  const latest = (events: AgentEvent[]) =>
    events.filter((e): e is Extract<AgentEvent, { type: 'metrics' }> => e.type === 'metrics').at(-1)?.metrics;
  const inputText = (input: Record<string, unknown>) =>
    (input.message as {content: {text: string}[]}).content[0].text;
  const claudeConfig = {
    defaultModel: 'default', defaultEffort: 'default', localPermission: 'auto' as const,
    configDir: '', cliPath: process.execPath,
  };

  async function until(predicate: () => boolean) {
    const end = Date.now() + 2000;
    while (!predicate()) {
      assert.ok(Date.now() < end, 'expected bridge event was not emitted');
      await flushMicrotasks();
    }
  }

  function claudeSession() {
    const events: AgentEvent[] = [];
    const { sdk, runs } = createMockClaudeSdk();
    const bridge = new ClaudePluginBridge({
      getConfig: () => claudeConfig, quota: makeFakeClaudeQuota(),
      sdkLoader: async () => sdk, emit: e => events.push(e), recoveryDelayMs: 1,
    });
    return { bridge, runs, events };
  }

  for (const provider of ['Claude', 'Codex'] as const) {
    it(provider + ': missing cwd retains the resume target even before the first successful bind', async t => {
      const claude = provider === 'Claude' ? claudeSession() : null;
      const codex = provider === 'Codex' ? createMockCodexBridge([]) : null;
      const bridge = claude?.bridge ?? codex!.bridge;
      t.after(() => bridge.dispose());
      codex?.harness.setHandler('thread/resume', p => ({ thread: { id: p.threadId } }));
      const cwd = path.join(process.cwd(), 'nonexistent-cwd-for-session-fixture');
      assert.equal(fs.existsSync(cwd), false);
      const externalSessionId = 'known-source';
      assert.equal((await bridge.sendPrompt(makeBaseReq({ cwd, externalSessionId }))).ok, false);
      assert.equal((await bridge.sendPrompt(makeBaseReq({ cwd }))).ok, false);
      assert.equal(claude?.runs.length ?? codex!.harness.requests.filter(r => r.method === 'turn/start').length, 0);
      assert.ok((await bridge.sendPrompt(makeBaseReq({ externalSessionId }))).ok);
      if (claude) {
        assert.deepEqual(claude.runs.map(r => r.options.resume), [externalSessionId]);
      } else {
        const methods = codex!.harness.requests.filter(r => /^thread\/(start|resume)$/.test(r.method));
        assert.deepEqual(methods.map(r => [r.method, r.params.threadId]), [['thread/resume', externalSessionId]]);
      }
    });
  }

  it('Claude permits only one tab to acquire the same session during startup', async t => {
    const { bridge, runs } = claudeSession();
    t.after(() => bridge.dispose());
    const results = await Promise.all(['tab-a', 'tab-b'].map(tabSessionId =>
      bridge.sendPrompt(makeBaseReq({ externalSessionId: 'one-writer', tabSessionId }))));
    await flush();
    assert.equal(results.filter(r => r.ok).length, 1);
    assert.deepEqual(runs.map(r => r.options.resume), ['one-writer']);
    assert.equal(runs[0].pushedInputs.length, 1);
  });

  it('Claude warns and refuses an unsolicited fresh_session reset instead of adopting the replacement ID', async t => {
    const { bridge, runs, events } = claudeSession();
    t.after(() => bridge.dispose());
    assert.ok((await bridge.sendPrompt(makeBaseReq({ externalSessionId: 'saved' }))).ok);
    runs[0].emitSdkMessage({ type: 'conversation_reset', trigger: 'fresh_session',
      session_id: 'replacement', new_conversation_id: 'replacement' });
    await flush();
    assert.ok(events.some(e => e.type === 'notice' && ['warn', 'error'].includes(e.level)));
    assert.ok(!events.some(e => e.type === 'session_init' && e.agyConversationId !== 'saved'));
    assert.ok(!events.some(e => e.type === 'done' && e.sessionInvalidated));
    assert.equal(runs[0].closed, true);
    assert.ok((await bridge.sendPrompt(makeBaseReq())).ok);
    assert.deepEqual(runs.map(r => r.options.resume), ['saved', 'saved']);
  });

  it('Claude surfaces lost transcript writes after a successful result without resending the input', async t => {
    const { bridge, runs, events } = claudeSession();
    t.after(() => bridge.dispose());
    assert.ok((await bridge.sendPrompt(makeBaseReq({ externalSessionId: 'at-risk' }))).ok);
    runs[0].emitSdkMessage({ type: 'result', subtype: 'success', is_error: false });
    runs[0].emitSdkMessage({ type: 'system', subtype: 'session_writes_lost', error_code: 'ENOSPC',
      lost: ['transcript'], transcript_session_ids: ['at-risk'], session_id: 'at-risk' });
    await flush();
    assert.ok(events.some(e => e.type === 'notice' && ['warn', 'error'].includes(e.level)));
    assert.deepEqual(events.filter(e => e.type === 'done').map(e => e.exitCode), [0]);
    assert.equal(runs.length, 1);
    assert.deepEqual(runs[0].pushedInputs.map(inputText), ['hello']);
  });

  it('Claude cannot reuse a cancelled SDK writer that is still awaiting initialization', async t => {
    const { sdk, runs } = createMockClaudeSdk();
    const query = sdk.query;
    let fail!: (error: Error) => void;
    sdk.query = options => {
      const stream = query(options);
      if (runs.length === 1) stream.initializationResult = () => new Promise((_, reject) => { fail = reject; });
      return stream;
    };
    const bridge = new ClaudePluginBridge({
      getConfig: () => claudeConfig, quota: makeFakeClaudeQuota(),
      sdkLoader: async () => sdk, emit: () => {},
    });
    t.after(() => bridge.dispose());
    const pending = bridge.sendPrompt(makeBaseReq({ externalSessionId: 'prior' }));
    await until(() => !!fail);
    await bridge.cancelTurn('tab-1');
    const following = bridge.sendPrompt(makeBaseReq({ prompt: 'after cancel' }));
    fail(new Error('mock init rejected'));
    assert.equal((await pending).ok, false);
    const result = await following;
    await flush();
    assert.deepEqual(runs[0].pushedInputs, []);
    assert.equal(runs[0].closed, true);
    if (!result.ok) assert.ok((await bridge.sendPrompt(makeBaseReq({ prompt: 'after cancel' }))).ok);
    await flush();
    assert.deepEqual(runs.map(r => r.options.resume), ['prior', 'prior']);
    assert.deepEqual(runs[1].pushedInputs.map(inputText), ['after cancel']);
    assert.equal(bridge.getActiveWorkerCount(), 1);
  });

  for (const fault of ['stderr', 'result', 'startup', 'init'] as const) {
    it('Claude preserves the requested session across resume failure: ' + fault, async t => {
      const { bridge, runs, events } = claudeSession();
      t.after(() => bridge.dispose());
      const externalSessionId = 'retained-sid';
      assert.ok((await bridge.sendPrompt(makeBaseReq({ externalSessionId }))).ok);
      const run = runs[0];
      assert.equal(run.options.resume, externalSessionId);
      if (fault === 'stderr') {
        (run.options.stderr as (s: string) => void)('No conversation found with session ID: retained-sid');
        run.failStream(new Error('SDK exited'));
      } else if (fault === 'result') {
        run.emitSdkMessage({ type: 'result', is_error: true, subtype: 'error_during_execution',
          errors: ['resume_target_not_found'] });
      } else if (fault === 'startup') {
        run.emitSdkMessage({ type: 'result', is_error: true, subtype: 'error_during_execution',
          startup_failure_reason: 'resume_target_not_found', errors: [] });
      } else {
        run.emitSdkMessage({ type: 'system', subtype: 'init', session_id: 'unexpected-sid' });
      }
      await flush();
      const done = events.filter(e => e.type === 'done');
      assert.equal(done.length, 1);
      assert.equal(done[0].exitCode, 1);
      assert.notEqual(done[0].sessionInvalidated, true);
      assert.ok(events.some(e => e.type === 'notice' && ['warn', 'error'].includes(e.level)));
      assert.ok(!events.some(e => e.type === 'session_init' && e.agyConversationId !== externalSessionId));
      assert.equal(bridge.getActiveWorkerCount(), 0);
      assert.ok((await bridge.sendPrompt(makeBaseReq({ prompt: 'ㅇ' }))).ok);
      await flush();
      assert.deepEqual(runs.map(r => r.options.resume), [externalSessionId, externalSessionId]);
      assert.deepEqual(runs[1].pushedInputs.map(inputText), ['ㅇ']);
    });
  }

  it('Claude blocks a steer while the SDK is compacting and admits a clean follow-up afterwards', async t => {
    const { bridge, runs } = claudeSession();
    t.after(() => bridge.dispose());
    const first = await bridge.sendPrompt(makeBaseReq());
    assert.ok(first.ok && first.turnId);
    const run = runs[0];
    run.emitSdkMessage({ type: 'system', subtype: 'status', status: 'compacting' });
    await flush();
    const result = await bridge.sendPrompt(makeBaseReq({ deliveryMode: 'steer', expectedTurnId: first.turnId }));
    assert.equal(result.ok, false);
    run.emitSdkMessage({ type: 'system', subtype: 'status', status: null, compact_result: 'success' });
    run.emitSdkMessage({ type: 'result', is_error: false, subtype: 'success' });
    await flush();
    assert.ok((await bridge.sendPrompt(makeBaseReq({ prompt: '했다' }))).ok);
    await flush();
    assert.equal(runs.length, 1);
    assert.deepEqual(run.pushedInputs.map(inputText), ['hello', '했다']);
  });

  it('Claude refuses a new human turn during SDK idle compaction without losing the previous session', async t => {
    const { bridge, runs, events } = claudeSession();
    t.after(() => bridge.dispose());
    assert.ok((await bridge.sendPrompt(makeBaseReq({ externalSessionId: 'idle-sid' }))).ok);
    const run = runs[0];
    run.emitSdkMessage({ type: 'result', subtype: 'success', is_error: false });
    run.emitSdkMessage({ type: 'system', subtype: 'status', status: 'compacting' });
    await flush();
    assert.equal(latest(events)?.compactRecoveryState, 'idle_compacting');
    const blocked = await bridge.sendPrompt(makeBaseReq({ prompt: 'not yet' }));
    assert.equal(blocked.ok, false);
    assert.ok(blocked.error);
    run.emitSdkMessage({ type: 'system', subtype: 'status', status: null, compact_result: 'success' });
    await flush();
    assert.ok((await bridge.sendPrompt(makeBaseReq({ prompt: 'ready' }))).ok);
    await flush();
    assert.equal(runs.length, 1);
    assert.deepEqual(run.pushedInputs.map(inputText), ['hello', 'ready']);
    assert.ok(run.pushedInputs.every(msg => msg.session_id === 'idle-sid'));
  });

  it('Claude rejects cross-session steering and retains its active writer', async t => {
    const { bridge, runs } = claudeSession();
    t.after(() => bridge.dispose());
    const first = await bridge.sendPrompt(makeBaseReq({ externalSessionId: 'source' }));
    assert.ok(first.ok && first.turnId);
    const result = await bridge.sendPrompt(makeBaseReq({
      externalSessionId: 'other', deliveryMode: 'steer', expectedTurnId: first.turnId,
    }));
    assert.equal(result.ok, false);
    assert.equal(bridge.getActiveTurnId('tab-1'), first.turnId);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].closed, false);
    assert.deepEqual(runs[0].pushedInputs.map(inputText), ['hello']);
  });

  it('Claude close during SDK load cancels the pending resume and never opens a stale second writer', async t => {
    const { sdk, runs } = createMockClaudeSdk();
    let release!: () => void;
    const loading = new Promise<typeof sdk>(resolve => { release = () => resolve(sdk); });
    const bridge = new ClaudePluginBridge({
      getConfig: () => claudeConfig, quota: makeFakeClaudeQuota(),
      sdkLoader: () => loading, emit: () => {},
    });
    t.after(() => bridge.dispose());
    const pending = bridge.sendPrompt(makeBaseReq({ externalSessionId: 'closed' }));
    await flush();
    bridge.closeSession('tab-1');
    const current = bridge.sendPrompt(makeBaseReq({ externalSessionId: 'current' }));
    release();
    assert.equal((await pending).ok, false);
    assert.ok((await current).ok);
    assert.deepEqual(runs.map(r => r.options.resume), ['current']);
    assert.equal(bridge.getActiveWorkerCount(), 1);
  });

  it('Codex cannot steer cross-thread input into the currently active thread', async t => {
    const { bridge, harness } = createMockCodexBridge([]);
    t.after(() => bridge.dispose());
    assert.ok((await bridge.sendPrompt(makeBaseReq())).ok);
    harness.notify('turn/started', { threadId: 'thr-100', turn: { id: 'turn-100' } });
    const result = await bridge.sendPrompt(makeBaseReq({
      externalSessionId: 'other-thread', deliveryMode: 'steer', expectedTurnId: 'turn-100',
    }));
    assert.equal(result.ok, false);
    assert.ok(!harness.requests.some(r => r.method === 'turn/steer' || r.method === 'thread/resume'));
    assert.equal(bridge.getActiveTurnId('tab-1'), 'turn-100');
  });

  it('Codex never unsubscribes a thread another tab acquired while close waited for interrupt', async t => {
    const { bridge, harness } = createMockCodexBridge([]);
    t.after(() => bridge.dispose());
    const threadId = 'thr-100';
    assert.ok((await bridge.sendPrompt(makeBaseReq())).ok);
    harness.notify('turn/started', { threadId, turn: { id: 'turn-100' } });
    let release!: () => void;
    harness.setHandler('turn/interrupt', () => new Promise(resolve => { release = () => resolve({}); }));
    const closing = bridge.closeSession('tab-1');
    await until(() => harness.requests.some(r => r.method === 'turn/interrupt'));
    harness.setHandler('thread/resume', () => ({ thread: { id: threadId } }));
    harness.setHandler('turn/start', () => ({ turn: { id: 'new-owner' } }));
    const reopened = await bridge.sendPrompt(makeBaseReq({ tabSessionId: 'tab-2', externalSessionId: threadId }));
    release();
    await closing;
    assert.ok(reopened.ok);
    assert.ok(!harness.requests.some(r => r.method === 'thread/unsubscribe' && r.params.threadId === threadId));
    harness.notify('turn/started', { threadId, turn: { id: 'new-owner' } });
    assert.equal(bridge.getActiveTurnId('tab-2'), 'new-owner');
  });

  it('Codex does not reattach a closed tab when thread/resume resolves late', async t => {
    const events: AgentEvent[] = [];
    const { bridge, harness } = createMockCodexBridge(events);
    t.after(() => bridge.dispose());
    let release!: () => void;
    harness.setHandler('thread/resume', p => new Promise(resolve => {
      release = () => resolve({ thread: { id: p.threadId } });
    }));
    const pending = bridge.sendPrompt(makeBaseReq({ externalSessionId: 'orphan' }));
    await until(() => harness.requests.some(r => r.method === 'thread/resume'));
    await bridge.closeSession('tab-1');
    release();
    assert.equal((await pending).ok, false);
    assert.ok(!harness.requests.some(r => r.method === 'turn/start'));
    assert.ok(!events.some(e => e.type === 'session_init'));
    assert.equal(bridge.getActiveThreadCount(), 0);
    assert.ok((await bridge.sendPrompt(makeBaseReq())).ok);
    assert.equal(harness.requests.filter(r => r.method === 'thread/start').length, 1);
  });

  it('Claude requires the current manual compact boundary, never stale, auto or status-only completion', async t => {
    const { bridge, runs, events } = claudeSession();
    t.after(() => bridge.dispose());
    assert.ok((await bridge.sendPrompt(makeBaseReq())).ok);
    const run = runs[0];
    run.emitSdkMessage({ type: 'result', is_error: true, terminal_reason: 'prompt_too_long' });
    for (const n of [1, 2]) {
      await until(() => run.pushedInputs.length > n);
      const id = run.pushedInputs[n].uuid;
      assert.equal(inputText(run.pushedInputs[n]), '/compact');
      run.emitSdkMessage({ type: 'system', subtype: 'status', status: 'compacting' });
      if (n === 2) run.emitSdkMessage({ type: 'system', subtype: 'compact_boundary',
        compact_metadata: { trigger: 'auto', pre_tokens: 200_000, post_tokens: 20_000 } });
      run.emitSdkMessage({ type: 'system', subtype: 'status', status: null, compact_result: 'success' });
      run.emitSdkMessage({ type: 'result', is_error: false, subtype: 'success',
        user_message_uuid: run.pushedInputs[n - 1].uuid });
      await flush();
      assert.equal(bridge.getActiveTurnId('tab-1'), id);
      run.emitSdkMessage({ type: 'result', is_error: false, subtype: 'success', user_message_uuid: id });
    }
    await until(() => events.some(e => e.type === 'done'));
    assert.deepEqual(run.pushedInputs.map(inputText), ['hello', '/compact', '/compact']);
    assert.deepEqual(events.filter(e => e.type === 'done').map(e => e.exitCode), [1]);
  });

  it('Claude does not invalidate a session on a RED-978 diagnostic from /compact', async t => {
    const { bridge, runs, events } = claudeSession();
    t.after(() => bridge.dispose());
    assert.ok((await bridge.sendPrompt(makeBaseReq({ externalSessionId: 'manual-sid', prompt: '/compact' }))).ok);
    const run = runs[0];
    run.emitSdkMessage({
      type: 'result', subtype: 'error_during_execution', is_error: true,
      errors: ['diagnostics.previous_message_id must starts with `msg_`'],
    });
    await flush();
    assert.deepEqual(events.filter(e => e.type === 'done').map(e => e.exitCode), [1]);
    assert.ok(!events.some(e => e.type === 'done' && e.sessionInvalidated));
    assert.ok(events.some(e => e.type === 'notice' && e.level === 'warn'));
    assert.ok((await bridge.sendPrompt(makeBaseReq({ prompt: 'hi' }))).ok);
    await flush();
    assert.deepEqual(runs.map(r => r.options.resume), ['manual-sid', 'manual-sid']);
    assert.deepEqual(runs[1].pushedInputs.map(inputText), ['hi']);
  });

  it('Claude cancellation retires the compact writer but resumes the same session', async t => {
    const { bridge, runs } = claudeSession();
    t.after(() => bridge.dispose());
    assert.ok((await bridge.sendPrompt(makeBaseReq({ externalSessionId: 'same-sid' }))).ok);
    const run = runs[0];
    run.emitSdkMessage({ type: 'result', is_error: true, terminal_reason: 'prompt_too_long' });
    await until(() => run.pushedInputs.length === 2);
    assert.equal(inputText(run.pushedInputs[1]), '/compact');
    await bridge.cancelTurn('tab-1');
    assert.equal(run.closed, true);
    assert.ok((await bridge.sendPrompt(makeBaseReq({ prompt: 'retry' }))).ok);
    run.emitSdkMessage({ type: 'result', is_error: false, subtype: 'success' });
    await flush();
    assert.equal(runs[1].options.resume, 'same-sid');
    assert.deepEqual(runs[1].pushedInputs.map(inputText), ['retry']);
    assert.equal(bridge.getActiveTurnId('tab-1'), runs[1].pushedInputs[0].uuid);
  });

  for (const fault of ['rejected', 'mismatched', 'missing'] as const) {
    it('Codex fails closed and retains the requested thread after ' + fault + ' resume', async t => {
      const events: AgentEvent[] = [];
      const { bridge, harness } = createMockCodexBridge(events);
      t.after(() => bridge.dispose());
      const externalSessionId = 'retained-thread';
      const calls = (method: string) => harness.requests.filter(r => r.method === method);
      harness.setHandler('thread/resume', () => {
        if (fault === 'rejected') throw new Error('resume_target_not_found');
        return fault === 'mismatched' ? { thread: { id: 'wrong-thread' } } : {};
      });
      const res = await bridge.sendPrompt(makeBaseReq({ externalSessionId }));
      assert.equal(res.ok, false);
      assert.ok(res.error);
      assert.equal(calls('thread/start').length, 0);
      assert.equal(calls('turn/start').length, 0);
      assert.ok(!events.some(e => e.type === 'session_init'));
      assert.equal(bridge.getActiveThreadCount(), 0);
      harness.setHandler('thread/resume', p => ({ thread: { id: p.threadId } }));
      assert.ok((await bridge.sendPrompt(makeBaseReq({ prompt: 'ㅇ' }))).ok);
      assert.deepEqual(calls('thread/resume').map(r => r.params.threadId), [externalSessionId, externalSessionId]);
      assert.equal(calls('thread/start').length, 0);
      assert.deepEqual(calls('turn/start').map(r => r.params.threadId), [externalSessionId]);
    });
  }

  it('Codex interrupts exactly once if cancelled before the turn/start ACK and refuses overlapping turns', async t => {
    const { bridge, harness } = createMockCodexBridge([]);
    t.after(() => bridge.dispose());
    const threadId = 'thr-100', turnId = 'pending-turn';
    const rpc = (name: string) => harness.requests.filter(r => r.method === name);
    let release!: () => void;
    harness.setHandler('turn/start', () => new Promise(resolve => {
      release = () => resolve({ turn: { id: turnId } });
    }));
    const pending = bridge.sendPrompt(makeBaseReq());
    await until(() => rpc('turn/start').length === 1);
    await bridge.cancelTurn('tab-1');
    assert.equal(rpc('turn/interrupt').length, 0);
    release();
    await pending;
    await flush();
    assert.deepEqual(rpc('turn/interrupt').map(r => r.params), [{ threadId, turnId }]);
    harness.notify('turn/started', { threadId, turn: { id: turnId } });
    await bridge.cancelTurn('tab-1');
    assert.equal(rpc('turn/interrupt').length, 1);
    harness.setHandler('turn/start', () => ({ turn: { id: 'next' } }));
    assert.equal((await bridge.sendPrompt(makeBaseReq({ deliveryMode: 'steer', expectedTurnId: turnId }))).ok, false);
    assert.equal((await bridge.sendPrompt(makeBaseReq())).ok, false);
    assert.equal(rpc('turn/steer').length, 0);
    assert.equal(rpc('turn/start').length, 1);
    harness.notify('turn/completed', { threadId, turn: { id: turnId, status: 'interrupted' } });
    assert.ok((await bridge.sendPrompt(makeBaseReq())).ok);
    harness.notify('turn/started', { threadId, turn: { id: 'next' } });
    harness.notify('turn/started', { threadId, turn: { id: turnId } });
    harness.notify('turn/completed', { threadId, turn: { id: turnId, status: 'interrupted' } });
    assert.equal(bridge.getActiveTurnId('tab-1'), 'next');
    assert.equal(rpc('thread/start').length, 1);
  });

  it('Codex waits for the interrupted compact writer before forwarding a user prompt once', async t => {
    const events: AgentEvent[] = [];
    const { bridge, harness } = createMockCodexBridge(events, { recoveryDelayMs: 1 });
    t.after(() => bridge.dispose());
    const threadId = 'thr-100';
    const rpc = (method: string) => harness.requests.filter(r => r.method === method);
    assert.ok((await bridge.sendPrompt(makeBaseReq())).ok);
    harness.notify('turn/started', { threadId, turn: { id: 'turn-100' } });
    harness.notify('turn/completed', { threadId, turn: {
      id: 'turn-100', status: 'failed', error: { message: 'context_length_exceeded' },
    } });
    await until(() => rpc('thread/compact/start').length === 1);
    harness.setHandler('turn/start', () => ({ turn: { id: 'next' } }));
    const pending = bridge.sendPrompt(makeBaseReq({ prompt: 'user input' }));
    harness.notify('turn/started', { threadId, turn: { id: 'compact' } });
    await flush();
    assert.deepEqual(rpc('turn/interrupt').map(r => r.params), [{ threadId, turnId: 'compact' }]);
    harness.notify('turn/completed', { threadId, turn: { id: 'unrelated', status: 'completed' } });
    await flush();
    assert.equal(rpc('turn/start').length, 1);
    harness.notify('turn/completed', { threadId, turn: { id: 'compact', status: 'interrupted' } });
    assert.ok((await pending).ok);
    harness.notify('turn/started', { threadId, turn: { id: 'next' } });
    harness.notify('turn/started', { threadId, turn: { id: 'compact' } });
    harness.notify('turn/completed', { threadId, turn: { id: 'compact', status: 'completed' } });
    await flush();
    assert.equal(bridge.getActiveTurnId('tab-1'), 'next');
    assert.equal(rpc('turn/start').length, 2);
    assert.deepEqual(rpc('turn/start')[1].params.input, [{ type: 'text', text: 'user input' }]);
    assert.equal(rpc('thread/compact/start').length, 1);
  });

  it('Codex close invalidates any queued overload retry', async t => {
    const { bridge, harness } = createMockCodexBridge([]);
    t.after(() => bridge.dispose());
    t.mock.timers.enable({ apis: ['setTimeout'] });
    assert.ok((await bridge.sendPrompt(makeBaseReq())).ok);
    const threadId = 'thr-100', id = 'turn-100';
    harness.notify('turn/started', { threadId, turn: { id } });
    harness.notify('turn/completed', { threadId, turn: {
      id, status: 'failed', error: { codexErrorInfo: 'serverOverloaded', message: 'overloaded' },
    } });
    await bridge.closeSession('tab-1');
    t.mock.timers.tick(31_000);
    await flush();
    assert.equal(harness.requests.filter(r => r.method === 'turn/start').length, 1);
  });

  it('Claude retries failed live settings and never lets a stale SDK summary revive disabled precomputation', async t => {
    const events: AgentEvent[] = [];
    const writes: Record<string, unknown>[] = [];
    const { sdk } = createMockClaudeSdk({
      async applyFlagSettings(flags: Record<string, unknown>) {
        writes.push(flags);
        if (writes.length === 2) throw new Error('rejected settings');
      },
      async getContextUsage() { return { isAutoCompactEnabled: true }; },
    });
    const bridge = new ClaudePluginBridge({
      getConfig: () => claudeConfig, quota: makeFakeClaudeQuota(),
      sdkLoader: async () => sdk, emit: ev => events.push(ev),
    });
    t.after(() => bridge.dispose());
    assert.ok((await bridge.sendPrompt(makeBaseReq())).ok);
    await flush();
    const disabled = { ...claudeConfig, autoCompactEnabled: false, precomputeCompactionEnabled: true };
    bridge.applyConfig(disabled);
    await flush();
    assert.equal(latest(events)?.isAutoCompactEnabled, true);
    bridge.applyConfig(disabled);
    await flush();
    assert.deepEqual(writes.map(flags => flags.precomputeCompactionEnabled), [true, false, false]);
    assert.equal(latest(events)?.isAutoCompactEnabled, false);
    assert.equal(latest(events)?.precomputeCompactionEnabled, false);
  });

  it('Claude applies live flags and uses the summary threshold, not the configured window', async t => {
    const applied: Record<string, unknown>[] = [];
    const summaries: unknown[] = [];
    const { sdk, runs } = createMockClaudeSdk({
      async applyFlagSettings(flags: Record<string, unknown>) { applied.push(flags); },
      async getContextUsage(request: unknown) {
        summaries.push(request);
        return { isAutoCompactEnabled: true, autoCompactThreshold: 143_000 };
      },
    });
    const events: AgentEvent[] = [];
    const bridge = new ClaudePluginBridge({
      getConfig: () => ({ ...claudeConfig, autoCompactWindow: 180_000 }),
      emit: ev => events.push(ev), sdkLoader: async () => sdk, quota: makeFakeClaudeQuota(),
    });
    t.after(() => bridge.dispose());
    assert.ok((await bridge.sendPrompt(makeBaseReq())).ok);
    await flush();
    const settings = runs[0].options.settings as Record<string, unknown>;
    assert.equal(settings.autoCompactWindow, 180_000);
    assert.equal(settings.autoContinueAtUsageLimit, false);
    assert.equal(applied[0].precomputeCompactionEnabled, true);
    assert.equal(applied[0].idleCompaction, true);
    assert.equal(latest(events)?.autoCompactThreshold, 143_000);
    bridge.applyConfig({ ...claudeConfig, autoCompactWindow: 'auto', idleCompaction: false });
    await flush();
    assert.equal(applied.at(-1)?.autoCompactWindow, null);
    assert.equal(latest(events)?.idleCompactionEnabled, false);
    assert.ok(summaries.length >= 2);
    for (const request of summaries) assert.deepEqual(request, { detail: 'summary' });
  });

  it('Claude retries a no-op compact once, then continues in the same SDK stream after success', async t => {
    const { sdk, runs } = createMockClaudeSdk();
    const events: AgentEvent[] = [];
    const bridge = new ClaudePluginBridge({
      getConfig: () => claudeConfig, emit: ev => events.push(ev),
      sdkLoader: async () => sdk, quota: makeFakeClaudeQuota(), recoveryDelayMs: 1,
    });
    t.after(() => bridge.dispose());
    assert.ok((await bridge.sendPrompt(makeBaseReq())).ok);
    const run = runs[0];
    run.emitSdkMessage({ type: 'result', is_error: true, terminal_reason: 'prompt_too_long' });
    const compact = (post_tokens: number) => {
      run.emitSdkMessage({ type: 'system', subtype: 'status', status: 'compacting' });
      run.emitSdkMessage({ type: 'system', subtype: 'compact_boundary',
        compact_metadata: { trigger: 'manual', pre_tokens: 100_000, post_tokens } });
      run.emitSdkMessage({ type: 'system', subtype: 'status', status: null, compact_result: 'success' });
      run.emitSdkMessage({ type: 'result', subtype: 'success', is_error: false });
    };
    await until(() => run.pushedInputs.length >= 2);
    assert.equal(inputText(run.pushedInputs[1]), '/compact');
    compact(95_000);
    await until(() => run.pushedInputs.length >= 3);
    assert.equal(inputText(run.pushedInputs[2]), '/compact');
    compact(12_000);
    await until(() => run.pushedInputs.length >= 4);
    assert.equal(runs.length, 1);
    assert.deepEqual(run.pushedInputs.map(inputText), ['hello', '/compact', '/compact', CONTEXT_CONTINUE_MESSAGE]);
    assert.equal(new Set(run.pushedInputs.map(input => input.session_id)).size, 1);
    assert.equal(latest(events)?.compactRecoveryState, 'compacted');
  });

  it('Codex waits for the matching native compact to finish before resuming on the same thread', async t => {
    const events: AgentEvent[] = [];
    const { bridge, harness } = createMockCodexBridge(events, { recoveryDelayMs: 1 });
    t.after(() => bridge.dispose());
    const threadId = 'thr-100';
    harness.setHandler('config/read', () => ({ config: { model_auto_compact_token_limit: 180_000 } }));
    const starts = () => harness.requests.filter(req => req.method === 'turn/start');
    const usage = (turnId: string, totalTokens: number) => harness.notify('thread/tokenUsage/updated', {
      threadId, turnId, tokenUsage: { last: { totalTokens }, modelContextWindow: 200_000 },
    });
    assert.ok((await bridge.sendPrompt(makeBaseReq())).ok);
    harness.notify('turn/started', { threadId, turn: { id: 'turn-100' } });
    usage('turn-100', 150_000);
    harness.notify('turn/completed', { threadId, turn: {
      id: 'turn-100', status: 'failed', error: { message: 'context_length_exceeded' },
    } });
    await until(() => harness.requests.some(req => req.method === 'thread/compact/start'));
    assert.equal(starts().length, 1);
    assert.equal(latest(events)?.autoCompactThreshold, 180_000);
    const turnId = 'compact-101';
    harness.notify('turn/started', { threadId, turn: { id: turnId } });
    harness.notify('item/completed', { threadId, turnId, item: { type: 'contextCompaction', id: 'item-101' } });
    usage(turnId, 20_000);
    await flush();
    assert.equal(starts().length, 1);
    harness.notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
    await until(() => starts().length >= 2);
    assert.equal(starts().length, 2);
    assert.equal(starts()[1].params.threadId, threadId);
    assert.deepEqual(starts()[1].params.input, [{ type: 'text', text: CONTEXT_CONTINUE_MESSAGE }]);
  });

  it('Codex uses native idle compaction without starting a continuation turn', async t => {
    const events: AgentEvent[] = [];
    const { bridge, harness } = createMockCodexBridge(events, { idleCompactionDelayMs: 1 });
    t.after(() => bridge.dispose());
    const threadId = 'thr-100';
    assert.ok((await bridge.sendPrompt(makeBaseReq())).ok);
    harness.notify('turn/started', { threadId, turn: { id: 'turn-100' } });
    harness.notify('thread/tokenUsage/updated', {
      threadId, turnId: 'turn-100', tokenUsage: { last: { totalTokens: 200_000 }, modelContextWindow: 400_000 },
    });
    harness.notify('turn/completed', { threadId, turn: { id: 'turn-100', status: 'completed' } });
    await until(() => latest(events)?.compactRecoveryState === 'idle_compacting');
    assert.equal(harness.requests.filter(r => r.method === 'thread/compact/start').length, 1);
    const turnId = 'compact-idle';
    harness.notify('turn/started', { threadId, turn: { id: turnId } });
    harness.notify('item/completed', { threadId, turnId, item: { type: 'contextCompaction', id: 'idle' } });
    harness.notify('thread/tokenUsage/updated', {
      threadId, turnId, tokenUsage: { last: { totalTokens: 20_000 }, modelContextWindow: 400_000 },
    });
    harness.notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
    await until(() => latest(events)?.compactRecoveryState === 'idle');
    assert.equal(harness.requests.filter(req => req.method === 'turn/start').length, 1);
  });

  for (const provider of ['Claude', 'Codex']) {
    for (const cancel of [true, false]) {
      it(provider + ': five-hour ' + (cancel ? 'reservation cancellation is timestamp-scoped' : 'resume fires once, never before its deadline'), async t => {
        const now = Date.now();
        const resetsAt = Math.ceil(now / 1000) + 120;
        const events: AgentEvent[] = [];
        t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
        let countStarts: () => number;
        let cancelAt: (at: number) => void;
        if (provider === 'Claude') {
          const { sdk, runs } = createMockClaudeSdk();
          const bridge = new ClaudePluginBridge({
            getConfig: () => claudeConfig, quota: makeFakeClaudeQuota(), sdkLoader: async () => sdk,
            emit: ev => events.push(ev), idleTtlMs: 0,
          });
          t.after(() => bridge.dispose());
          assert.ok((await bridge.sendPrompt(makeBaseReq())).ok);
          runs[0].emitSdkMessage({ type: 'rate_limit_event',
            rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt } });
          runs[0].emitSdkMessage({ type: 'result', is_error: true, terminal_reason: 'blocking_limit' });
          countStarts = () => runs[0].pushedInputs.length;
          cancelAt = at => { bridge.cancelAutoResume('tab-1', at); };
        } else {
          const { bridge, harness } = createMockCodexBridge(events);
          t.after(() => bridge.dispose());
          const threadId = 'thr-100';
          assert.ok((await bridge.sendPrompt(makeBaseReq())).ok);
          harness.notify('turn/started', { threadId, turn: { id: 'turn-100' } });
          harness.notify('account/rateLimits/updated', { rateLimits: {
            limitId: 'codex', primary: { usedPercent: 100, windowDurationMins: 300, resetsAt },
            secondary: { usedPercent: 50, windowDurationMins: 10080, resetsAt: resetsAt + 86_400 },
          } });
          harness.notify('turn/completed', { threadId, turn: { id: 'turn-100', status: 'failed',
            error: { message: 'Usage limit reached for Codex', codexErrorInfo: 'usageLimitExceeded' } } });
          countStarts = () => harness.requests.filter(r => r.method === 'turn/start').length;
          cancelAt = at => bridge.cancelAutoResume('tab-1', at);
        }
        await flush();
        const at = latest(events)?.limitAutoResumeAt;
        assert.ok(at && at >= resetsAt * 1000 + 92_000 && at < resetsAt * 1000 + 98_000);
        cancelAt(at - 1);
        assert.equal(latest(events)?.limitAutoResumeAt, at);
        if (cancel) {
          cancelAt(at);
          assert.equal(latest(events)?.limitAutoResumeAt, null);
        }
        t.mock.timers.tick(at - now - 1);
        await flush();
        assert.equal(countStarts(), 1);
        t.mock.timers.tick(1);
        await flush();
        assert.equal(countStarts(), cancel ? 1 : 2);
        assert.equal(latest(events)?.limitAutoResumeAt, null);
      });
    }
  }
});
