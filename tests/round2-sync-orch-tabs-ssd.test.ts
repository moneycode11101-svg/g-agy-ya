import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, describe, it } from 'node:test';
import { CORE_EMPTY_PANE_TYPE, useLayoutStore as layout } from '../src/kernel/client/layoutStore';
import { useSlotRegistry } from '../src/kernel/client/slotRegistry';
import type { OrchestratorTaskRecord } from '../src/plugins/agent-orchestrator/types';
import { useChatSessionStore as chat } from '../src/plugins/pane-chat/chatStore';
import {
  buildOrchestrationHierarchy as hierarchy,
  conversationKey,
  shouldExpandHierarchyNode as expand,
  type OpenChat,
} from '../src/plugins/sidebar-workspace/orchestrationHierarchy';
import type { ChatMessage, SessionMetrics, SessionSummary } from '../src/shared/types';
import { createTaskLogMonitor, evaluateTaskLogSample } from '../electron/plugins/agent-agy/taskLogHealth';

// Adapter modules capture os.homedir() at import time.
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-round2-'));
const savedEnv = {
  HOME: process.env.HOME,
  JAGYA_HOME: process.env.JAGYA_HOME,
  USERPROFILE: process.env.USERPROFILE,
  NVM_DIR: process.env.NVM_DIR,
};
process.env.HOME = home;
delete process.env.JAGYA_HOME;
process.env.USERPROFILE = home;
process.env.NVM_DIR = path.join(home, '.nvm');
after(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(home, { recursive: true, force: true });
});
assert.equal(os.homedir(), home);
const agy = await import('../electron/plugins/agent-agy/transcript');
const claude = await import('../electron/plugins/agent-claude/transcript');
const models = await import('../electron/plugins/shared/modelCache');
const quotaCache = await import('../electron/plugins/shared/quotaCache');
const quota = await import('../electron/plugins/agent-agy/quota');

describe('P1 layout', () => {
  function seed(...ids: string[]) {
    const tabs = ids.map(id => ({
      id, title: id, pinned: id.startsWith('pin'), paneType: 'test', ownerPluginId: 'test', state: {},
    }));
    layout.setState({
      layout: { type: 'leaf', groupId: 'g' }, focusedGroupId: 'g',
      groups: { g: { id: 'g', activeTabId: ids[0], tabs } },
    });
    return layout.getState();
  }
  const group = () => layout.getState().groups.g;
  const ids = () => group().tabs.map(tab => tab.id);
  afterEach(() => {
    layout.getState().flushPersist();
    layout.setState(layout.getInitialState(), true);
  });

  it('protects pinned tabs on single and bulk close', async () => {
    const s = seed('pin1', 'b', 'pin2', 'c');
    await s.closeTab('g', 'pin1');
    assert.deepEqual(ids(), ['pin1', 'b', 'pin2', 'c']);
    await s.closeAllTabs('g');
    assert.deepEqual(ids(), ['pin1', 'pin2']);
  });

  it('leaves one active fallback when the last group empties', async () => {
    await seed('a', 'b').closeAllTabs('g');
    assert.equal(group().tabs.length, 1);
    assert.equal(group().tabs[0].paneType, CORE_EMPTY_PANE_TYPE);
    assert.equal(group().activeTabId, group().tabs[0].id);
  });

  it('only closes unpinned tabs to the right', async () => {
    await seed('a', 'b', 'c', 'pin', 'd').closeTabsToRight('g', 'b');
    assert.deepEqual(ids(), ['a', 'b', 'pin']);
  });

  it('preserves a tab added while beforeClose is pending', async t => {
    let release!: (approved: boolean) => void;
    const approval = new Promise<boolean>(resolve => { release = resolve; });
    const beforeClose = t.mock.fn(() => approval);
    const unregister = useSlotRegistry.getState().registerPaneType('test', {
      type: 'test', label: 'Test', icon: () => null, Component: () => null,
      createDefaultState: () => ({ title: 'test', state: {} }), beforeClose,
    });
    t.after(unregister);
    const s = seed('keep', 'old');
    const closing = s.closeOtherTabs('g', 'keep');
    assert.equal(beforeClose.mock.callCount(), 1);
    const added = s.addTabToGroup('g', CORE_EMPTY_PANE_TYPE);
    assert.ok(added);
    release(true);
    await closing;
    assert.deepEqual(ids(), ['keep', added]);
    assert.equal(group().activeTabId, added);
  });

  it('debounces split writes, flushes once, and skips unchanged actions', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const writes: number[] = [];
    const notify = (method: string, data: { layout: { ratio: number } }) => {
      if (method === 'kernel:workspace:save') writes.push(data.layout.ratio);
    };
    Object.assign(globalThis, { window: { deskKernel: { rpc: { notify } } } });
    t.after(() => { Reflect.deleteProperty(globalThis, 'window'); });
    const s = seed('a');
    layout.setState({
      bootPhase: 'hydrated',
      groups: { ...s.groups, h: { ...s.groups.g, id: 'h', activeTabId: 'b', tabs: [{ ...group().tabs[0], id: 'b' }] } },
      layout: { type: 'split', id: 'split', dir: 'h', ratio: 0.5, a: s.layout, b: { type: 'leaf', groupId: 'h' } },
    });
    for (const ratio of [0.3, 0.4, 0.6]) s.setSplitRatio('split', ratio);
    assert.deepEqual(writes, []);
    s.flushPersist();
    assert.deepEqual(writes, [0.6]);
    s.flushPersist();
    s.setSidebarOpen(s.sidebarOpen);
    s.setActiveTab('g', 'a');
    t.mock.timers.tick(2500);
    assert.deepEqual(writes, [0.6]);
    s.setSplitRatio('split', 0.7);
    t.mock.timers.tick(300);
    s.setSplitRatio('split', 0.8);
    t.mock.timers.tick(300);
    assert.deepEqual(writes, [0.6]);
    t.mock.timers.tick(100);
    assert.deepEqual(writes, [0.6, 0.8]);
  });
});

