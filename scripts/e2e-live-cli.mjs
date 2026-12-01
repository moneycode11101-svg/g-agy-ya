#!/usr/bin/env node
/**
 * Real-world Live CLI & Cross-Harness Delegation E2E Verification Suite for 제제이야 (agy-desk).
 *
 * Uses ZERO mocked CLIs: directly invokes locally installed `agy` (1.5.20), `claude`, and `codex`
 * against the real `OrchestratorCoreService`, loopback `OrchestratorMcpServer`, and
 * `dist-electron/mcp-stdio-bridge.cjs`.
 *
 * Usage:
 *   node scripts/e2e-live-cli.mjs                 # Run all 4 scenarios
 *   node scripts/e2e-live-cli.mjs --only=s1       # Run only Scenario 1
 *   node scripts/e2e-live-cli.mjs --only=s2,s3    # Run Scenarios 2 & 3
 *   node scripts/e2e-live-cli.mjs --verbose       # Print raw event traces
 */

import * as esbuild from 'esbuild';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STDIO_BRIDGE_PATH = path.join(ROOT, 'dist-electron', 'mcp-stdio-bridge.cjs');

// Parse CLI flags
const args = process.argv.slice(2);
const VERBOSE = args.includes('--verbose');
const onlyArg = args.find((a) => a.startsWith('--only='));
const SELECTED = onlyArg
  ? new Set(
      onlyArg
        .slice('--only='.length)
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    )
  : new Set(['s1', 's2', 's3', 's4']);

function log(msg) {
  const ts = new Date().toISOString().slice(11, 23);
  console.log(`[${ts}] ${msg}`);
}

function vlog(msg) {
  if (VERBOSE) log(`  [trace] ${msg}`);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// ============================================================================
// 1. Bundle real production TS modules into an isolated temp directory
// ============================================================================

async function loadProductionModules(tmpDir) {
  if (!fs.existsSync(STDIO_BRIDGE_PATH)) {
    log('dist-electron/mcp-stdio-bridge.cjs missing — running npm run build:electron');
    const res = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'build-electron.mjs')], {
      cwd: ROOT,
      stdio: 'inherit',
    });
    if (res.status !== 0) {
      throw new Error(`build-electron.mjs failed with status ${res.status}`);
    }
  }

  const nmLink = path.join(tmpDir, 'node_modules');
  if (!fs.existsSync(nmLink)) {
    fs.symlinkSync(path.join(ROOT, 'node_modules'), nmLink, 'dir');
  }
  const bundlePath = path.join(tmpDir, 'prod-exports.cjs');
  const entrySource = `
    export {
      AgyPluginBridge,
      buildAcpMcpServers,
      decideAgyPermission,
      filterAgyAvailableCommands,
      isInternalOrchestratorMcpCall,
      parseInitializeCapabilities,
      supportsAgyPromptSteering,
    } from './electron/plugins/agent-agy/bridge.ts';
    export {
      AgyQuotaService,
      buildAgySpawnEnv,
      resolveAgyBinary,
    } from './electron/plugins/agent-agy/quota.ts';
    export {
      AgyProcessLineage,
      readProcessTable,
    } from './electron/plugins/agent-agy/processLineage.ts';
    export {
      ClaudePluginBridge,
      buildClaudeMcpServersConfig,
    } from './electron/plugins/agent-claude/bridge.ts';
    export { ClaudeQuotaService } from './electron/plugins/agent-claude/quota.ts';
    export {
      detectClaudeCliVersion,
      resolveClaudeBinary,
    } from './electron/plugins/agent-claude/env.ts';
    export {
      CodexPluginBridge,
      buildCodexThreadConfig,
    } from './electron/plugins/agent-codex/bridge.ts';
    export { CodexQuotaService } from './electron/plugins/agent-codex/quota.ts';
    export {
      detectCodexCliVersion,
      resolveCodexBinary,
      resolveCodexHome,
    } from './electron/plugins/agent-codex/rpcClient.ts';
    export {
      DEFAULT_ORCHESTRATOR_CONFIG,
      OrchestratorCoreService,
    } from './electron/plugins/agent-orchestrator/service.ts';
    export { OrchestratorMcpServer } from './electron/plugins/agent-orchestrator/mcpServer.ts';
    export { QuotaRouter } from './electron/plugins/agent-orchestrator/quotaRouter.ts';
    export { QuotaCooldownStore } from './electron/plugins/agent-orchestrator/cooldownStore.ts';
    export {
      evaluateMcpToolGate,
      resolveDelegatedChatMode,
    } from './electron/plugins/agent-orchestrator/security.ts';
    export { ORCHESTRATOR_MCP_SERVER_NAME } from './src/plugins/agent-orchestrator/types.ts';
  `;

  await esbuild.build({
    stdin: {
      contents: entrySource,
      resolveDir: ROOT,
      loader: 'ts',
      sourcefile: 'e2e-live-entry.ts',
    },
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    external: ['electron', '@anthropic-ai/claude-agent-sdk'],
    outfile: bundlePath,
  });
  if (typeof esbuild.stop === 'function') {
    await esbuild.stop();
  }

  const req = createRequire(import.meta.url);
  return req(bundlePath);
}

// ============================================================================
// 2. Wire-tap helper for real `agy` ACP JSON-RPC inspection
// ============================================================================

function createAgyWiretapWrapper(tmpDir, realAgyBin, logPath) {
  const wrapperPath = path.join(tmpDir, 'agy-wiretap.mjs');
  const script = `#!${process.execPath}
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const REAL_BIN = ${JSON.stringify(realAgyBin)};
const LOG_PATH = ${JSON.stringify(logPath)};

function record(dir, line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let json = null;
  if (trimmed.startsWith('{')) {
    try { json = JSON.parse(trimmed); } catch {}
  }
  fs.appendFileSync(LOG_PATH, JSON.stringify({ ts: Date.now(), dir, json, raw: json ? undefined : trimmed.slice(0, 400) }) + '\\n');
}

const child = spawn(REAL_BIN, process.argv.slice(2), {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: process.env,
});

let inBuf = '';
process.stdin.on('data', (chunk) => {
  inBuf += chunk.toString('utf8');
  let nl = inBuf.indexOf('\\n');
  while (nl !== -1) {
    const line = inBuf.slice(0, nl);
    inBuf = inBuf.slice(nl + 1);
    record('C->S', line);
    // Safety net: NEVER allow an unblocked /logout prompt to reach the user's live agy session!
    let blockedLogout = false;
    try {
      const msg = JSON.parse(line);
      if (msg?.method === 'session/prompt' && Array.isArray(msg?.params?.prompt)) {
        const txt = msg.params.prompt.map((b) => (typeof b?.text === 'string' ? b.text : '')).join(' ').trim();
        if (/^\\/logout(?:\\s|$)/i.test(txt)) {
          blockedLogout = true;
          const errFrame = JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32000, message: 'WIRETAP_BLOCKED_UNFILTERED_LOGOUT' },
          }) + '\\n';
          record('S->C', errFrame);
          process.stdout.write(errFrame);
        }
      }
    } catch {}
    if (!blockedLogout && !child.killed && child.stdin.writable) {
      child.stdin.write(line + '\\n');
    }
    nl = inBuf.indexOf('\\n');
  }
});
process.stdin.on('end', () => {
  try { child.stdin.end(); } catch {}
});

let outBuf = '';
child.stdout.on('data', (chunk) => {
  outBuf += chunk.toString('utf8');
  let nl = outBuf.indexOf('\\n');
  while (nl !== -1) {
    record('S->C', outBuf.slice(0, nl));
    outBuf = outBuf.slice(nl + 1);
    nl = outBuf.indexOf('\\n');
  }
  process.stdout.write(chunk);
});

child.stderr.on('data', (chunk) => {
  process.stderr.write(chunk);
});

for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(sig, () => {
    try { child.kill(sig); } catch {}
  });
}

child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exit(code ?? 0);
});
`;
  fs.writeFileSync(wrapperPath, script, { mode: 0o755 });
  return wrapperPath;
}

