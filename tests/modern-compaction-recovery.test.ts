import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createRequire } from 'node:module';
import { resolve as resolvePath } from 'node:path';
import { CompactionDetails } from '../src/plugins/hud-token-bar/CompactionStatus';
import {
  CONTEXT_CONTINUE_MESSAGE, ContextRecovery, isContextOverflow, isEffectiveCompaction,
} from '../electron/plugins/agent-core/contextRecovery';
import { IdleCompactionScheduler } from '../electron/plugins/agent-core/idleCompaction';
import { LimitAutoResumeEngine } from '../electron/plugins/agent-core/limitAutoResume';
import {
  PostCompactRestoreTracker, buildPostCompactContext, buildStructuredCompactPrompt,
} from '../electron/plugins/agent-core/postCompactRestore';
import { resolveCompactionHud, resumeCancellation } from '../src/plugins/hud-token-bar/compactionModel';

// Keep provider clocks isolated. A callback can be dequeued just before a human cancels.
function fakeClock() {
  let time = 1_800_000_000_000;
  const queue = new Map<() => void, number>();
  const now = () => time;
  const setTimer = (fn: () => void, ms: number) => {
    queue.set(fn, time + ms);
    return fn;
  };
  const clearTimer = (fn: () => void) => { queue.delete(fn); };
  async function advance(ms: number) {
    time += ms;
    for (const [fn, at] of [...queue]) {
      if (at <= time && queue.delete(fn)) fn();
    }
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  return { now, setTimer, clearTimer, advance, queue };
}

describe('ContextRecovery', () => {
  it('recognizes overflow in provider errors, not history or incidental request fields', () => {
    for (const message of ['Prompt is too long', 'prompt too long', 'context_length_exceeded',
      'exceeds maximum context length', 'context window exceeded']) {
      assert.ok(isContextOverflow({ error: { message } }));
    }
    assert.ok(isContextOverflow(new Error('prompt too long')));
    for (const code of ['context_overflow', 'prompt_too_long', 'contextWindowExceeded']) {
      assert.ok(isContextOverflow({ error: { code } }));
      assert.equal(isContextOverflow({ request: { code }, output: code }), false);
    }
    assert.equal(isContextOverflow({ prompt: 'prompt too long', message: 'quota exhausted' }), false);
    assert.equal(isContextOverflow('tool output too long'), false);
  });

  it('coalesces duplicate events, waits exactly 1500 ms and resumes once after a verified shrink', async () => {
    const clock = fakeClock();
    const states: string[] = [];
    const sent: string[] = [];
    const engine = new ContextRecovery({
      ...clock,
      compact: () => ({ success: true, preTokens: 100_000, postTokens: 94_999 }),
      resume: message => { sent.push(message); },
      onState: state => states.push(state),
    });
    assert.equal(engine.handleError('network failure'), false);
    assert.ok(engine.handleError('Prompt too long'));
    assert.ok(engine.handleError({ code: 'context_length_exceeded' }));
    assert.equal(clock.queue.size, 1);
    await clock.advance(1499);
    assert.deepEqual(states, ['waiting']);
    await clock.advance(1);
    assert.deepEqual(states, ['waiting', 'compacting', 'compacted']);
    assert.equal(CONTEXT_CONTINUE_MESSAGE,
      'The context window filled up while you were working, so the conversation was compacted. Please continue from where you left off.');
    assert.deepEqual(sent, [CONTEXT_CONTINUE_MESSAGE]);
  });

  it('rejects ≥95% residual, caps failed attempts at two and replenishes only on human input', async () => {
    const clock = fakeClock();
    assert.equal(isEffectiveCompaction({ success: false, preTokens: 100, postTokens: 5 }), false);
    assert.equal(isEffectiveCompaction({ success: true, preTokens: 100, postTokens: 101 }), false);
    assert.equal(isEffectiveCompaction({ success: true, preTokens: 100, postTokens: 95 }), false);
    assert.equal(isEffectiveCompaction({ success: true, postTokens: NaN }), false);
    let sent = 0;
    const engine = new ContextRecovery({
      ...clock, compact: () => ({ success: true, preTokens: 100, postTokens: 95 }),
      resume: () => { sent++; },
    });
    engine.handleError('prompt too long');
    await clock.advance(1500);
    assert.equal(engine.state, 'waiting');
    await clock.advance(1500);
    assert.equal(engine.state, 'spent');
    assert.equal(engine.attempts, 2);
    assert.equal(engine.handleError('prompt too long'), false);
    assert.equal(sent, 0);
    engine.onUserInput();
    assert.equal(engine.attempts, 0);
    assert.equal(engine.state, 'idle');
    assert.ok(engine.handleError('prompt too long'));
    engine.dispose();
    await clock.advance(1500);
    assert.equal(engine.state, 'stopped');
    assert.equal(engine.handleError('prompt too long'), false);
  });

  it('never replays a continuation whose delivery was rejected or uncertain', async () => {
    const clock = fakeClock();
    let resumed = 0;
    const errors: unknown[] = [];
    const engine = new ContextRecovery({
      ...clock,
      compact: () => ({ success: true, preTokens: 200_000, postTokens: 20_000 }),
      resume: async () => { resumed++; throw new Error('lost acknowledgement'); },
      onError: error => errors.push(error),
    });
    assert.ok(engine.handleError('prompt too long'));
    await clock.advance(1500);
    assert.equal(engine.state, 'stopped');
    assert.equal(errors.length, 1);
    assert.equal(engine.handleError('prompt too long'), false);
    await clock.advance(60_000);
    assert.equal(resumed, 1);
    assert.equal(clock.queue.size, 0);
  });

  it('re-checks writer ownership after compression before sending any continuation', async () => {
    const clock = fakeClock();
    let owner = true;
    let resumed = 0;
    const engine = new ContextRecovery({
      ...clock, canRun: () => owner,
      compact: () => {
        owner = false;
        return { success: true, preTokens: 200_000, postTokens: 20_000 };
      },
      resume: () => { resumed++; },
    });
    engine.handleError('prompt too long');
    await clock.advance(1500);
    assert.equal(engine.state, 'stopped');
    assert.equal(resumed, 0);
    assert.equal(clock.queue.size, 0);
  });

  it('never continues after new input, even with an in-flight or already-dequeued callback', async () => {
    const clock = fakeClock();
    let complete!: (result: { success: boolean }) => void;
    let signal: AbortSignal | undefined;
    let sent = 0;
    const engine = new ContextRecovery({
      ...clock, compact: s => { signal = s; return new Promise(resolve => { complete = resolve; }); },
      resume: () => { sent++; },
    });
    engine.handleError('prompt too long');
    const stale = [...clock.queue.keys()][0];
    engine.onUserInput();
    stale();
    assert.equal(signal, undefined);
    engine.handleError('prompt too long');
    await clock.advance(1500);
    engine.onUserInput();
    complete({ success: true });
    await clock.advance(0);
    assert.ok(signal?.aborted);
    assert.equal(sent, 0);
    assert.equal(engine.state, 'idle');
  });
});

describe('IdleCompactionScheduler', () => {
  it('enforces 200K by default, absolute 100K floor, 90% TTL and one attempt per turn', async () => {
    const clock = fakeClock();
    let n = 0;
    const idle = new IdleCompactionScheduler({ ...clock, compact: () => { n++; } });
    assert.equal(idle.schedule({ turnId: 1, tokens: 199_999 }), false);
    assert.ok(idle.schedule({ turnId: 1, tokens: 200_000 }));
    assert.equal(idle.scheduledAt, clock.now() + 54 * 60_000);
    await clock.advance(54 * 60_000 - 1);
    assert.equal(n, 0);
    assert.equal(idle.schedule({ turnId: 1, tokens: 210_000 }), false);
    await clock.advance(1);
    assert.equal(n, 1);
    assert.equal(idle.scheduledAt, null);
    assert.equal(idle.schedule({ turnId: 1, tokens: 210_000 }), false);
    assert.equal(idle.schedule({ turnId: 2, tokens: 99_999, minTokens: 1 }), false);
    assert.ok(idle.schedule({ turnId: 2, tokens: 100_000, minTokens: 1, ttlMs: 1000 }));
    assert.equal(idle.scheduledAt, clock.now() + 900);
    await clock.advance(900);
    assert.equal(n, 2);
  });

  it('skips an early callback after a backward wall-clock adjustment', () => {
    const clock = fakeClock();
    let n = 0;
    const idle = new IdleCompactionScheduler({ ...clock, compact: () => { n++; }, delayMs: 1000 });
    assert.ok(idle.schedule({ turnId: 1, tokens: 300_000 }));
    const [queued] = clock.queue.keys();
    queued();
    assert.equal(n, 0);
    assert.equal(idle.scheduledAt, null);
    idle.dispose();
  });

  it('rejects drift >60s, busy, superseded, manually interrupted and closed turns', async () => {
    const clock = fakeClock();
    let n = 0;
    let busy = false;
    const idle = new IdleCompactionScheduler({
      ...clock, canRun: () => !busy, compact: () => { n++; }, delayMs: 10,
    });
    const schedule = (turnId: number) => idle.schedule({ turnId, tokens: 300_000 });
    schedule(1);
    await clock.advance(60_011);
    assert.equal(n, 0);
    schedule(2);
    await clock.advance(60_010);
    assert.equal(n, 1);
    schedule(3);
    busy = true;
    await clock.advance(10);
    busy = false;
    schedule(4);
    idle.markCompacted(4);
    assert.equal(schedule(4), false);
    schedule(5);
    idle.onUserInput();
    assert.equal(idle.scheduledAt, null);
    schedule(6);
    idle.schedule({ turnId: 6, tokens: 300_000, active: true });
    assert.equal(clock.queue.size, 0);
    schedule(7);
    idle.dispose();
    assert.equal(schedule(8), false);
    await clock.advance(10);
    assert.equal(n, 1);
  });
});

describe('LimitAutoResumeEngine', () => {
  const rejected = (resetMs: number) => ({ status: 'rejected', rateLimitType: 'five_hour', resetMs });
  const sixHours = 21_600_000;

  it('only schedules an explicit 5h refusal within bounds, after reset +90s and 2–8s jitter', async () => {
    const clock = fakeClock();
    const times: (number | null)[] = [];
    let n = 0;
    const engine = new LimitAutoResumeEngine({
      ...clock, random: () => 0.99999, resume: () => { n++; }, onScheduled: at => times.push(at),
    });
    const now = clock.now();
    for (const invalid of [
      rejected(now + sixHours), rejected(now - sixHours), rejected(NaN),
      { ...rejected(now), rateLimitType: 'seven_day' }, { ...rejected(now), status: 'allowed_warning' },
    ]) assert.equal(engine.schedule(invalid), false);
    const entry = rejected(now + 30_000);
    assert.equal(engine.schedule(entry), true);
    assert.equal(engine.schedule(entry), false);
    assert.equal(engine.scheduledAt, now + 127_999);
    await clock.advance(127_998);
    assert.equal(n, 0);
    await clock.advance(1);
    assert.deepEqual(times, [now + 127_999, null]);
    assert.equal(n, 1);
  });

  it('honors longer Retry-After across updates and a manual turn without shortening the deadline', async () => {
    const clock = fakeClock();
    let n = 0;
    const engine = new LimitAutoResumeEngine({ ...clock, random: () => 0, resume: () => { n++; } });
    const now = clock.now();
    const first = rejected(now + 60_000);
    assert.ok(engine.schedule(first));
    assert.ok(engine.schedule({ ...first, retryAtMs: now + 300_000 }));
    assert.equal(engine.scheduledAt, now + 302_000);
    engine.onUserInput();
    assert.ok(engine.schedule(rejected(now + 1000)));
    assert.equal(engine.scheduledAt, now + 302_000);
    await clock.advance(301_999);
    assert.equal(n, 0);
    await clock.advance(1);
    assert.equal(n, 1);
  });

  it('cancels stale timers, late clicks, closed sessions and human interventions', async () => {
    const clock = fakeClock();
    let n = 0;
    const engine = new LimitAutoResumeEngine({ ...clock, random: () => 0, resume: () => { n++; } });
    const schedule = () => engine.schedule(rejected(clock.now() + 1000));
    schedule();
    const [stale] = clock.queue.keys();
    engine.cancel();
    stale();
    assert.equal(engine.scheduledAt, null);
    schedule();
    engine.onUserInput();
    assert.equal(clock.queue.size, 0);
    schedule();
    await clock.advance(sixHours + 1);
    assert.equal(n, 0);
    schedule();
    engine.dispose();
    assert.equal(schedule(), false);
    await clock.advance(100_000);
    assert.equal(n, 0);
  });

  it('enforces independent budgets for the same reset and since last manual input', async () => {
    const clock = fakeClock();
    let n = 0;
    const engine = new LimitAutoResumeEngine({ ...clock, random: () => 0, resume: () => { n++; } });
    const sameWindow = rejected(clock.now() - 100_000);
    for (let i = 0; i < 3; i++) {
      assert.ok(engine.schedule(sameWindow));
      assert.equal(engine.scheduledAt, clock.now() + 2000);
      await clock.advance(2000);
    }
    assert.equal(engine.schedule(rejected(clock.now())), false);
    engine.onUserInput();
    assert.equal(engine.schedule(sameWindow), false);
    for (let i = 0; i < 3; i++) {
      assert.ok(engine.schedule(rejected(clock.now())));
      await clock.advance(92_000);
    }
    assert.equal(engine.schedule(rejected(clock.now())), false);
    assert.equal(n, 6);
  });
});

describe('Restoration hints and HUD', () => {
  it('keeps only five latest unique paths, separates sessions and does not echo raw tool bodies', () => {
    const tracker = new PostCompactRestoreTracker();
    for (let i = 1; i <= 6; i++) tracker.recordFile('file-' + i, i);
    tracker.recordTool('Edit', { file_path: 'file-2', content: 'omitted' }, 9);
    tracker.recordTool('Read', { filePath: 'file-7' }, 8);
    tracker.recordTool('Write', { path: 'file-4', content: 'omitted' }, 7);
    tracker.recordTool('TodoWrite', { todos: [{ content: 'check' }, { content: 'done', status: 'completed' }] });
    tracker.update({ goal: 'ship', plan: 'build', lastDecision: 'local' });
    const snapshot = tracker.snapshot();
    assert.deepEqual(snapshot.recentFiles.map(f => f.path), ['file-2', 'file-7', 'file-4', 'file-6', 'file-5']);
    assert.deepEqual(snapshot.unfinished, ['check']);
    const prompt = buildStructuredCompactPrompt(snapshot);
    const context = buildPostCompactContext(snapshot);
    for (const word of ['ship', 'build', 'local', 'check', 'file-2']) {
      assert.ok(prompt.includes(word) && context.includes(word));
    }
    assert.ok(!prompt.includes('omitted') && !context.includes('omitted'));
    snapshot.recentFiles[0].path = 'mutated';
    assert.equal(tracker.snapshot().recentFiles[0].path, 'file-2');
    assert.equal(buildPostCompactContext(new PostCompactRestoreTracker().snapshot()), '');
    tracker.clear();
    assert.equal(buildPostCompactContext(tracker.snapshot()), '');
  });

  for (const adapter of ['agent-agy', 'agent-claude', 'agent-codex']) {
    it(adapter + ': uses reported threshold, <30K warning and scoped cancel-only payload', () => {
      const metrics = { autoCompactThreshold: 160_000, currentContext: 130_000, limitAutoResumeAt: 6000 };
      const resolve = (m = {}) => resolveCompactionHud(adapter, 'model', 200_000, { ...metrics, ...m }, {}, 5000);
      assert.equal(resolve().thresholdPct, 80);
      assert.equal(resolve().imminent, false);
      assert.equal(resolve({ currentContext: 130_001 }).imminent, true);
      assert.equal(resolve({ currentContext: 170_000 }).remaining, 0);
      assert.equal(resolve({ currentContext: 159_000, isAutoCompactEnabled: false }).threshold, undefined);
      assert.equal(resolve({ autoCompactThreshold: NaN }).imminent, false);
      assert.equal(resolve({ compactRecoveryState: 'waiting' }).activity, '문맥 복구 중…');
      assert.equal(resolve({ compactRecoveryState: 'idle_compacting' }).activity, '유휴 압축 중…');
      assert.equal(resolve({ limitAutoResumeAt: 4999 }).resumeAt, undefined);
      assert.equal(resolve().resumeAt, 6000);
      assert.deepEqual(resumeCancellation(adapter, 'tab-1', 6000), {
        method: adapter + ':prompt.cancel', payload: { tabSessionId: 'tab-1', cancelAutoResumeAt: 6000 },
      });
    });
  }

  it('does not overwrite an established goal with a short acknowledgement', () => {
    const tracker = new PostCompactRestoreTracker();
    const goal = '이전 작업의 맥락을 유지한 채 회귀 테스트를 실행하고 검증해 줘';
    tracker.update({ goal });
    for (const reply of ['ㅇ', '했다']) {
      tracker.update({ goal: reply });
      assert.equal(tracker.snapshot().goal, goal);
    }
  });

  it('hides stale AGY rollover and Codex precompute flags, keeping Claude SDK controls visible', () => {
    const require = createRequire(resolvePath('package.json'));
    const { renderToStaticMarkup } = require('react-dom/server') as typeof import('react-dom/server');
    const stale = { precomputeCompactionEnabled: true };
    const config = { precomputeRolloverEnabled: true, precomputeCompactionEnabled: false };
    for (const adapter of ['agent-agy', 'agent-codex']) {
      const hud = resolveCompactionHud(adapter, 'gemini', 1_048_576, stale, config);
      assert.equal(hud.precompute, undefined);
      assert.equal(resolveCompactionHud(adapter, 'gemini', 1_048_576, {}, config).precompute, undefined);
      const markup = renderToStaticMarkup(CompactionDetails({ hud }));
      assert.doesNotMatch(markup, /선제 압축|롤오버/);
      assert.match(markup, /유휴 압축/);
    }
    const claude = resolveCompactionHud('agent-claude', 'sonnet', 200_000, stale, config);
    assert.equal(claude.precompute, true);
    assert.match(renderToStaticMarkup(CompactionDetails({ hud: claude })), /선제 압축.*켜짐/);
    assert.equal(resolveCompactionHud('agent-claude', 'sonnet', 200_000, {}, config).precompute, false);
  });

  it('keeps AGY legacy units but never fabricates a threshold from an SDK window override', () => {
    assert.equal(resolveCompactionHud('agent-agy', 'gemini', 1_048_576, {}, { autoCompactThresholdK: 350_000 }).threshold, 350_000);
    assert.equal(resolveCompactionHud('agent-agy', 'claude', 1_000_000).threshold, undefined);
    assert.equal(resolveCompactionHud('agent-claude', 'sonnet', 200_000, {}, { autoCompactWindow: 150_000 }).threshold, undefined);
    assert.equal(resolveCompactionHud('agent-codex', 'gpt', 400_000).threshold, undefined);
  });
});