function tab(sessionId: string, externalSessionId: string): OpenChat {
  return {
    tabId: sessionId, groupId: 'g', title: sessionId,
    state: {
      sessionId, externalSessionId, agyConversationId: null, adapterId: 'agent-agy',
      cwd: home, model: 'default', effort: '', mode: 'auto',
    },
  };
}

function task(parentSessionId: string, childSessionId: string,
  status: OrchestratorTaskRecord['status'], depth = 1): OrchestratorTaskRecord {
  return {
    parentSessionId, childSessionId, status, depth, taskId: parentSessionId + ':' + childSessionId,
    parentAdapterId: 'agent-agy', adapterId: 'agent-agy', title: childSessionId, prompt: 'test',
    role: 'general', model: 'default', effort: '', mode: 'auto', cwd: home, waitMode: 'async',
    watchdogStage: 'idle', planOnlyContinuations: 0, createdAtMs: 1, startedAtMs: null,
    endedAtMs: null, lastActivityAtMs: 1, partialOutputPreview: '', finalOutput: null, error: null,
  };
}

describe('P2 sidebar hierarchy', () => {
  const lead = tab('A', 'external');
  it('bridges adapter + conversation via the tab, not directly to a task parent', () => {
    const summary: SessionSummary = {
      adapterId: 'agent-agy', conversationId: 'external', source: 'cli', title: 'Lead',
      projectId: '', projectLabel: '', updatedAt: 1, currentContext: 0, model: '',
    };
    const worker = tab('C', 'worker');
    const result = hierarchy([summary, { ...summary, adapterId: 'agent-claude' }],
      [lead, tab('B', 'middle'), worker], [
        task('B', 'C', 'awaiting_user', 2), task('A', 'B', 'running'), task('external', 'wrong', 'failed'),
      ], {});
    const root = result.byConversation.get(conversationKey('agent-agy', 'external'));
    assert.ok(root);
    assert.equal(root.summary, summary);
    assert.equal(root.tab, lead);
    assert.equal(root.totalTasks, 2);
    assert.equal(root.children[0].tab?.state.sessionId, 'B');
    assert.equal(root.children[0].children[0].tab, worker);
    assert.equal(root.status, 'attention');
    assert.equal(root.attentionCount, 1);
    assert.equal(root.failedCount, 0);
    assert.deepEqual(result.orphans.map(n => n.task?.childSessionId), ['wrong']);
    assert.equal(result.byConversation.has(conversationKey('agent-claude', 'external')), false);
  });

  it('visits each edge in a closed cycle once', () => {
    const result = hierarchy([], [lead, tab('B', 'middle')],
      [task('A', 'B', 'running'), task('B', 'A', 'completed', 2)], {});
    assert.equal(result.counts.totalTasks, 2);
    assert.equal(result.orphans.length, 1);
    assert.deepEqual(result.orphans[0].children[0].children, []);
  });

  it('rolls up the highest priority regardless of sibling order', () => {
    const statuses = ['cancelled', 'completed', 'queued', 'running', 'failed', 'awaiting_user'] as const;
    assert.equal(hierarchy([], [lead], [], {}).leads[0].status, 'idle');
    for (const failure of ['failed', 'stalled'] as const) {
      const tasks = statuses.map(s => task('A', s, s === 'failed' ? failure : s));
      statuses.forEach((s, i) => {
        const subset = tasks.slice(0, i + 1);
        for (const order of [subset, [...subset].reverse()]) {
          assert.equal(hierarchy([], [lead], order, {}).leads[0].status, s === 'awaiting_user' ? 'attention' : s);
        }
      });
    }
  });

  it('lead-only overrides attention, then falls back to manual expansion', () => {
    const opts = { leadOnly: false, autoExpandAttention: true, attentionCount: 1, manuallyExpanded: false };
    assert.equal(expand({ ...opts, leadOnly: true, manuallyExpanded: true }), false);
    assert.equal(expand(opts), true);
    assert.equal(expand({ ...opts, attentionCount: 0 }), false);
    assert.equal(expand({ ...opts, autoExpandAttention: false }), false);
    assert.equal(expand({ ...opts, autoExpandAttention: false, manuallyExpanded: true }), true);
  });
});

