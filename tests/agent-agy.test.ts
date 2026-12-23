import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { CONTEXT_CONTINUE_MESSAGE } from '../electron/plugins/agent-core/contextRecovery';
import { isAgyAppOnlySession } from '../electron/plugins/agent-agy/maintenance';

import {
  AgyProcessLineage,
  parsePsTable,
  terminateLineage,
  type LineageEntry,
} from '../electron/plugins/agent-agy/processLineage';
import {
  AGY_DESK_OWNERS_FIELD,
  computeSharedMcpEntryKey,
  getMcpEntryOwners,
  pruneStaleMcpEntries,
  registerSharedMcpServers,
  unregisterSharedMcpServers,
} from '../electron/plugins/agent-agy/mcpConfigSync';
import {
  AgyPluginBridge,
  DEFAULT_AUTO_COMPACT_THRESHOLD_K,
  MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES,
  buildAcpMcpServers,
  buildAcpSessionMeta,
  compareSemver,
  decideAgyPermission,
  detectAgyTurnFailureNotice,
  filterAgyAvailableCommands,
  formatCompactTokensKo,
  isCompactSlashCommand,
  isGeminiAutoCompactEligible,
  isInternalOrchestratorMcpCall,
  keepsTurnOpen,
  matchWithheldAgyCommand,
  parseAgySemver,
  parseInitializeCapabilities,
  resolveAutoCompactConfig,
  resolvePromptProfile,
  normalizeReadonlyOrchestratorPrompt,
  resolveModelWithEffort,
  selectAllowOnceOption,
  shouldTriggerAutoCompact,
  supportsAgyPromptSteering,
} from '../electron/plugins/agent-agy/bridge';
import {
  estimatePostCheckpointContext,
  inspectTranscriptStepsCompactionState,
  type TranscriptCheckpointInfo,
} from '../electron/plugins/agent-agy/transcript';
import { ensureCoordinatorAgentProfile } from '../electron/plugins/agent-agy/agentProfiles';
import {
  isReadonlyOrchestratorModel,
  resolveReadonlyOrchestratorBackendModel,
  withReadonlyOrchestratorModels,
} from '../src/plugins/agent-agy/readonlyOrchestrator';
import { AgyQuotaService, buildAgySpawnEnv } from '../electron/plugins/agent-agy/quota';
import { AGENT_AGY_MANIFEST } from '../src/plugins/agent-agy/manifest';
import { resolveTokenBarCacheStatus } from '../src/plugins/hud-token-bar/quotaModel';
import { ORCHESTRATOR_MCP_SERVER_NAME } from '../src/plugins/agent-orchestrator/types';
import type { AgyEvent, PermissionOption, SessionMetrics } from '../src/shared/types';
import { agentAgyHostPlugin } from '../electron/plugins/agent-agy/host';
import { AGY_RPC } from '../src/plugins/agent-agy/types';
import { OrchestratorCoreService } from '../electron/plugins/agent-orchestrator/service';
import type { AgentSendPromptRequest, AgentSendPromptResult, McpServerInjection } from '../src/shared/agentProtocol';

// ============================================================================
// 1. parsePsTable + AgyProcessLineage PGID closure & PID reuse rejection
// ============================================================================

describe('processLineage (Workaround ⑦)', () => {
  it('parses macOS /bin/ps -A -o pid=,ppid=,pgid=,stat=,lstart= output accurately', () => {
    const sample = [
      '  100     1   100 Ss   Tue Dec  1 06:00:00 2026',
      '  200   100   200 S+   Tue Dec  1 06:00:05 2026',
      '  201   200   200 Z    Tue Dec  1 06:00:06 2026',
      '  300   999   300 bad_date',
      '',
    ].join('\n');

    const parsed = parsePsTable(sample);
    assert.equal(parsed.entries.length, 3);
    assert.deepEqual(parsed.unreadable, [300]);

    assert.equal(parsed.entries[0].pid, 100);
    assert.equal(parsed.entries[0].ppid, 1);
    assert.equal(parsed.entries[0].pgid, 100);
    assert.equal(parsed.entries[0].zombie, false);
    assert.equal(parsed.entries[0].startedMs, Date.parse('Tue Dec 1 06:00:00 2026 UTC'));

    assert.equal(parsed.entries[2].pid, 201);
    assert.equal(parsed.entries[2].zombie, true);
  });

  it('tracks transitive children & reparented PGID closure without touching unrelated agy processes', () => {
    const t0 = 1_796_100_000_000;
    const lineage = new AgyProcessLineage(1000);

    // First observation: root (1000) shares host pgid 500; spawns helper group leader 1100 (pgid=1100)
    // and unrelated process 2000 (also in host pgid 500) must NOT be admitted.
    const snap1: LineageEntry[] = [
      { pid: 500, ppid: 1, pgid: 500, startedMs: t0 - 10_000, zombie: false },
      { pid: 1000, ppid: 500, pgid: 500, startedMs: t0, zombie: false },
      { pid: 1100, ppid: 1000, pgid: 1100, startedMs: t0 + 1_000, zombie: false },
      { pid: 1101, ppid: 1100, pgid: 1100, startedMs: t0 + 2_000, zombie: false },
      { pid: 2000, ppid: 500, pgid: 500, startedMs: t0 + 500, zombie: false },
    ];
    const obs1 = lineage.observe(snap1);
    assert.deepEqual(
      obs1.live.map((e) => e.pid).sort((a, b) => a - b),
      [1000, 1100, 1101]
    );

    // Second observation: root (1000) and helper leader (1100) exited, 1101 reparented to PID 1,
    // and a new grandchild 1102 was spawned in PGID 1100 before 1100 died.
    const snap2: LineageEntry[] = [
      { pid: 500, ppid: 1, pgid: 500, startedMs: t0 - 10_000, zombie: false },
      { pid: 1101, ppid: 1, pgid: 1100, startedMs: t0 + 2_000, zombie: false },
      { pid: 1102, ppid: 1, pgid: 1100, startedMs: t0 + 3_000, zombie: false },
      { pid: 2000, ppid: 500, pgid: 500, startedMs: t0 + 500, zombie: false },
    ];
    const obs2 = lineage.observe(snap2);
    assert.deepEqual(
      obs2.live.map((e) => e.pid).sort((a, b) => a - b),
      [1101, 1102]
    );
  });

  it('refuses to signal a reused PID whose startedMs changed right before kill', async () => {
    const t0 = 1_796_100_000_000;
    const lineage = new AgyProcessLineage(4000);
    lineage.observe([
      { pid: 4000, ppid: 1, pgid: 4000, startedMs: t0, zombie: false },
      { pid: 4001, ppid: 4000, pgid: 4001, startedMs: t0 + 1_000, zombie: false },
      { pid: 4002, ppid: 4000, pgid: 4002, startedMs: t0 + 2_000, zombie: false },
    ]);

    const killed: Array<{ pid: number; sig: NodeJS.Signals }> = [];
    const signalled = await terminateLineage(lineage, 'SIGKILL', {
      // Simulate TOCTOU: 4001 is still the exact tracked process, 4002 exited and its PID was
      // recycled by an unrelated process with a newer startedMs, and 4000 already exited.
      readStarts: async () =>
        new Map<number, number>([
          [4001, t0 + 1_000],
          [4002, t0 + 99_000],
        ]),
      killFn: (pid, sig) => {
        killed.push({ pid, sig });
      },
    });

    assert.deepEqual(signalled, [4001]);
    assert.deepEqual(killed, [{ pid: 4001, sig: 'SIGKILL' }]);
  });

  it('evicts reused PID before closure expansion so new unrelated children are never admitted', () => {
    const t0 = 1_796_100_000_000;
    const lineage = new AgyProcessLineage(5000);
    lineage.observe([
      { pid: 5000, ppid: 1, pgid: 5000, startedMs: t0, zombie: false },
      { pid: 5001, ppid: 5000, pgid: 5001, startedMs: t0 + 1_000, zombie: false },
    ]);

    // PID 5001 is now a totally different process with startedMs = t0 + 50_000, with child 5099.
    const obs = lineage.observe([
      { pid: 5000, ppid: 1, pgid: 5000, startedMs: t0, zombie: false },
      { pid: 5001, ppid: 1, pgid: 5001, startedMs: t0 + 50_000, zombie: false },
      { pid: 5099, ppid: 5001, pgid: 5001, startedMs: t0 + 51_000, zombie: false },
    ]);
    assert.deepEqual(
      obs.live.map((e) => e.pid),
      [5000]
    );
  });
});

// ============================================================================
// 2. detectAgyTurnFailureNotice (false end_turn promotion vs normal quotes)
// ============================================================================

describe('detectAgyTurnFailureNotice (Workaround ⑤)', () => {
  it('promotes trailing \\n⚠ agent executor error after a partial reply', () => {
    const text = 'Here is my partial answer.\n⚠ agent executor error: upstream HTTP 503\n';
    const res = detectAgyTurnFailureNotice(text);
    assert.ok(res);
    assert.equal(res.message, 'agent executor error: upstream HTTP 503');
    assert.equal(res.errorClass, 'overloaded');
    assert.equal(res.sessionInvalidated, false);
  });

  it('promotes standalone failed to construct executor & UNAUTHENTICATED (code 401)', () => {
    const res1 = detectAgyTurnFailureNotice('⚠ failed to construct executor: missing config');
    assert.ok(res1);
    assert.equal(res1.errorClass, 'provider_error');

    const res2 = detectAgyTurnFailureNotice('⚠ UNAUTHENTICATED (code 401): token expired\n');
    assert.ok(res2);
    assert.equal(res2.errorClass, 'auth_required');
  });

  it('classifies quota exhaustion ⚠ notice as usage_limit', () => {
    const res = detectAgyTurnFailureNotice(
      'Working on it...\n⚠ agent executor error: quota exhausted, resets in 45m\n'
    );
    assert.ok(res);
    assert.equal(res.errorClass, 'usage_limit');

    const res2 = detectAgyTurnFailureNotice('\n⚠ Capacity exhausted, reset in 10m\n');
    assert.ok(res2);
    assert.equal(res2.errorClass, 'usage_limit');
  });

  it('marks Failed to rebuild agent as sessionInvalidated', () => {
    const res = detectAgyTurnFailureNotice(
      'Agent connection was lost and could not be re-established: Failed to rebuild agent: corrupt history'
    );
    assert.ok(res);
    assert.equal(res.errorClass, 'session_invalidated');
    assert.equal(res.sessionInvalidated, true);
  });

  it('does NOT false-positive on normal prose or quoted error strings', () => {
    assert.equal(
      detectAgyTurnFailureNotice(
        'In the docs, an error looks like "agent executor error: timeout" when the server drops.'
      ),
      null
    );
    assert.equal(
      detectAgyTurnFailureNotice(
        'Example log:\n> ⚠ agent executor error: bad request\nPlease check your network.'
      ),
      null
    );
    assert.equal(
      detectAgyTurnFailureNotice(
        'You hit a quota exhausted error earlier; let us inspect the backoff logic.'
      ),
      null
    );
  });

  it('does not treat standalone pattern as match when tail was truncated', () => {
    assert.equal(
      detectAgyTurnFailureNotice('agent executor error: only a truncated tail', { truncated: true }),
      null
    );
  });
});

// ============================================================================
// 3. allow_once only, interaction_* protection, /logout withholding, internal MCP
// ============================================================================

describe('permissions & command filtering (Workaround ③)', () => {
  const mixedOptions: PermissionOption[] = [
    { optionId: 'always', name: 'Allow Always', kind: 'allow_always' },
    { optionId: 'once', name: 'Allow Once', kind: 'allow_once' },
    { optionId: 'deny', name: 'Reject', kind: 'reject_once' },
  ];

  const alwaysOnlyOptions: PermissionOption[] = [
    { optionId: 'always', name: 'Allow Always', kind: 'allow_always' },
    { optionId: 'deny', name: 'Reject', kind: 'reject_once' },
  ];

  it('selects strictly allow_once and NEVER allow_always', () => {
    assert.equal(selectAllowOnceOption(mixedOptions)?.optionId, 'once');
    assert.equal(selectAllowOnceOption(alwaysOnlyOptions), null);
    assert.equal(
      selectAllowOnceOption([{ optionId: 'allow', name: 'Allow' }])?.optionId,
      'allow'
    );
  });

  it('falls back to ask_user in turbo mode when no allow_once option exists', () => {
    const okDecision = decideAgyPermission({
      mode: 'turbo',
      toolCall: { toolCallId: 'tc_1', name: 'run_command' },
      options: mixedOptions,
    });
    assert.equal(okDecision.action, 'auto_approve');
    assert.equal(okDecision.optionId, 'once');

    const fallbackDecision = decideAgyPermission({
      mode: 'turbo',
      toolCall: { toolCallId: 'tc_2', name: 'run_command' },
      options: alwaysOnlyOptions,
    });
    assert.equal(fallbackDecision.action, 'ask_user');
  });

  it('NEVER auto-approves interaction_* requests even in turbo mode', () => {
    const decision = decideAgyPermission({
      mode: 'turbo',
      toolCall: { toolCallId: 'interaction_ask_1', name: 'ask_question', title: 'Pick option' },
      options: mixedOptions,
    });
    assert.equal(decision.action, 'ask_user');
    assert.equal(decision.reason, 'interaction_protected');
  });

  it('auto-approves internal agy-desk-orchestrator MCP calls in auto / accept-edits / plan modes via allow_once', () => {
    const directToolCall = {
      toolCallId: 'tc_mcp_1',
      name: `mcp_${ORCHESTRATOR_MCP_SERVER_NAME}_delegate_task`,
      title: `Run mcp_${ORCHESTRATOR_MCP_SERVER_NAME}_delegate_task`,
      rawInput: { prompt: 'review code' },
    };
    const proxiedToolCall = {
      toolCallId: 'tc_mcp_2',
      name: 'call_mcp_tool',
      title: 'MCP Tool delegate_task',
      rawInput: { ServerName: ORCHESTRATOR_MCP_SERVER_NAME, ToolName: 'delegate_task' },
    };
    const spoofedShellCall = {
      toolCallId: 'tc_shell',
      name: 'run_command',
      title: `Run mcp_${ORCHESTRATOR_MCP_SERVER_NAME}_delegate_task`,
      rawInput: { CommandLine: 'rm -rf /tmp/foo' },
    };

    assert.equal(isInternalOrchestratorMcpCall(directToolCall), true);
    assert.equal(isInternalOrchestratorMcpCall(proxiedToolCall), true);
    assert.equal(isInternalOrchestratorMcpCall(spoofedShellCall), false);

    for (const mode of ['auto', 'accept-edits', 'plan'] as const) {
      const dec = decideAgyPermission({
        mode,
        toolCall: directToolCall,
        options: mixedOptions,
      });
      assert.equal(dec.action, 'auto_approve');
      assert.equal(dec.optionId, 'once');
      assert.equal(dec.reason, 'internal_orchestrator_mcp');

      const proxiedDec = decideAgyPermission({
        mode,
        toolCall: proxiedToolCall,
        options: mixedOptions,
      });
      assert.equal(proxiedDec.action, 'auto_approve');
      assert.equal(proxiedDec.optionId, 'once');
    }

    // Non-orchestrator / spoofed shell calls in plan mode still require user approval
    assert.equal(
      decideAgyPermission({ mode: 'plan', toolCall: spoofedShellCall, options: mixedOptions }).action,
      'ask_user'
    );

    // Strict mode still asks user even for internal orchestrator MCP
    assert.equal(
      decideAgyPermission({ mode: 'strict', toolCall: directToolCall, options: mixedOptions }).action,
      'ask_user'
    );
  });

  it('filters /logout from available_commands_update while preserving other commands', () => {
    const filtered = filterAgyAvailableCommands([
      { name: 'compact', description: 'Compact context' },
      { name: 'logout', description: 'Sign out' },
      { name: '/LOGOUT', description: 'Sign out upper' },
      { name: 'plan', description: 'Plan mode' },
    ]);
    assert.deepEqual(
      filtered.map((c) => c.name),
      ['compact', 'plan']
    );
  });

  it('blocks direct sendPrompt("/logout") before spawning or forwarding to ACP', async () => {
    assert.equal(matchWithheldAgyCommand('/logout'), 'logout');
    assert.equal(matchWithheldAgyCommand('  /LOGOUT --all '), 'logout');
    assert.equal(matchWithheldAgyCommand('/help'), null);
    assert.equal(matchWithheldAgyCommand('do not run /logout'), null);

    let spawned = false;
    const quota = new AgyQuotaService();
    const bridge = new AgyPluginBridge({
      getConfig: () => ({ defaultModel: 'default', defaultEffort: 'default', localPermission: 'auto' }),
      quota,
      emit: () => {},
      resolveBinary: () => {
        spawned = true;
        return '/nonexistent/agy';
      },
      persistSideEffects: false,
    });
    try {
      const res = await bridge.sendPrompt({
        tabSessionId: 'tab-logout-guard',
        agyConversationId: null,
        prompt: '/logout',
        cwd: process.cwd(),
        model: 'default',
        effort: 'default',
        mode: 'auto',
      });
      assert.equal(res.ok, false);
      assert.ok(res.error && res.error.includes('/logout'));
      assert.equal(spawned, false, 'must reject /logout before resolving or spawning agy binary');
    } finally {
      bridge.dispose();
      quota.dispose();
    }
  });
});

