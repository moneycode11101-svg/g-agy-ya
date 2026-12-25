import assert from 'node:assert/strict';
import test from 'node:test';
import { ClaudePluginBridge, DEFAULT_CLAUDE_IDLE_TTL_MS } from '../electron/plugins/agent-claude/bridge';
import { DEFAULT_CODEX_IDLE_TTL_MS, VIEWED_CODEX_IDLE_TTL_MS } from '../electron/plugins/agent-codex/bridge';
import { useChatSessionStore } from '../src/plugins/pane-chat/chatStore';

test('Claude and Codex warm worker TTLs', () => {
  assert.equal(DEFAULT_CLAUDE_IDLE_TTL_MS, 15 * 60_000);
  assert.equal(DEFAULT_CODEX_IDLE_TTL_MS, 10 * 60_000);
  assert.equal(VIEWED_CODEX_IDLE_TTL_MS, 20 * 60_000);
});

for (const next of ['default', 'medium'] as const) {
  test(`Claude high → ${next} selects resume only when clearing effort`, async t => {
    const runs: Record<string, unknown>[] = [];
    const efforts: unknown[] = [];
    const sdk = {
      query({ prompt, options }: { prompt: AsyncIterable<unknown>; options: Record<string, unknown> }) {
        runs.push(options);
        return {
          async initializationResult() { return { models: [] }; },
          async applyFlagSettings(flags: Record<string, unknown>) {
            if ('effortLevel' in flags) efforts.push(flags.effortLevel);
          },
          async *[Symbol.asyncIterator]() {
            for await (const _ of prompt) {
              yield { type: 'result', subtype: 'success', result: 'ok', session_id: options.resume ?? options.sessionId };
            }
          },
          close() {},
        };
      },
    };
    const bridge = new ClaudePluginBridge({
      getConfig: () => ({ defaultModel: 'default', defaultEffort: 'default', localPermission: 'auto', configDir: '', cliPath: '' }),
      quota: { getCachedSnapshot: () => ({ buckets: [] }), getInflightModelsPromise: () => null } as any,
      sdkLoader: async () => sdk,
      emit() {},
    });
    t.after(() => bridge.dispose());
    const close = t.mock.method(bridge, 'closeWorker');
    const req = { tabSessionId: 'tab', agyConversationId: null, cwd: process.cwd(),
      model: 'sonnet', prompt: 'hello', mode: 'auto' as const };
    assert.ok((await bridge.sendPrompt({ ...req, effort: 'high' })).ok);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(runs[0].effort, 'high');
    assert.ok(runs[0].sessionId);
    assert.ok((await bridge.sendPrompt({ ...req, effort: next })).ok);
    if (next === 'default') {
      assert.deepEqual(close.mock.calls.map(c => c.arguments), [['tab', { preserveSession: true }]]);
      assert.equal(runs.length, 2);
      assert.equal(runs[1].resume, runs[0].sessionId);
      assert.ok(!('effort' in runs[1]));
      assert.deepEqual(efforts, []);
    } else {
      assert.equal(close.mock.callCount(), 0);
      assert.equal(runs.length, 1);
      assert.deepEqual(efforts, ['medium']);
    }
  });
}

test('chat keeps ten inactive transcripts and evicts the oldest on the eleventh', t => {
  const store = useChatSessionStore;
  const initial = store.getState();
  t.after(() => store.setState(initial, true));
  const ids = Array.from({ length: 11 }, (_, i) => 'inactive-' + i);
  for (const count of [10, 11]) {
    store.setState({ messagesBySession: Object.fromEntries(ids.slice(0, count).map(id => [id, []])) });
    store.getState().evictInactiveSessions(new Set());
    assert.deepEqual(Object.keys(store.getState().messagesBySession), ids.slice(count - 10, count));
  }
});