const epoch = Date.UTC(2026, 0, 1);
function markMtime(file: string) {
  fs.utimesSync(file, 100, 100);
  return fs.statSync(file).mtimeMs;
}

describe('P4 transcripts and session titles', () => {
  const sessions = path.join(home, '.jagya', 'userdata', 'sessions.json');

  it('reads legacy sessions only until the explicit home has a Jagya session file', () => {
    const fixture = path.join(home, 'explicit');
    const geminiDir = path.join(fixture, '.gemini');
    const legacy = path.join(geminiDir, 'antigravity', 'agy-desk-sessions.json');
    const current = path.join(fixture, '.jagya', 'userdata', 'sessions.json');
    const ids = () => agy.listRecentSessions(40, geminiDir).map(s => s.conversationId);
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(legacy, JSON.stringify([{ conversationId: 'legacy' }]));
    assert.deepEqual(ids(), ['legacy']);
    fs.mkdirSync(path.dirname(current), { recursive: true });
    fs.writeFileSync(current, JSON.stringify([{ conversationId: 'current' }]));
    assert.deepEqual(ids(), ['current']);
  });

  const latest = () => JSON.parse(fs.readFileSync(sessions, 'utf8'))[0];

  function transcript(id: string, source: 'app' | 'cli', offset: number, step: number, mtime: number) {
    const app = source === 'app';
    const dir = path.join(home, '.gemini', app ? 'antigravity' : 'antigravity-cli',
      'brain', id, '.system_generated', 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, app ? 'transcript_full.jsonl' : 'transcript.jsonl');
    const line = JSON.stringify({
      type: 'USER_INPUT', step_index: step, content: source, created_at: new Date(epoch + offset).toISOString(),
    });
    fs.writeFileSync(file, line + (app ? '\n' : '\n{"type":"USER_INPUT","content":"partial"'));
    fs.utimesSync(file, 100, (epoch + mtime) / 1000);
    return file;
  }

  it('selects a 500ms newer CLI record and skips its incomplete JSONL tail', () => {
    transcript('fresh', 'app', 0, 2, 0);
    const file = transcript('fresh', 'cli', 500, 2, 500);
    assert.equal(agy.resolveTranscriptPath('fresh'), file);
    const result = agy.loadTranscriptMessagesWithMeta('fresh');
    assert.deepEqual(result.messages.map(m => m.text), ['cli']);
    assert.ok(result.revision.startsWith(file + ':'));
  });

  it('orders by timestamp, step, then exact mtime before preferring full', () => {
    const app = transcript('order', 'app', 0, 2, 0);
    const cli = transcript('order', 'cli', 500, 1, -500);
    assert.equal(agy.resolveTranscriptPath('order'), cli);
    transcript('order', 'cli', 0, 3, -500);
    assert.equal(agy.resolveTranscriptPath('order'), cli);
    transcript('order', 'cli', 0, 2, 500);
    assert.equal(agy.resolveTranscriptPath('order'), cli);
    transcript('order', 'cli', 0, 2, 0);
    assert.equal(agy.resolveTranscriptPath('order'), app);
    assert.deepEqual(agy.loadTranscriptMessagesWithMeta('order').messages.map(m => m.text), ['app']);
  });

  it('skips duplicate registrations within 30s and preserves titles on resume', t => {
    t.mock.timers.enable({ apis: ['Date'], now: epoch });
    const entry = { conversationId: 'resume-test', title: 'Original', cwd: home };
    agy.registerOwnSession(entry);
    const before = markMtime(sessions);
    t.mock.timers.tick(29_999);
    agy.registerOwnSession(entry);
    assert.equal(fs.statSync(sessions).mtimeMs, before);
    t.mock.timers.tick(1);
    agy.registerOwnSession({ ...entry, title: 'Next prompt' });
    assert.equal(latest().updatedAt, epoch + 30_000);
    assert.equal(latest().title, 'Original');
    agy.registerOwnSession({ ...entry, title: 'Renamed', explicitTitle: true });
    assert.equal(latest().title, 'Renamed');
    agy.registerOwnSession({ ...entry, title: '새 채팅', explicitTitle: true });
    assert.equal(latest().title, 'Renamed');
  });

  it('replaces fallback titles with a valid title', () => {
    for (const title of [undefined, '새 채팅']) {
      const conversationId = 'fallback-' + (title ?? 'id');
      agy.registerOwnSession({ conversationId, title });
      assert.equal(latest().title, title ?? conversationId.slice(0, 8));
      agy.registerOwnSession({ conversationId, title: 'Project' });
      assert.equal(latest().title, 'Project');
    }
  });
});