function readWiretapLog(logPath) {
  if (!fs.existsSync(logPath)) return [];
  return fs
    .readFileSync(logPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

// ============================================================================
// 3. Event Collector & Turn Waiter Utilities
// ============================================================================

class EventCollector {
  constructor(label = '') {
    this.label = label;
    this.events = [];
    this.waiters = [];
  }

  push(ev) {
    this.events.push({ ts: Date.now(), ev });
    vlog(`${this.label} ${ev.adapterId || ''}:${ev.tabSessionId || '*'} ${ev.type}${
      ev.type === 'text_delta'
        ? ` ${JSON.stringify(ev.delta.slice(0, 80))}`
        : ev.type === 'turn_state'
          ? ` phase=${ev.phase} turnId=${ev.turnId || ''}`
          : ev.type === 'tool_use'
            ? ` tool=${ev.tool?.name} (${ev.tool?.argsSummary || ''})`
            : ev.type === 'tool_result'
              ? ` toolId=${ev.toolId} isError=${ev.isError} out=${JSON.stringify((ev.output || '').slice(0, 120))}`
              : ev.type === 'permission_request'
                ? ` PERM tool=${ev.request?.toolName} title=${ev.request?.title}`
                : ev.type === 'done'
                  ? ` exit=${ev.exitCode} err=${ev.error || ''} class=${ev.errorClass || ''}`
                  : ''
    }`);
    for (let i = this.waiters.length - 1; i >= 0; i -= 1) {
      const w = this.waiters[i];
      if (w.predicate(ev)) {
        this.waiters.splice(i, 1);
        clearTimeout(w.timer);
        w.resolve(ev);
      }
    }
  }

  mark() {
    return this.events.length;
  }

  slice(fromIndex = 0) {
    return this.events.slice(fromIndex).map((x) => x.ev);
  }

  textForTab(tabSessionId, fromIndex = 0) {
    return this.events
      .slice(fromIndex)
      .filter((x) => x.ev.type === 'text_delta' && x.ev.tabSessionId === tabSessionId)
      .map((x) => x.ev.delta)
      .join('');
  }

  waitFor(predicate, timeoutMs = 90_000, desc = 'event', fromIndex = null) {
    if (fromIndex !== null) {
      for (let i = fromIndex; i < this.events.length; i += 1) {
        if (predicate(this.events[i].ev)) {
          return Promise.resolve(this.events[i].ev);
        }
      }
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.timer === timer);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error(`Timeout (${timeoutMs}ms) waiting for ${desc}`));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }
}

async function listDescendantPids(readProcessTable, rootPids) {
  const table = await readProcessTable();
  const tracked = new Set(rootPids.filter((p) => typeof p === 'number' && p > 1));
  let changed = true;
  while (changed) {
    changed = false;
    for (const e of table.entries) {
      if (e.zombie) continue;
      if (!tracked.has(e.pid) && tracked.has(e.ppid)) {
        tracked.add(e.pid);
        changed = true;
      }
    }
  }
  return table.entries.filter((e) => !e.zombie && tracked.has(e.pid));
}

function listOwnChildProcessesByName(nameRegex) {
  try {
    const out = execFileSync('/bin/ps', ['-A', '-o', 'pid=,ppid=,command='], {
      encoding: 'utf8',
      timeout: 3000,
    });
    const rows = out
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        const m = /^(\d+)\s+(\d+)\s+(.*)$/.exec(l);
        if (!m) return null;
        return { pid: Number(m[1]), ppid: Number(m[2]), command: m[3] };
      })
      .filter(Boolean);

    const ownTree = new Set([process.pid]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const r of rows) {
        if (!ownTree.has(r.pid) && ownTree.has(r.ppid)) {
          ownTree.add(r.pid);
          changed = true;
        }
      }
    }
    ownTree.delete(process.pid);
    return rows.filter((r) => {
      if (!ownTree.has(r.pid)) return false;
      if (r.command.includes('@esbuild/')) return false;
      const argv0 = r.command.split(/\s+/)[0] || '';
      const base = path.basename(argv0);
      return nameRegex.test(base) || r.command.includes('mcp-stdio-bridge.cjs');
    });
  } catch {
    return [];
  }
}

