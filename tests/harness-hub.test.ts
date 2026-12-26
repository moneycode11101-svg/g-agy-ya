import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { TrajectoryStore, type Turn } from '../electron/plugins/agent-core/trajectoryStore';
import { buildHarnessSnapshot, loadHarnessConfig, saveHarnessConfig } from '../electron/plugins/agent-pi/harnessConfig';
import { getJagyaPaths } from '../electron/plugins/shared/jagyaPaths.mjs';

const previous = process.env.JAGYA_HOME;
let home: string;
beforeEach(() => {
  home = mkdtempSync(path.join(os.tmpdir(), 'harness-test-'));
  process.env.JAGYA_HOME = home;
});
afterEach(() => {
  if (previous === undefined) delete process.env.JAGYA_HOME;
  else process.env.JAGYA_HOME = previous;
  rmSync(home, { recursive: true, force: true });
});

test('safe defaults, atomic partial updates and corrupt config recovery', () => {
  const file = path.join(home, 'userdata', 'harness.json');
  const defaults = loadHarnessConfig();
  assert.deepEqual(defaults, { mode: 'custom', modules: {
    router: true, mcpProxy: true, toolGate: true, oppiPlumbing: true, resultPages: true, trajectoryStore: true,
  } });
  saveHarnessConfig({ mode: 'raw', modules: { router: false } });
  const first = statSync(file);
  saveHarnessConfig(JSON.parse('{"mode":"other","modules":{"router":1,"mcpProxy":false,"unknown":true}}'));
  assert.notEqual(statSync(file).ino, first.ino);
  assert.deepEqual(readdirSync(path.dirname(file)), ['harness.json']);
  assert.deepEqual(loadHarnessConfig(), { mode: 'raw', modules: { ...defaults.modules, router: false, mcpProxy: false } });
  writeFileSync(file, '{');
  assert.deepEqual(loadHarnessConfig(), defaults);
  saveHarnessConfig({ modules: { resultPages: false } });
  assert.equal(loadHarnessConfig().modules.resultPages, false);
});

test('config rejects symlinks at the file and userdata directory', () => {
  const defaults = loadHarnessConfig();
  const { userdataDir } = getJagyaPaths();
  const file = path.join(userdataDir, 'harness.json');
  const target = path.join(home, 'harness.json');
  writeFileSync(target, '{"mode":"raw"}');
  mkdirSync(userdataDir);
  symlinkSync(target, file);
  assert.deepEqual(loadHarnessConfig(), defaults);
  assert.throws(() => saveHarnessConfig({ mode: 'custom' }), /symlink/i);
  assert.ok(lstatSync(file).isSymbolicLink());
  rmSync(userdataDir, { recursive: true });
  symlinkSync(home, userdataDir, 'dir');
  assert.deepEqual(loadHarnessConfig(), defaults);
  assert.throws(() => saveHarnessConfig({ mode: 'custom' }), /symlink/i);
});

test('worker cache key tracks runtime settings but not log visibility', async () => {
  const { harnessKey } = await import('../electron/plugins/agent-pi/worker.mjs');
  const config = loadHarnessConfig();
  const key = harnessKey(config);
  assert.equal(harnessKey(saveHarnessConfig({ modules: { trajectoryStore: false } })), key);
  assert.notEqual(harnessKey({ ...config, mode: 'raw' }), key);
  for (const name of ['router', 'mcpProxy', 'toolGate', 'oppiPlumbing', 'resultPages']) {
    assert.notEqual(harnessKey({ ...config, modules: { ...config.modules, [name]: false } }), key);
  }
});

test('snapshot tolerates missing, empty and damaged databases', () => {
  const file = getJagyaPaths().trajectoriesDbPath;
  mkdirSync(path.dirname(file), { recursive: true });
  assert.equal(existsSync(file), false);
  const empty = buildHarnessSnapshot();
  assert.equal(existsSync(file), false);
  assert.deepEqual(empty.stats, { totalTurns: 0, totalToolCalls: 0, toolErrors: 0, gateBlocks: 0, editFailures: 0 });
  assert.deepEqual(empty.recentEvents, []);
  writeFileSync(file, '');
  assert.deepEqual(buildHarnessSnapshot(), empty);
  assert.equal(statSync(file).size, 0);
  const db = new TrajectoryStore();
  try { assert.deepEqual(db.getRecentEvents(), []); } finally { db.close(); }
  assert.deepEqual(buildHarnessSnapshot(), empty);
  writeFileSync(file, 'not sqlite');
  assert.deepEqual(buildHarnessSnapshot(), empty);
});