describe('P4 task log health', () => {
  const mib = 1024 * 1024;
  const sample = (size: number, mtimeMs: number) => ({ ino: 1, size, mtimeMs });

  it('detects O_TRUNC and recovery on the same inode', () => {
    const initial = evaluateTaskLogSample(undefined, sample(mib / 2, 1), 0);
    const drop = evaluateTaskLogSample(initial.state, sample(0, 2), 8000);
    assert.equal(drop.reason, 'truncate_rewrite');
    assert.equal(drop.level, 'critical');
    const recovery = evaluateTaskLogSample(drop.state, sample(mib / 2, 3), 16000);
    assert.equal(recovery.reason, 'truncate_rewrite');
  });

  it('ignores a stopped 20MiB log', () => {
    const old = sample(20 * mib, 1);
    let result = evaluateTaskLogSample(undefined, old, epoch);
    assert.equal(result.reason, undefined);
    for (let i = 1; i <= 5; i++) {
      result = evaluateTaskLogSample(result.state, old, epoch + i * 8000);
      assert.equal(result.reason, undefined);
    }
  });

  it('alerts on three updates within 30s, suppresses repeats for 5min but escalates immediately', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: epoch });
    const dir = path.join(home, 'tasks');
    fs.mkdirSync(dir);
    const file = path.join(dir, 'task-active.log');
    fs.writeFileSync(file, '');
    const alerts: string[] = [];
    const monitor = createTaskLogMonitor(a => alerts.push(a.reason + ':' + a.level), () => [dir]);
    t.after(() => monitor.dispose());
    monitor.setSessions(['active']);
    async function update(seconds: number, size: number) {
      t.mock.timers.setTime(epoch + seconds * 1000);
      fs.truncateSync(file, size * mib);
      fs.utimesSync(file, 100, Date.now() / 1000);
      await monitor.scan();
    }
    await update(0, 2);
    await update(8, 3);
    await update(16, 4);
    assert.deepEqual(alerts, []);
    await update(24, 5);
    assert.deepEqual(alerts, ['rapid_growth:warn']);
    await update(32, 6);
    assert.equal(alerts.length, 1);
    await update(40, 10);
    assert.deepEqual(alerts, ['rapid_growth:warn', 'rapid_growth:critical']);
    await update(320, 11);
    await update(330, 12);
    await update(339, 13);
    assert.equal(alerts.length, 2);
    await update(340, 14);
    assert.deepEqual(alerts, ['rapid_growth:warn', 'rapid_growth:critical', 'rapid_growth:critical']);
  });
});