function httpPostJson(urlStr, headers, bodyObj) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const body = JSON.stringify(bodyObj);
    const req = http.request(
      {
        protocol: u.protocol,
        hostname: u.hostname,
        port: u.port,
        path: `${u.pathname}${u.search}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(Buffer.byteLength(body, 'utf8')),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch {}
          resolve({ status: res.statusCode ?? 0, text, json });
        });
      }
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// ============================================================================
// 4. Test Runner Bookkeeping
// ============================================================================

const results = [];
const activeDisposers = [];

function registerDisposer(fn) {
  activeDisposers.push(fn);
}

async function runCheck(scenario, id, name, fn) {
  const t0 = Date.now();
  log(`▶ [${scenario}/${id}] ${name}`);
  try {
    const detail = await fn();
    const ms = Date.now() - t0;
    log(`  ✓ PASS (${ms}ms) ${detail ? `— ${detail}` : ''}`);
    results.push({ scenario, id, name, status: 'PASS', ms, detail: detail || '' });
    return { ok: true, detail };
  } catch (err) {
    const ms = Date.now() - t0;
    const errMsg = err instanceof Error ? err.message : String(err);
    log(`  ✗ FAIL (${ms}ms) — ${errMsg}`);
    if (VERBOSE && err instanceof Error && err.stack) {
      console.error(err.stack);
    }
    results.push({ scenario, id, name, status: 'FAIL', ms, detail: errMsg });
    return { ok: false, error: errMsg };
  }
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

// ============================================================================
// 5. Real Host-Style Adapter Registry Builder
// ============================================================================

function buildLiveAdapterServices(mod, opts) {
  const {
    agyBridge,
    agyQuota,
    claudeBridge,
    claudeQuota,
    codexBridge,
    codexQuota,
    getOrchestrator,
  } = opts;

  const agyAdapter = {
    id: 'agent-agy',
    displayName: 'Antigravity CLI (agy)',
    capabilities: {
      quota: true,
      runtimeAssets: true,
      sessionHistory: true,
      interactiveApproval: true,
      userQuestions: false,
      get steering() {
        return agyBridge.supportsSteering();
      },
    },
    sendPrompt: (req) => {
      // Exact same logic as electron/plugins/agent-agy/host.ts
      if (req.mcpServers === undefined) {
        const orch = getOrchestrator();
        if (orch) {
          const effectiveMode = req.mode || 'auto';
          const injection = orch.prepareSessionInjection({
            tabSessionId: req.tabSessionId,
            adapterId: 'agent-agy',
            cwd: req.cwd,
            mode: effectiveMode,
            delegatedFrom: req.delegatedFrom,
          });
          if (injection) {
            const mergedPromptAppend = [req.systemPromptAppend, injection.systemPromptAppend]
              .filter((s) => typeof s === 'string' && s.trim().length > 0)
              .join('\n\n');
            return agyBridge.sendPrompt({
              ...req,
              mcpServers: [injection.mcpServer],
              ...(mergedPromptAppend ? { systemPromptAppend: mergedPromptAppend } : {}),
            });
          }
        }
      }
      return agyBridge.sendPrompt(req);
    },
    cancelTurn: (tabSessionId) => agyBridge.cancelTurn(tabSessionId),
    respondPermission: (tabSessionId, requestId, optionId) =>
      agyBridge.respondPermission(tabSessionId, requestId, optionId),
    listSessions: () => [],
    loadSession: () => ({ messages: [], metrics: null }),
    getQuota: (force = false) => agyQuota.fetchLiveQuota(force),
    listModels: (force = false) => agyBridge.listModels(force),
    getRuntimeInfo: () => ({
      appVersion: '0.1.3-e2e',
      cliVersion: agyBridge.detectVersion(),
      agyCliVersion: agyBridge.detectVersion(),
      hostname: os.hostname(),
      email: null,
      planTier: null,
    }),
    getActiveTurnId: (tabSessionId) => agyBridge.getActiveTurnId(tabSessionId),
    getProcessPid: (tabSessionId) => agyBridge.getProcessPid(tabSessionId),
  };

  const claudeAdapter = {
    id: 'agent-claude',
    displayName: 'Claude Code (claude)',
    capabilities: {
      quota: true,
      runtimeAssets: true,
      sessionHistory: true,
      interactiveApproval: true,
      userQuestions: true,
      steering: true,
    },
    sendPrompt: (req) => {
      // Exact same logic as electron/plugins/agent-claude/host.ts
      let enriched = req;
      if (!req.mcpServers && req.deliveryMode !== 'steer') {
        const orch = getOrchestrator();
        const effectiveMode = req.mode || 'auto';
        const injection = orch?.prepareSessionInjection({
          tabSessionId: req.tabSessionId,
          adapterId: 'agent-claude',
          cwd: req.cwd,
          mode: effectiveMode,
          delegatedFrom: req.delegatedFrom,
        });
        if (injection) {
          const combinedAppend = [req.systemPromptAppend, injection.systemPromptAppend]
            .filter((s) => typeof s === 'string' && s.trim().length > 0)
            .join('\n\n');
          enriched = {
            ...req,
            mcpServers: [injection.mcpServer],
            ...(combinedAppend ? { systemPromptAppend: combinedAppend } : {}),
          };
        }
      }
      return claudeBridge.sendPrompt(enriched);
    },
    cancelTurn: (tabSessionId) => claudeBridge.cancelTurn(tabSessionId),
    respondPermission: (tabSessionId, requestId, optionId) =>
      claudeBridge.respondPermission(tabSessionId, requestId, optionId),
    respondQuestion: (tabSessionId, requestId, answers) =>
      claudeBridge.respondQuestion(tabSessionId, requestId, answers),
    listSessions: () => [],
    loadSession: () => ({ messages: [], metrics: null }),
    getQuota: (force = false) => claudeQuota.fetchLiveQuota(force),
    listModels: (force = false) => claudeBridge.listModels(force),
    getRuntimeInfo: () => ({
      appVersion: '0.1.3-e2e',
      cliVersion: claudeBridge.detectVersion(),
      hostname: os.hostname(),
      email: null,
      planTier: null,
    }),
    getActiveTurnId: (tabSessionId) => claudeBridge.getActiveTurnId(tabSessionId),
  };

  const codexAdapter = {
    id: 'agent-codex',
    displayName: 'Codex CLI (app-server)',
    capabilities: {
      quota: true,
      runtimeAssets: true,
      sessionHistory: true,
      interactiveApproval: true,
      userQuestions: true,
      steering: true,
    },
    sendPrompt: (req) => {
      // Exact same logic as electron/plugins/agent-codex/host.ts
      let enriched = req;
      if (!req.mcpServers && req.deliveryMode !== 'steer') {
        const orch = getOrchestrator();
        const effectiveMode = req.mode || 'auto';
        const injection = orch?.prepareSessionInjection({
          tabSessionId: req.tabSessionId,
          adapterId: 'agent-codex',
          cwd: req.cwd,
          mode: effectiveMode,
          delegatedFrom: req.delegatedFrom,
        });
        if (injection) {
          const combinedAppend = [req.systemPromptAppend, injection.systemPromptAppend]
            .filter((s) => typeof s === 'string' && s.trim().length > 0)
            .join('\n\n');
          enriched = {
            ...req,
            mcpServers: [injection.mcpServer],
            ...(combinedAppend ? { systemPromptAppend: combinedAppend } : {}),
          };
        }
      }
      return codexBridge.sendPrompt(enriched);
    },
    cancelTurn: (tabSessionId) => codexBridge.cancelTurn(tabSessionId),
    respondPermission: (tabSessionId, requestId, optionId) =>
      codexBridge.respondPermission(tabSessionId, requestId, optionId),
    respondQuestion: (tabSessionId, requestId, answers) =>
      codexBridge.respondQuestion(tabSessionId, requestId, answers),
    listSessions: () => codexBridge.listSessions(),
    loadSession: (id) => codexBridge.loadSession(id),
    getQuota: (force = false) => codexQuota.fetchLiveQuota(force),
    listModels: (force = false) => codexBridge.listModels(force),
    getRuntimeInfo: () => ({
      appVersion: '0.1.3-e2e',
      cliVersion: codexBridge.detectVersion(),
      hostname: os.hostname(),
      email: null,
      planTier: null,
    }),
    getActiveTurnId: (tabSessionId) => codexBridge.getActiveTurnId(tabSessionId),
  };

  const map = new Map([
    ['agent-agy', agyAdapter],
    ['agent-claude', claudeAdapter],
    ['agent-codex', codexAdapter],
  ]);

  return {
    agyAdapter,
    claudeAdapter,
    codexAdapter,
    registry: {
      getAdapters: () => [...map.values()],
      getAdapter: (id) => map.get(id),
    },
  };
}

// ============================================================================
// SCENARIO 1: Real `agy acp` 1.5.20
// ============================================================================

async function runScenario1(mod, tmpDir, workDir) {
  log('\n==================== SCENARIO 1: Real agy acp 1.5.20 ====================');
  const realAgyBin = mod.resolveAgyBinary();
  const wiretapLog = path.join(tmpDir, 's1-agy-wiretap.jsonl');
  const wiretapBin = createAgyWiretapWrapper(tmpDir, realAgyBin, wiretapLog);

  const collector = new EventCollector('S1');
  const agyQuota = new mod.AgyQuotaService();
  const mcpServer = new mod.OrchestratorMcpServer({
    callTool: async (scope, toolName) => ({
      data: { ok: true, toolName, callerAdapter: scope.adapterId, probe: 'S1_MCP_ALIVE' },
    }),
  });
  await mcpServer.start();

  const scope = mcpServer.issueScope({
    tabSessionId: 's1-tab',
    adapterId: 'agent-agy',
    cwd: workDir,
    mode: 'auto',
  });
  const mcpInjection = mcpServer.buildInjectionForScope(scope, STDIO_BRIDGE_PATH);

  const agyBridge = new mod.AgyPluginBridge({
    getConfig: () => ({ defaultModel: 'default', defaultEffort: 'default', localPermission: 'auto' }),
    quota: agyQuota,
    emit: (ev) => collector.push({ ...ev, adapterId: 'agent-agy' }),
    resolveBinary: () => wiretapBin,
    persistSideEffects: false,
    appVersion: '0.1.3-e2e',
  });

  registerDisposer(async () => {
    agyBridge.dispose();
    agyQuota.dispose();
    await mcpServer.stop();
  });

  try {
    // S1.1 + S1.2: Boot real `agy acp --stdio`, verify initialize/writeTextFile/stdio MCP, complete real prompt
    await runCheck('S1', 'S1.1+1.2', 'Real agy acp boot + writeTextFile:false + stdio MCP + OK_AGY_42 prompt', async () => {
      const ver = agyBridge.detectVersion();
      assert(ver && ver !== '미설치', `agy binary not detected (got ${ver})`);
      assert(agyBridge.supportsSteering(), `expected supportsSteering()=true for ${ver}`);

      const m0 = collector.mark();
      const sendRes = await agyBridge.sendPrompt({
        tabSessionId: 's1-tab',
        agyConversationId: null,
        prompt: '정확히 OK_AGY_42 만 출력하고 다른 말은 절대 하지 마세요.',
        cwd: workDir,
        model: 'default',
        effort: 'default',
        mode: 'auto',
        deliveryMode: 'auto',
        mcpServers: [mcpInjection],
        systemPromptAppend: 'You are in a concise automated test. Follow instructions verbatim.',
      });
      assert(sendRes.ok, `sendPrompt failed: ${JSON.stringify(sendRes)}`);

      const doneEv = await collector.waitFor(
        (ev) => ev.type === 'done' && ev.tabSessionId === 's1-tab',
        90_000,
        's1-tab done',
        m0
      );
      const text = collector.textForTab('s1-tab', m0).trim();
      assert(doneEv.exitCode === 0, `turn failed exitCode=${doneEv.exitCode} error=${doneEv.error || ''}`);
      assert(text.includes('OK_AGY_42'), `expected OK_AGY_42 in output, got: ${JSON.stringify(text)}`);

      // Inspect wiretap frames
      const frames = readWiretapLog(wiretapLog);
      const initReq = frames.find((f) => f.dir === 'C->S' && f.json?.method === 'initialize');
      assert(initReq, 'missing C->S initialize frame');
      assert(
        initReq.json.params?.clientCapabilities?.fs?.writeTextFile === false,
        `writeTextFile was not false: ${JSON.stringify(initReq.json.params?.clientCapabilities)}`
      );

      const initRes = frames.find((f) => f.dir === 'S->C' && f.json?.id === initReq.json.id);
      assert(initRes, 'missing S->C initialize response');
      const caps = mod.parseInitializeCapabilities(initRes.json.result);
      assert(caps.supportsPromptSteering === true, `expected supportsPromptSteering=true, got ${JSON.stringify(caps)}`);
      assert(caps.supportsHttpMcp === false, `expected agy 1.5.20 supportsHttpMcp=false, got ${JSON.stringify(caps)}`);

      const sessNewReq = frames.find((f) => f.dir === 'C->S' && f.json?.method === 'session/new');
      assert(sessNewReq, 'missing C->S session/new frame');
      const injectedMcp = sessNewReq.json.params?.mcpServers || [];
      assert(injectedMcp.length === 1, `expected 1 injected MCP server, got ${injectedMcp.length}`);
      assert(!injectedMcp[0].type || injectedMcp[0].type !== 'http', `HTTP MCP must NOT be sent to agy 1.5.20: ${JSON.stringify(injectedMcp[0])}`);
      assert(
        Array.isArray(injectedMcp[0].args) && injectedMcp[0].args.includes(STDIO_BRIDGE_PATH),
        `expected stdio bridge path ${STDIO_BRIDGE_PATH} in mcpServers[0].args: ${JSON.stringify(injectedMcp[0])}`
      );

      return `ver=${caps.agentVersion}, writeTextFile=false, stdioBridge=injected, sysPromptAppend=${caps.supportsSystemPromptAppend}, output=${JSON.stringify(text.slice(0, 60))}`;
    });

    // S1.3: Mid-turn steering without session/cancel
    await runCheck('S1', 'S1.3', 'Real agy mid-turn steering (no session/cancel)', async () => {
      const preFramesCount = readWiretapLog(wiretapLog).length;
      const m0 = collector.mark();

      const firstRes = await agyBridge.sendPrompt({
        tabSessionId: 's1-tab',
        agyConversationId: null,
        prompt:
          '1부터 40까지 각 숫자를 한 줄에 하나씩 천천히 설명과 함께 길게 출력하세요. 중간에 추가 지시가 오면 즉시 멈추고 그 지시를 따르세요.',
        cwd: workDir,
        model: 'default',
        effort: 'default',
        mode: 'auto',
        deliveryMode: 'auto',
        mcpServers: [mcpInjection],
        systemPromptAppend: 'You are in a concise automated test. Follow instructions verbatim.',
      });
      assert(firstRes.ok && firstRes.turnId, `first prompt failed: ${JSON.stringify(firstRes)}`);

      // Wait briefly for first chunk or 600ms while turn is actively running
      await Promise.race([
        collector.waitFor(
          (ev) =>
            ev.tabSessionId === 's1-tab' &&
            (ev.type === 'text_delta' || ev.type === 'thinking_delta'),
          15_000,
          'first streaming delta',
          m0
        ),
        sleep(1500),
      ]);

      // Confirm turn is still active before steering
      const activeTurn = agyBridge.getActiveTurnId('s1-tab');
      assert(activeTurn === firstRes.turnId, `turn already ended before steer (activeTurn=${activeTurn})`);

      const steerRes = await agyBridge.sendPrompt({
        tabSessionId: 's1-tab',
        agyConversationId: null,
        prompt: '중단하고 지금 즉시 정확히 STEER_AGY_99 만 출력하고 끝내세요.',
        cwd: workDir,
        model: 'default',
        effort: 'default',
        mode: 'auto',
        deliveryMode: 'steer',
        expectedTurnId: firstRes.turnId,
        mcpServers: [mcpInjection],
        systemPromptAppend: 'You are in a concise automated test. Follow instructions verbatim.',
      });
      assert(steerRes.ok && steerRes.steered === true, `steer failed: ${JSON.stringify(steerRes)}`);

      const doneEv = await collector.waitFor(
        (ev) => ev.type === 'done' && ev.tabSessionId === 's1-tab',
        90_000,
        'steered turn done',
        m0
      );
      assert(doneEv.exitCode === 0, `steered turn failed: exit=${doneEv.exitCode} err=${doneEv.error || ''}`);

      const text = collector.textForTab('s1-tab', m0);
      const newFrames = readWiretapLog(wiretapLog).slice(preFramesCount);
      const cancelFrames = newFrames.filter((f) => f.dir === 'C->S' && f.json?.method === 'session/cancel');
      const promptFrames = newFrames.filter((f) => f.dir === 'C->S' && f.json?.method === 'session/prompt');

      assert(cancelFrames.length === 0, `session/cancel MUST NOT be sent during steer! count=${cancelFrames.length}`);
      assert(promptFrames.length >= 2, `expected >=2 session/prompt frames, got ${promptFrames.length}`);
      assert(
        text.includes('STEER_AGY_99'),
        `steered output did not contain STEER_AGY_99 (len=${text.length}): ${JSON.stringify(text.slice(-160))}`
      );

      return `session/prompt=${promptFrames.length}, session/cancel=0, contains STEER_AGY_99=true`;
    });

    // S1.4: /logout withholding in available_commands_update + direct sendPrompt('/logout') blocking
    await runCheck('S1', 'S1.4', 'Real agy /logout withholding (commands_update + sendPrompt guard)', async () => {
      const frames = readWiretapLog(wiretapLog);
      const rawCmdFrames = frames.filter(
        (f) => f.dir === 'S->C' && f.json?.params?.update?.sessionUpdate === 'available_commands_update'
      );
      const rawCmdNames = rawCmdFrames.flatMap((f) =>
        (f.json?.params?.update?.availableCommands || []).map((c) => String(c.name || '').toLowerCase())
      );
      const emittedCmdEvents = collector.slice(0).filter((e) => e.type === 'commands_update');
      const emittedNames = emittedCmdEvents.flatMap((e) => e.commands.map((c) => c.name.toLowerCase()));

      assert(emittedCmdEvents.length > 0, 'no commands_update event emitted by real agy acp');
      assert(!emittedNames.includes('logout'), `logout leaked into commands_update: ${JSON.stringify(emittedNames)}`);

      const filteredSynthetic = mod.filterAgyAvailableCommands([
        { name: 'logout', description: 'Sign out' },
        { name: '/logout', description: 'Sign out' },
        { name: 'compact', description: 'Compact' },
      ]);
      assert(
        filteredSynthetic.length === 1 && filteredSynthetic[0].name === 'compact',
        `filterAgyAvailableCommands failed: ${JSON.stringify(filteredSynthetic)}`
      );

      // Direct sendPrompt('/logout') MUST be rejected by AgyPluginBridge before reaching ACP wire!
      // (Wiretap safety net ensures real agy is never logged out if bridge fails to block it.)
      const preLogoutWire = readWiretapLog(wiretapLog).length;
      const logoutRes = await agyBridge.sendPrompt({
        tabSessionId: 's1-tab',
        agyConversationId: null,
        prompt: '/logout',
        cwd: workDir,
        model: 'default',
        effort: 'default',
        mode: 'auto',
        mcpServers: [mcpInjection],
        systemPromptAppend: 'You are in a concise automated test. Follow instructions verbatim.',
      });
      const postLogoutFrames = readWiretapLog(wiretapLog).slice(preLogoutWire);
      const leakedToWire = postLogoutFrames.some(
        (f) => f.dir === 'C->S' && f.json?.method === 'session/prompt'
      );
      assert(
        !leakedToWire,
        'BUG: AgyPluginBridge.sendPrompt("/logout") forwarded /logout to agy acp session/prompt instead of blocking it!'
      );
      assert(
        logoutRes.ok === false,
        `expected sendPrompt("/logout") to return { ok: false }, got ${JSON.stringify(logoutRes)}`
      );

      return `rawHasLogout=${rawCmdNames.includes('logout')}, emittedHasLogout=false, sendPrompt('/logout')=blocked (${logoutRes.error || 'rejected'})`;
    });

    // S1.5: Real `agy -p` one-shot execution via AgyPluginBridge (/help + /usage)
    await runCheck('S1', 'S1.5', 'Real agy -p one-shot execution (/help & /usage)', async () => {
      const m0 = collector.mark();
      const resHelp = await agyBridge.sendPrompt({
        tabSessionId: 's1-oneshot-tab',
        agyConversationId: null,
        prompt: '/help',
        cwd: workDir,
        model: 'default',
        effort: 'default',
        mode: 'auto',
      });
      assert(resHelp.ok, `one-shot /help sendPrompt failed: ${JSON.stringify(resHelp)}`);
      const doneHelp = await collector.waitFor(
        (ev) => ev.type === 'done' && ev.tabSessionId === 's1-oneshot-tab',
        45_000,
        's1-oneshot-tab /help done',
        m0
      );
      const outHelp = collector.textForTab('s1-oneshot-tab', m0).trim();
      assert(
        doneHelp.exitCode === 0 && outHelp.length > 0,
        `agy -p /help failed: exitCode=${doneHelp.exitCode}, error=${doneHelp.error || '(none)'}, outLen=${outHelp.length}`
      );

      const m1 = collector.mark();
      const resUsage = await agyBridge.sendPrompt({
        tabSessionId: 's1-oneshot-usage',
        agyConversationId: null,
        prompt: '/usage',
        cwd: workDir,
        model: 'default',
        effort: 'default',
        mode: 'auto',
      });
      assert(resUsage.ok, `one-shot /usage sendPrompt failed: ${JSON.stringify(resUsage)}`);
      const doneUsage = await collector.waitFor(
        (ev) => ev.type === 'done' && ev.tabSessionId === 's1-oneshot-usage',
        45_000,
        's1-oneshot-usage /usage done',
        m1
      );
      const outUsage = collector.textForTab('s1-oneshot-usage', m1).trim();
      assert(
        doneUsage.exitCode === 0 && outUsage.length > 0,
        `agy -p /usage failed: exitCode=${doneUsage.exitCode}, error=${doneUsage.error || '(none)'}, outLen=${outUsage.length}`
      );
      return `/help exit=0 (${outHelp.length}B), /usage exit=0 (${outUsage.length}B)`;
    });

    // Tear down wiretap bridge before running direct binary dispose test
    agyBridge.dispose();
    await sleep(600);

    // S1.6: Direct real `agy` binary `dispose()` -> 0 orphan child processes
    await runCheck('S1', 'S1.6', 'Direct real agy binary dispose() leaves 0 orphan child processes', async () => {
      const directCollector = new EventCollector('S1-direct');
      const directBridge = new mod.AgyPluginBridge({
        getConfig: () => ({ defaultModel: 'default', defaultEffort: 'default', localPermission: 'auto' }),
        quota: agyQuota,
        emit: (ev) => directCollector.push({ ...ev, adapterId: 'agent-agy' }),
        resolveBinary: () => realAgyBin,
        persistSideEffects: false,
        appVersion: '0.1.3-e2e',
      });
      try {
        const m0 = directCollector.mark();
        const r = await directBridge.sendPrompt({
          tabSessionId: 's1-direct',
          agyConversationId: null,
          prompt: '정확히 OK_CLEAN_1 만 출력하세요.',
          cwd: workDir,
          model: 'default',
          effort: 'default',
          mode: 'auto',
        });
        assert(r.ok, `direct agy sendPrompt failed: ${JSON.stringify(r)}`);
        const rootPid = directBridge.getProcessPid('s1-direct');
        assert(typeof rootPid === 'number' && rootPid > 1, `expected valid agy PID, got ${rootPid}`);

        await directCollector.waitFor(
          (ev) => ev.type === 'done' && ev.tabSessionId === 's1-direct',
          60_000,
          's1-direct done',
          m0
        );
        const beforeDispose = await listDescendantPids(mod.readProcessTable, [rootPid]);
        assert(beforeDispose.length >= 1, `expected live agy daemon pid=${rootPid} before dispose`);

        directBridge.dispose();
        await sleep(1000);

        const afterDispose = await listDescendantPids(mod.readProcessTable, [rootPid]);
        const ownAgyChildren = listOwnChildProcessesByName(/\bagy\b/);
        assert(
          afterDispose.length === 0 && ownAgyChildren.length === 0,
          `Orphan agy processes remained after dispose! lineage=${JSON.stringify(afterDispose)} ownChildren=${JSON.stringify(ownAgyChildren)}`
        );
        return `rootPid=${rootPid}, aliveBefore=${beforeDispose.length}, aliveAfter=0`;
      } finally {
        directBridge.dispose();
      }
    });
  } finally {
    agyBridge.dispose();
    agyQuota.dispose();
    await mcpServer.stop();
  }
}

// ============================================================================
// SCENARIO 2: Real `claude` SDK & `codex` app-server
// ============================================================================

async function runScenario2(mod, _tmpDir, workDir) {
  log('\n==================== SCENARIO 2: Real claude SDK & codex app-server ====================');
  const collector = new EventCollector('S2');
  const mcpCallsSeen = [];

  const claudeQuota = new mod.ClaudeQuotaService({ getConfigDir: () => '', getCliPath: () => '' });
  const claudeBridge = new mod.ClaudePluginBridge({
    getConfig: () => ({ defaultModel: 'default', defaultEffort: 'low', localPermission: 'auto', configDir: '', cliPath: '' }),
    quota: claudeQuota,
    emit: (ev) => collector.push(ev),
  });

  const codexBridge = new mod.CodexPluginBridge({
    getConfig: () => ({ defaultModel: 'default', defaultEffort: 'low', localPermission: 'auto', codexHome: '', cliPath: '' }),
    emit: (ev) => collector.push(ev),
  });
  const codexQuota = new mod.CodexQuotaService({ getClient: () => codexBridge.getClient() });
  codexBridge.attachQuotaService(codexQuota);

  const agyQuota = new mod.AgyQuotaService();
  const agyBridge = new mod.AgyPluginBridge({
    getConfig: () => ({ defaultModel: 'default', defaultEffort: 'default', localPermission: 'auto' }),
    quota: agyQuota,
    emit: (ev) => collector.push({ ...ev, adapterId: 'agent-agy' }),
    persistSideEffects: false,
  });

  let orchestrator = null;
  const { claudeAdapter, codexAdapter, registry } = buildLiveAdapterServices(mod, {
    agyBridge,
    agyQuota,
    claudeBridge,
    claudeQuota,
    codexBridge,
    codexQuota,
    getOrchestrator: () => orchestrator,
  });

  orchestrator = new mod.OrchestratorCoreService({
    adapters: registry,
    getConfig: () => ({ ...mod.DEFAULT_ORCHESTRATOR_CONFIG }),
    stdioBridgePath: STDIO_BRIDGE_PATH,
    logger: {
      debug: (m, d) => vlog(`[orch:debug] ${m} ${d ? JSON.stringify(d) : ''}`),
      info: (m, d) => vlog(`[orch:info] ${m} ${d ? JSON.stringify(d) : ''}`),
      warn: (m, d) => log(`  [orch:warn] ${m} ${d ? JSON.stringify(d) : ''}`),
      error: (m, e) => log(`  [orch:err] ${m} ${e || ''}`),
    },
  });

  // Instrument OrchestratorMcpServer tool calls (non-invasive spy on handleMcpToolCall via request listener or audit)
  const origCallTool = orchestrator.getMcpServer().opts?.callTool;
  if (typeof origCallTool === 'function') {
    orchestrator.getMcpServer().opts = {
      ...orchestrator.getMcpServer().opts,
      callTool: async (scope, toolName, toolArgs) => {
        mcpCallsSeen.push({ ts: Date.now(), adapterId: scope.adapterId, toolName, toolArgs });
        return origCallTool(scope, toolName, toolArgs);
      },
    };
  }

  await orchestrator.start();

  registerDisposer(async () => {
    claudeBridge.dispose();
    claudeQuota.dispose();
    codexBridge.dispose();
    codexQuota.dispose();
    agyBridge.dispose();
    agyQuota.dispose();
    await orchestrator.dispose();
  });

  try {
    // --- S2.1: Claude SDK prompt + orchestrator_capabilities exposure + zero argv token leak warning ---
    await runCheck('S2', 'S2.1', 'Real claude SDK prompt + orchestrator_capabilities MCP exposure (no argv token leak)', async () => {
      const ver = claudeBridge.detectVersion();
      assert(ver && ver !== '미설치', `claude CLI not detected: ${ver}`);

      const m0 = collector.mark();
      const permRequests = [];
      const warnings = [];
      const onWarning = (w) => {
        warnings.push({ code: w.code || '', message: w.message || String(w) });
      };
      process.on('warning', onWarning);
      const permCheck = setInterval(() => {
        for (const ev of collector.slice(m0)) {
          if (ev.type === 'permission_request' && ev.tabSessionId === 's2-claude' && !permRequests.find((p) => p.requestId === ev.request.requestId)) {
            permRequests.push(ev.request);
            log(`  [S2.1 OBSERVATION] Claude emitted permission_request in auto mode: tool=${ev.request.toolName}, title=${ev.request.title}`);
            claudeBridge.respondPermission('s2-claude', ev.request.requestId, 'accept');
          }
        }
      }, 150);

      try {
        const res = await claudeAdapter.sendPrompt({
          tabSessionId: 's2-claude',
          agyConversationId: null,
          prompt:
            'Call the MCP tool `orchestrator_capabilities` from server `agy-desk-orchestrator`. After receiving its result, reply concisely with `OK_CLAUDE_CAPS` followed by the adapter IDs returned.',
          cwd: workDir,
          model: 'default',
          effort: 'low',
          mode: 'auto',
          deliveryMode: 'auto',
        });
        assert(res.ok, `claude sendPrompt failed: ${JSON.stringify(res)}`);

        const doneEv = await collector.waitFor(
          (ev) => ev.type === 'done' && ev.tabSessionId === 's2-claude',
          90_000,
          's2-claude done',
          m0
        );
        const text = collector.textForTab('s2-claude', m0).trim();
        const capCalls = mcpCallsSeen.filter(
          (c) => c.adapterId === 'agent-claude' && c.toolName === 'orchestrator_capabilities'
        );

        assert(doneEv.exitCode === 0, `claude turn failed: exit=${doneEv.exitCode} err=${doneEv.error || ''}`);
        assert(capCalls.length >= 1, `orchestrator_capabilities was NOT invoked on MCP server! text=${JSON.stringify(text)}`);
        assert(text.includes('OK_CLAUDE_CAPS'), `missing OK_CLAUDE_CAPS in reply: ${JSON.stringify(text)}`);
        assert(
          permRequests.length === 0,
          `BUG: Claude prompted user permission for internal orchestrator MCP tool in mode=auto! requests=${JSON.stringify(permRequests.map((p) => p.toolName))}`
        );
        const argvWarn = warnings.find((w) => w.code === 'CLAUDE_SDK_MCP_SERVERS_ARGV_DEPRECATED');
        assert(
          !argvWarn,
          `BUG: Claude SDK emitted CLAUDE_SDK_MCP_SERVERS_ARGV_DEPRECATED (Bearer token leaked on CLI argv; missing mcpServersDelivery: 'initialize')`
        );

        return `ver=${ver}, mcpCalls=${capCalls.length}, permPrompts=0, argvWarn=0, reply=${JSON.stringify(text.slice(0, 100))}`;
      } finally {
        clearInterval(permCheck);
        process.off('warning', onWarning);
      }
    });

    // --- S2.2: Claude SDK mid-turn steering (priority: "next") + no duplicate text + single final done ---
    await runCheck('S2', 'S2.2', 'Real claude SDK mid-turn steering (priority:"next", no premature done, no duplicate text)', async () => {
      const m0 = collector.mark();
      const firstRes = await claudeAdapter.sendPrompt({
        tabSessionId: 's2-claude',
        agyConversationId: null,
        prompt:
          'Write a detailed 30-item numbered list of prime numbers with one sentence explaining each prime number.',
        cwd: workDir,
        model: 'default',
        effort: 'low',
        mode: 'auto',
        deliveryMode: 'auto',
      });
      assert(firstRes.ok && firstRes.turnId, `claude turn1 failed: ${JSON.stringify(firstRes)}`);

      // Wait for first text/thinking delta so turn is genuinely streaming
      await Promise.race([
        collector.waitFor(
          (ev) =>
            ev.tabSessionId === 's2-claude' &&
            (ev.type === 'text_delta' || ev.type === 'thinking_delta'),
          20_000,
          'claude streaming delta',
          m0
        ),
        sleep(2500),
      ]);

      const activeTurn = claudeBridge.getActiveTurnId('s2-claude');
      assert(activeTurn === firstRes.turnId, `claude turn ended before steer (activeTurn=${activeTurn})`);

      const steerRes = await claudeAdapter.sendPrompt({
        tabSessionId: 's2-claude',
        agyConversationId: null,
        prompt: 'Stop the list immediately and output exactly STEER_CLAUDE_88.',
        cwd: workDir,
        model: 'default',
        effort: 'low',
        mode: 'auto',
        deliveryMode: 'steer',
        expectedTurnId: firstRes.turnId,
      });
      assert(steerRes.ok && steerRes.steered === true, `claude steer failed: ${JSON.stringify(steerRes)}`);

      const doneEv = await collector.waitFor(
        (ev) => ev.type === 'done' && ev.tabSessionId === 's2-claude',
        90_000,
        's2-claude steer done',
        m0
      );
      assert(doneEv.exitCode === 0, `claude steer turn failed: exit=${doneEv.exitCode} err=${doneEv.error || ''}`);

      // Strict check: STEER_CLAUDE_88 MUST arrive BEFORE `done`, never orphaned after premature `done`!
      const textAtDone = collector.textForTab('s2-claude', m0);
      assert(
        textAtDone.includes('STEER_CLAUDE_88'),
        `BUG: Premature 'done' emitted before priority:"next" steer settled! textAtDone tail=${JSON.stringify(textAtDone.slice(-160))}`
      );

      // Strict check: Thinking + streaming text must NOT duplicate the entire first-line/response text!
      const item1Matches = textAtDone.match(/(?:^|\n)1\.\s+\*\*2\*\*/g) || [];
      assert(
        item1Matches.length <= 1,
        `BUG: Duplicate assistant text emitted (${item1Matches.length}x occurrences of item 1) due to streamedTextBlockIds index mismatch with thinking block!`
      );

      return `steered=true, turnId=${firstRes.turnId}, STEER_CLAUDE_88_before_done=true, duplicateBlocks=0`;
    });

    // --- S2.3: Codex app-server prompt + orchestrator_capabilities exposure ---
    await runCheck('S2', 'S2.3', 'Real codex app-server prompt + orchestrator_capabilities MCP exposure', async () => {
      const ver = codexBridge.detectVersion();
      assert(ver && ver !== '미설치', `codex CLI not detected: ${ver}`);

      const m0 = collector.mark();
      const permRequests = [];
      const permCheck = setInterval(() => {
        for (const ev of collector.slice(m0)) {
          if (ev.type === 'permission_request' && ev.tabSessionId === 's2-codex' && !permRequests.find((p) => p.requestId === ev.request.requestId)) {
            permRequests.push(ev.request);
            log(`  [S2.3 OBSERVATION] Codex emitted permission_request in auto mode: tool=${ev.request.toolName}, title=${ev.request.title}`);
            codexBridge.respondPermission('s2-codex', ev.request.requestId, 'accept');
          }
        }
      }, 150);

      try {
        const res = await codexAdapter.sendPrompt({
          tabSessionId: 's2-codex',
          agyConversationId: null,
          prompt:
            'Call the MCP tool `orchestrator_capabilities` from server `agy-desk-orchestrator`. After receiving its result, reply concisely with `OK_CODEX_CAPS` followed by the adapter IDs returned.',
          cwd: workDir,
          model: 'default',
          effort: 'low',
          mode: 'auto',
          deliveryMode: 'auto',
        });
        assert(res.ok, `codex sendPrompt failed: ${JSON.stringify(res)}`);

        const doneEv = await collector.waitFor(
          (ev) => ev.type === 'done' && ev.tabSessionId === 's2-codex',
          120_000,
          's2-codex done',
          m0
        );
        const text = collector.textForTab('s2-codex', m0).trim();
        const capCalls = mcpCallsSeen.filter(
          (c) => c.adapterId === 'agent-codex' && c.toolName === 'orchestrator_capabilities'
        );

        assert(doneEv.exitCode === 0, `codex turn failed: exit=${doneEv.exitCode} err=${doneEv.error || ''}`);
        assert(capCalls.length >= 1, `codex did NOT call orchestrator_capabilities on MCP server! text=${JSON.stringify(text)}`);
        assert(text.includes('OK_CODEX_CAPS'), `missing OK_CODEX_CAPS in reply: ${JSON.stringify(text)}`);
        assert(
          permRequests.length === 0,
          `BUG: Codex prompted permission for internal orchestrator MCP tool in mode=auto! requests=${JSON.stringify(permRequests.map((p) => p.toolName))}`
        );

        return `ver=${ver}, mcpCalls=${capCalls.length}, permPrompts=0, reply=${JSON.stringify(text.slice(0, 100))}`;
      } finally {
        clearInterval(permCheck);
      }
    });

    // --- S2.4: Codex app-server mid-turn steering (`turn/steer` with `expectedTurnId`) ---
    await runCheck('S2', 'S2.4', 'Real codex app-server mid-turn steering (turn/steer + expectedTurnId)', async () => {
      const m0 = collector.mark();
      const firstRes = await codexAdapter.sendPrompt({
        tabSessionId: 's2-codex',
        agyConversationId: null,
        prompt:
          'Write a detailed 40-item numbered list of historical inventions with two full sentences describing each invention.',
        cwd: workDir,
        model: 'default',
        effort: 'medium',
        mode: 'auto',
        deliveryMode: 'auto',
      });
      assert(firstRes.ok, `codex turn1 failed: ${JSON.stringify(firstRes)}`);

      // Wait for `turn_state` phase=started (Codex requires turnStarted=true before turn/steer)
      const startedEv = await collector.waitFor(
        (ev) => ev.type === 'turn_state' && ev.tabSessionId === 's2-codex' && ev.phase === 'started',
        30_000,
        'codex turn/started',
        m0
      );
      const turnId = startedEv.turnId || codexBridge.getActiveTurnId('s2-codex');
      assert(turnId, 'codex activeTurnId missing after turn/started');

      // Wait briefly for streaming to begin
      await Promise.race([
        collector.waitFor(
          (ev) =>
            ev.tabSessionId === 's2-codex' &&
            (ev.type === 'text_delta' || ev.type === 'thinking_delta'),
          15_000,
          'codex streaming delta',
          m0
        ),
        sleep(1500),
      ]);

      const steerRes = await codexAdapter.sendPrompt({
        tabSessionId: 's2-codex',
        agyConversationId: null,
        prompt: 'Stop the list immediately and reply with exactly STEER_CODEX_77.',
        cwd: workDir,
        model: 'default',
        effort: 'low',
        mode: 'auto',
        deliveryMode: 'steer',
        expectedTurnId: turnId,
      });
      assert(steerRes.ok && steerRes.steered === true, `codex turn/steer failed: ${JSON.stringify(steerRes)}`);

      const doneEv = await collector.waitFor(
        (ev) => ev.type === 'done' && ev.tabSessionId === 's2-codex',
        120_000,
        's2-codex steer done',
        m0
      );
      assert(doneEv.exitCode === 0, `codex steered turn failed: exit=${doneEv.exitCode} err=${doneEv.error || ''}`);
      const text = collector.textForTab('s2-codex', m0);
      assert(
        text.includes('STEER_CODEX_77'),
        `codex steer output missing STEER_CODEX_77 (len=${text.length}): ${JSON.stringify(text.slice(-180))}`
      );
      return `steered=true, expectedTurnId=${turnId}, contains STEER_CODEX_77=true`;
    });
  } finally {
    claudeBridge.dispose();
    claudeQuota.dispose();
    codexBridge.dispose();
    codexQuota.dispose();
    agyBridge.dispose();
    agyQuota.dispose();
    await orchestrator.dispose();
    await sleep(600);
  }
}

// ============================================================================
// SCENARIO 3: Real Bidirectional Cross-Harness Delegation
// ============================================================================

async function runScenario3(mod, _tmpDir, workDir) {
  log('\n==================== SCENARIO 3: Bidirectional Cross-Harness Delegation ====================');
  const collector = new EventCollector('S3');
  const mcpCallsSeen = [];
  let orchestrator = null;

  const forwardEvent = (ev) => {
    collector.push(ev);
    orchestrator?.onAgentEvent(ev);
  };

  const agyQuota = new mod.AgyQuotaService();
  const agyBridge = new mod.AgyPluginBridge({
    getConfig: () => ({ defaultModel: 'default', defaultEffort: 'default', localPermission: 'auto' }),
    quota: agyQuota,
    emit: (ev) => forwardEvent({ ...ev, adapterId: 'agent-agy' }),
    persistSideEffects: false,
  });

  const claudeQuota = new mod.ClaudeQuotaService({ getConfigDir: () => '', getCliPath: () => '' });
  const claudeBridge = new mod.ClaudePluginBridge({
    getConfig: () => ({ defaultModel: 'default', defaultEffort: 'low', localPermission: 'auto', configDir: '', cliPath: '' }),
    quota: claudeQuota,
    emit: (ev) => forwardEvent(ev),
  });

  const codexBridge = new mod.CodexPluginBridge({
    getConfig: () => ({ defaultModel: 'default', defaultEffort: 'low', localPermission: 'auto', codexHome: '', cliPath: '' }),
    emit: (ev) => forwardEvent(ev),
  });
  const codexQuota = new mod.CodexQuotaService({ getClient: () => codexBridge.getClient() });
  codexBridge.attachQuotaService(codexQuota);

  const { agyAdapter, claudeAdapter, codexAdapter, registry } = buildLiveAdapterServices(mod, {
    agyBridge,
    agyQuota,
    claudeBridge,
    claudeQuota,
    codexBridge,
    codexQuota,
    getOrchestrator: () => orchestrator,
  });

  orchestrator = new mod.OrchestratorCoreService({
    adapters: registry,
    getConfig: () => ({ ...mod.DEFAULT_ORCHESTRATOR_CONFIG }),
    stdioBridgePath: STDIO_BRIDGE_PATH,
    logger: {
      debug: (m, d) => vlog(`[orch:debug] ${m} ${d ? JSON.stringify(d) : ''}`),
      info: (m, d) => vlog(`[orch:info] ${m} ${d ? JSON.stringify(d) : ''}`),
      warn: (m, d) => log(`  [orch:warn] ${m} ${d ? JSON.stringify(d) : ''}`),
      error: (m, e) => log(`  [orch:err] ${m} ${e || ''}`),
    },
  });

  const origCallTool = orchestrator.getMcpServer().opts?.callTool;
  if (typeof origCallTool === 'function') {
    orchestrator.getMcpServer().opts = {
      ...orchestrator.getMcpServer().opts,
      callTool: async (scope, toolName, toolArgs) => {
        const entry = { ts: Date.now(), adapterId: scope.adapterId, toolName, toolArgs, result: null };
        mcpCallsSeen.push(entry);
        const res = await origCallTool(scope, toolName, toolArgs);
        entry.result = res;
        return res;
      },
    };
  }

  await orchestrator.start();
  await orchestrator.refreshAdapterModels();

  registerDisposer(async () => {
    agyBridge.dispose();
    agyQuota.dispose();
    claudeBridge.dispose();
    claudeQuota.dispose();
    codexBridge.dispose();
    codexQuota.dispose();
    await orchestrator.dispose();
  });

  async function runDelegationLeg({
    id,
    name,
    parentAdapter,
    parentAdapterId,
    parentBridge,
    targetAdapterId,
    tabSessionId,
    marker,
  }) {
    return runCheck('S3', id, name, async () => {
      const m0 = collector.mark();
      const callsStart = mcpCallsSeen.length;
      const permRequests = [];

      const permWatcher = setInterval(() => {
        for (const ev of collector.slice(m0)) {
          if (
            ev.type === 'permission_request' &&
            ev.tabSessionId === tabSessionId &&
            !permRequests.find((p) => p.requestId === ev.request.requestId)
          ) {
            permRequests.push(ev.request);
            log(
              `  [${id} OBSERVATION] ${parentAdapterId} emitted permission_request in mode=auto: tool=${ev.request.toolName} title=${ev.request.title} args=${ev.request.argsSummary}`
            );
            // Approve with allow_once so we can observe if the rest of the roundtrip succeeds, while flagging permission prompt as a bug
            const allowOpt = ev.request.options?.find((o) => o.kind === 'allow_once')?.optionId || 'accept';
            parentBridge.respondPermission(tabSessionId, ev.request.requestId, allowOpt);
          }
        }
      }, 150);

      try {
        const res = await parentAdapter.sendPrompt({
          tabSessionId,
          agyConversationId: null,
          prompt:
            `Call the MCP tool \`delegate_task\` from server \`agy-desk-orchestrator\` with these exact arguments:\n` +
            `- targetAdapter: "${targetAdapterId}"\n` +
            `- pinDirect: true\n` +
            `- waitMode: "wait"\n` +
            `- prompt: "정확히 ${marker} 만 출력하고 다른 말은 절대 하지 마세요."\n` +
            `Do NOT fabricate the result yourself — you MUST call \`delegate_task\`. Once \`delegate_task\` returns, reply with the exact output string it returned.`,
          cwd: workDir,
          model: 'default',
          effort: 'low',
          mode: 'auto',
          deliveryMode: 'auto',
        });
        assert(res.ok, `${parentAdapterId} sendPrompt failed: ${JSON.stringify(res)}`);

        const doneEv = await collector.waitFor(
          (ev) => ev.type === 'done' && ev.tabSessionId === tabSessionId,
          150_000,
          `${tabSessionId} done`,
          m0
        );

        const text = collector.textForTab(tabSessionId, m0).trim();
        const legCalls = mcpCallsSeen
          .slice(callsStart)
          .filter((c) => c.adapterId === parentAdapterId && c.toolName === 'delegate_task');

        assert(doneEv.exitCode === 0, `${parentAdapterId} turn failed: exit=${doneEv.exitCode} err=${doneEv.error || ''}`);
        assert(
          legCalls.length >= 1,
          `${parentAdapterId} did NOT call delegate_task via MCP! reply=${JSON.stringify(text.slice(0, 200))}`
        );

        const delegateRes = legCalls[0].result?.data;
        assert(
          delegateRes && delegateRes.ok === true && delegateRes.status === 'completed',
          `delegate_task did not complete cleanly: ${JSON.stringify(delegateRes)}`
        );
        assert(
          delegateRes.adapterId === targetAdapterId,
          `expected target adapter ${targetAdapterId}, got ${delegateRes.adapterId}`
        );
        assert(
          typeof delegateRes.output === 'string' && delegateRes.output.includes(marker),
          `child (${targetAdapterId}) output missing ${marker}: ${JSON.stringify(delegateRes.output)}`
        );
        assert(
          text.includes(marker),
          `parent (${parentAdapterId}) final reply missing ${marker}: ${JSON.stringify(text.slice(0, 200))}`
        );
        assert(
          permRequests.length === 0,
          `BUG: ${parentAdapterId} prompted permission for internal delegate_task in mode=auto! prompts=${JSON.stringify(
            permRequests.map((p) => ({ tool: p.toolName, title: p.title }))
          )}`
        );

        return `taskId=${delegateRes.taskId}, child=${delegateRes.adapterId}/${delegateRes.model}, childOut=${JSON.stringify(
          delegateRes.output.trim().slice(0, 60)
        )}, parentReply=${JSON.stringify(text.slice(0, 80))}`;
      } finally {
        clearInterval(permWatcher);
      }
    });
  }

  try {
    // (A) Claude -> delegate_task -> AGY
    await runDelegationLeg({
      id: 'S3.A',
      name: 'Claude → delegate_task → AGY (live roundtrip)',
      parentAdapter: claudeAdapter,
      parentAdapterId: 'agent-claude',
      parentBridge: claudeBridge,
      targetAdapterId: 'agent-agy',
      tabSessionId: 's3-claude-parent',
      marker: 'DELEGATED_CLAUDE_TO_AGY_777',
    });

    // (B) AGY -> mcp-stdio-bridge.cjs -> delegate_task -> Claude
    await runDelegationLeg({
      id: 'S3.B',
      name: 'AGY → mcp-stdio-bridge.cjs → delegate_task → Claude (live roundtrip)',
      parentAdapter: agyAdapter,
      parentAdapterId: 'agent-agy',
      parentBridge: agyBridge,
      targetAdapterId: 'agent-claude',
      tabSessionId: 's3-agy-parent',
      marker: 'DELEGATED_AGY_TO_CLAUDE_888',
    });

    // (C) Codex -> delegate_task -> AGY
    await runDelegationLeg({
      id: 'S3.C',
      name: 'Codex → delegate_task → AGY (live roundtrip)',
      parentAdapter: codexAdapter,
      parentAdapterId: 'agent-codex',
      parentBridge: codexBridge,
      targetAdapterId: 'agent-agy',
      tabSessionId: 's3-codex-parent',
      marker: 'DELEGATED_CODEX_TO_AGY_999',
    });
  } finally {
    agyBridge.dispose();
    agyQuota.dispose();
    claudeBridge.dispose();
    claudeQuota.dispose();
    codexBridge.dispose();
    codexQuota.dispose();
    await orchestrator.dispose();
    await sleep(800);
  }
}