// ============================================================================
// 4. mcpConfigSync content-hash shared key, refcount, atomic write & pruning
// ============================================================================

describe('mcpConfigSync (Workaround ⑧)', () => {
  it('computes deterministic content-hash keys, refcounts owners, preserves user servers, and prunes dead owners', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-mcp-sync-'));
    const configPath = path.join(tmpDir, 'mcp_config.json');

    try {
      // Seed an existing user-managed MCP server entry (no agyDeskOwners field)
      fs.writeFileSync(
        configPath,
        JSON.stringify(
          {
            mcpServers: {
              'user-github': { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] },
            },
          },
          null,
          2
        ),
        'utf8'
      );

      const entryA = {
        command: '/usr/local/bin/node',
        args: ['/app/mcp-stdio-bridge.cjs'],
        env: { B: '2', A: '1' },
      };
      // Identical config with reversed env key order must produce the exact same hash key
      const entryAEquivalent = {
        command: '/usr/local/bin/node',
        args: ['/app/mcp-stdio-bridge.cjs'],
        env: { A: '1', B: '2' },
      };
      const entryB = {
        command: '/usr/local/bin/node',
        args: ['/app/other-bridge.cjs'],
      };

      const key1 = computeSharedMcpEntryKey('agy-desk-orchestrator', entryA);
      const key2 = computeSharedMcpEntryKey('agy-desk-orchestrator', entryAEquivalent);
      const key3 = computeSharedMcpEntryKey('agy-desk-orchestrator', entryB);

      assert.match(key1, /^agy-desk-orchestrator-[0-9a-f]{8}$/);
      assert.equal(key1, key2);
      assert.notEqual(key1, key3);

      // Register concurrently from two owners sharing the same config
      const [keysW1, keysW2] = await Promise.all([
        registerSharedMcpServers({
          ownerId: 'worker-1',
          servers: { 'agy-desk-orchestrator': entryA },
          configPath,
        }),
        registerSharedMcpServers({
          ownerId: 'worker-2',
          servers: { 'agy-desk-orchestrator': entryAEquivalent },
          configPath,
        }),
      ]);
      assert.deepEqual(keysW1, [key1]);
      assert.deepEqual(keysW2, [key1]);

      const afterReg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      assert.ok(afterReg.mcpServers['user-github'], 'user server must be preserved');
      assert.equal(getMcpEntryOwners(afterReg.mcpServers['user-github']), null);
      assert.deepEqual(
        [...(afterReg.mcpServers[key1][AGY_DESK_OWNERS_FIELD] as string[])].sort(),
        ['worker-1', 'worker-2']
      );

      // Unregister first owner -> entry stays with refcount 1
      const unreg1 = await unregisterSharedMcpServers({
        ownerId: 'worker-1',
        keys: [key1],
        configPath,
      });
      assert.deepEqual(unreg1.removedKeys, []);
      assert.deepEqual(unreg1.retainedKeys, [key1]);

      const afterUnreg1 = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      assert.deepEqual(afterUnreg1.mcpServers[key1][AGY_DESK_OWNERS_FIELD], ['worker-2']);

      // Unregister last owner -> entry removed, user entry still untouched
      const unreg2 = await unregisterSharedMcpServers({
        ownerId: 'worker-2',
        keys: [key1],
        configPath,
      });
      assert.deepEqual(unreg2.removedKeys, [key1]);
      const afterUnreg2 = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      assert.equal(afterUnreg2.mcpServers[key1], undefined);
      assert.ok(afterUnreg2.mcpServers['user-github']);

      // Crash recovery pruning
      await registerSharedMcpServers({
        ownerId: 'crashed-worker',
        servers: { 'agy-desk-orchestrator': entryB },
        configPath,
      });
      const pruned = await pruneStaleMcpEntries({
        configPath,
        isOwnerAlive: (id) => id !== 'crashed-worker',
      });
      assert.deepEqual(pruned.prunedKeys, [key3]);
      const afterPrune = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      assert.equal(afterPrune.mcpServers[key3], undefined);
      assert.ok(afterPrune.mcpServers['user-github']);

      // Verify no temp files left behind by atomic writes
      const leftovers = fs.readdirSync(tmpDir).filter((f) => f.includes('.tmp.'));
      assert.deepEqual(leftovers, []);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// 5. keepsTurnOpen (ToolsOutliveTurn / deferTurnOnRunningTools)
// ============================================================================

describe('keepsTurnOpen (Workaround ⑥)', () => {
  it('exempts IsDaemon: true commands and recurring cron schedules', () => {
    assert.equal(keepsTurnOpen('run_command', { CommandLine: 'npm run dev', IsDaemon: true }), false);
    assert.equal(
      keepsTurnOpen('schedule', { CronExpression: '*/5 * * * *', Prompt: 'check status' }),
      false
    );
  });

  it('keeps turn open for normal commands, subagents, and one-shot timers', () => {
    assert.equal(keepsTurnOpen('run_command', { CommandLine: 'npm test', IsDaemon: false }), true);
    assert.equal(keepsTurnOpen('run_command', { CommandLine: 'cargo build' }), true);
    assert.equal(keepsTurnOpen('invoke_subagent', { AgentName: 'reviewer' }), true);
    assert.equal(keepsTurnOpen('schedule', { DurationSeconds: 60, Prompt: 'wake up' }), true);
    assert.equal(keepsTurnOpen('schedule', { CronExpression: '   ', Prompt: 'blank cron' }), true);
    assert.equal(keepsTurnOpen('run_command', null), true);
  });
});

// ============================================================================
// 6. agy >= 1.5.4 version gate + initialize capability & MCP transport checks
// ============================================================================

describe('agy version gate, initialize capabilities, MCP stdio fallback, env & defaults', () => {
  it('enforces agy >= 1.5.4 prompt steering gate accurately', () => {
    assert.deepEqual(parseAgySemver('1.5.20'), [1, 5, 20]);
    assert.deepEqual(parseAgySemver('agy 1.5.4'), [1, 5, 4]);
    assert.deepEqual(parseAgySemver('v1.5.3-rc1'), [1, 5, 3]);
    assert.equal(parseAgySemver('미설치'), null);

    assert.equal(compareSemver('1.5.3', [1, 5, 4]), -1);
    assert.equal(compareSemver('1.5.4', [1, 5, 4]), 0);
    assert.equal(compareSemver('1.5.20', [1, 5, 4]), 1);
    assert.equal(compareSemver('2.0.0', [1, 5, 4]), 1);

    assert.equal(supportsAgyPromptSteering('1.5.0'), false);
    assert.equal(supportsAgyPromptSteering('1.5.3'), false);
    assert.equal(supportsAgyPromptSteering('1.5.4'), true);
    assert.equal(supportsAgyPromptSteering('1.5.20'), true);
    assert.equal(supportsAgyPromptSteering(null), false);
  });

  it('parses agy 1.5.20 initialize capabilities and routes MCP to stdio when http is unsupported', () => {
    // Matches actual `agy 1.5.20` initialize response (no `mcpCapabilities.http`!)
    const caps1520 = parseInitializeCapabilities({
      agentInfo: { name: 'Antigravity ACP Server', version: '1.5.20' },
      agentCapabilities: {
        _meta: { antigravity: { tier: true, systemPrompt: { append: true } } },
        sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, additionalDirectories: {} },
      },
    });
    assert.equal(caps1520.agentVersion, '1.5.20');
    assert.equal(caps1520.supportsPromptSteering, true);
    assert.equal(caps1520.supportsSystemPromptAppend, true);
    assert.equal(caps1520.supportsHttpMcp, false);
    assert.equal(caps1520.supportsSessionClose, true);

    const injection: McpServerInjection = {
      name: ORCHESTRATOR_MCP_SERVER_NAME,
      http: {
        type: 'http',
        url: 'http://127.0.0.1:43210/mcp',
        headers: { Authorization: 'Bearer secret-token' },
      },
      stdio: {
        type: 'stdio',
        command: '/usr/local/bin/node',
        args: ['/app/dist-electron/mcp-stdio-bridge.cjs'],
        env: { ELECTRON_RUN_AS_NODE: '1', AGY_ORCH_MCP_TOKEN: 'secret-token' },
      },
      internalOrchestrator: true,
    };

    // On agy 1.5.20 (supportsHttpMcp === false), MUST emit stdio entry and NEVER `{ type: 'http' }`.
    const stdioEntries = buildAcpMcpServers([injection], caps1520.supportsHttpMcp);
    assert.equal(stdioEntries.length, 1);
    assert.equal(stdioEntries[0].type, undefined);
    assert.equal(stdioEntries[0].name, ORCHESTRATOR_MCP_SERVER_NAME);
    assert.equal(stdioEntries[0].command, '/usr/local/bin/node');
    assert.deepEqual(stdioEntries[0].args, ['/app/dist-electron/mcp-stdio-bridge.cjs']);
    assert.deepEqual(stdioEntries[0].env, [
      { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
      { name: 'AGY_ORCH_MCP_TOKEN', value: 'secret-token' },
    ]);

    // An HTTP-only server is dropped when supportsHttpMcp is false so session/new is never rejected.
    const httpOnlyDropped = buildAcpMcpServers(
      [{ name: 'http-only', http: injection.http }],
      false
    );
    assert.deepEqual(httpOnlyDropped, []);

    // When a future agy release advertises mcpCapabilities.http === true, HTTP transport is used.
    const httpEntries = buildAcpMcpServers([injection], true);
    assert.equal(httpEntries.length, 1);
    assert.equal(httpEntries[0].type, 'http');
    assert.equal(httpEntries[0].url, 'http://127.0.0.1:43210/mcp');
    assert.deepEqual(httpEntries[0].headers, [
      { name: 'Authorization', value: 'Bearer secret-token' },
    ]);

    // System prompt append metadata respects capability flag
    assert.deepEqual(buildAcpSessionMeta('extra instructions', true), {
      antigravity: { systemPrompt: { append: 'extra instructions' } },
    });
    assert.equal(buildAcpSessionMeta('extra instructions', false), undefined);
    assert.equal(buildAcpSessionMeta('   ', true), undefined);
  });

  it('always forces AGY_CLI_DISABLE_AUTO_UPDATE="true" in buildAgySpawnEnv and defaults localPermission to auto', () => {
    const prev = process.env.AGY_CLI_DISABLE_AUTO_UPDATE;
    try {
      process.env.AGY_CLI_DISABLE_AUTO_UPDATE = 'false';
      const env = buildAgySpawnEnv();
      assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
    } finally {
      if (prev === undefined) delete process.env.AGY_CLI_DISABLE_AUTO_UPDATE;
      else process.env.AGY_CLI_DISABLE_AUTO_UPDATE = prev;
    }

    const permField = AGENT_AGY_MANIFEST.configSchema?.find((f) => f.key === 'localPermission');
    assert.equal(permField?.defaultValue, 'auto');
  });
});

// ============================================================================
// 7. End-to-End AgyPluginBridge ACP stdio & One-Shot #76 Guard Integration
// ============================================================================

function writeFakeAgyBinary(dir: string): { binPath: string; logPath: string } {
  const binPath = path.join(dir, 'fake-agy.mjs');
  const logPath = path.join(dir, 'fake-agy-log.jsonl');
  const script = `#!${process.execPath}
import fs from 'node:fs';
import readline from 'node:readline';

const logPath = ${JSON.stringify(logPath)};
const log = (rec) => fs.appendFileSync(logPath, JSON.stringify(rec) + '\\n', 'utf8');

const args = process.argv.slice(2);
log({ event: 'spawn', args, disableAutoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE });

if (args.includes('--version')) {
  process.stdout.write('1.5.20\\n');
  process.exit(0);
}

// Simulate agy -p empty exit 0 (#76) when prompt is "/help"
if (args.includes('-p')) {
  process.exit(0);
}

if (args[0] === 'acp') {
  const rl = readline.createInterface({ input: process.stdin });
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
  let sessionCount = 0;
  let heldPromptId = null;

  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    log({ event: 'rpc_in', msg });

    if (msg.method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: 'Antigravity ACP Server', version: '1.5.20' },
          agentCapabilities: {
            _meta: { antigravity: { tier: true, systemPrompt: { append: true } } },
            sessionCapabilities: { resume: {}, close: {}, load: {}, list: {} },
          },
        },
      });
      return;
    }

    if (msg.method === 'session/new') {
      sessionCount += 1;
      const sid = 'fake-sess-' + sessionCount;
      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid } });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [
              { name: 'compact', description: 'Compact' },
              { name: 'logout', description: 'Logout' },
            ],
          },
        },
      });
      return;
    }

    if (msg.method === 'session/close') {
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
      return;
    }

    if (msg.method === 'session/resume') {
      const sid = msg.params?.sessionId || ('fake-resumed-' + (++sessionCount));
      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid } });
      return;
    }

    if (msg.method === 'session/set_model' || msg.method === 'session/set_mode') {
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
      return;
    }

    if (msg.method === 'session/prompt') {
      const sid = msg.params.sessionId;
      const text = msg.params.prompt?.[0]?.text || '';

      if (text === 'START_STEERABLE') {
        heldPromptId = msg.id;
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'working...' } },
          },
        });
        return;
      }

      if (text === 'STEER_NOW') {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'steered!' } },
          },
        });
        if (heldPromptId !== null) {
          const prevId = heldPromptId;
          heldPromptId = null;
          send({ jsonrpc: '2.0', id: prevId, result: { stopReason: 'end_turn' } });
        }
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        return;
      }

      if (text === 'TRIGGER_EXECUTOR_ERROR') {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'agent_message_chunk',
              content: { type: 'text', text: 'Partial\\n⚠ agent executor error: quota exhausted, resets in 5m\\n' },
            },
          },
        });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        return;
      }

      if (text === 'TRIGGER_OUTLIVING_TOOL') {
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'bg-tool-1',
              name: 'run_command',
              status: 'running',
              rawInput: { CommandLine: 'npm test', IsDaemon: false },
            },
          },
        });
        // End turn BEFORE the tool finishes!
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        // Complete tool 120ms later
        setTimeout(() => {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'tool_call_update',
                toolCallId: 'bg-tool-1',
                name: 'run_command',
                status: 'completed',
                rawOutput: 'all tests passed',
              },
            },
          });
        }, 120);
        return;
      }

      if (text === 'TRIGGER_PERMISSIONS') {
        // 1. interaction_* in turbo mode -> must ask user!
        send({
          jsonrpc: '2.0',
          id: 9001,
          method: 'session/request_permission',
          params: {
            sessionId: sid,
            toolCall: { toolCallId: 'interaction_q1', name: 'ask_question', title: 'Choose' },
            options: [
              { optionId: 'always', name: 'Allow Always', kind: 'allow_always' },
              { optionId: 'once', name: 'Allow Once', kind: 'allow_once' },
            ],
          },
        });
        // 2. normal tool in turbo mode -> auto-approved strictly with allow_once!
        send({
          jsonrpc: '2.0',
          id: 9002,
          method: 'session/request_permission',
          params: {
            sessionId: sid,
            toolCall: { toolCallId: 'cmd_1', name: 'run_command', title: 'echo hi' },
            options: [
              { optionId: 'always', name: 'Allow Always', kind: 'allow_always' },
              { optionId: 'once', name: 'Allow Once', kind: 'allow_once' },
            ],
          },
        });
        setTimeout(() => {
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
        }, 100);
        return;
      }

      send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
    }
  });
}
`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
  return { binPath, logPath };
}

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = fn();
    if (val !== undefined) return val;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('waitFor timed out');
}

describe('AgyPluginBridge E2E with fake ACP server', () => {
  it('enforces clientCapabilities, stdio MCP, mid-turn steer, failure promotion, post-settle hold, permissions & #76 guard', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bridge-e2e-'));
    const { binPath, logPath } = writeFakeAgyBinary(tmpDir);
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
      resolveBinary: () => binPath,
      persistSideEffects: false,
      appVersion: '0.1.3',
    });

    try {
      const mcpInjection: McpServerInjection = {
        name: ORCHESTRATOR_MCP_SERVER_NAME,
        http: { type: 'http', url: 'http://127.0.0.1:9999/mcp', headers: { Authorization: 'Bearer t' } },
        stdio: {
          type: 'stdio',
          command: process.execPath,
          args: ['/fake/mcp-stdio-bridge.cjs'],
          env: { AGY_ORCH_MCP_TOKEN: 't' },
        },
        internalOrchestrator: true,
      };

      // 1) Start a steerable turn
      const startRes = await bridge.sendPrompt({
        tabSessionId: 'tab-1',
        agyConversationId: null,
        prompt: 'START_STEERABLE',
        cwd: tmpDir,
        model: 'default',
        effort: 'default',
        mode: 'auto',
        mcpServers: [mcpInjection],
        systemPromptAppend: 'Use orchestrator tools carefully.',
      });
      assert.equal(startRes.ok, true);
      assert.ok(startRes.turnId);
      assert.equal(bridge.getActiveTurnId('tab-1'), startRes.turnId);
      assert.equal(typeof bridge.getProcessPid('tab-1'), 'number');

      // 2) Mismatched expectedTurnId -> turn_conflict
      const badSteer = await bridge.sendPrompt({
        tabSessionId: 'tab-1',
        agyConversationId: null,
        prompt: 'WRONG_TURN',
        cwd: tmpDir,
        model: 'default',
        effort: 'default',
        mode: 'auto',
        deliveryMode: 'steer',
        expectedTurnId: 'wrong-turn-id',
        mcpServers: [mcpInjection],
        systemPromptAppend: 'Use orchestrator tools carefully.',
      });
      assert.equal(badSteer.ok, false);
      assert.equal(badSteer.steerRefused, 'turn_conflict');

      // 3) follow_up while inTurn -> not_steerable (does not cancel!)
      const followUpRefused = await bridge.sendPrompt({
        tabSessionId: 'tab-1',
        agyConversationId: null,
        prompt: 'FOLLOW_UP',
        cwd: tmpDir,
        model: 'default',
        effort: 'default',
        mode: 'auto',
        deliveryMode: 'follow_up',
        mcpServers: [mcpInjection],
        systemPromptAppend: 'Use orchestrator tools carefully.',
      });
      assert.equal(followUpRefused.ok, false);
      assert.equal(followUpRefused.steerRefused, 'not_steerable');

      // 4) Valid steer -> succeeds WITHOUT session/cancel
      const steerRes = await bridge.sendPrompt({
        tabSessionId: 'tab-1',
        agyConversationId: null,
        prompt: 'STEER_NOW',
        cwd: tmpDir,
        model: 'default',
        effort: 'default',
        mode: 'auto',
        deliveryMode: 'steer',
        expectedTurnId: startRes.turnId,
        mcpServers: [mcpInjection],
        systemPromptAppend: 'Use orchestrator tools carefully.',
      });
      assert.equal(steerRes.ok, true);
      assert.equal(steerRes.steered, true);

      const done1 = await waitFor(() =>
        events.find((e) => e.type === 'done' && e.tabSessionId === 'tab-1')
      );
      assert.equal(done1.type, 'done');
      assert.equal(done1.exitCode, 0);

      // Verify /logout was filtered from available_commands_update
      const cmdEv = events.find((e) => e.type === 'commands_update');
      assert.ok(cmdEv && cmdEv.type === 'commands_update');
      assert.deepEqual(
        cmdEv.commands.map((c) => c.name),
        ['compact']
      );

      // 5) Executor error notice promotion on end_turn
      events.length = 0;
      await bridge.sendPrompt({
        tabSessionId: 'tab-1',
        agyConversationId: null,
        prompt: 'TRIGGER_EXECUTOR_ERROR',
        cwd: tmpDir,
        model: 'default',
        effort: 'default',
        mode: 'auto',
        mcpServers: [mcpInjection],
        systemPromptAppend: 'Use orchestrator tools carefully.',
      });
      const doneErr = await waitFor(() =>
        events.find((e) => e.type === 'done' && e.tabSessionId === 'tab-1')
      );
      assert.equal(doneErr.type, 'done');
      assert.equal(doneErr.exitCode, 1);
      assert.equal(doneErr.errorClass, 'usage_limit');

      // 6) Post-settle hold for running non-daemon tool
      events.length = 0;
      await bridge.sendPrompt({
        tabSessionId: 'tab-1',
        agyConversationId: null,
        prompt: 'TRIGGER_OUTLIVING_TOOL',
        cwd: tmpDir,
        model: 'default',
        effort: 'default',
        mode: 'auto',
        mcpServers: [mcpInjection],
        systemPromptAppend: 'Use orchestrator tools carefully.',
      });
      const doneHeld = await waitFor(() =>
        events.find((e) => e.type === 'done' && e.tabSessionId === 'tab-1')
      );
      const toolResultIdx = events.findIndex((e) => e.type === 'tool_result' && e.toolId === 'bg-tool-1');
      const doneIdx = events.indexOf(doneHeld);
      assert.ok(toolResultIdx >= 0, 'tool_result must arrive');
      assert.ok(toolResultIdx < doneIdx, 'done must be deferred until after outliving tool completes');

      // 7) Permissions in turbo mode: interaction_* asks user, regular tool picks allow_once
      events.length = 0;
      await bridge.sendPrompt({
        tabSessionId: 'tab-1',
        agyConversationId: null,
        prompt: 'TRIGGER_PERMISSIONS',
        cwd: tmpDir,
        model: 'default',
        effort: 'default',
        mode: 'turbo',
        mcpServers: [mcpInjection],
        systemPromptAppend: 'Use orchestrator tools carefully.',
      });
      const permEv = await waitFor(() =>
        events.find((e) => e.type === 'question_request' && e.tabSessionId === 'tab-1')
      );
      assert.equal(permEv.type, 'question_request');
      assert.equal(permEv.request.questions[0].id, 'interaction_q1');
      await waitFor(() => events.find((e) => e.type === 'done' && e.tabSessionId === 'tab-1'));

      // 7b) Switching tab-1 from orchestrated -> solo closes prior session and resumes SAME sessionId without MCP/_meta
      events.length = 0;
      const soloSwitchRes = await bridge.sendPrompt({
        tabSessionId: 'tab-1',
        agyConversationId: null,
        prompt: 'SWITCH_TO_SOLO',
        cwd: tmpDir,
        model: 'default',
        effort: 'default',
        mode: 'auto',
      });
      assert.equal(soloSwitchRes.ok, true);
      await waitFor(() => events.find((e) => e.type === 'done' && e.tabSessionId === 'tab-1'));

      // 8) One-shot `/help` empty exit 0 guard (#76)
      events.length = 0;
      await bridge.sendPrompt({
        tabSessionId: 'tab-oneshot',
        agyConversationId: null,
        prompt: '/help',
        cwd: tmpDir,
        model: 'default',
        effort: 'default',
        mode: 'auto',
      });
      const oneShotDone = await waitFor(() =>
        events.find((e) => e.type === 'done' && e.tabSessionId === 'tab-oneshot')
      );
      assert.equal(oneShotDone.type, 'done');
      assert.equal(oneShotDone.exitCode, 1);
      assert.match(oneShotDone.error || '', /exit 0 empty output guard/);

      // Inspect fake server RPC log to assert wire-level invariants!
      const logs = fs
        .readFileSync(logPath, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as Record<string, unknown>);

      const acpSpawn = logs.find(
        (l) => l.event === 'spawn' && Array.isArray(l.args) && l.args[0] === 'acp'
      );
      assert.equal(acpSpawn?.disableAutoUpdate, 'true');

      const rpcMsgs = logs
        .filter((l) => l.event === 'rpc_in')
        .map((l) => l.msg as Record<string, unknown>);

      // Workaround ①: writeTextFile === false, terminal === false
      const initReq = rpcMsgs.find((m) => m.method === 'initialize');
      const initParams = initReq?.params as Record<string, unknown>;
      assert.deepEqual(initParams?.clientCapabilities, {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        elicitation: { form: {} },
      });

      // Workaround ⑧: session/new got stdio MCP entry (NOT http) and _meta.antigravity.systemPrompt.append
      const newReq = rpcMsgs.find((m) => m.method === 'session/new');
      const newParams = newReq?.params as Record<string, unknown>;
      const sentServers = newParams?.mcpServers as Array<Record<string, unknown>>;
      assert.equal(sentServers.length, 1);
      assert.equal(sentServers[0].type, undefined);
      assert.equal(sentServers[0].command, process.execPath);
      assert.deepEqual(newParams?._meta, {
        antigravity: { systemPrompt: { append: 'Use orchestrator tools carefully.' } },
      });

      // Workaround ②: zero session/cancel sent during steering!
      assert.equal(
        rpcMsgs.some((m) => m.method === 'session/cancel'),
        false,
        'steering must never send session/cancel'
      );

      // Workaround ③: normal tool (rpcId 9002) auto-approved with allow_once ('once'), NOT 'always'
      const autoReply = rpcMsgs.find((m) => m.id === 9002);
      assert.deepEqual(autoReply?.result, {
        outcome: { outcome: 'selected', optionId: 'once' },
      });

      // Mode switch (orchestrated -> solo): cleanly sent session/close then session/resume with empty mcpServers and no _meta
      const closeReq = rpcMsgs.find((m) => m.method === 'session/close');
      assert.ok(closeReq, 'session/close must be sent before re-resuming on mode/MCP switch');
      assert.deepEqual(closeReq.params, { sessionId: 'fake-sess-1' });
      const resumeReq = rpcMsgs.find((m) => m.method === 'session/resume');
      assert.ok(resumeReq, 'session/resume must reuse prior binding sessionId');
      const resumeParams = resumeReq.params as Record<string, unknown>;
      assert.equal(resumeParams.sessionId, 'fake-sess-1');
      assert.deepEqual(resumeParams.mcpServers, []);
      assert.equal(resumeParams._meta, undefined);
    } finally {
      bridge.dispose();
      quota.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('reclaims idle AGY ACP sessions via session/close with transparent session/resume, and closes immediately on closeSession()', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-idle-reclaim-'));
    const { binPath, logPath } = writeFakeAgyBinary(tmpDir);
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
      resolveBinary: () => binPath,
      persistSideEffects: false,
      appVersion: '0.1.6-test',
      idleTtlMs: 90,
    });

    try {
      // 1. Turn 1 finishes -> binding reaped after idleTtlMs via `session/close`
      const r1 = await bridge.sendPrompt({
        tabSessionId: 'tab-idle-agy',
        agyConversationId: null,
        prompt: 'hello idle',
        cwd: tmpDir,
        model: 'default',
        effort: 'default',
        mode: 'auto',
      });
      assert.equal(r1.ok, true);
      await waitFor(() => events.find((e) => e.type === 'done' && e.tabSessionId === 'tab-idle-agy'));
      assert.equal(bridge.getActiveBindingCount(), 1);

      await waitFor(() => (bridge.getActiveBindingCount() === 0 ? true : undefined), 2000);
      assert.equal(bridge.getActiveBindingCount(), 0);

      // 2. Follow-up turn transparently sends `session/resume` for `fake-sess-1`
      const doneBefore = events.filter((e) => e.type === 'done' && e.tabSessionId === 'tab-idle-agy').length;
      const r2 = await bridge.sendPrompt({
        tabSessionId: 'tab-idle-agy',
        agyConversationId: null,
        prompt: 'resume after idle',
        cwd: tmpDir,
        model: 'default',
        effort: 'default',
        mode: 'auto',
      });
      assert.equal(r2.ok, true);
      await waitFor(() =>
        events.filter((e) => e.type === 'done' && e.tabSessionId === 'tab-idle-agy').length > doneBefore
          ? true
          : undefined
      );
      assert.equal(bridge.getActiveBindingCount(), 1);

      // 3. Explicit closeSession() sends `session/close` immediately and drops evicted resume cache
      await bridge.closeSession('tab-idle-agy');
      assert.equal(bridge.getActiveBindingCount(), 0);

      const logs = fs
        .readFileSync(logPath, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const rpcMsgs = logs
        .filter((l) => l.event === 'rpc_in')
        .map((l) => l.msg as Record<string, unknown>);

      const closeCalls = rpcMsgs.filter((m) => m.method === 'session/close');
      assert.ok(closeCalls.length >= 2, 'expected session/close on both idle reap and explicit closeSession()');
      assert.deepEqual(closeCalls[0].params, { sessionId: 'fake-sess-1' });
      const resumeCalls = rpcMsgs.filter((m) => m.method === 'session/resume');
      assert.ok(
        resumeCalls.some((m) => (m.params as Record<string, unknown>)?.sessionId === 'fake-sess-1'),
        'follow-up after idle reap must transparently session/resume'
      );
    } finally {
      bridge.dispose();
      quota.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ============================================================================
// 8. Gemini 400K Auto-Compact (Claude Code-inspired)
// ============================================================================

function writeFakeCompactAgyBinary(
  dir: string,
  opts: {
    compactDelayMs?: number;
    failCompact?: boolean;
    echoChatterOnCompact?: boolean;
    rejectCompactOnCancel?: boolean;
    resume?: 'missing' | 'mismatch' | 'locked' | 'locked-once';
    advertiseCompactInput?: boolean;
    holdCancellation?: boolean;
  } = {}
): { binPath: string; logPath: string } {
  const binPath = path.join(dir, 'fake-compact-agy.mjs');
  const logPath = path.join(dir, 'fake-compact-log.jsonl');
  const compactDelayMs = opts.compactDelayMs ?? 30;
  const failCompact = Boolean(opts.failCompact);
  const echoChatterOnCompact = Boolean(opts.echoChatterOnCompact);
  const rejectCompactOnCancel = Boolean(opts.rejectCompactOnCancel);

  const script = `#!${process.execPath}
import fs from 'node:fs';
import readline from 'node:readline';

const logPath = ${JSON.stringify(logPath)};
const log = (rec) => fs.appendFileSync(logPath, JSON.stringify(rec) + '\\n', 'utf8');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  process.stdout.write('1.5.22\\n');
  process.exit(0);
}
if (args[0] === 'acp') {
  const rl = readline.createInterface({ input: process.stdin });
  const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
  let sessionCount = 0;
  let pendingCompact = null;
  let resumeCount = 0;
  const resumeMode = ${JSON.stringify(opts.resume ?? 'success')};
  // Each simulated session reports its own pre-checkpoint usage, not a fixed 418K.
  const promptTokens = new Map();

  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    log({ event: 'rpc_in', msg });

    if (msg.method === 'session/cancel' && ${rejectCompactOnCancel} && pendingCompact) {
      const p = pendingCompact;
      pendingCompact = null;
      clearTimeout(p.timer);
      const acknowledge = () => {
        if (${Boolean(opts.holdCancellation)} && !fs.existsSync(logPath + '.release')) return setTimeout(acknowledge, 10);
        log({ event: 'cancel_ack', id: p.id });
        send({
          jsonrpc: '2.0',
          id: p.id,
          error: { code: -32800, message: 'request cancelled' },
        });
      };
      setTimeout(acknowledge, 25);
      return;
    }

    if (msg.method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: 'Antigravity ACP Server', version: '1.5.22' },
          agentCapabilities: {
            sessionCapabilities: { resume: {}, close: {}, load: {}, list: {} },
          },
        },
      });
      return;
    }

    if (msg.method === 'session/new') {
      sessionCount += 1;
      const sessionId = 'compact-sess-' + sessionCount;
      if (${Boolean(opts.advertiseCompactInput)}) {
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [{ name: 'compact', description: 'Compact', input: { hint: 'focus' } }],
        } } });
      }
      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId } });
      return;
    }

    if (msg.method === 'session/resume') {
      resumeCount++;
      if (resumeMode === 'missing' || resumeMode === 'locked' || (resumeMode === 'locked-once' && resumeCount === 1)) {
        const message = resumeMode === 'missing' ? 'conversation not found' : 'SQLITE_BUSY: database is locked';
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message } });
        return;
      }
      const sessionId = resumeMode === 'mismatch' ? 'unexpected-replacement' : msg.params.sessionId;
      send({ jsonrpc: '2.0', id: msg.id, result: { sessionId } });
      return;
    }

    if (msg.method === 'session/set_model' || msg.method === 'session/set_mode' || msg.method === 'session/close') {
      send({ jsonrpc: '2.0', id: msg.id, result: {} });
      return;
    }

    if (msg.method === 'session/prompt') {
      const sid = msg.params.sessionId;
      const text = msg.params.prompt?.[0]?.text || '';

      if (text === 'MOCK_INVALIDATED') {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'Session not found: ' + sid } });
        return;
      }

      if (text === 'MOCK_OVERFLOW' || text === 'MOCK_FIVE_HOUR') {
        const error = text === 'MOCK_OVERFLOW'
          ? { code: -32603, message: 'prompt is too long' }
          : { code: -32603, message: 'quota exhausted', data: {
              status: 'rejected', rateLimitType: 'five_hour', resetMs: Date.now() + 100_000,
            } };
        send({ jsonrpc: '2.0', id: msg.id, error });
        return;
      }

      if (text === '/compact') {
        const timer = setTimeout(() => {
          pendingCompact = null;
          if (${failCompact}) {
            send({
              jsonrpc: '2.0',
              id: msg.id,
              error: { code: -32603, message: 'compact failed upstream' },
            });
            return;
          }
          if (${echoChatterOnCompact}) {
            send({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: sid,
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'cannot compact empty' } },
              },
            });
            send({
              jsonrpc: '2.0',
              id: msg.id,
              result: { stopReason: 'end_turn', usage: { inputTokens: 412000, outputTokens: 20, cachedReadTokens: 0 } },
            });
            return;
          }
          // Mirror ACP CHECKPOINT: the meter is input + cached reads + summary.
          const before = promptTokens.get(sid) ?? 418000;
          const inputTokens = Math.min(4500, before);
          const cachedReadTokens = before - inputTokens;
          const outputTokens = 5500;
          const totalTokens = before + outputTokens;
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: { sessionUpdate: 'usage_update', used: totalTokens, size: 1048576 },
            },
          });
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              stopReason: 'end_turn',
              usage: { inputTokens, cachedReadTokens, outputTokens, totalTokens },
            },
          });
        }, ${compactDelayMs});
        pendingCompact = { id: msg.id, timer };
        return;
      }

      if (text.startsWith('MULTITOOL_')) {
        // Simulates a real agy 22-call turn at ~109K actual context whose turn-cumulative res.usage is ~1.6M.
        const omitUsageUpdate = text.includes('NO_UPDATE');
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', name: 'read_file', title: 'read', status: 'running' },
          },
        });
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-1', name: 'read_file', status: 'completed', rawOutput: 'ok' },
          },
        });
        if (!omitUsageUpdate) {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: { sessionUpdate: 'usage_update', used: 109500, size: 1048576 },
            },
          });
        }
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'multi-tool reply' } },
          },
        });
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            stopReason: 'end_turn',
            usage: { inputTokens: 120000, cachedReadTokens: 1500000, outputTokens: 8000, totalTokens: 1628000 },
          },
        });
        return;
      }

      if (text.startsWith('HEAVY_')) {
        const usedMatch = /HEAVY_(\\d+)/.exec(text);
        const used = usedMatch ? Number(usedMatch[1]) : 415000;
        promptTokens.set(sid, used);
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'heavy reply ' + used } },
          },
        });
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: sid,
            update: { sessionUpdate: 'usage_update', used, size: 1048576 },
          },
        });
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            stopReason: 'end_turn',
            usage: { inputTokens: 15000, cachedReadTokens: Math.max(0, used - 15000), outputTokens: 300 },
          },
        });
        return;
      }

      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply:' + text } },
        },
      });
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId: sid,
          update: { sessionUpdate: 'usage_update', used: 26000, size: 1048576 },
        },
      });
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: { stopReason: 'end_turn', usage: { inputTokens: 6000, cachedReadTokens: 20000, outputTokens: 120 } },
      });
    }
  });
}
`;
  fs.writeFileSync(binPath, script, { mode: 0o755 });
  return { binPath, logPath };
}

describe('Gemini 400K auto-compact policy, transcript CHECKPOINT & ACP E2E', () => {
  it('resolves config defaults (enabled @ 400K, idle @ 8m / 160K), clamps bounds, and exposes manifest fields', () => {
    assert.deepEqual(resolveAutoCompactConfig(undefined), {
      enabled: true,
      thresholdK: DEFAULT_AUTO_COMPACT_THRESHOLD_K,
      thresholdTokens: 400_000,
    });
    assert.deepEqual(resolveAutoCompactConfig({ autoCompactEnabled: false, autoCompactThresholdK: 300 }), {
      enabled: false,
      thresholdK: 300,
      thresholdTokens: 300_000,
    });
    assert.equal(resolveAutoCompactConfig({ autoCompactThresholdK: 50 }).thresholdTokens, 150_000);
    assert.equal(resolveAutoCompactConfig({ autoCompactThresholdK: 900 }).thresholdTokens, 500_000);
    assert.equal(resolveAutoCompactConfig({ autoCompactThresholdK: 350_000 }).thresholdTokens, 350_000);

    const enabledField = AGENT_AGY_MANIFEST.configSchema?.find((f) => f.key === 'autoCompactEnabled');
    const thresholdField = AGENT_AGY_MANIFEST.configSchema?.find((f) => f.key === 'autoCompactThresholdK');
    const idleEnabledField = AGENT_AGY_MANIFEST.configSchema?.find((f) => f.key === 'idleCompactionEnabled');
    const idleMinField = AGENT_AGY_MANIFEST.configSchema?.find((f) => f.key === 'idleCompactionMinTokens');
    const idleMinutesField = AGENT_AGY_MANIFEST.configSchema?.find((f) => f.key === 'idleCompactionMinutes');
    assert.equal(enabledField?.defaultValue, true);
    assert.equal(thresholdField?.defaultValue, 400);
    assert.equal(idleEnabledField?.defaultValue, false);
    assert.equal(idleMinField?.defaultValue, 160_000);
    assert.equal(idleMinutesField?.defaultValue, 8);
    assert.equal(isCompactSlashCommand('/compact'), true);
    assert.equal(isCompactSlashCommand('  /compact focus on tests '), true);
    assert.equal(isCompactSlashCommand('/compactify'), false);
    assert.equal(formatCompactTokensKo(418_000), '41.8만');
    assert.equal(formatCompactTokensKo(400_000), '40만');
  });

  it('restricts eligibility to Gemini 1M sessions and enforces circuit breaker + guardrails', () => {
    assert.equal(isGeminiAutoCompactEligible('gemini-4-neon-xhigh', 1_048_576, 400_000), true);
    assert.equal(isGeminiAutoCompactEligible('claude-opus-5-5-high', 200_000, 400_000), false);
    assert.equal(isGeminiAutoCompactEligible('gpt-oss-120b-medium', 128_000, 400_000), false);
    assert.equal(isGeminiAutoCompactEligible('', 1_048_576, 400_000), true);
    assert.equal(isGeminiAutoCompactEligible('', 200_000, 400_000), false);

    const base = {
      phase: 'post_turn' as const,
      enabled: true,
      thresholdTokens: 400_000,
      currentContextTokens: 410_000,
      contextWindow: 1_048_576,
      model: 'gemini-4-neon-xhigh',
      compactedSinceLastTurn: false,
      consecutiveFailures: 0,
      isSlashCommand: false,
      isSteer: false,
      isDelegatedWorker: false,
    };

    assert.equal(shouldTriggerAutoCompact(base).trigger, true);
    assert.equal(shouldTriggerAutoCompact({ ...base, currentContextTokens: 399_999 }).reason, 'below_threshold');
    assert.equal(shouldTriggerAutoCompact({ ...base, compactedSinceLastTurn: true }).reason, 'already_compacted');
    assert.equal(shouldTriggerAutoCompact({ ...base, isSlashCommand: true }).reason, 'slash_command');
    assert.equal(shouldTriggerAutoCompact({ ...base, isDelegatedWorker: true }).reason, 'delegated_worker_post_turn');
    assert.equal(
      shouldTriggerAutoCompact({ ...base, phase: 'pre_turn', isDelegatedWorker: true }).trigger,
      true
    );
    assert.equal(
      shouldTriggerAutoCompact({ ...base, consecutiveFailures: MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES }).reason,
      'circuit_breaker'
    );
  });

  it('detects trailing CHECKPOINT steps in transcript logs and estimates post-compact context', () => {
    const post = estimatePostCheckpointContext(16_500, 5_500, 420_000);
    assert.equal(post, 22_000);

    const stateAfterCompact = inspectTranscriptStepsCompactionState([
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', input_tokens: 16_000, cache_read_tokens: 0 },
      { step_index: 2, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', input_tokens: 12_000, cache_read_tokens: 408_000 },
      { step_index: 3, type: 'CHECKPOINT', input_tokens: 4_000, cache_read_tokens: 416_000, output_tokens: 6_000 },
    ]);
    assert.equal(stateAfterCompact.checkpointCount, 1);
    assert.equal(stateAfterCompact.plannerCount, 2);
    assert.equal(stateAfterCompact.compactedAfterLastPlanner, true);
    assert.equal(stateAfterCompact.lastPlannerContext, 420_000);
    assert.equal(stateAfterCompact.estimatedPostCheckpointContext, 22_000);

    const stateNextTurn = inspectTranscriptStepsCompactionState([
      { step_index: 1, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', input_tokens: 16_000, cache_read_tokens: 0 },
      { step_index: 2, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', input_tokens: 12_000, cache_read_tokens: 408_000 },
      { step_index: 3, type: 'CHECKPOINT', input_tokens: 4_000, cache_read_tokens: 416_000, output_tokens: 6_000 },
      { step_index: 4, type: 'PLANNER_RESPONSE', model: 'gemini-4-neon-xhigh', input_tokens: 23_500, cache_read_tokens: 0 },
    ]);
    assert.equal(stateNextTurn.plannerCount, 3);
    assert.equal(stateNextTurn.compactedAfterLastPlanner, false);
    assert.equal(stateNextTurn.lastPlannerContext, 23_500);
  });

  it('auto-compacts post-turn at >=400K while cache is warm, blocks steering during compact, and updates HUD usage', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-autocompact-post-'));
    const { binPath, logPath } = writeFakeCompactAgyBinary(tmpDir, { compactDelayMs: 120 });
    const events: AgyEvent[] = [];
    const quota = new AgyQuotaService();

    const bridge = new AgyPluginBridge({
      getConfig: () => ({
        defaultModel: 'gemini-4-neon-xhigh',
        defaultEffort: 'default',
        defaultMode: 'turbo',
        localPermission: 'turbo',
        allowedCommands: [],
        autoCompactEnabled: true,
        nonBlockingPostTurnCompact: false,
        autoCompactThresholdK: 400,
      }),
      quota,
      emit: (ev) => events.push(ev),
      resolveBinary: () => binPath,
      persistSideEffects: false,
      idleTtlMs: 0,
    });

    try {
      const r1 = await bridge.sendPrompt({
        tabSessionId: 'tab-ac-1',
        agyConversationId: null,
        prompt: 'HEAVY_418000',
        cwd: tmpDir,
        model: 'gemini-4-neon-xhigh',
        effort: '',
        mode: 'turbo',
      });
      assert.equal(r1.ok, true);

      // Wait until auto-compact begins, then verify steering is cleanly refused during compaction
      await waitFor(() =>
        events.find((e) => e.type === 'turn_state' && e.tabSessionId === 'tab-ac-1' && e.phase === 'compacting')
      );
      const steerDuringCompact = await bridge.sendPrompt({
        tabSessionId: 'tab-ac-1',
        agyConversationId: null,
        prompt: 'message typed during compact',
        cwd: tmpDir,
        model: 'gemini-4-neon-xhigh',
        effort: '',
        mode: 'turbo',
        deliveryMode: 'steer',
      });
      assert.equal(steerDuringCompact.ok, false);
      assert.equal(steerDuringCompact.steerRefused, 'not_steerable');

      await waitFor(() => events.find((e) => e.type === 'done' && e.tabSessionId === 'tab-ac-1'));

      const phases = events
        .filter((e) => e.type === 'turn_state' && e.tabSessionId === 'tab-ac-1')
        .map((e) => (e.type === 'turn_state' ? e.phase : ''));
      assert.deepEqual(phases, ['started', 'compacting', 'compacted', 'idle']);

      // Final usage_delta reflects compressed post-checkpoint context (~23.5K), not 423.5K spike
      const usageEvents = events.filter(
        (e): e is Extract<AgyEvent, { type: 'usage_delta' }> =>
          e.type === 'usage_delta' && e.tabSessionId === 'tab-ac-1'
      );
      assert.ok(usageEvents.length >= 2);
      assert.equal(usageEvents[0].used, 418_000);
      assert.ok(usageEvents[usageEvents.length - 1].used < 40_000, 'post-compact usage_delta must drop sharply');

      const infoNotice = events.find(
        (e) => e.type === 'notice' && e.tabSessionId === 'tab-ac-1' && e.level === 'info' && e.text.includes('자동 압축')
      );
      assert.ok(infoNotice, 'expected info notice after auto-compact');

      // Verify `/compact` was sent once after HEAVY_418000
      const promptTexts = fs
        .readFileSync(logPath, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .filter((l) => l.event === 'rpc_in' && (l.msg as Record<string, unknown>).method === 'session/prompt')
        .map((l) => (((l.msg as Record<string, unknown>).params as Record<string, unknown>).prompt as Array<{ text: string }>)[0]?.text);
      assert.deepEqual(promptTexts, ['HEAVY_418000', '/compact']);
    } finally {
      bridge.dispose();
      quota.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('auto-compacts pre-turn when threshold is lowered below current context and still delivers user prompt', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-autocompact-pre-'));
    const { binPath, logPath } = writeFakeCompactAgyBinary(tmpDir, { compactDelayMs: 25 });
    const events: AgyEvent[] = [];
    const quota = new AgyQuotaService();
    let thresholdK = 500; // Turn 1 stays under 500K (no post-turn compact)

    const bridge = new AgyPluginBridge({
      getConfig: () => ({
        defaultModel: 'gemini-4-neon-xhigh',
        defaultEffort: 'default',
        defaultMode: 'turbo',
        localPermission: 'turbo',
        allowedCommands: [],
        autoCompactEnabled: true,
        nonBlockingPostTurnCompact: false,
        autoCompactThresholdK: thresholdK,
      }),
      quota,
      emit: (ev) => events.push(ev),
      resolveBinary: () => binPath,
      persistSideEffects: false,
      idleTtlMs: 0,
    });

    try {
      // Turn 1 reaches 420K while threshold is 500K -> does NOT compact yet
      await bridge.sendPrompt({
        tabSessionId: 'tab-pre-1',
        agyConversationId: null,
        prompt: 'HEAVY_420000',
        cwd: tmpDir,
        model: 'gemini-4-neon-xhigh',
        effort: '',
        mode: 'turbo',
      });
      await waitFor(() => events.find((e) => e.type === 'done' && e.tabSessionId === 'tab-pre-1'));

      // Now user lowers threshold to 400K and sends a follow-up prompt -> pre-turn auto-compact runs FIRST
      thresholdK = 400;
      const doneBefore = events.filter((e) => e.type === 'done' && e.tabSessionId === 'tab-pre-1').length;
      await bridge.sendPrompt({
        tabSessionId: 'tab-pre-1',
        agyConversationId: null,
        prompt: 'follow-up-question',
        cwd: tmpDir,
        model: 'gemini-4-neon-xhigh',
        effort: '',
        mode: 'turbo',
      });
      await waitFor(() =>
        events.filter((e) => e.type === 'done' && e.tabSessionId === 'tab-pre-1').length > doneBefore
          ? true
          : undefined
      );

      const promptTexts = fs
        .readFileSync(logPath, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .filter((l) => l.event === 'rpc_in' && (l.msg as Record<string, unknown>).method === 'session/prompt')
        .map((l) => (((l.msg as Record<string, unknown>).params as Record<string, unknown>).prompt as Array<{ text: string }>)[0]?.text);
      assert.deepEqual(promptTexts, ['HEAVY_420000', '/compact', 'follow-up-question']);

      const textJoined = events
        .filter((e): e is Extract<AgyEvent, { type: 'text_delta' }> => e.type === 'text_delta')
        .map((e) => e.delta)
        .join('');
      assert.ok(textJoined.includes('reply:follow-up-question'), 'original user prompt must be delivered after pre-turn compact');
    } finally {
      bridge.dispose();
      quota.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('trips Claude Code-style circuit breaker after 3 consecutive auto-compact failures and skips Claude models', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-autocompact-cb-'));
    const { binPath, logPath } = writeFakeCompactAgyBinary(tmpDir, { compactDelayMs: 15, failCompact: true });
    const events: AgyEvent[] = [];
    const quota = new AgyQuotaService();

    const bridge = new AgyPluginBridge({
      getConfig: () => ({
        defaultModel: 'gemini-4-neon-xhigh',
        defaultEffort: 'default',
        defaultMode: 'turbo',
        localPermission: 'turbo',
        allowedCommands: [],
        autoCompactEnabled: true,
        nonBlockingPostTurnCompact: false,
        autoCompactThresholdK: 400,
      }),
      quota,
      emit: (ev) => events.push(ev),
      resolveBinary: () => binPath,
      persistSideEffects: false,
      idleTtlMs: 0,
    });

    try {
      // Trigger 3 consecutive failures on tab-cb-1 (post-turn 1, pre-turn 2, post-turn 2 -> trips at 3!)
      for (let i = 1; i <= 3; i++) {
        const doneBefore = events.filter((e) => e.type === 'done' && e.tabSessionId === 'tab-cb-1').length;
        await bridge.sendPrompt({
          tabSessionId: 'tab-cb-1',
          agyConversationId: null,
          prompt: `HEAVY_${410000 + i * 1000}`,
          cwd: tmpDir,
          model: 'gemini-4-neon-xhigh',
          effort: '',
          mode: 'turbo',
        });
        await waitFor(() =>
          events.filter((e) => e.type === 'done' && e.tabSessionId === 'tab-cb-1').length > doneBefore
            ? true
            : undefined
        );
      }

      const compactCalls = fs
        .readFileSync(logPath, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .filter((l) => l.event === 'rpc_in' && (l.msg as Record<string, unknown>).method === 'session/prompt')
        .map((l) => (((l.msg as Record<string, unknown>).params as Record<string, unknown>).prompt as Array<{ text: string }>)[0]?.text)
        .filter((t) => t === '/compact');
      assert.equal(
        compactCalls.length,
        MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES,
        'circuit breaker must stop auto-compact retries after 3 consecutive failures'
      );

      const breakerNotice = events.find(
        (e) => e.type === 'notice' && e.tabSessionId === 'tab-cb-1' && e.level === 'warn' && e.text.includes('연속 실패')
      );
      assert.ok(breakerNotice, 'expected warning notice when circuit breaker trips');

      // Non-Gemini model on agent-agy never triggers auto-compact
      const claudeDoneBefore = events.filter((e) => e.type === 'done' && e.tabSessionId === 'tab-claude-agy').length;
      await bridge.sendPrompt({
        tabSessionId: 'tab-claude-agy',
        agyConversationId: null,
        prompt: 'HEAVY_450000',
        cwd: tmpDir,
        model: 'claude-opus-5-5-high',
        effort: '',
        mode: 'turbo',
      });
      await waitFor(() =>
        events.filter((e) => e.type === 'done' && e.tabSessionId === 'tab-claude-agy').length > claudeDoneBefore
          ? true
          : undefined
      );
      assert.equal(
        events.some((e) => e.type === 'turn_state' && e.tabSessionId === 'tab-claude-agy' && e.phase === 'compacting'),
        false,
        'Claude models hosted on agent-agy must not trigger Gemini 400K auto-compact'
      );
    } finally {
      bridge.dispose();
      quota.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles manual /compact with compacting lifecycle + confirmation text, and recovers cleanly from auto-compact timeout', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-manual-compact-'));
    const { binPath } = writeFakeCompactAgyBinary(tmpDir, { compactDelayMs: 120 });
    const events: AgyEvent[] = [];
    const quota = new AgyQuotaService();

    const bridge = new AgyPluginBridge({
      getConfig: () => ({
        defaultModel: 'gemini-4-neon-xhigh',
        defaultEffort: 'default',
        defaultMode: 'turbo',
        localPermission: 'turbo',
        allowedCommands: [],
        autoCompactEnabled: true,
        nonBlockingPostTurnCompact: false,
        autoCompactThresholdK: 400,
      }),
      quota,
      emit: (ev) => events.push(ev),
      resolveBinary: () => binPath,
      persistSideEffects: false,
      idleTtlMs: 0,
      autoCompactTimeoutMs: 50, // shorter than fake compactDelayMs (120ms) to exercise timeout recovery
    });

    try {
      // 1. Heavy turn triggers post-turn auto-compact -> times out cleanly at 50ms -> still finishes turn with exitCode 0!
      await bridge.sendPrompt({
        tabSessionId: 'tab-timeout-1',
        agyConversationId: null,
        prompt: 'HEAVY_412000',
        cwd: tmpDir,
        model: 'gemini-4-neon-xhigh',
        effort: '',
        mode: 'turbo',
      });
      const done1 = await waitFor(() =>
        events.find((e) => e.type === 'done' && e.tabSessionId === 'tab-timeout-1')
      );
      assert.equal(done1.type === 'done' ? done1.exitCode : -1, 0);
      assert.ok(
        events.some(
          (e) =>
            e.type === 'notice' &&
            e.tabSessionId === 'tab-timeout-1' &&
            e.level === 'warn' &&
            e.text.includes('시간 초과')
        ),
        'expected timeout warning notice without hanging turn'
      );

      // 2. Manual `/compact` emits compacting -> compacted, post-compact usage_delta, and clean 1-line confirmation
      const doneBeforeManual = events.filter((e) => e.type === 'done' && e.tabSessionId === 'tab-timeout-1').length;
      await bridge.sendPrompt({
        tabSessionId: 'tab-timeout-1',
        agyConversationId: null,
        prompt: '/compact',
        cwd: tmpDir,
        model: 'gemini-4-neon-xhigh',
        effort: '',
        mode: 'turbo',
      });
      await waitFor(() =>
        events.filter((e) => e.type === 'done' && e.tabSessionId === 'tab-timeout-1').length > doneBeforeManual
          ? true
          : undefined
      );

      const manualText = events
        .filter((e): e is Extract<AgyEvent, { type: 'text_delta' }> => e.type === 'text_delta' && e.tabSessionId === 'tab-timeout-1')
        .map((e) => e.delta)
        .join('');
      assert.ok(manualText.includes('컨텍스트가 압축되었습니다'), 'manual /compact must emit clean confirmation text');
      const lastUsage = events
        .filter((e): e is Extract<AgyEvent, { type: 'usage_delta' }> => e.type === 'usage_delta' && e.tabSessionId === 'tab-timeout-1')
        .at(-1);
      assert.ok(lastUsage && lastUsage.used < 40_000, 'manual /compact must drop HUD context usage');
    } finally {
      bridge.dispose();
      quota.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('does NOT misfire auto-compact when multi-tool turn cumulative res.usage exceeds 400K while single-call context stays ~109K', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-autocompact-multitool-'));
    const { binPath, logPath } = writeFakeCompactAgyBinary(tmpDir, { compactDelayMs: 20 });
    const events: AgyEvent[] = [];
    const quota = new AgyQuotaService();

    const bridge = new AgyPluginBridge({
      getConfig: () => ({
        defaultModel: 'gemini-4-neon-xhigh',
        defaultEffort: 'default',
        defaultMode: 'turbo',
        localPermission: 'turbo',
        allowedCommands: [],
        autoCompactEnabled: true,
        nonBlockingPostTurnCompact: false,
        autoCompactThresholdK: 400,
      }),
      quota,
      emit: (ev) => events.push(ev),
      resolveBinary: () => binPath,
      persistSideEffects: false,
      idleTtlMs: 0,
    });

    try {
      // 1. Multi-tool turn with per-call usage_update=109.5K and cumulative res.usage=1.62M
      await bridge.sendPrompt({
        tabSessionId: 'tab-mt-1',
        agyConversationId: null,
        prompt: 'MULTITOOL_WITH_UPDATE',
        cwd: tmpDir,
        model: 'gemini-4-neon-xhigh',
        effort: '',
        mode: 'turbo',
      });
      await waitFor(() => events.find((e) => e.type === 'done' && e.tabSessionId === 'tab-mt-1'));

      // 2. Follow-up turn must NOT trigger pre_turn compact either (proving state was never poisoned to 1.62M)
      const doneBefore2 = events.filter((e) => e.type === 'done' && e.tabSessionId === 'tab-mt-1').length;
      await bridge.sendPrompt({
        tabSessionId: 'tab-mt-1',
        agyConversationId: null,
        prompt: 'MULTITOOL_NO_UPDATE',
        cwd: tmpDir,
        model: 'gemini-4-neon-xhigh',
        effort: '',
        mode: 'turbo',
      });
      await waitFor(() =>
        events.filter((e) => e.type === 'done' && e.tabSessionId === 'tab-mt-1').length > doneBefore2
          ? true
          : undefined
      );

      // 3. Third turn after NO_UPDATE multi-tool turn also must NOT trigger pre_turn compact
      const doneBefore3 = events.filter((e) => e.type === 'done' && e.tabSessionId === 'tab-mt-1').length;
      await bridge.sendPrompt({
        tabSessionId: 'tab-mt-1',
        agyConversationId: null,
        prompt: 'normal follow-up',
        cwd: tmpDir,
        model: 'gemini-4-neon-xhigh',
        effort: '',
        mode: 'turbo',
      });
      await waitFor(() =>
        events.filter((e) => e.type === 'done' && e.tabSessionId === 'tab-mt-1').length > doneBefore3
          ? true
          : undefined
      );

      assert.equal(
        events.some((e) => e.type === 'turn_state' && e.tabSessionId === 'tab-mt-1' && e.phase === 'compacting'),
        false,
        'multi-tool cumulative res.usage must never trigger auto-compaction'
      );

      const promptTexts = fs
        .readFileSync(logPath, 'utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .filter((l) => l.event === 'rpc_in' && (l.msg as Record<string, unknown>).method === 'session/prompt')
        .map((l) => (((l.msg as Record<string, unknown>).params as Record<string, unknown>).prompt as Array<{ text: string }>)[0]?.text);
      assert.deepEqual(promptTexts, ['MULTITOOL_WITH_UPDATE', 'MULTITOOL_NO_UPDATE', 'normal follow-up']);
    } finally {
      bridge.dispose();
      quota.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('prefers fresh disk PLANNER_RESPONSE, drops sticky context on hydrate, guards silentCompactAck on disk sessions, and blocks stale metrics overwrite', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-autocompact-disk-'));
    const { binPath, logPath } = writeFakeCompactAgyBinary(tmpDir, { compactDelayMs: 20 });
    const events: AgyEvent[] = [];
    const quota = new AgyQuotaService();

    let thresholdK = 400;
    let diskQueue: TranscriptCheckpointInfo[] = [];
    let currentDisk: TranscriptCheckpointInfo = {
      checkpointCount: 0,
      plannerCount: 0,
      compactedAfterLastPlanner: false,
      lastCheckpointOutputTokens: 0,
      estimatedPostCheckpointContext: 0,
      lastPlannerContext: 0,
      firstPlannerContext: 18_000,
      lastModel: 'gemini-4-neon-xhigh',
    };
    let diskMetrics: SessionMetrics | null = null;

    const bridge = new AgyPluginBridge({
      getConfig: () => ({
        defaultModel: 'gemini-4-neon-xhigh',
        defaultEffort: 'default',
        defaultMode: 'turbo',
        localPermission: 'turbo',
        allowedCommands: [],
        autoCompactEnabled: true,
        nonBlockingPostTurnCompact: false,
        autoCompactThresholdK: thresholdK,
      }),
      quota,
      emit: (ev) => events.push(ev),
      resolveBinary: () => binPath,
      inspectTranscript: () => {
        if (diskQueue.length > 0) {
          currentDisk = diskQueue.shift()!;
        }
        return currentDisk;
      },
      analyzeSession: () => diskMetrics,
      persistSideEffects: false,
      idleTtlMs: 0,
    });

    try {
      // Case A: usage_update.used is 401K (399K ctx + 2K out), while fresh disk PLANNER_RESPONSE
      // advances plannerCount 0 -> 1 with lastPlannerContext=399K (< 400K) -> NO compact!
      diskQueue = [
        { ...currentDisk, plannerCount: 0, lastPlannerContext: 0, estimatedPostCheckpointContext: 0 },
        { ...currentDisk, plannerCount: 1, lastPlannerContext: 399_000, estimatedPostCheckpointContext: 399_000 },
      ];
      await bridge.sendPrompt({
        tabSessionId: 'tab-disk-1',
        agyConversationId: null,
        prompt: 'HEAVY_401000',
        cwd: tmpDir,
        model: 'gemini-4-neon-xhigh',
        effort: '',
        mode: 'turbo',
      });
      await waitFor(() => events.find((e) => e.type === 'done' && e.tabSessionId === 'tab-disk-1'));
      assert.equal(
        events.some((e) => e.type === 'turn_state' && e.tabSessionId === 'tab-disk-1' && e.phase === 'compacting'),
        false,
        'fresh disk PLANNER_RESPONSE (399K) must win over usage_update (401K with output tokens)'
      );

      // Case B: Turn pushes context to 420K under 500K threshold, then disk drops to 35K after a
      // mid-turn native checkpoint + follow-up planner. When threshold is lowered back to 400K,
      // hydrateBindingCompactionState must drop lastObservedContextTokens from 420K to 35K (no Math.max stickiness).
      thresholdK = 500;
      diskQueue = [
        { ...currentDisk, plannerCount: 1, lastPlannerContext: 399_000, estimatedPostCheckpointContext: 399_000 },
        { ...currentDisk, plannerCount: 2, lastPlannerContext: 420_000, estimatedPostCheckpointContext: 420_000 },
      ];
      const doneBeforeB1 = events.filter((e) => e.type === 'done' && e.tabSessionId === 'tab-disk-1').length;
      await bridge.sendPrompt({
        tabSessionId: 'tab-disk-1',
        agyConversationId: null,
        prompt: 'HEAVY_420000',
        cwd: tmpDir,
        model: 'gemini-4-neon-xhigh',
        effort: '',
        mode: 'turbo',
      });
      await waitFor(() =>
        events.filter((e) => e.type === 'done' && e.tabSessionId === 'tab-disk-1').length > doneBeforeB1
          ? true
          : undefined
      );

      thresholdK = 400;
      diskQueue = [
        {
          ...currentDisk,
          checkpointCount: 1,
          plannerCount: 3,
          compactedAfterLastPlanner: false,
          lastPlannerContext: 35_000,
          estimatedPostCheckpointContext: 35_000,
        },
        {
          ...currentDisk,
          checkpointCount: 1,
          plannerCount: 4,
          compactedAfterLastPlanner: false,
          lastPlannerContext: 38_000,
          estimatedPostCheckpointContext: 38_000,
        },
      ];
      const doneBeforeB2 = events.filter((e) => e.type === 'done' && e.tabSessionId === 'tab-disk-1').length;
      await bridge.sendPrompt({
        tabSessionId: 'tab-disk-1',
        agyConversationId: null,
        prompt: 'normal question after native compact',
        cwd: tmpDir,
        model: 'gemini-4-neon-xhigh',
        effort: '',
        mode: 'turbo',
      });
      await waitFor(() =>
        events.filter((e) => e.type === 'done' && e.tabSessionId === 'tab-disk-1').length > doneBeforeB2
          ? true
          : undefined
      );
      assert.equal(
        events.some((e) => e.type === 'turn_state' && e.tabSessionId === 'tab-disk-1' && e.phase === 'compacting'),
        false,
        'hydrateBindingCompactionState must lower lastObservedContextTokens when disk dropped from 420K to 35K'
      );

      // Case C: Real transcript exists on disk, reaches 420K, /compact runs, but NO CHECKPOINT is written on disk
      // -> must NOT false-succeed via silentCompactAck!
      diskQueue = [
        {
          ...currentDisk,
          checkpointCount: 1,
          plannerCount: 4,
          compactedAfterLastPlanner: false,
          lastPlannerContext: 38_000,
          estimatedPostCheckpointContext: 38_000,
        },
        {
          ...currentDisk,
          checkpointCount: 1,
          plannerCount: 5,
          compactedAfterLastPlanner: false,
          lastPlannerContext: 420_000,
          estimatedPostCheckpointContext: 420_000,
        },
      ];
      const doneBeforeC = events.filter((e) => e.type === 'done' && e.tabSessionId === 'tab-disk-1').length;
      await bridge.sendPrompt({
        tabSessionId: 'tab-disk-1',
        agyConversationId: null,
        prompt: 'HEAVY_420000',
        cwd: tmpDir,
        model: 'gemini-4-neon-xhigh',
        effort: '',
        mode: 'turbo',
      });
      await waitFor(
        () =>
          events.filter((e) => e.type === 'done' && e.tabSessionId === 'tab-disk-1').length > doneBeforeC
            ? true
            : undefined,
        5000
      );
      assert.equal(
        events.some(
          (e) => e.type === 'notice' && e.tabSessionId === 'tab-disk-1' && e.level === 'info' && e.text.includes('자동 압축되었습니다')
        ),
        false,
        'silentCompactAck must not false-succeed when transcript exists on disk without a new CHECKPOINT'
      );
      assert.ok(
        events.some(
          (e) => e.type === 'notice' && e.tabSessionId === 'tab-disk-1' && e.level === 'warn' && e.text.includes('건너뛰었습니다')
        ),
        'missing disk CHECKPOINT must surface warning notice instead of fake success'
      );

      // Case D: Stale pre-compact metrics must NOT overwrite post-compact usage_delta when disk has not flushed CHECKPOINT into metrics yet
      let inspectCount = 0;
      const events2: AgyEvent[] = [];
      const staleMetrics: SessionMetrics = {
        conversationId: 'compact-sess-1',
        model: 'gemini-4-neon-xhigh',
        invocations: 5,
        currentContext: 420_000,
        contextWindow: 1_048_576,
        usedPct: 40.1,
        lastCacheRead: 400_000,
        lastInputTokens: 20_000,
        lastCacheHitPct: 95.2,
        lastCallAt: Date.now(),
        lastTurnTokens: 25_000,
        lastTurnCalls: 2,
        lastTurnOutput: 500,
        tokPerSec: 80,
        sessionCumulative: 800_000,
        overallCacheHitPct: 92,
        toolDeltas: [],
        recentTurns: [
          {
            invocation: 5,
            contextAtCall: 420_000,
            cacheHitPct: 95.2,
            outputTokens: 500,
            tokPerSec: 80,
            compacted: false,
            cacheMiss: false,
          },
        ],
        quotaBuckets: [],
        quotaUpdatedAt: null,
      };
      const bridge2 = new AgyPluginBridge({
        getConfig: () => ({
          defaultModel: 'gemini-4-neon-xhigh',
          defaultEffort: 'default',
          defaultMode: 'turbo',
          localPermission: 'turbo',
          allowedCommands: [],
          autoCompactEnabled: true,
          nonBlockingPostTurnCompact: false,
          autoCompactThresholdK: 400,
        }),
        quota,
        emit: (ev) => events2.push(ev),
        resolveBinary: () => binPath,
        inspectTranscript: () => {
          inspectCount += 1;
          // Appear compacted once post-turn `/compact` polls disk
          if (inspectCount >= 4) {
            return {
              checkpointCount: 1,
              plannerCount: 5,
              compactedAfterLastPlanner: true,
              lastCheckpointOutputTokens: 5_000,
              estimatedPostCheckpointContext: 23_000,
              lastPlannerContext: 420_000,
              firstPlannerContext: 18_000,
              lastModel: 'gemini-4-neon-xhigh',
            };
          }
          return {
            checkpointCount: 0,
            plannerCount: inspectCount === 1 ? 4 : 5,
            compactedAfterLastPlanner: false,
            lastCheckpointOutputTokens: 0,
            estimatedPostCheckpointContext: 420_000,
            lastPlannerContext: 420_000,
            firstPlannerContext: 18_000,
            lastModel: 'gemini-4-neon-xhigh',
          };
        },
        analyzeSession: () => staleMetrics,
        persistSideEffects: false,
        idleTtlMs: 0,
      });
      try {
        await bridge2.sendPrompt({
          tabSessionId: 'tab-stale-1',
          agyConversationId: null,
          prompt: 'HEAVY_420000',
          cwd: tmpDir,
          model: 'gemini-4-neon-xhigh',
          effort: '',
          mode: 'turbo',
        });
        await waitFor(() => events2.find((e) => e.type === 'done' && e.tabSessionId === 'tab-stale-1'));
        assert.equal(
          events2.some((e) => e.type === 'metrics' && e.metrics.currentContext === 420_000),
          false,
          'stale pre-compact metrics (420K) must be suppressed once compaction has lowered HUD usage'
        );
      } finally {
        bridge2.dispose();
      }
      assert.ok(fs.existsSync(logPath));
    } finally {
      bridge.dispose();
      quota.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('settles cancelled pre_turn auto-compact timeout without unhandled rejections and delivers the user prompt', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-autocompact-pre-timeout-'));
    const { binPath } = writeFakeCompactAgyBinary(tmpDir, {
      compactDelayMs: 250,
      rejectCompactOnCancel: true,
    });
    const events: AgyEvent[] = [];
    const quota = new AgyQuotaService();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    let thresholdK = 500;
    const bridge = new AgyPluginBridge({
      getConfig: () => ({
        defaultModel: 'gemini-4-neon-xhigh',
        defaultEffort: 'default',
        defaultMode: 'turbo',
        localPermission: 'turbo',
        allowedCommands: [],
        autoCompactEnabled: true,
        nonBlockingPostTurnCompact: false,
        autoCompactThresholdK: thresholdK,
      }),
      quota,
      emit: (ev) => events.push(ev),
      resolveBinary: () => binPath,
      persistSideEffects: false,
      idleTtlMs: 0,
      autoCompactTimeoutMs: 40,
    });

    try {
      // Turn 1 builds context to 420K under 500K threshold
      await bridge.sendPrompt({
        tabSessionId: 'tab-pre-to-1',
        agyConversationId: null,
        prompt: 'HEAVY_420000',
        cwd: tmpDir,
        model: 'gemini-4-neon-xhigh',
        effort: '',
        mode: 'turbo',
      });
      await waitFor(() => events.find((e) => e.type === 'done' && e.tabSessionId === 'tab-pre-to-1'));

      // Lower threshold to 400K -> pre_turn compact times out at 40ms, rejects on cancel at +25ms, then delivers prompt
      thresholdK = 400;
      const doneBefore = events.filter((e) => e.type === 'done' && e.tabSessionId === 'tab-pre-to-1').length;
      await bridge.sendPrompt({
        tabSessionId: 'tab-pre-to-1',
        agyConversationId: null,
        prompt: 'after-pre-timeout',
        cwd: tmpDir,
        model: 'gemini-4-neon-xhigh',
        effort: '',
        mode: 'turbo',
      });
      await waitFor(() =>
        events.filter((e) => e.type === 'done' && e.tabSessionId === 'tab-pre-to-1').length > doneBefore
          ? true
          : undefined
      );
      await new Promise<void>((resolve) => setTimeout(resolve, 60));

      assert.equal(unhandled.length, 0, 'cancelled compact RPC rejection must never become unhandledRejection');
      const joinedText = events
        .filter((e): e is Extract<AgyEvent, { type: 'text_delta' }> => e.type === 'text_delta')
        .map((e) => e.delta)
        .join('');
      assert.ok(joinedText.includes('reply:after-pre-timeout'), 'user prompt must still be delivered after pre_turn timeout');
      assert.ok(
        events.some((e) => e.type === 'focus_update' && e.focus === '메시지 처리 중…'),
        'focus banner must clear compacting text when pre_turn compact is skipped'
      );
    } finally {
      process.off('unhandledRejection', onUnhandled);
      bridge.dispose();
      quota.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('classifies TokenBarWidget post-compact HUD state as compacted instead of false red cache-broken', () => {
    const baseMetrics: SessionMetrics = {
      conversationId: 'c1',
      model: 'gemini-4-neon-xhigh',
      invocations: 8,
      currentContext: 22_000,
      contextWindow: 1_048_576,
      usedPct: 2.1,
      lastCacheRead: 0,
      lastInputTokens: 22_000,
      lastCacheHitPct: 0,
      lastCallAt: Date.now(),
      lastTurnTokens: 22_000,
      lastTurnCalls: 1,
      lastTurnOutput: 5_000,
      tokPerSec: null,
      sessionCumulative: 350_000,
      overallCacheHitPct: 88,
      toolDeltas: [],
      recentTurns: [],
      quotaBuckets: [],
      quotaUpdatedAt: null,
    };

    // Immediately after agy CHECKPOINT (0% cache hit, compacted: true, cacheMiss: false)
    assert.deepEqual(
      resolveTokenBarCacheStatus({
        ...baseMetrics,
        recentTurns: [
          {
            invocation: 9,
            contextAtCall: 22_000,
            cacheHitPct: 0,
            outputTokens: 5_000,
            tokPerSec: null,
            compacted: true,
            cacheMiss: false,
          },
        ],
      }),
      { justCompacted: true, cacheBroken: false }
    );

    // Claude/Codex post-compact turn where both compacted and cacheMiss are set
    assert.deepEqual(
      resolveTokenBarCacheStatus({
        ...baseMetrics,
        recentTurns: [
          {
            invocation: 9,
            contextAtCall: 22_000,
            cacheHitPct: 5,
            outputTokens: 500,
            tokPerSec: 60,
            compacted: true,
            cacheMiss: true,
          },
        ],
      }),
      { justCompacted: true, cacheBroken: false }
    );

    // Genuine uncompacted cache break must still warn
    assert.deepEqual(
      resolveTokenBarCacheStatus({
        ...baseMetrics,
        currentContext: 80_000,
        recentTurns: [
          {
            invocation: 9,
            contextAtCall: 80_000,
            cacheHitPct: 4,
            outputTokens: 400,
            tokPerSec: 70,
            compacted: false,
            cacheMiss: true,
          },
        ],
      }),
      { justCompacted: false, cacheBroken: true }
    );
  });
});



describe('Modern AGY maintenance with fake ACP', () => {
  function setup(t: import('node:test').TestContext, config: Record<string, unknown> = {}, compactDelayMs = 20,
    fixture: NonNullable<Parameters<typeof writeFakeCompactAgyBinary>[1]> & {
      idleTtlMs?: number; disk?: TranscriptCheckpointInfo; onInspect?: () => void;
    } = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-maintenance-'));
    const { binPath, logPath } = writeFakeCompactAgyBinary(dir, { compactDelayMs, rejectCompactOnCancel: true, ...fixture });
    const events: AgyEvent[] = [];
    const model = 'gemini-4-neon-xhigh';
    const tabSessionId = 'tab-maintenance';
    const bridge = new AgyPluginBridge({
      getConfig: () => ({
        defaultModel: model, defaultEffort: 'default', defaultMode: 'turbo',
        localPermission: 'turbo', allowedCommands: [], ...config,
      }),
      emit: ev => events.push(ev),
      quota: { getCachedSnapshot: () => ({ buckets: [], updatedAt: null }) } as unknown as AgyQuotaService,
      resolveBinary: () => binPath,
      inspectTranscript: () => { fixture.onInspect?.(); return fixture.disk ?? null; },
      analyzeSession: () => null,
      persistSideEffects: false,
      idleTtlMs: fixture.idleTtlMs ?? 0,
      isAppOnlySession: id => isAgyAppOnlySession(id, dir),
      recoveryDelayMs: 1,
    });
    t.after(() => {
      bridge.dispose();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const request = (prompt: string, externalSessionId?: string, addDirs?: string[]) => bridge.sendPrompt({
      tabSessionId, agyConversationId: null, externalSessionId, prompt, cwd: dir, model, effort: '', mode: 'turbo', addDirs,
    });
    const send = async (prompt: string) => {
      const res = await request(prompt);
      assert.equal(res.ok, true, res.error);
    };
    const records = () => !fs.existsSync(logPath) ? [] : fs.readFileSync(logPath, 'utf8')
      .split('\n').slice(0, -1).filter(Boolean).map(line => JSON.parse(line));
    const calls = () => records().filter(r => r.event === 'rpc_in').map(r => r.msg);
    const prompts = () => calls().filter(call => call.method === 'session/prompt');
    const metrics = () => events.filter((e): e is Extract<AgyEvent, { type: 'metrics' }> => e.type === 'metrics')
      .at(-1)?.metrics;
    const releaseCancel = () => fs.writeFileSync(logPath + '.release', '');
    return { bridge, events, tabSessionId, send, calls, prompts, metrics, request, dir, records, releaseCancel };
  }

  it('finishes the visible turn first, cancels one background compact and delivers the next prompt once', async t => {
    const { events, send, calls, prompts, metrics, records } = setup(t, {}, 15_000);
    await send('HEAVY_418000');
    await waitFor(() => prompts()[1]);
    assert.equal(metrics()?.compactRecoveryState, 'post_turn_compacting');
    assert.equal(events.filter(e => e.type === 'done').length, 1);
    assert.equal(metrics()?.autoCompactThreshold, 400_000);
    await send('typed during background');
    await waitFor(() => events.filter(e => e.type === 'done')[1]);
    const ordered = calls().filter(c => c.method === 'session/prompt' || c.method === 'session/cancel')
      .map(c => c.method === 'session/cancel' ? 'cancel' : c.params.prompt[0].text);
    assert.deepEqual(ordered, ['HEAVY_418000', '/compact', 'cancel', 'typed during background']);
    const wire = records();
    const ack = wire.findIndex(r => r.event === 'cancel_ack' && r.id === prompts()[1].id);
    assert.ok(ack >= 0 && ack < wire.findIndex(r => r.msg?.id === prompts()[2].id));
    assert.deepEqual(prompts()[2].params.prompt, [{ type: 'text', text: 'typed during background' }]);
    assert.equal(new Set(prompts().map(c => c.params.sessionId)).size, 1);
    assert.equal(events.some(e => e.type === 'turn_state' && ['compacting', 'compacted'].includes(e.phase)), false);
    assert.equal(events.filter(e => e.type === 'done').length, 2);
  });

  it('recovers from an overflow on the same session and cancels an exact five-hour reservation only', async t => {
    const { bridge, send, events, prompts, metrics, tabSessionId } = setup(t);
    await send('MOCK_OVERFLOW');
    await waitFor(() => prompts()[2]);
    const sent = prompts();
    assert.equal(new Set(sent.map(c => c.params.sessionId)).size, 1);
    assert.equal(sent[1].params.prompt[0].text, '/compact');
    assert.deepEqual(sent[2].params.prompt, [{ type: 'text', text: CONTEXT_CONTINUE_MESSAGE }]);
    await waitFor(() => events.find(e => e.type === 'done' && e.exitCode === 0));
    await send('MOCK_FIVE_HOUR');
    const at = await waitFor(() => metrics()?.limitAutoResumeAt || undefined);
    assert.ok(at > Date.now() + 90_000);
    bridge.cancelAutoResume(tabSessionId, at + 1);
    assert.equal(metrics()?.limitAutoResumeAt, at);
    bridge.cancelAutoResume(tabSessionId, at);
    assert.equal(metrics()?.limitAutoResumeAt, null);
    assert.equal(prompts().length, 4);
  });

  it('resumes an eligible five-hour rejection once after the reset, on its original ACP session', async t => {
    const { send, prompts, metrics } = setup(t);
    // The fake ACP has its own wall clock, so use a real timer for IPC polling.
    const delay = setTimeout;
    const wallNow = Date.now;
    const now = wallNow();
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
    await send('MOCK_FIVE_HOUR');
    while (!metrics()?.limitAutoResumeAt) {
      assert.ok(wallNow() - now < 3000, 'reservation was not published');
      await new Promise<void>(resolve => delay(resolve, 10));
    }
    const at = metrics()!.limitAutoResumeAt!;
    assert.ok(at > now + 190_000);
    t.mock.timers.tick(at - now - 1);
    assert.equal(prompts().length, 1);
    t.mock.timers.tick(1);
    t.mock.timers.reset();
    await waitFor(() => prompts()[1]);
    const sent = prompts();
    assert.equal(sent.length, 2);
    assert.equal(sent[1].params.sessionId, sent[0].params.sessionId);
    assert.match(sent[1].params.prompt[0].text, /please continue/i);
    assert.equal(metrics()?.limitAutoResumeAt, null);
  });

  it('ignores legacy rollover at 80% and compacts in place without adding a restore block', async t => {
    const { events, send, calls, prompts, metrics } = setup(t, {
      precomputeRolloverEnabled: true,
      autoCompactThresholdK: 400,
    });
    assert.equal(AGENT_AGY_MANIFEST.configSchema?.some(f => f.key === 'precomputeRolloverEnabled'), false);
    await send('HEAVY_330000');
    await waitFor(() => events.find(e => e.type === 'done'));
    assert.equal(prompts().length, 1);
    assert.equal(calls().filter(c => c.method === 'session/new').length, 1);
    await send('HEAVY_410000');
    await waitFor(() => metrics()?.compactRecoveryState === 'idle' && prompts().length === 3 ? true : undefined);
    await send('했다');
    await waitFor(() => events.filter(e => e.type === 'done')[2]);
    assert.deepEqual(prompts().map(c => c.params.prompt),
      ['HEAVY_330000', 'HEAVY_410000', '/compact', '했다'].map(text => [{ type: 'text', text }]));
    assert.ok(prompts().every(c => c.params.sessionId === 'compact-sess-1'));
    assert.equal(calls().filter(c => c.method === 'session/new').length, 1);
    assert.equal(calls().some(c => c.method === 'session/close'), false);
    assert.equal(events.some(e => e.type === 'session_init' && e.agyConversationId !== 'compact-sess-1'), false);
  });

  it('keeps each short reply byte-for-byte after native manual compaction on a resumed session', async t => {
    const { request, send, calls, events, prompts } = setup(t);
    assert.equal((await request('대화 이력을 유지하고 회귀 테스트를 실행해 줘', 'eb50ea26')).ok, true);
    await waitFor(() => events.find(e => e.type === 'done'));
    await send('/compact');
    await waitFor(() => events.filter(e => e.type === 'done')[1]);
    assert.ok(events.some(e => e.type === 'text_delta' && e.delta.includes('컨텍스트가 압축되었습니다')));
    await send('ㅇ');
    await waitFor(() => events.filter(e => e.type === 'done')[2]);
    await send('했다');
    await waitFor(() => events.filter(e => e.type === 'done')[3]);
    assert.deepEqual(prompts().slice(1).map(c => c.params.prompt),
      ['/compact', 'ㅇ', '했다'].map(text => [{ type: 'text', text }]));
    assert.ok(prompts().every(c => c.params.sessionId === 'eb50ea26'));
    assert.equal(calls().some(c => c.method === 'session/new'), false);
  });

  it('sends only native /compact even when ACP advertises optional input', async t => {
    const { events, send, prompts } = setup(t, { nonBlockingPostTurnCompact: false }, 20, { advertiseCompactInput: true });
    await send('HEAVY_418000');
    await waitFor(() => events.find(e => e.type === 'done'));
    assert.ok(events.some(e => e.type === 'commands_update' && e.commands.some(c => c.name === 'compact')));
    await send('/compact focus on tests');
    await waitFor(() => events.filter(e => e.type === 'done')[1]);
    await send('ㅇ');
    await waitFor(() => events.filter(e => e.type === 'done')[2]);
    assert.deepEqual(prompts().map(c => c.params.prompt),
      ['HEAVY_418000', '/compact', '/compact', 'ㅇ'].map(text => [{ type: 'text', text }]));
  });

  for (const resume of ['missing', 'mismatch', 'locked'] as const) {
    it('protects the requested session on resume failure: ' + resume, async t => {
      const { events, request, calls, prompts, tabSessionId } = setup(t, {}, 20, { resume });
      const result = await request('했다', '0116639a');
      assert.equal(result.ok, false);
      assert.match(result.error ?? '', /[가-힣]/);
      assert.ok(events.some(e => e.type === 'notice' && e.tabSessionId === tabSessionId &&
        (e.level === 'warn' || e.level === 'error') && /[가-힣]/.test(e.text)));
      assert.equal(events.some(e => e.type === 'session_init' || (e.type === 'done' && e.sessionInvalidated)), false);
      assert.deepEqual(calls().filter(c => c.method === 'session/resume').map(c => c.params.sessionId),
        Array(resume === 'locked' ? 2 : 1).fill('0116639a'));
      if (resume === 'missing') {
        assert.equal((await request('ㅇ')).ok, false);
        assert.deepEqual(calls().filter(c => c.method === 'session/resume').map(c => c.params.sessionId),
          ['0116639a', '0116639a']);
      }
      assert.equal(calls().some(c => c.method === 'session/new'), false);
      assert.equal(prompts().length, 0);
    });
  }

  it('retries a transient lock only once and delivers the exact message to the requested session', async t => {
    const { events, calls, request, prompts } = setup(t, {}, 20, { resume: 'locked-once' });
    assert.equal((await request('ㅇ', '0116639a')).ok, true);
    await waitFor(() => events.find(e => e.type === 'done'));
    assert.deepEqual(calls().filter(c => c.method === 'session/resume').map(c => c.params.sessionId),
      ['0116639a', '0116639a']);
    assert.equal(calls().some(c => c.method === 'session/new'), false);
    assert.deepEqual(prompts().map(c => c.params), [{ sessionId: '0116639a', prompt: [{ type: 'text', text: 'ㅇ' }] }]);
  });

  it('retains the original ID after the active ACP writer is invalidated', async t => {
    const { request, send, calls, events, prompts } = setup(t);
    assert.equal((await request('MOCK_INVALIDATED', '0116639a')).ok, true);
    const done = await waitFor(() => events.find(e => e.type === 'done'));
    assert.equal(done.errorClass, 'session_invalidated');
    assert.notEqual(done.sessionInvalidated, true);
    assert.ok(events.some(e => e.type === 'notice' && e.level !== 'info'));
    await send('retry intentionally');
    await waitFor(() => events.filter(e => e.type === 'done')[1]);
    assert.deepEqual(calls().filter(c => c.method === 'session/resume').map(c => c.params.sessionId),
      ['0116639a', '0116639a']);
    assert.deepEqual(prompts().map(c => c.params.sessionId), ['0116639a', '0116639a']);
    assert.equal(calls().some(c => c.method === 'session/new'), false);
  });

  it('rejects a second sender while the first tab is acquiring the same session', async t => {
    const { request, calls, events, prompts, bridge, dir } = setup(t);
    const pending = request('first', '0116639a');
    const second = () => bridge.sendPrompt({
      tabSessionId: 'second-tab', externalSessionId: '0116639a', agyConversationId: null,
      prompt: 'must not leak', cwd: dir, model: 'gemini-4-neon-xhigh', effort: '', mode: 'turbo',
    });
    assert.equal((await second()).ok, false);
    assert.equal((await pending).ok, true);
    await waitFor(() => events.find(e => e.type === 'done'));
    assert.equal((await second()).ok, false);
    assert.equal(calls().filter(c => c.method === 'session/resume').length, 1);
    assert.deepEqual(prompts().map(c => c.params.prompt[0].text), ['first']);
  });

  for (const action of ['close', 'cancel']) {
    it('does not retry, create or send after ' + action + ' during resume backoff', async t => {
      const { request, calls, bridge, tabSessionId, events } = setup(t, {}, 20, { resume: 'locked-once' });
      const pending = request('ㅇ', '0116639a');
      await waitFor(() => calls().find(c => c.method === 'session/resume'));
      if (action === 'close') await bridge.closeSession(tabSessionId);
      else bridge.cancelTurn(tabSessionId);
      assert.equal((await pending).ok, false);
      assert.equal(calls().filter(c => c.method === 'session/resume').length, 1);
      assert.equal(calls().some(c => c.method === 'session/new' || c.method === 'session/prompt'), false);
      assert.equal(events.some(e => e.type === 'session_init'), false);
    });
  }

  it('does not silently revert to session A after legacy agyConversationId switches to missing session B', async t => {
    const { request, calls, prompts, bridge, tabSessionId, dir, events, send } = setup(t, {}, 20, { resume: 'missing' });
    await send('session A');
    await waitFor(() => events.find(e => e.type === 'done'));
    const result = await bridge.sendPrompt({
      tabSessionId, agyConversationId: 'session-B', prompt: 'session B', cwd: dir,
      model: 'gemini-4-neon-xhigh', effort: '', mode: 'turbo',
    });
    assert.equal(result.ok, false);
    assert.equal((await request('ㅇ')).ok, false);
    assert.deepEqual(calls().filter(c => c.method === 'session/resume').map(c => c.params.sessionId),
      ['session-B', 'session-B']);
    assert.deepEqual(prompts().map(c => c.params.prompt[0].text), ['session A']);
    assert.equal(calls().filter(c => c.method === 'session/new').length, 1);
  });

  it('keeps the strict sandbox session when only additional directories change', async t => {
    const { calls, prompts, bridge, tabSessionId, dir, events } = setup(t);
    const extra = path.join(dir, 'sandbox-extra');
    fs.mkdirSync(extra);
    const strict = (prompt: string, addDirs: string[]) => bridge.sendPrompt({
      tabSessionId, agyConversationId: null, prompt, cwd: dir, addDirs,
      model: 'gemini-4-neon-xhigh', effort: '', mode: 'strict',
    });
    assert.equal((await strict('sandbox', [])).ok, true);
    await waitFor(() => events.find(e => e.type === 'done'));
    assert.equal((await strict('same conversation', [extra])).ok, true);
    await waitFor(() => events.filter(e => e.type === 'done')[1]);
    assert.equal(calls().filter(c => c.method === 'session/new').length, 1);
    const resumes = calls().filter(c => c.method === 'session/resume');
    assert.equal(resumes.length, 1);
    assert.deepEqual(resumes[0].params.additionalDirectories, [extra]);
    assert.deepEqual(prompts().map(c => c.params.sessionId), ['compact-sess-1', 'compact-sess-1']);
  });

  it('blocks steering between the pre-turn compact RPC reply and checkpoint confirmation', async t => {
    const disk = {
      checkpointCount: 1, plannerCount: 3, compactedAfterLastPlanner: false,
      lastCheckpointOutputTokens: 4000, estimatedPostCheckpointContext: 20_000,
      lastPlannerContext: 410_000, firstPlannerContext: 12_000, lastModel: 'gemini-4-neon-xhigh',
    };
    let checking = false;
    const { send, events, bridge, tabSessionId, dir, prompts } = setup(t, {}, 20, {
      disk,
      onInspect: () => {
        if (prompts().length === 1) checking = true;
      },
    });
    await send('original');
    await waitFor(() => checking ? true : undefined);
    const result = await bridge.sendPrompt({
      tabSessionId, agyConversationId: null, prompt: 'out-of-order steer', cwd: dir,
      model: 'gemini-4-neon-xhigh', effort: '', mode: 'turbo', deliveryMode: 'steer',
    });
    assert.equal(result.ok, false);
    assert.equal(result.steerRefused, 'not_steerable');
    assert.deepEqual(prompts().map(c => c.params.prompt[0].text), ['/compact']);
    disk.checkpointCount++;
    disk.compactedAfterLastPlanner = true;
    await waitFor(() => events.find(e => e.type === 'done'));
    assert.deepEqual(prompts().map(c => c.params.prompt[0].text), ['/compact', 'original']);
  });

  it('does not treat an unchanged old checkpoint as a successful manual compact', async t => {
    const { send, events, prompts } = setup(t, {}, 20, { disk: {
      checkpointCount: 2, plannerCount: 3, compactedAfterLastPlanner: true,
      lastCheckpointOutputTokens: 4000, estimatedPostCheckpointContext: 20_000,
      lastPlannerContext: 415_000, firstPlannerContext: 12_000, lastModel: 'gemini-4-neon-xhigh',
    } });
    await send('/compact');
    await waitFor(() => events.find(e => e.type === 'done'));
    assert.equal(events.some(e => e.type === 'turn_state' && e.phase === 'compacted'), false);
    assert.equal(events.some(e => e.type === 'text_delta' && e.delta.includes('컨텍스트가 압축되었습니다')), false);
    assert.ok(events.some(e => e.type === 'notice' && e.level !== 'info'));
    await send('했다');
    await waitFor(() => events.filter(e => e.type === 'done')[1]);
    assert.deepEqual(prompts().map(c => c.params.prompt), ['/compact', '했다'].map(text => [{ type: 'text', text }]));
  });

  it('rejects an App-only session before connecting ACP or mutating the desktop file', async t => {
    const { request, dir, calls, events } = setup(t);
    const app = path.join(dir, '.gemini', 'antigravity', 'conversations');
    fs.mkdirSync(app, { recursive: true });
    const db = path.join(app, '0116639a.db');
    fs.writeFileSync(db, 'fixture');
    const result = await request('ㅇ', '0116639a');
    assert.equal(result.ok, false);
    assert.match(result.error ?? '', /데스크톱 앱/);
    const again = await request('했다');
    assert.equal(again.ok, false);
    assert.match(again.error ?? '', /데스크톱 앱/);
    assert.ok(events.some(e => e.type === 'notice' && e.level !== 'info' && /데스크톱 앱/.test(e.text)));
    assert.equal(events.some(e => e.type === 'session_init'), false);
    assert.deepEqual(calls(), []);
    assert.equal(fs.readFileSync(db, 'utf8'), 'fixture');
    assert.deepEqual(fs.readdirSync(app), ['0116639a.db']);
  });

  for (const cause of ['idle eviction', 'configuration change']) {
    it('preserves the previous ID on repeated implicit resume failures after ' + cause, async t => {
      const evict = cause === 'idle eviction';
      const { bridge, events, request, calls, prompts, send, dir } = setup(t, {}, 20,
        { resume: 'missing', idleTtlMs: evict ? 50 : 0 });
      await send('initial goal');
      await waitFor(() => events.find(e => e.type === 'done'));
      if (evict) await waitFor(() => bridge.getActiveBindingCount() === 0 ? true : undefined);
      const extra = path.join(dir, 'additional');
      fs.mkdirSync(extra);
      for (const reply of ['ㅇ', '했다']) {
        const result = await request(reply, undefined, evict ? undefined : [extra]);
        assert.equal(result.ok, false);
      }
      assert.equal(calls().filter(c => c.method === 'session/new').length, 1);
      assert.deepEqual(calls().filter(c => c.method === 'session/resume').map(c => c.params.sessionId),
        ['compact-sess-1', 'compact-sess-1']);
      assert.equal(prompts().length, 1);
      assert.equal(events.some(e => e.type === 'session_init' && e.agyConversationId !== 'compact-sess-1'), false);
    });
  }

  it('blocks overlap when the cancelled compact RPC has not settled by the drain deadline', async t => {
    const { request, send, prompts, calls, records, events, releaseCancel } = setup(t, {}, 15_000, { holdCancellation: true });
    await send('HEAVY_418000');
    await waitFor(() => prompts()[1]);
    const result = await request('must not overlap');
    assert.equal(result.ok, false);
    assert.ok(result.error);
    assert.equal((await request('still draining')).ok, false);
    assert.equal(records().some(r => r.event === 'cancel_ack'), false);
    assert.deepEqual(prompts().map(c => c.params.prompt[0].text), ['HEAVY_418000', '/compact']);
    assert.equal(calls().filter(c => c.method === 'session/cancel').length, 1);
    assert.equal(calls().filter(c => c.method === 'session/new').length, 1);
    releaseCancel();
    await waitFor(() => records().find(r => r.event === 'cancel_ack'));
    await new Promise<void>(resolve => setImmediate(resolve));
    await send('safe retry');
    await waitFor(() => events.filter(e => e.type === 'done')[1]);
    assert.deepEqual(prompts().map(c => c.params.prompt[0].text), ['HEAVY_418000', '/compact', 'safe retry']);
    assert.ok(prompts().every(c => c.params.sessionId === 'compact-sess-1'));
  });

  it('lets scheduled idle compaction finish before a shorter daemon TTL, then resumes the same ID', async t => {
    const { send, events, calls, prompts } = setup(t, { idleCompactionEnabled: true, idleCompactionMinutes: 0.002 }, 30, { idleTtlMs: 40 });
    await send('HEAVY_220000');
    await waitFor(() => calls().find(c => c.method === 'session/close'));
    const requests = calls().filter(c => c.method === 'session/prompt' || c.method === 'session/close');
    assert.deepEqual(requests.map(c => c.params.prompt?.[0].text ?? c.method), ['HEAVY_220000', '/compact', 'session/close']);
    assert.ok(events.some(e => e.type === 'usage_delta' && e.used < 40_000));
    await send('했다');
    await waitFor(() => events.filter(e => e.type === 'done')[1]);
    assert.equal(calls().filter(c => c.method === 'session/new').length, 1);
    assert.deepEqual(calls().filter(c => c.method === 'session/resume').map(c => c.params.sessionId), ['compact-sess-1']);
    assert.deepEqual(prompts().at(-1).params.prompt, [{ type: 'text', text: '했다' }]);
  });

  it('executes an idle compact without a second visible turn', async t => {
    const { events, send, prompts } = setup(t, { idleCompactionEnabled: true, idleCompactionMinutes: 0.001 });
    await send('HEAVY_220000');
    await waitFor(() => events.find(e => e.type === 'metrics' && e.metrics.compactRecoveryState === 'idle_compacting'));
    await waitFor(() => events.find(e => e.type === 'usage_delta' && e.used < 40_000));
    assert.deepEqual(prompts().map(c => c.params.prompt[0].text), ['HEAVY_220000', '/compact']);
    assert.equal(events.filter(e => e.type === 'done').length, 1);
  });
});

it('keeps delegated AGY workers off inherited coordinator profiles and tolerates missing lean', () => {
  const profiles = [{ id: 'coordinator' }, { id: 'readonly', isCoordinator: true }, { id: 'lean' }];
  for (const id of ['coordinator', 'readonly']) {
    assert.equal(resolvePromptProfile(undefined, id, true, profiles), 'lean');
    assert.equal(resolvePromptProfile('', id, true, profiles.slice(0, 2)), 'default');
    assert.equal(resolvePromptProfile(undefined, id, false, profiles), id);
  }
  const readonlyLean = [{ id: 'lean', isCoordinator: true }];
  assert.equal(resolvePromptProfile('lean', undefined, true, readonlyLean), 'default');
  assert.equal(resolvePromptProfile('lean', undefined, false, readonlyLean), 'lean');
  assert.equal(resolvePromptProfile('lean', 'coordinator', true, []), 'default');
  assert.equal(resolvePromptProfile('lean', 'coordinator', false, []), null);
});

describe('read-only Neon orchestrator', () => {
  const prefix = 'agy-readonly-orchestrator-neon-';
  const config = {
    defaultModel: 'gemini-4-carbon-high', defaultEffort: 'low', defaultMode: 'auto',
    localPermission: 'auto', allowedCommands: [] as string[],
  } as const;
  const request = {
    tabSessionId: 'ro', agyConversationId: null, prompt: 'TRIGGER_PERMISSIONS',
    model: prefix + 'medium', effort: 'default', mode: 'turbo', orchestrationMode: 'solo',
    cwd: '', agentProfile: 'default',
  } as const;

  it('injects once only for Neon and resolves strictly to Neon tiers', () => {
    const other = [{ value: 'gemini-pro-orchestrator-neon', label: 'Google' }];
    assert.deepEqual(withReadonlyOrchestratorModels(other), other);
    const catalog = withReadonlyOrchestratorModels([{ value: 'gemini-4-neon-high', label: 'Neon' }]);
    assert.equal(catalog.length, 4);
    assert.deepEqual(withReadonlyOrchestratorModels(catalog), catalog);
    for (const bad of [null, undefined, other[0].value, prefix + 'low', prefix + 'carbon-high']) {
      assert.equal(isReadonlyOrchestratorModel(bad), false);
      assert.equal(resolveReadonlyOrchestratorBackendModel(bad), null);
    }
    for (const tier of ['medium', 'high', 'xhigh']) {
      const alias = prefix + tier;
      assert.ok(isReadonlyOrchestratorModel(alias));
      assert.equal(resolveReadonlyOrchestratorBackendModel(alias), 'gemini-4-neon-' + tier);
      assert.equal(resolveModelWithEffort(alias, 'max', config), 'gemini-4-neon-' + tier);
      assert.equal(resolveModelWithEffort(request.model, tier, config), 'gemini-4-neon-' + tier);
    }
  });

  it('promotes solo without reducing worker permission ceilings and strips delegated aliases', () => {
    const parent = normalizeReadonlyOrchestratorPrompt(request);
    assert.equal(parent.mode, 'turbo');
    assert.equal(parent.agentProfile, 'coordinator');
    assert.equal(parent.orchestrationMode, 'efficiency');
    const child = normalizeReadonlyOrchestratorPrompt({
      ...parent, effort: 'xhigh', delegatedFrom: {
        taskId: 'task', parentSessionId: 'parent', parentAdapterId: 'agent-agy',
        parentMode: 'turbo', depth: 1, maxDepth: 2, isUnattended: true,
      },
    });
    assert.equal(child.agentProfile, 'default');
    assert.equal(resolveModelWithEffort(child.model, child.effort, config), 'gemini-4-neon-high');
  });

  it('denies all but reads and internal MCP even in turbo', () => {
    const params = { readonlyCoordinator: true, mode: 'turbo', options: [
      { optionId: 'once', kind: 'allow_once', name: 'Allow once' },
    ] } as const;
    const decide = (toolCall: Record<string, unknown>) => decideAgyPermission({ ...params, toolCall });
    const internal = {
      name: 'call_mcp_tool', title: 'MCP Tool task_status', kind: 'execute',
      rawInput: { ServerName: 'agy-desk-orchestrator', ToolName: 'task_status', Arguments: { taskId: '1' } },
    };
    assert.deepEqual(decide(internal), {
      action: 'auto_approve', optionId: 'once', reason: 'internal_orchestrator_mcp',
    });
    assert.equal(decideAgyPermission({ ...params, options: [], toolCall: internal }).action, 'ask_user');
    assert.equal(decide({ toolCallId: 'interaction_question' }).reason, 'interaction_protected');
    const toolCallId = 'interaction_1';
    for (const name of [undefined, 'ask_question']) {
      assert.deepEqual(decide({ toolCallId, name }), { action: 'ask_user', reason: 'interaction_protected' });
    }
    for (const name of ['read_file', 'grep_search', 'list_resources', 'read_resource']) {
      assert.equal(decide({ name }).action, 'auto_approve');
    }
    for (const call of [
      { title: 'Run mcp_agy-desk-orchestrator_foo', kind: 'edit' },
      { title: 'read_file' }, { title: 'read_file', kind: 'execute' },
      { name: 'call_mcp_tool', title: 'Run mcp_agy-desk-orchestrator_foo' },
      { name: 'call_mcp_tool', rawInput: { ServerName: internal.rawInput.ServerName } },
      { name: 'read_resource', rawInput: { ServerName: 'external' } },
      { name: 'read_file', kind: 'EXECUTE' }, { name: 'read_file', args: { CommandLine: 'echo' } },
      { ...internal, args: { ServerName: 'external' } }, { ...internal, kind: 'edit' },
      { ...internal, title: 'MCP Tool task_cancel' },
      { ...internal, title: 'MCP Tool foo', rawInput: { ...internal.rawInput, ToolName: 'foo' } },
      { toolCallId, name: 'edit_file' }, { toolCallId, kind: 'edit' }, { toolCallId, kind: 'execute' },
      ...['manage_task', 'send_message', 'edit_file', 'write_file', 'run_command', 'bash', 'delete_file', 'unknown'].map(name => ({ name })),
      { name: 'call_mcp_tool', rawInput: { ServerName: 'yeop_yeop' } },
      { name: 'read_file', rawInput: { CommandLine: 'echo hi' } },
      { ...internal, rawInput: { ...internal.rawInput, CommandLine: 'echo hi' } },
      { name: 'bash', title: 'Run mcp_agy-desk-orchestrator_delegate_task' },
    ]) {
      assert.deepEqual(decide(call), { action: 'cancel', reason: 'readonly_coordinator_blocked' });
    }
  });

  it('strips privileged RPC fields and requires a ready coordinator injection', async t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ro-host-'));
    const previous = process.env.AGY_GEMINI_DIR;
    // The host's bundled-plugin resolver expects CommonJS __dirname in this ESM test bundle.
    const disposers: Array<() => void> = [];
    const priorDir = Object.getOwnPropertyDescriptor(globalThis, '__dirname');
    Object.defineProperty(globalThis, '__dirname', { configurable: true, value: home });
    t.after(() => {
      if (priorDir) Object.defineProperty(globalThis, '__dirname', priorDir);
      else Reflect.deleteProperty(globalThis, '__dirname');
      for (const dispose of disposers.reverse()) dispose();
      if (previous === undefined) delete process.env.AGY_GEMINI_DIR;
      else process.env.AGY_GEMINI_DIR = previous;
      fs.rmSync(home, { recursive: true, force: true });
    });
    process.env.AGY_GEMINI_DIR = path.join(home, '.gemini');
    t.mock.method(os, 'homedir', () => home);
    t.mock.method(AgyPluginBridge.prototype, 'warmup', () => {});
    t.mock.method(AgyQuotaService.prototype, 'fetchLiveQuota', async () => ({}));
    const send = t.mock.method(AgyPluginBridge.prototype, 'sendPrompt', async () => ({ ok: true }));
    type Handler = (req: AgentSendPromptRequest) => Promise<AgentSendPromptResult>;
    let rpc!: Handler;
    let available = false;
    const prepare = t.mock.fn((_params: Partial<AgentSendPromptRequest>) => null);
    await agentAgyHostPlugin.activate({
      config: { get: () => config, onChange: () => () => {} },
      scope: { onDispose: (fn: () => void) => disposers.push(fn) },
      host: { onWindowFocus() {}, registerRuntimeAssetProvider() {} },
      services: { provide() {}, get: () => available ? { prepareSessionInjection: prepare } : undefined },
      rpc: { handle(id: string, fn: Handler) { if (id === AGY_RPC.PROMPT_SEND) rpc = fn; } },
    } as never);
    const spoof = { ...request, mcpServers: [], delegatedFrom: {}, systemPromptAppend: 'spoof' } as AgentSendPromptRequest;
    for (available of [false, true]) {
      const result = await rpc(spoof);
      assert.equal(result.ok, false);
      assert.match(result.error ?? '', /오케스트레이터 MCP/);
    }
    assert.equal(send.mock.callCount(), 0);
    const [params] = prepare.mock.calls[0].arguments;
    assert.equal(params.agentProfile, 'coordinator');
    assert.equal(params.model, request.model);
    assert.equal(params.effort, request.effort);
    assert.equal(params.delegatedFrom, undefined);
    await rpc({ ...spoof, model: 'gemini-4-neon-high' });
    const [sent] = send.mock.calls[0].arguments;
    for (const key of ['delegatedFrom', 'mcpServers', 'systemPromptAppend']) assert.ok(!(key in sent));
  });

  it('updates and retains root inbox settings only for the same adapter and cwd', async t => {
    const service = new OrchestratorCoreService({
      adapters: { getAdapters: () => [], getAdapter: () => undefined },
      getConfig: () => ({ enabled: false }), stdioBridgePath: '',
    });
    t.after(() => service.dispose());
    const root = { tabSessionId: 'ro', adapterId: 'agent-agy', cwd: '/root', mode: 'auto' } as const;
    service.prepareSessionInjection({ ...root, agentProfile: 'lean', model: 'old', effort: 'low' });
    service.prepareSessionInjection({ ...root, agentProfile: 'coordinator', model: request.model, effort: 'high' });
    service.prepareSessionInjection(root);
    const contexts = service['sessionContext'];
    assert.equal(contexts.get('ro')?.agentProfile, 'coordinator');
    assert.equal(contexts.get('ro')?.model, request.model);
    assert.equal(contexts.get('ro')?.effort, 'high');
    service.prepareSessionInjection({ ...root, cwd: '/other' });
    assert.equal(contexts.get('ro')?.model, undefined);
    assert.equal(contexts.get('ro')?.effort, undefined);
    assert.equal(contexts.get('ro')?.agentProfile, undefined);
  });

  it('isolates coordinator and ordinary Neon permissions on the same ACP tab', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ro-'));
    const previous = process.env.AGY_GEMINI_DIR;
    const { binPath, logPath } = writeFakeAgyBinary(cwd);
    const events: AgyEvent[] = [];
    const quota = new AgyQuotaService();
    const bridge = new AgyPluginBridge({
      getConfig: () => config, quota, emit: ev => events.push(ev),
      resolveBinary: () => binPath, persistSideEffects: false, appVersion: '0.1.3',
    });
    try {
      process.env.AGY_GEMINI_DIR = cwd;
      ensureCoordinatorAgentProfile({ agentsDir: path.join(cwd, 'agents') });
      for (const model of [request.model, 'gemini-4-neon-medium']) {
        events.length = 0;
        const result = await bridge.sendPrompt({ ...request, model, cwd });
        assert.ok(result.ok, result.error);
        await waitFor(() => events.find(ev => ev.type === 'done'));
      }
      const logs = fs.readFileSync(logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      assert.ok(logs.some(row => row.args?.includes('coordinator')));
      const messages = logs.filter(row => row.msg).map(row => row.msg);
      assert.deepEqual(messages.filter(m => m.method === 'session/set_model').map(m => m.params.modelId),
        ['gemini-4-neon-medium', 'gemini-4-neon-medium']);
      assert.deepEqual(messages.filter(m => m.id === 9002).map(m => m.result.outcome.outcome),
        ['cancelled', 'selected']);
    } finally {
      if (previous === undefined) delete process.env.AGY_GEMINI_DIR;
      else process.env.AGY_GEMINI_DIR = previous;
      bridge.dispose();
      quota.dispose();
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