describe('P4 cache writes and quota retries', () => {
  it('keeps cache reads and writes scoped to the current JAGYA_HOME after import', () => {
    const root = path.join(home, 'custom-profile');
    const list = [{ value: 'custom', label: 'Custom' }];
    const buckets = [{ id: 'custom', remainingFraction: 1, resetInSeconds: null, resetTime: null }];
    process.env.JAGYA_HOME = root;
    try {
      models.saveCachedAdapterModels('custom', list);
      quotaCache.saveCachedAdapterQuota('custom', { buckets, updatedAt: null });
      assert.ok(fs.existsSync(path.join(root, 'caches', 'models.json')));
      assert.ok(fs.existsSync(path.join(root, 'caches', 'quota.json')));
      assert.deepEqual(models.loadCachedAdapterModels('custom'), list);
      assert.deepEqual(quotaCache.loadCachedAdapterQuota('custom')?.snapshot.buckets, buckets);
    } finally {
      delete process.env.JAGYA_HOME;
    }
    assert.equal(models.loadCachedAdapterModels('custom'), null);
    assert.equal(quotaCache.loadCachedAdapterQuota('custom'), null);
  });

  it('does not rewrite identical model lists', () => {
    const list = [{ value: 'test-model', label: 'Test' }];
    models.saveCachedAdapterModels('test', list);
    const before = markMtime(models.UNIFIED_MODELS_CACHE_PATH);
    models.saveCachedAdapterModels('test', [{ ...list[0] }]);
    assert.equal(fs.statSync(models.UNIFIED_MODELS_CACHE_PATH).mtimeMs, before);
    assert.deepEqual(models.loadCachedAdapterModels('test'), list);
  });

  function fakeAgy() {
    const bin = path.join(home, '.local', 'bin', 'agy');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, '#!/bin/sh\necho attempt >> attempts\ncat usage.json\n', { mode: 0o755 });
    fs.writeFileSync(path.join(home, 'attempts'), '');
    assert.equal(quota.resolveAgyBinary(), bin);
    return new quota.AgyQuotaService();
  }

  it('skips quota writes when only updatedAt and reset_in_seconds change', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: epoch });
    const service = fakeAgy();
    t.after(() => service.dispose());
    const bucket = { id: 'test', remaining_fraction: 0.5, reset_time: new Date(epoch + 3600000).toISOString() };
    fs.writeFileSync(path.join(home, 'usage.json'), JSON.stringify({
      command: { data: { groups: [{ name: 'Test', buckets: [bucket] }] } },
    }));
    const first = await service.fetchLiveQuota();
    assert.equal(first.buckets[0].resetInSeconds, 3600);
    const before = markMtime(quota.LIVE_QUOTA_PATH);
    t.mock.timers.tick(120_000);
    const next = await service.fetchLiveQuota();
    assert.notEqual(next.updatedAt, first.updatedAt);
    assert.equal(next.buckets[0].resetInSeconds, 3480);
    assert.equal(fs.statSync(quota.LIVE_QUOTA_PATH).mtimeMs, before);
  });

  it('backs off failed quota attempts for 30s then 60s', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: epoch });
    const service = fakeAgy();
    t.after(() => service.dispose());
    fs.writeFileSync(path.join(home, 'usage.json'), '{"error":"offline"}');
    const attempts = () => fs.readFileSync(path.join(home, 'attempts'), 'utf8').trim().split('\n').length;
    assert.equal((await service.fetchLiveQuota()).error, 'offline');
    for (const delay of [30_000, 60_000]) {
      const count = attempts();
      t.mock.timers.tick(delay - 1);
      await service.fetchLiveQuota();
      assert.equal(attempts(), count);
      t.mock.timers.tick(1);
      assert.equal((await service.fetchLiveQuota()).error, 'offline');
      assert.equal(attempts(), count + 1);
    }
  });
});