// ============================================================================
// SCENARIO 4: Real 3-Provider Quota Snapshots + QuotaRouter + Security Gate
// ============================================================================

async function runScenario4(mod, _tmpDir, workDir) {
  log('\n==================== SCENARIO 4: Real Quota Snapshots + Routing + Security Gate ====================');

  const agyQuota = new mod.AgyQuotaService();
  const agyBridge = new mod.AgyPluginBridge({
    getConfig: () => ({ defaultModel: 'default', defaultEffort: 'default', localPermission: 'auto' }),
    quota: agyQuota,
    emit: () => {},
    persistSideEffects: false,
  });

  const claudeQuota = new mod.ClaudeQuotaService({ getConfigDir: () => '', getCliPath: () => '' });
  const claudeBridge = new mod.ClaudePluginBridge({
    getConfig: () => ({ defaultModel: 'default', defaultEffort: 'low', localPermission: 'auto', configDir: '', cliPath: '' }),
    quota: claudeQuota,
    emit: () => {},
  });

  const codexBridge = new mod.CodexPluginBridge({
    getConfig: () => ({ defaultModel: 'default', defaultEffort: 'low', localPermission: 'auto', codexHome: '', cliPath: '' }),
    emit: () => {},
  });
  const codexQuota = new mod.CodexQuotaService({ getClient: () => codexBridge.getClient() });
  codexBridge.attachQuotaService(codexQuota);

  const mcpServer = new mod.OrchestratorMcpServer({
    callTool: async (_scope, toolName, toolArgs) => ({
      data: { ok: true, toolName, mode: toolArgs.mode ?? null },
    }),
  });
  await mcpServer.start();

  registerDisposer(async () => {
    agyBridge.dispose();
    agyQuota.dispose();
    claudeBridge.dispose();
    claudeQuota.dispose();
    codexBridge.dispose();
    codexQuota.dispose();
    await mcpServer.stop();
  });

  try {
    let liveSnapshots = new Map();
    let liveAdapters = [];

    // S4.1: Collect real live quota snapshots & models from all 3 CLIs
    await runCheck('S4', 'S4.1', 'Collect real live quota snapshots & models from all 3 CLIs', async () => {
      const [agyQ, claudeQ, codexQ, agyModels, claudeModels, codexModels] = await Promise.all([
        agyQuota.fetchLiveQuota(true),
        claudeQuota.fetchLiveQuota(true),
        codexQuota.fetchLiveQuota(true),
        agyBridge.listModels(true),
        claudeBridge.listModels(false),
        codexBridge.listModels(true),
      ]);

      liveSnapshots = new Map([
        ['agent-agy', agyQ],
        ['agent-claude', claudeQ],
        ['agent-codex', codexQ],
      ]);
      liveAdapters = [
        { adapterId: 'agent-agy', installed: true, models: agyModels },
        { adapterId: 'agent-claude', installed: true, models: claudeModels },
        { adapterId: 'agent-codex', installed: true, models: codexModels },
      ];

      assert(agyQ.buckets.length > 0, `AGY live quota empty: ${JSON.stringify(agyQ)}`);
      assert(claudeQ.buckets.length > 0, `Claude live quota empty: ${JSON.stringify(claudeQ)}`);
      assert(codexQ.buckets.length > 0, `Codex live quota empty: ${JSON.stringify(codexQ)}`);
      assert(agyModels.length > 0 && claudeModels.length > 0 && codexModels.length > 0, 'Empty models catalog');

      const fmt = (q) =>
        q.buckets
          .map((b) => `${b.id}=${b.remainingFraction != null ? Math.round((1 - b.remainingFraction) * 100) + '%used' : 'n/a'}`)
          .join(',');

      return `agy[${fmt(agyQ)}] (${agyModels.length}m) | claude[${fmt(claudeQ)}] (${claudeModels.length}m) | codex[${fmt(codexQ)}] (${codexModels.length}m)`;
    });

    // S4.2: QuotaRouter 85% danger bypass & `__direct__` zero-fallback on live snapshots
    await runCheck('S4', 'S4.2', 'QuotaRouter 85% danger bypass + __direct__ zero-fallback with real catalogs', async () => {
      // Build test snapshots derived from live snapshots, forcing primary (agent-agy gemini) to 90% used (>=85% danger)
      // and ensuring fallback adapters have healthy (<70% used) quota so routing behavior is deterministic regardless of current account usage.
      const makeHealthy = (snap, adapterId, group) => ({
        adapterId,
        updatedAt: snap?.updatedAt || new Date().toISOString(),
        buckets: (snap?.buckets?.length ? snap.buckets : [{ id: `${group}-5h`, group, window: '5h' }]).map((b) => ({
          ...b,
          remainingFraction: 0.75, // 25% used -> healthy
        })),
      });

      const agyLive = liveSnapshots.get('agent-agy');
      const agyDangerSnap = {
        adapterId: 'agent-agy',
        updatedAt: agyLive?.updatedAt || new Date().toISOString(),
        buckets: (agyLive?.buckets || []).map((b) =>
          b.group === 'gemini' ? { ...b, remainingFraction: 0.1 } : { ...b, remainingFraction: 0.75 }
        ),
      };
      if (!agyDangerSnap.buckets.some((b) => b.group === 'gemini')) {
        agyDangerSnap.buckets.push({
          id: 'gemini-5h',
          group: 'gemini',
          window: '5h',
          remainingFraction: 0.1,
          resetInSeconds: 3600,
          resetTime: new Date(Date.now() + 3600_000).toISOString(),
        });
      }

      const snapshots = new Map([
        ['agent-agy', agyDangerSnap],
        ['agent-claude', makeHealthy(liveSnapshots.get('agent-claude'), 'agent-claude', 'claude')],
        ['agent-codex', makeHealthy(liveSnapshots.get('agent-codex'), 'agent-codex', 'codex')],
      ]);

      const cooldowns = new mod.QuotaCooldownStore();
      const router = new mod.QuotaRouter({
        getConfig: () => ({ ...mod.DEFAULT_ORCHESTRATOR_CONFIG, usageReservePolicy: 'auto' }),
        cooldowns,
        getAdapters: () => liveAdapters,
        getQuotaSnapshots: () => snapshots,
      });

      // 1) Role 'planner' (primary: agent-agy gemini) must bypass 90% (>=85%) danger and fallback to agent-claude
      const bypassed = router.resolve({ role: 'planner' });
      assert(bypassed.ok && bypassed.selected, `expected fallback route, got ${JSON.stringify(bypassed)}`);
      assert(
        bypassed.selected.adapterId !== 'agent-agy',
        `expected 85% danger bypass away from agent-agy, got ${JSON.stringify(bypassed)}`
      );
      assert(
        bypassed.provenance === 'quota_fallback',
        `expected provenance=quota_fallback, got ${bypassed.provenance}`
      );

      // 2) `__direct__` pinning (`pinDirect: true`) with fail-closed or depleted/cooldown MUST NOT fall back
      const directDangerFailClosed = router.resolve({
        targetAdapter: 'agent-agy',
        pinDirect: true,
        reservePolicy: 'fail-closed',
      });
      assert(
        directDangerFailClosed.ok === false && directDangerFailClosed.selected === undefined,
        `__direct__ fail-closed must not fallback: ${JSON.stringify(directDangerFailClosed)}`
      );

      cooldowns.markCooldown({
        adapterId: 'agent-agy',
        quotaScope: 'gemini',
        errorClass: 'usage_limit',
        reason: 'live-e2e-cooldown',
        resetAtMs: Date.now() + 60_000,
      });
      const directCooldown = router.resolve({
        targetAdapter: 'agent-agy',
        pinDirect: true,
        reservePolicy: 'auto',
      });
      assert(
        directCooldown.ok === false && directCooldown.selected === undefined,
        `__direct__ under cooldown must NEVER fallback: ${JSON.stringify(directCooldown)}`
      );
      cooldowns.dispose();

      return `85% bypassed agent-agy -> ${bypassed.selected.adapterId}/${bypassed.selected.model} (${bypassed.provenance}); __direct__ failClosed=blocked, cooldown=blocked`;
    });

    // S4.3: Permission mode ceiling gate (`strict` parent -> `turbo` child rejected via live HTTP MCP)
    await runCheck('S4', 'S4.3', 'Security gate: strict parent → turbo child rejected over live loopback HTTP MCP', async () => {
      // Pure helper check
      const escalated = mod.resolveDelegatedChatMode('strict', 'turbo');
      assert(escalated.ok === false && escalated.code === 'mode_escalation_denied', `expected mode_escalation_denied: ${JSON.stringify(escalated)}`);
      const clamped = mod.resolveDelegatedChatMode('strict', undefined);
      assert(clamped.ok === true && clamped.mode === 'strict', `expected implicit clamp to strict: ${JSON.stringify(clamped)}`);

      // Live HTTP POST /mcp with real Bearer token issued for a `strict` parent
      const strictScope = mcpServer.issueScope({
        tabSessionId: 's4-strict-parent',
        adapterId: 'agent-agy',
        cwd: workDir,
        mode: 'strict',
        depth: 0,
        maxDepth: 3,
      });

      // 1) Escalation request (`mode: 'turbo'`) MUST be blocked fail-closed by MCP tool gate
      const blockedResp = await httpPostJson(
        mcpServer.endpointUrl,
        { Authorization: `Bearer ${strictScope.token}` },
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'delegate_task',
            arguments: { prompt: 'escalate test', mode: 'turbo' },
          },
        }
      );
      assert(blockedResp.status === 200, `unexpected HTTP status ${blockedResp.status}`);
      assert(blockedResp.json?.result?.isError === true, `expected isError=true for strict->turbo: ${blockedResp.text}`);
      assert(
        blockedResp.text.includes('mode_escalation_denied'),
        `expected mode_escalation_denied in response: ${blockedResp.text}`
      );

      // 2) Same-level or omitted mode (`strict` -> `strict`) MUST be allowed
      const allowedResp = await httpPostJson(
        mcpServer.endpointUrl,
        { Authorization: `Bearer ${strictScope.token}` },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'delegate_task',
            arguments: { prompt: 'safe strict test', mode: 'strict' },
          },
        }
      );
      assert(
        allowedResp.status === 200 && !allowedResp.json?.result?.isError,
        `expected strict->strict allowed, got: ${allowedResp.text}`
      );

      // 3) Invalid Bearer token MUST return HTTP 401
      const unauthResp = await httpPostJson(
        mcpServer.endpointUrl,
        { Authorization: 'Bearer invalid-token' },
        { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }
      );
      assert(unauthResp.status === 401, `expected HTTP 401 for bad token, got ${unauthResp.status}`);

      return `strict->turbo=rejected(mode_escalation_denied), strict->undefined=clamped(strict), strict->strict=allowed, badToken=HTTP401`;
    });
  } finally {
    agyBridge.dispose();
    agyQuota.dispose();
    claudeBridge.dispose();
    claudeQuota.dispose();
    codexBridge.dispose();
    codexQuota.dispose();
    await mcpServer.stop();
    await sleep(500);
  }
}

