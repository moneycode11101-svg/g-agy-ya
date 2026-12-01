import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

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
  buildAcpMcpServers,
  buildAcpSessionMeta,
  compareSemver,
  decideAgyPermission,
  detectAgyTurnFailureNotice,
  filterAgyAvailableCommands,
  isInternalOrchestratorMcpCall,
  keepsTurnOpen,
  matchWithheldAgyCommand,
  parseAgySemver,
  parseInitializeCapabilities,
  selectAllowOnceOption,
  supportsAgyPromptSteering,
} from '../electron/plugins/agent-agy/bridge';
import { AgyQuotaService, buildAgySpawnEnv } from '../electron/plugins/agent-agy/quota';
import { AGENT_AGY_MANIFEST } from '../src/plugins/agent-agy/manifest';
import { ORCHESTRATOR_MCP_SERVER_NAME } from '../src/plugins/agent-orchestrator/types';
import type { AgyEvent, PermissionOption } from '../src/shared/types';
import type { McpServerInjection } from '../src/shared/agentProtocol';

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
        events.find((e) => e.type === 'permission_request' && e.tabSessionId === 'tab-1')
      );
      assert.equal(permEv.type, 'permission_request');
      assert.equal(permEv.request.toolName, 'ask_question');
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
    } finally {
      bridge.dispose();
      quota.dispose();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