describe('P3 chat sync and session_init protection', () => {
  const msg = (id: string, role: 'user' | 'assistant', text: string, streaming = false): ChatMessage => ({
    id, role, text, createdAt: epoch, streaming,
  });
  const metrics = (conversationId: string, used: number, extra: Partial<SessionMetrics> = {}): SessionMetrics => ({
    conversationId,
    model: 'gemini-4-neon-xhigh',
    currentContext: used,
    contextWindow: 1_000_000,
    usedPct: used / 10_000,
    invocations: 1,
    lastCacheRead: 0,
    lastInputTokens: used,
    lastCacheHitPct: 0,
    lastCallAt: epoch + used,
    lastTurnTokens: used,
    lastTurnCalls: 1,
    lastTurnOutput: 100,
    tokPerSec: 50,
    sessionCumulative: used,
    overallCacheHitPct: 0,
    toolDeltas: [],
    recentTurns: [],
    quotaBuckets: [],
    quotaUpdatedAt: null,
    ...extra,
  });

  afterEach(() => {
    chat.setState(chat.getInitialState(), true);
  });

  it('refreshes stale idle messages atomically while preserving runtime metrics and blocking empty overwrites', () => {
    const sid = 'sess-sync-1';
    chat.getState().hydrateSession(
      sid,
      [msg('u1', 'user', 'hello'), msg('a1', 'assistant', 'old')],
      metrics('conv-1', 10_000, { compactRecoveryState: 'compacting', limitAutoResumeAt: epoch + 60_000 }),
      { sourceIdentity: 'agent-agy:conv-1', revision: 'rev-1' }
    );
    // Transient empty load must not clear existing messages
    chat.getState().hydrateSession(sid, [], null, { sourceIdentity: 'agent-agy:conv-1', revision: 'rev-empty' });
    assert.equal(chat.getState().messagesBySession[sid].length, 2);

    // Fresher disk snapshot updates messages AND keeps runtime-only metrics fields
    chat.getState().hydrateSession(
      sid,
      [msg('u1', 'user', 'hello'), msg('a1', 'assistant', 'old'), msg('u2', 'user', 'next'), msg('a2', 'assistant', 'latest')],
      metrics('conv-1', 25_000),
      { sourceIdentity: 'agent-agy:conv-1', revision: 'rev-2' }
    );
    assert.equal(chat.getState().messagesBySession[sid].length, 4);
    assert.equal(chat.getState().messagesBySession[sid].at(-1)?.text, 'latest');
    assert.equal(chat.getState().metricsBySession[sid]?.currentContext, 25_000);
    assert.equal(chat.getState().metricsBySession[sid]?.compactRecoveryState, 'compacting');
    assert.equal(chat.getState().metricsBySession[sid]?.limitAutoResumeAt, epoch + 60_000);
  });

  it('never overwrites messages while running, compacting, streaming, or queued', () => {
    const sid = 'sess-busy-1';
    const initial = [msg('u1', 'user', 'work'), msg('a1', 'assistant', 'live draft', true)];
    chat.setState({
      messagesBySession: { [sid]: initial },
      runningSessions: { [sid]: true },
      hydratedSourceBySession: { [sid]: 'agent-agy:conv-busy' },
    });
    chat.getState().hydrateSession(sid, [msg('u1', 'user', 'work'), msg('a1', 'assistant', 'stale')], null, {
      sourceIdentity: 'agent-agy:conv-busy', revision: 'rev-stale',
    });
    assert.equal(chat.getState().messagesBySession[sid].at(-1)?.text, 'live draft');

    chat.setState({
      runningSessions: { [sid]: false },
      compactingSessions: { [sid]: true },
      messagesBySession: { [sid]: [msg('u1', 'user', 'work'), msg('a1', 'assistant', 'live draft', false)] },
    });
    chat.getState().hydrateSession(sid, [msg('u1', 'user', 'work')], null, {
      sourceIdentity: 'agent-agy:conv-busy', revision: 'rev-stale-2',
    });
    assert.equal(chat.getState().messagesBySession[sid].length, 2);
  });

  it('warns and preserves visible history when session_init switches conversation ID unexpectedly', () => {
    const sid = 'sess-switch-1';
    let tabState = {
      sessionId: sid,
      adapterId: 'agent-agy',
      externalSessionId: 'conv-old',
      agyConversationId: 'conv-old',
      cwd: home,
      model: 'gemini-4-neon-xhigh',
      effort: '',
      mode: 'turbo' as const,
      orchestrationMode: 'solo' as const,
    };
    chat.getState().setCallbacks({
      invokeRpc: async () => null,
      updateTabStateBySession: (_s, patch) => { tabState = { ...tabState, ...patch }; },
      updateTabTitleBySession: () => {},
      findTabBySessionId: (id) => (id === sid ? { groupId: 'g', tabId: 't', state: tabState } : null),
    });
    chat.getState().hydrateSession(sid, [msg('u1', 'user', 'old q'), msg('a1', 'assistant', 'old a')], null, {
      sourceIdentity: 'agent-agy:conv-old', revision: 'rev-old',
    });
    chat.getState().handleAgentEvent({
      type: 'session_init', adapterId: 'agent-agy', tabSessionId: sid, agyConversationId: 'conv-new',
    });
    assert.ok((chat.getState().noticesBySession[sid] || []).some((n) => n.level === 'warn'));
    // Subsequent sync for the new ID must NOT wipe out existing visible history
    chat.getState().hydrateSession(sid, [msg('u2', 'user', 'fresh')], null, {
      sourceIdentity: 'agent-agy:conv-new', revision: 'rev-new',
    });
    assert.equal(chat.getState().messagesBySession[sid][0].text, 'old q');
  });
});