test('seven-day totals and newest 20 events, with redaction and stable tie ordering', () => {
  const db = new TrajectoryStore();
  const turn: Turn = {
    id: 'a', adapter: 'pi', model: 'model', effort: null, tab_session_id: 'tab', cwd_hash: null,
    started_at: Date.now(), ended_at: null, status: 'success', duration_ms: null,
    input_tokens: 0, cache_read_tokens: 0, output_tokens: 0, tool_calls: 21, tool_errors: 2,
    gate_blocks: 1, edit_failures: 1, post_edit_rereads: 0, cancelled: 0, error_kind: null, error_summary: null,
  };
  try {
    db.saveTurn(turn);
    db.saveTurn({ ...turn, id: 'b', adapter: 'other' });
    db.saveTurn({ ...turn, id: 'old', started_at: Date.now() - 8 * 86400000 });
    for (let i = 0; i < 21; i++) db.recordEvent(turn, 'edit', 'error', 'plumbing', i, 'token=hidden');
    const [latest] = db.getRecentEvents(1);
    assert.deepEqual({ ...latest }, { id: 21, adapter: 'pi', model: 'model', toolName: 'edit', status: 'error',
      failureClass: 'plumbing', durationMs: 20, errorSnippet: '[redacted]', createdAt: latest.createdAt });
    assert.equal(db.getRecentEvents(1).length, 1);
  } finally { db.close(); }
  const snapshot = buildHarnessSnapshot('1.10.0');
  assert.equal(snapshot.sdkVersion, '1.10.0');
  assert.deepEqual(snapshot.stats, { totalTurns: 2, totalToolCalls: 42, toolErrors: 4, gateBlocks: 2, editFailures: 2 });
  assert.deepEqual(snapshot.recentEvents.map(e => e.id), Array.from({ length: 20 }, (_, i) => 21 - i));
});

test('Pi worker opens raw and unrouted tool sets without expanding plan permissions', async t => {
  const { discoverPi } = await import('../electron/plugins/agent-pi/runtime');
  const { sdk: entry } = discoverPi();
  if (!entry) return t.skip('Pi SDK not installed');
  const sdk = await import(entry);
  const { credentials, openChat } = await import('../electron/plugins/agent-pi/worker.mjs');
  const runtime = await sdk.ModelRuntime.create({
    credentials: credentials(undefined, assert.fail), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
  });
  for (const [mode, raw, effort, extra] of [
    ['auto', true, 'medium', []], ['auto', false, 'medium', []], ['plan', true, 'medium', []],
    ['auto', false, 'persistent', ['clock_now', 'clock_sleep']], ['auto', false, 'ultra', ['delegate_review']],
    ['auto', true, 'persistent', []], ['auto', true, 'ultra', []],
  ] as const) {
    const id = crypto.randomUUID();
    const chat = await openChat(sdk, runtime, {
      id, conversationId: id, cwd: home, agentDir: home, dir: home, modelId: 'gpt-6.3-astra', effort, mode,
      multiAgentEffort: 'medium', persistentBudget: { seconds: 60 },
      harnessConfig: raw ? { mode: 'raw' } : { mode: 'custom', modules: { router: false } },
    }, async () => false, () => {});
    try {
      assert.deepEqual(chat.session.getActiveToolNames(), mode === 'plan' ? ['read'] : ['read', 'edit', 'write', 'bash', ...extra]);
      if (mode === 'auto') {
        const parameters = chat.session.getToolDefinition('bash').parameters;
        assert.equal('match' in parameters.properties, !raw);
      }
    } finally { await chat.dispose(); }
  }
});