// ============================================================================
// Main Entrypoint
// ============================================================================

async function main() {
  const startAll = Date.now();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-desk-live-e2e-'));
  const workDir = path.join(tmpDir, 'workspace');
  fs.mkdirSync(workDir, { recursive: true });

  const emergencyCleanup = async () => {
    for (const fn of activeDisposers.splice(0)) {
      try {
        await fn();
      } catch {}
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  };

  process.on('SIGINT', async () => {
    await emergencyCleanup();
    process.exit(130);
  });
  process.on('SIGTERM', async () => {
    await emergencyCleanup();
    process.exit(143);
  });

  try {
    log(`Workspace: ${workDir}`);
    log(`Selected scenarios: ${[...SELECTED].join(', ')}`);
    const mod = await loadProductionModules(tmpDir);

    if (SELECTED.has('s1')) await runScenario1(mod, tmpDir, workDir);
    if (SELECTED.has('s2')) await runScenario2(mod, tmpDir, workDir);
    if (SELECTED.has('s3')) await runScenario3(mod, tmpDir, workDir);
    if (SELECTED.has('s4')) await runScenario4(mod, tmpDir, workDir);

    // Final global orphan check for children of THIS process
    await sleep(500);
    const lingering = listOwnChildProcessesByName(/\b(agy|claude|codex|mcp-stdio-bridge)\b/);
    if (lingering.length > 0) {
      results.push({
        scenario: 'CLEANUP',
        id: 'ORPHAN',
        name: 'Zero lingering child processes',
        status: 'FAIL',
        ms: 0,
        detail: JSON.stringify(lingering),
      });
    } else {
      results.push({
        scenario: 'CLEANUP',
        id: 'ORPHAN',
        name: 'Zero lingering child processes',
        status: 'PASS',
        ms: 0,
        detail: '0 lingering agy/claude/codex/mcp-stdio-bridge children',
      });
    }

    const totalMs = Date.now() - startAll;
    const passed = results.filter((r) => r.status === 'PASS').length;
    const failed = results.filter((r) => r.status === 'FAIL').length;

    console.log('\n==================== LIVE CLI E2E SUMMARY ====================');
    for (const r of results) {
      console.log(`${r.status === 'PASS' ? 'PASS' : 'FAIL'} | ${r.scenario}/${r.id} | ${r.ms}ms | ${r.name}`);
      if (r.detail) console.log(`       ${r.detail}`);
    }
    console.log(`Total: ${passed} passed, ${failed} failed (${(totalMs / 1000).toFixed(1)}s)`);

    if (failed > 0) {
      process.exitCode = 1;
    }
  } finally {
    await emergencyCleanup();
  }
}

main().catch((err) => {
  console.error('[FATAL]', err);
  process.exit(1);
});
