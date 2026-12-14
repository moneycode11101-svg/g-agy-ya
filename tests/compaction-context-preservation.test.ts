import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { Query } from '@anthropic-ai/claude-agent-sdk';
import { isAgyAppOnlySession, isTransientResumeError } from '../electron/plugins/agent-agy/maintenance';
import { ClaudeCompactSettings } from '../electron/plugins/agent-claude/compaction';
import { CodexCompactAttempt } from '../electron/plugins/agent-codex/compactAttempt';
import type { CodexAppServerClient } from '../electron/plugins/agent-codex/rpcClient';

describe('Session preservation boundaries', () => {
  it('AGY classifies only a desktop regular file without a CLI counterpart', t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-desktop-fixture-'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const app = path.join(home, '.gemini', 'antigravity', 'conversations');
    const cli = path.join(home, '.gemini', 'antigravity-cli', 'conversations');
    fs.mkdirSync(app, { recursive: true });
    fs.mkdirSync(cli, { recursive: true });
    const id = '0116639a-1234-4aaa-9000-000000000000';
    assert.equal(isAgyAppOnlySession(id, home), false);
    fs.writeFileSync(path.join(app, id + '.db'), 'not a real database');
    assert.equal(isAgyAppOnlySession(id, home), true);
    fs.mkdirSync(path.join(app, 'folder.db'));
    fs.writeFileSync(path.join(app, '..', 'escape.db'), 'outside conversations');
    assert.equal(isAgyAppOnlySession('folder', home), false);
    assert.equal(isAgyAppOnlySession('../escape', home), false);
    fs.writeFileSync(path.join(cli, id + '.db'), 'cli');
    assert.equal(isAgyAppOnlySession(id, home), false);
    fs.writeFileSync(path.join(cli, 'only-cli.db'), 'cli');
    assert.equal(isAgyAppOnlySession('only-cli', home), false);
  });

  it('AGY retries only an explicit lock or closing diagnostic, never auth or missing history', () => {
    for (const err of [new Error('database is locked'), { data: { code: 'SQLITE_BUSY' } }, 'session is closing']) {
      assert.equal(isTransientResumeError(err), true);
    }
    for (const err of [new Error('conversation not found'), 'authentication required', { prompt: 'SQLITE_BUSY' }]) {
      assert.equal(isTransientResumeError(err), false);
    }
  });

  it('Claude ignores late pre-change usage and clears the prior SDK window without resuming twice', async () => {
    const cfg = { defaultModel: 'sonnet', defaultEffort: 'default', localPermission: 'auto' as const,
      configDir: '', cliPath: '', autoCompactWindow: 180_000 };
    const changes: Record<string, unknown>[] = [];
    let publish!: (value: { autoCompactThreshold: number; isAutoCompactEnabled: boolean }) => void;
    const pending = new Promise<{ autoCompactThreshold: number; isAutoCompactEnabled: boolean }>(r => { publish = r; });
    let calls = 0;
    const query = {
      applyFlagSettings: async (flags: Record<string, unknown>) => { changes.push(flags); },
      getContextUsage: async () => ++calls === 1 ? pending : { isAutoCompactEnabled: false },
    } as unknown as Query;
    const settings = new ClaudeCompactSettings(cfg, () => {});
    const first = settings.apply(query, cfg);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(calls, 1);
    await settings.apply(query, { ...cfg, autoCompactWindow: 'auto', autoCompactEnabled: false,
      precomputeCompactionEnabled: false, idleCompaction: false });
    publish({ autoCompactThreshold: 167_000, isAutoCompactEnabled: true });
    await first;
    assert.deepEqual(changes.map(c => c.autoCompactWindow), [180_000, null]);
    assert.ok(changes.every(c => c.autoContinueAtUsageLimit === false));
    assert.equal(settings.metrics.autoCompactThreshold, undefined);
    assert.equal(settings.metrics.isAutoCompactEnabled, false);
    assert.equal(settings.metrics.precomputeCompactionEnabled, false);
    assert.equal(settings.metrics.idleCompactionEnabled, false);
  });

  it('Claude retries a rejected flag write instead of reporting a new window as applied', async () => {
    const initial = { defaultModel: 'sonnet', defaultEffort: 'default', localPermission: 'auto' as const,
      configDir: '', cliPath: '', autoCompactEnabled: true };
    let attempts = 0;
    const query = {
      async applyFlagSettings() {
        if (++attempts === 1) throw new Error('SDK busy');
      },
    } as unknown as Query;
    const settings = new ClaudeCompactSettings(initial, () => {});
    const next = { ...initial, autoCompactEnabled: false, precomputeCompactionEnabled: true };
    await settings.apply(query, next);
    assert.equal(settings.metrics.isAutoCompactEnabled, true);
    await settings.apply(query, next);
    assert.equal(attempts, 2);
    assert.equal(settings.metrics.isAutoCompactEnabled, false);
    assert.equal(settings.metrics.precomputeCompactionEnabled, false);
  });

  for (const cancelBeforeAck of [false, true]) {
    it('Codex refuses mismatched ACKs without interrupting a foreign writer; cancelled=' + cancelBeforeAck, async t => {
      const threadId = 'source-thread';
      const turnId = 'wrong-turn';
      const sent: string[] = [];
      const controller = new AbortController();
      const client = {
        isAlive: true,
        async request(method: string) {
          sent.push(method);
          return { turnId: 'actual-turn' };
        },
      } as unknown as CodexAppServerClient;
      const compact = new CodexCompactAttempt(client, threadId, 200_000, controller.signal, () => {}, false);
      t.after(() => compact.dispose());
      compact.start();
      assert.equal(compact.handle('turn/started', { threadId: 'unrelated', turn: { id: 'foreign' } }), false);
      assert.equal(compact.id, undefined);
      compact.handle('turn/started', { threadId, turn: { id: turnId } });
      if (cancelBeforeAck) controller.abort();
      compact.handle('thread/compacted', { threadId, turnId });
      compact.handle('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: { last: { totalTokens: 16_000 } } });
      compact.handle('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
      assert.equal((await compact.result).success, false);
      assert.equal(await compact.waitForStop(), false);
      assert.equal(compact.unconfirmedWriter, true);
      assert.deepEqual(sent, ['thread/compact/start']);
    });
  }

  for (const cancelled of [false, true]) {
    it('Codex matches ACK, marker and token usage to one compact turn; cancelled=' + cancelled, async t => {
      const threadId = 'source-thread';
      const turnId = 'native-compact';
      const sent: { method: string; params: unknown }[] = [];
      let acknowledge!: (value: { turnId: string }) => void;
      const ack = new Promise<{ turnId: string }>(resolve => { acknowledge = resolve; });
      const client = {
        isAlive: true,
        request(method: string, params: unknown) {
          sent.push({ method, params });
          return method === 'thread/compact/start' ? ack : Promise.resolve();
        },
      } as unknown as CodexAppServerClient;
      const controller = new AbortController();
      const compact = new CodexCompactAttempt(client, threadId, 200_000, controller.signal, () => {}, false);
      t.after(() => compact.dispose());
      let settled = false;
      void compact.result.then(() => { settled = true; });
      compact.start();
      compact.start();
      assert.deepEqual(sent, [{ method: 'thread/compact/start', params: { threadId } }]);
      compact.handle('turn/started', { threadId, turn: { id: turnId } });
      assert.equal(compact.handle('thread/compacted', { threadId }), false);
      assert.equal(compact.handle('item/completed', { threadId, turnId: 'older', item: { type: 'contextCompaction' } }), false);
      compact.handle('thread/tokenUsage/updated', { threadId, turnId: 'older', tokenUsage: { last: { totalTokens: 1 } } });
      compact.handle('turn/completed', { threadId, turn: { id: 'older', status: 'completed' } });
      compact.handle('item/completed', { threadId, turnId, item: { id: 'marker', type: 'contextCompaction' } });
      if (cancelled) {
        acknowledge({ turnId });
        await Promise.resolve();
        controller.abort();
      }
      compact.handle('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
      await Promise.resolve();
      if (!cancelled) assert.equal(settled, false);
      if (!cancelled) acknowledge({ turnId });
      await new Promise<void>(resolve => setImmediate(resolve));
      if (!cancelled) assert.equal(settled, false, 'stale usage must not prove shrinkage');
      compact.handle('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: { last: { totalTokens: 19_000 } } });
      const result = await compact.result;
      assert.equal(result.success, !cancelled);
      assert.equal(await compact.waitForStop(), true);
      if (!cancelled) assert.equal(result.postTokens, 19_000);
      assert.deepEqual(sent.slice(1), cancelled ? [{ method: 'turn/interrupt', params: { threadId, turnId } }] : []);
    });
  }
});
