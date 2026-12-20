import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  QuotaCooldownStore,
  parseQuotaResetTime,
} from '../electron/plugins/agent-orchestrator/cooldownStore';
import {
  QuotaRouter,
  ROLE_PRESETS,
  buildRoleRoutingSnapshots,
  evaluateRouteFallback,
  type RouterAdapterAvailability,
} from '../electron/plugins/agent-orchestrator/quotaRouter';
import {
  OFFICIAL_14WAY_ROWS,
  VERIFIED_RECIPES,
  computeParetoFrontierIds,
  filterOfficial14WayRows,
  resolveEffectiveRecipe,
  sortOfficial14WayRows,
} from '../src/plugins/agent-orchestrator/benchmarks';
import { AGENT_ORCHESTRATOR_MANIFEST } from '../src/plugins/agent-orchestrator/manifest';
import {
  evaluateAllQuotaScopes,
  evaluateQuotaScope,
  inferQuotaScope,
} from '../electron/plugins/agent-orchestrator/quotaSnapshot';
import { computeQuotaOptimalPlan } from '../electron/plugins/agent-orchestrator/quotaOptimizer';
import {
  CHAT_MODE_RANK,
  evaluateMcpToolGate,
  hashDelegationPrompt,
  resolveDelegatedChatMode,
} from '../electron/plugins/agent-orchestrator/security';
import {
  ProviderSlotBroker,
  ResizableSemaphore,
} from '../electron/plugins/agent-orchestrator/slotBroker';
import type {
  McpCallerScope,
  OrchestratorPluginConfig,
} from '../src/plugins/agent-orchestrator/types';
import type { AccountQuotaSnapshot, AgentErrorClass, ChatMode } from '../src/shared/types';

function makeDefaultConfig(
  overrides: Partial<OrchestratorPluginConfig> = {}
): OrchestratorPluginConfig {
  return {
    enabled: true,
    enableMcpInjection: true,
    usageReservePolicy: 'auto',
    warningThresholdPct: 70,
    dangerThresholdPct: 85,
    maxDelegationDepth: 3,
    agyMaxConcurrency: 3,
    claudeMaxConcurrency: 2,
    codexMaxConcurrency: 3,
    piMaxConcurrency: 3,
    plannerAdapter: 'agent-agy',
    coderAdapter: 'agent-codex',
    reviewerAdapter: 'agent-claude',
    researcherAdapter: 'agent-agy',
    fastAdapter: 'agent-agy',
    enablePlanOnlyContinuation: true,
    ...overrides,
  };
}

function makeFullAdapters(): RouterAdapterAvailability[] {
  return [
    {
      adapterId: 'agent-agy',
      installed: true,
      models: [
        { value: 'gemini-4-neon-high', label: 'Gemini 4 Neon High', isDefault: true },
        { value: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon High' },
        { value: 'gemini-3.8-flash-medium', label: 'Gemini 3.8 Flash Medium' },
        { value: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 High' },
        { value: 'gpt-oss-120b-medium', label: 'GPT-OSS 120B Medium' },
      ],
    },
    {
      adapterId: 'agent-claude',
      installed: true,
      models: [
        { value: 'opus', label: 'Claude Opus' },
        { value: 'fable', label: 'Claude Fable', isDefault: true },
        { value: 'sonnet', label: 'Claude Sonnet' },
        { value: 'haiku', label: 'Claude Haiku' },
      ],
    },
    {
      adapterId: 'agent-codex',
      installed: true,
      models: [
        { value: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', isDefault: true },
        { value: 'gpt-6.2-astra', label: 'GPT-6.2-Astra' },
        { value: 'gpt-6.3-astra', label: 'GPT-6.3 Astra' },
        { value: 'gpt-5.4', label: 'GPT-5.4' },
      ],
    },
  ];
}

function makeQuotaSnap(
  adapterId: string,
  buckets: AccountQuotaSnapshot['buckets'],
  updatedAt = '2026-12-01T12:00:00Z'
): AccountQuotaSnapshot {
  return { adapterId, buckets, updatedAt };
}

// ============================================================================
// 1. quotaSnapshot.ts
// ============================================================================

describe('quotaSnapshot: inferQuotaScope & evaluateQuotaScope', () => {
  it('infers quota scopes consistently with hud-token-bar/quotaModel.ts', () => {
    assert.equal(inferQuotaScope('agent-pi'), 'codex');
    assert.equal(inferQuotaScope('agent-pi', 'gpt-6.3-astra'), 'codex');
    assert.equal(inferQuotaScope('agent-codex', 'gpt-6.2-sol'), 'codex');
    assert.equal(inferQuotaScope('agent-claude', 'opus'), 'claude');
    assert.equal(inferQuotaScope('agent-agy', 'gemini-4-neon-high'), 'gemini');
    assert.equal(inferQuotaScope('agent-agy', 'claude-opus-5-5-high'), 'claude');
    assert.equal(inferQuotaScope('agent-agy', 'gpt-oss-120b-medium'), 'claude');
    assert.equal(inferQuotaScope('agent-agy', 'o3-mini'), 'claude');
    assert.equal(inferQuotaScope('agent-agy'), 'gemini');
  });

  it('returns unknown when snapshot is missing or has no matching buckets', () => {
    const missing = evaluateQuotaScope({
      adapterId: 'agent-claude',
      quotaScope: 'claude',
      snapshot: null,
      nowMs: Date.parse('2026-12-01T12:00:00Z'),
    });
    assert.equal(missing.state, 'unknown');
    assert.equal(missing.maxUsedPct, null);
    assert.equal(missing.hasWarning, false);
    assert.equal(missing.hasDanger, false);
    assert.equal(missing.resetAtMs, null);

    const wrongScope = evaluateQuotaScope({
      adapterId: 'agent-agy',
      quotaScope: 'claude',
      snapshot: makeQuotaSnap('agent-agy', [
        {
          id: 'gemini-5h',
          group: 'gemini',
          window: '5h',
          remainingFraction: 0.6,
          resetInSeconds: 7200,
          resetTime: null,
        },
      ]),
    });
    assert.equal(wrongScope.state, 'unknown');
  });

  it('evaluates healthy, 70% warning, 85% danger, pace+10% warning, and 99%+ depleted', () => {
    const nowMs = Date.parse('2026-12-01T12:00:00Z');

    // Healthy (30% used, 2h elapsed of 5h = 40% pace -> not over pace)
    const healthy = evaluateQuotaScope({
      adapterId: 'agent-claude',
      quotaScope: 'claude',
      nowMs,
      snapshot: makeQuotaSnap('agent-claude', [
        {
          id: 'claude-5h',
          group: 'claude',
          window: '5h',
          remainingFraction: 0.7,
          resetInSeconds: 3 * 3600,
          resetTime: new Date(nowMs + 3 * 3600_000).toISOString(),
        },
      ]),
    });
    assert.equal(healthy.state, 'healthy');
    assert.equal(healthy.maxUsedPct, 30);
    assert.equal(healthy.hasWarning, false);
    assert.equal(healthy.hasDanger, false);

    // Pace+10% warning: 1h elapsed of 5h (paceTick = 20%), used = 35% > 20 + 10 -> warning
    const paceWarn = evaluateQuotaScope({
      adapterId: 'agent-claude',
      quotaScope: 'claude',
      nowMs,
      snapshot: makeQuotaSnap('agent-claude', [
        {
          id: 'claude-5h',
          group: 'claude',
          window: '5h',
          remainingFraction: 0.65,
          resetInSeconds: 4 * 3600,
          resetTime: new Date(nowMs + 4 * 3600_000).toISOString(),
        },
      ]),
    });
    assert.equal(paceWarn.state, 'warning');
    assert.equal(paceWarn.maxUsedPct, 35);
    assert.equal(paceWarn.hasWarning, true);
    assert.equal(paceWarn.hasDanger, false);

    // Threshold 70% warning even when elapsed pace is 90%
    const pctWarn = evaluateQuotaScope({
      adapterId: 'agent-codex',
      quotaScope: 'codex',
      nowMs,
      snapshot: makeQuotaSnap('agent-codex', [
        {
          id: 'codex-5h',
          group: 'codex',
          window: '5h',
          remainingFraction: 0.3,
          resetInSeconds: 1800,
          resetTime: null,
        },
      ]),
    });
    assert.equal(pctWarn.state, 'warning');
    assert.equal(pctWarn.maxUsedPct, 70);
    assert.equal(pctWarn.resetAtMs, nowMs + 1800_000);

    // Threshold 85% danger
    const danger = evaluateQuotaScope({
      adapterId: 'agent-codex',
      quotaScope: 'codex',
      nowMs,
      snapshot: makeQuotaSnap('agent-codex', [
        {
          id: 'codex-5h',
          group: 'codex',
          window: '5h',
          remainingFraction: 0.15,
          resetInSeconds: 3600,
          resetTime: '2026-12-01T13:00:00Z',
        },
        {
          id: 'codex-weekly',
          group: 'codex',
          window: 'weekly',
          remainingFraction: 0.7,
          resetInSeconds: 86400,
          resetTime: '2026-12-02T12:00:00Z',
        },
      ]),
    });
    assert.equal(danger.state, 'danger');
    assert.equal(danger.maxUsedPct, 85);
    assert.equal(danger.hasDanger, true);
    assert.equal(danger.hasWarning, true);
    // Reset time must come from the highest-severity (danger) 5h bucket, not weekly
    assert.equal(danger.resetAtMs, Date.parse('2026-12-01T13:00:00Z'));

    // Depleted: remainingFraction <= 0.01 (99%+ used)
    const depleted = evaluateQuotaScope({
      adapterId: 'agent-claude',
      quotaScope: 'claude',
      nowMs,
      snapshot: makeQuotaSnap('agent-claude', [
        {
          id: 'claude-5h',
          group: 'claude',
          window: '5h',
          remainingFraction: 0.01,
          resetInSeconds: 900,
          resetTime: '2026-12-01T12:15:00Z',
        },
      ]),
    });
    assert.equal(depleted.state, 'depleted');
    assert.equal(depleted.maxUsedPct, 99);
    assert.equal(depleted.hasDanger, true);
    assert.equal(depleted.resetAtMs, Date.parse('2026-12-01T12:15:00Z'));
  });

  it('strictly isolates agent-agy gemini vs claude pools and evaluates all scopes', () => {
    const nowMs = Date.parse('2026-12-01T12:00:00Z');
    const agySnap = makeQuotaSnap('agent-agy', [
      {
        id: 'gemini-5h',
        group: 'gemini',
        groupName: 'Gemini',
        window: '5h',
        remainingFraction: 0.08, // 92% used -> danger
        resetInSeconds: 1200,
        resetTime: '2026-12-01T12:20:00Z',
      },
      {
        id: 'claude-5h',
        group: 'claude',
        groupName: 'Claude·GPT',
        window: '5h',
        remainingFraction: 0.85, // 15% used -> healthy
        resetInSeconds: 10800,
        resetTime: '2026-12-01T15:00:00Z',
      },
    ]);

    const gemEval = evaluateQuotaScope({
      adapterId: 'agent-agy',
      quotaScope: 'gemini',
      snapshot: agySnap,
      nowMs,
    });
    const claudeEval = evaluateQuotaScope({
      adapterId: 'agent-agy',
      quotaScope: 'claude',
      snapshot: agySnap,
      nowMs,
    });

    assert.equal(gemEval.state, 'danger');
    assert.equal(gemEval.maxUsedPct, 92);
    assert.equal(claudeEval.state, 'healthy');
    assert.equal(claudeEval.maxUsedPct, 15);

    const all = evaluateAllQuotaScopes(
      new Map([
        ['agent-agy', agySnap],
        [
          'agent-codex',
          makeQuotaSnap('agent-codex', [
            {
              id: 'codex-5h',
              group: 'codex',
              window: '5h',
              remainingFraction: 0.5,
              resetInSeconds: 9000,
              resetTime: null,
            },
          ]),
        ],
      ]),
      { nowMs }
    );
    assert.equal(all.length, 3);
    assert.deepEqual(
      all.map((e) => `${e.adapterId}:${e.quotaScope}:${e.state}`),
      ['agent-agy:gemini:danger', 'agent-agy:claude:healthy', 'agent-codex:codex:healthy']
    );
  });
});

// ============================================================================
// 2. cooldownStore.ts
// ============================================================================

describe('cooldownStore: parseQuotaResetTime & QuotaCooldownStore', () => {
  it('parses natural-language clock, timezone, and dated reset strings accurately', () => {
    // 1. "resets 2am (UTC)" — before 2am -> same day; after 2am -> next day
    const before2am = parseQuotaResetTime('Usage limit reached, resets 2am (UTC)', new Date('2026-12-01T00:30:00Z'));
    assert.equal(before2am?.toISOString(), '2026-12-01T02:00:00.000Z');

    const after2am = parseQuotaResetTime('Usage limit reached, resets 2am (UTC)', new Date('2026-12-01T03:00:00Z'));
    assert.equal(after2am?.toISOString(), '2026-12-02T02:00:00.000Z');

    // 2. "try again at 4:30 PM (America/Chicago)" — Dec 1 is CST (UTC-6), so 16:30 CST = 22:30 UTC
    const chicagoWinter = parseQuotaResetTime(
      'Rate limit hit. Please try again at 4:30 PM (America/Chicago).',
      new Date('2026-12-01T20:00:00Z')
    );
    assert.equal(chicagoWinter?.toISOString(), '2026-12-01T22:30:00.000Z');

    // Summer DST check: Jul 1 is CDT (UTC-5), so 16:30 CDT = 21:30 UTC
    const chicagoSummer = parseQuotaResetTime(
      'try again at 4:30 PM (America/Chicago)',
      new Date('2026-07-01T20:00:00Z')
    );
    assert.equal(chicagoSummer?.toISOString(), '2026-07-01T21:30:00.000Z');

    // 3. "resets Nov 12, 6pm (UTC)" — nearest occurrence (future vs past)
    const novFuture = parseQuotaResetTime(
      'Weekly limit reached; resets Nov 12, 6pm (UTC)',
      new Date('2026-11-10T10:00:00Z')
    );
    assert.equal(novFuture?.toISOString(), '2026-11-12T18:00:00.000Z');

    const novPast = parseQuotaResetTime(
      'Weekly limit reached; resets Nov 12, 6pm (UTC)',
      new Date('2026-11-20T10:00:00Z')
    );
    assert.equal(novPast?.toISOString(), '2026-11-12T18:00:00.000Z');

    // Year rollover: "resets Jan 2, 6pm (UTC)" read on Dec 30 -> next year Jan 2
    const yearRollover = parseQuotaResetTime(
      'resets Jan 2, 6pm (UTC)',
      new Date('2026-12-30T10:00:00Z')
    );
    assert.equal(yearRollover?.toISOString(), '2027-01-02T18:00:00.000Z');

    // Invalid calendar date rejected (Nov 31)
    assert.equal(parseQuotaResetTime('resets Nov 31, 6pm (UTC)', new Date('2026-11-10T10:00:00Z')), null);

    // Relative duration fallback
    const rel = parseQuotaResetTime('Quota exhausted, resets in 1h 30m', new Date('2026-12-01T12:00:00Z'));
    assert.equal(rel?.toISOString(), '2026-12-01T13:30:00.000Z');

    // Unrecognized text
    assert.equal(parseQuotaResetTime('Something went wrong without a reset time', new Date('2026-12-01T12:00:00Z')), null);
  });

  it('tracks (adapterId, quotaScope) cooldowns, reset sources, expiry, and clearing', () => {
    let nowMs = Date.parse('2026-12-01T12:00:00Z');
    let changeCount = 0;
    const store = new QuotaCooldownStore({
      now: () => nowMs,
      onChange: () => {
        changeCount += 1;
      },
    });

    // 1. quota_bucket resetAtMs takes top priority
    const cd1 = store.markCooldown({
      adapterId: 'agent-agy',
      quotaScope: 'gemini',
      errorClass: 'usage_limit',
      reason: 'Gemini limit',
      resetAtMs: nowMs + 120_000,
    });
    assert.equal(cd1.resetSource, 'quota_bucket');
    assert.equal(store.isInCooldown('agent-agy', 'gemini'), true);
    // Scoped isolation: agent-agy::claude is NOT cooled down
    assert.equal(store.isInCooldown('agent-agy', 'claude'), false);

    // 2. parsed_clock from errorText
    const cd2 = store.markCooldown({
      adapterId: 'agent-claude',
      quotaScope: 'claude',
      errorClass: 'usage_limit',
      reason: 'Limit hit',
      errorText: 'You hit your limit, resets 2pm (UTC)',
    });
    assert.equal(cd2.resetSource, 'parsed_clock');
    assert.equal(cd2.expiresAtMs, Date.parse('2026-12-01T14:00:00Z'));

    // 3. backoff fallback (60s for rate_limited, 300s for usage_limit)
    const cd3 = store.markCooldown({
      adapterId: 'agent-codex',
      quotaScope: 'codex',
      errorClass: 'rate_limited',
      reason: '429 Too Many Requests',
    });
    assert.equal(cd3.resetSource, 'backoff');
    assert.equal(cd3.expiresAtMs, nowMs + 60_000);
    assert.equal(store.listActiveCooldowns().length, 3);
    assert.equal(changeCount, 3);

    // Advance past 60s -> codex cooldown expires automatically
    nowMs += 61_000;
    assert.equal(store.isInCooldown('agent-codex', 'codex'), false);
    assert.equal(store.listActiveCooldowns().length, 2);

    // Clear by adapterId
    store.clearCooldown('agent-agy');
    assert.equal(store.isInCooldown('agent-agy', 'gemini'), false);
    assert.equal(store.isInCooldown('agent-claude', 'claude'), true);

    // Clear all
    store.clearCooldown();
    assert.equal(store.listActiveCooldowns().length, 0);
    store.dispose();
  });

  it('guards scheduleLimitResume against past/overdue loops and enforces idempotency', async () => {
    const baseMs = Date.now();
    const store = new QuotaCooldownStore({ now: () => baseMs });
    let fired = 0;

    // 1. Reject resetAtMs <= failedAtMs (prevents infinite retry loop on stale clock)
    const rejectedPast = store.scheduleLimitResume({
      id: 'resume-past',
      taskId: 't-1',
      adapterId: 'agent-codex',
      quotaScope: 'codex',
      failedAtMs: baseMs,
      resetAtMs: baseMs - 1_000,
      onResume: () => {
        fired += 1;
      },
    });
    assert.equal(rejectedPast, false);

    const rejectedEqual = store.scheduleLimitResume({
      id: 'resume-eq',
      taskId: 't-1',
      adapterId: 'agent-codex',
      quotaScope: 'codex',
      failedAtMs: baseMs,
      resetAtMs: baseMs,
      onResume: () => {
        fired += 1;
      },
    });
    assert.equal(rejectedEqual, false);

    // 2. Reject overdue > 24h past resetAtMs (even though resetAtMs > failedAtMs)
    const overdueStore = new QuotaCooldownStore({ now: () => baseMs + 25 * 3600_000 });
    const rejectedOverdue = overdueStore.scheduleLimitResume({
      id: 'resume-overdue',
      taskId: 't-2',
      adapterId: 'agent-claude',
      quotaScope: 'claude',
      failedAtMs: baseMs - 5_000,
      resetAtMs: baseMs,
      onResume: () => {
        fired += 1;
      },
    });
    assert.equal(rejectedOverdue, false);
    overdueStore.dispose();

    // 3. Idempotent valid scheduling & firing strictly once
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((r) => {
      resolveDone = r;
    });

    const first = store.scheduleLimitResume({
      id: 'resume-ok-1',
      taskId: 't-3',
      adapterId: 'agent-codex',
      quotaScope: 'codex',
      failedAtMs: baseMs - 10,
      resetAtMs: baseMs + 20,
      onResume: () => {
        fired += 1;
        resolveDone();
      },
    });
    const duplicateWhilePending = store.scheduleLimitResume({
      id: 'resume-ok-1',
      taskId: 't-3',
      adapterId: 'agent-codex',
      quotaScope: 'codex',
      failedAtMs: baseMs - 10,
      resetAtMs: baseMs + 20,
      onResume: () => {
        fired += 100;
      },
    });
    assert.equal(first, true);
    assert.equal(duplicateWhilePending, false);

    // 4. Cancel prevents firing
    let cancelledFired = false;
    const scheduledCancel = store.scheduleLimitResume({
      id: 'resume-cancel',
      taskId: 't-4',
      adapterId: 'agent-agy',
      quotaScope: 'gemini',
      failedAtMs: baseMs - 10,
      resetAtMs: baseMs + 15,
      onResume: () => {
        cancelledFired = true;
      },
    });
    assert.equal(scheduledCancel, true);
    store.cancelLimitResume('resume-cancel');

    await donePromise;
    assert.equal(fired, 1);
    assert.equal(cancelledFired, false);

    // Duplicate after already fired is also rejected (idempotency survives completion)
    const duplicateAfterFired = store.scheduleLimitResume({
      id: 'resume-ok-1',
      taskId: 't-3',
      adapterId: 'agent-codex',
      quotaScope: 'codex',
      failedAtMs: baseMs - 10,
      resetAtMs: baseMs + 20,
      onResume: () => {
        fired += 100;
      },
    });
    assert.equal(duplicateAfterFired, false);
    store.dispose();
  });
});

// ============================================================================
// 3. quotaRouter.ts
// ============================================================================

describe('quotaRouter: snapshots, 6-stage resolution, __direct__, exactServedRungs, Stay/Hop', () => {
  it('builds immutable role snapshots with user overrides and exactServedRungs', () => {
    const cfg = makeDefaultConfig({ coderAdapter: 'agent-claude' });
    const adapters: RouterAdapterAvailability[] = [
      {
        adapterId: 'agent-agy',
        installed: true,
        models: [{ value: 'gemini-4-neon-high', label: 'Gemini 4 Neon High', isDefault: true }],
      },
      {
        adapterId: 'agent-claude',
        installed: true,
        models: [
          { value: 'claude-opus-4-6', label: 'Claude Opus 4.6' },
          { value: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', isDefault: true },
        ],
      },
      {
        adapterId: 'agent-codex',
        installed: true,
        // Live catalog only has gpt-5.4, NOT gpt-6.2-sol
        models: [{ value: 'gpt-5.4', label: 'GPT-5.4', isDefault: true }],
      },
    ];

    const snaps = buildRoleRoutingSnapshots(cfg, adapters);
    assert.equal(Object.isFrozen(snaps), true);
    assert.equal(Object.isFrozen(snaps.planner), true);
    assert.equal(snaps.planner.primary.adapterId, 'agent-agy');
    assert.equal(snaps.planner.primary.model, 'gemini-4-neon-high');
    // User override promoted agent-claude to coder primary; served model resolved via Claude tier alias 'opus' -> 'claude-opus-4-6'
    assert.equal(snaps.coder.primary.adapterId, 'agent-claude');
    assert.equal(snaps.coder.primary.model, 'claude-opus-4-6');
    // Codex fallback resolved to actually served gpt-5.4 rather than unavailable gpt-6.2-sol
    const codexRung = snaps.coder.fallbacks.find((f) => f.adapterId === 'agent-codex');
    assert.equal(codexRung?.model, 'gpt-5.4');
    // Reviewer uses Claude tier alias 'opus' -> matched to 'claude-opus-4-6'
    assert.equal(snaps.reviewer.primary.adapterId, 'agent-claude');
    assert.equal(snaps.reviewer.primary.model, 'claude-opus-4-6');
  });

  it('enforces __direct__ (pinDirect) zero-fallback semantics on cooldown, depleted, and unserved models', () => {
    const nowMs = Date.parse('2026-12-01T12:00:00Z');
    const cooldowns = new QuotaCooldownStore({ now: () => nowMs });
    const quotaMap = new Map<string, AccountQuotaSnapshot>();
    const router = new QuotaRouter({
      getConfig: () => makeDefaultConfig(),
      cooldowns,
      getAdapters: () => makeFullAdapters(),
      getQuotaSnapshots: () => quotaMap,
      now: () => nowMs,
    });

    // Healthy pinDirect succeeds with provenance 'direct_pin'
    const okPin = router.resolve({
      targetAdapter: 'agent-codex',
      targetModel: 'gpt-6.2-sol',
      pinDirect: true,
    });
    assert.equal(okPin.ok, true);
    assert.equal(okPin.provenance, 'direct_pin');
    assert.equal(okPin.selected?.adapterId, 'agent-codex');

    // Cross-provider model leak blocked even with pinDirect
    const leakPin = router.resolve({
      targetAdapter: 'agent-codex',
      targetModel: 'sonnet',
      pinDirect: true,
    });
    assert.equal(leakPin.ok, false);
    assert.ok(leakPin.skippedReasons.some((s) => s.reason === 'model_not_served'));

    // Cooldown on pinned target -> ok: false (NEVER falls back to agent-claude / agent-agy)
    cooldowns.markCooldown({
      adapterId: 'agent-codex',
      quotaScope: 'codex',
      errorClass: 'rate_limited',
      reason: '429',
    });
    const cdPin = router.resolve({
      targetAdapter: 'agent-codex',
      targetModel: 'gpt-6.2-sol',
      pinDirect: true,
    });
    assert.equal(cdPin.ok, false);
    assert.equal(cdPin.selected, undefined);
    assert.equal(cdPin.attempted.length, 1);
    cooldowns.clearCooldown();

    // Depleted pinned target -> ok: false (NEVER falls back)
    quotaMap.set(
      'agent-codex',
      makeQuotaSnap('agent-codex', [
        {
          id: 'codex-5h',
          group: 'codex',
          window: '5h',
          remainingFraction: 0.0,
          resetInSeconds: 3600,
          resetTime: null,
        },
      ])
    );
    const depPin = router.resolve({
      targetAdapter: 'agent-codex',
      targetModel: 'gpt-6.2-sol',
      pinDirect: true,
    });
    assert.equal(depPin.ok, false);
    assert.equal(depPin.selected, undefined);
    cooldowns.dispose();
  });

  it('auto-falls back on 85%+ danger, enforces confirm/fail-closed policies, and handles warning preference', () => {
    const nowMs = Date.parse('2026-12-01T12:00:00Z');
    const cooldowns = new QuotaCooldownStore({ now: () => nowMs });
    const quotaMap = new Map<string, AccountQuotaSnapshot>([
      [
        'agent-codex',
        makeQuotaSnap('agent-codex', [
          {
            id: 'codex-5h',
            group: 'codex',
            window: '5h',
            remainingFraction: 0.1, // 90% used -> danger
            resetInSeconds: 3600,
            resetTime: null,
          },
        ]),
      ],
      [
        'agent-claude',
        makeQuotaSnap('agent-claude', [
          {
            id: 'claude-5h',
            group: 'claude',
            window: '5h',
            remainingFraction: 0.8, // 20% used -> healthy
            resetInSeconds: 10800,
            resetTime: null,
          },
        ]),
      ],
      [
        'agent-agy',
        makeQuotaSnap('agent-agy', [
          {
            id: 'gemini-5h',
            group: 'gemini',
            window: '5h',
            remainingFraction: 0.9, // 10% used -> healthy
            resetInSeconds: 10800,
            resetTime: null,
          },
        ]),
      ],
    ]);

    const router = new QuotaRouter({
      getConfig: () => makeDefaultConfig(),
      cooldowns,
      getAdapters: () => makeFullAdapters(),
      getQuotaSnapshots: () => quotaMap,
      now: () => nowMs,
    });

    // 1. coder primary (agent-codex / gpt-6.3-astra) is at 90% danger; auto policy falls back to agent-claude (opus)
    const autoDecision = router.resolve({ role: 'coder', reservePolicy: 'auto' });
    assert.equal(autoDecision.ok, true);
    assert.equal(autoDecision.selected?.adapterId, 'agent-claude');
    assert.equal(autoDecision.selected?.model, 'opus');
    assert.equal(autoDecision.provenance, 'quota_fallback');

    // 2. confirm policy suggests fallback and requiresConfirmation
    const confirmDecision = router.resolve({ role: 'coder', reservePolicy: 'confirm' });
    assert.equal(confirmDecision.ok, false);
    assert.equal(confirmDecision.requiresConfirmation, true);
    assert.equal(confirmDecision.selected?.adapterId, 'agent-claude');
    assert.ok(confirmDecision.confirmationReason && confirmDecision.confirmationReason.length > 0);

    // 3. fail-closed blocks when no healthy fallback exists
    quotaMap.set(
      'agent-claude',
      makeQuotaSnap('agent-claude', [
        {
          id: 'claude-5h',
          group: 'claude',
          window: '5h',
          remainingFraction: 0.1, // 90% danger
          resetInSeconds: 3600,
          resetTime: null,
        },
      ])
    );
    quotaMap.set(
      'agent-agy',
      makeQuotaSnap('agent-agy', [
        {
          id: 'gemini-5h',
          group: 'gemini',
          window: '5h',
          remainingFraction: 0.05, // 95% danger
          resetInSeconds: 3600,
          resetTime: null,
        },
      ])
    );
    const failClosed = router.resolve({ role: 'coder', reservePolicy: 'fail-closed' });
    assert.equal(failClosed.ok, false);
    assert.equal(failClosed.selected, undefined);

    // 4. warning (75%): prefers healthy candidate if available, else allows warning candidate
    quotaMap.set(
      'agent-codex',
      makeQuotaSnap('agent-codex', [
        {
          id: 'codex-5h',
          group: 'codex',
          window: '5h',
          remainingFraction: 0.25, // 75% warning
          resetInSeconds: 1800,
          resetTime: null,
        },
      ])
    );
    // All others are danger -> warning primary agent-codex IS allowed
    const warnAllowed = router.resolve({ role: 'coder', reservePolicy: 'auto' });
    assert.equal(warnAllowed.ok, true);
    assert.equal(warnAllowed.selected?.adapterId, 'agent-codex');
    assert.equal(warnAllowed.provenance, 'role_primary');

    // Make agent-claude healthy -> router prefers healthy agent-claude over warning agent-codex
    quotaMap.set(
      'agent-claude',
      makeQuotaSnap('agent-claude', [
        {
          id: 'claude-5h',
          group: 'claude',
          window: '5h',
          remainingFraction: 0.85,
          resetInSeconds: 9000,
          resetTime: null,
        },
      ])
    );
    const preferHealthy = router.resolve({ role: 'coder', reservePolicy: 'auto' });
    assert.equal(preferHealthy.ok, true);
    assert.equal(preferHealthy.selected?.adapterId, 'agent-claude');
    assert.equal(preferHealthy.provenance, 'quota_fallback');

    cooldowns.dispose();
  });

  it('prevents cross-provider model contamination during fallback and handles cooldown_fallback + general callerAdapterId', () => {
    const nowMs = Date.parse('2026-12-01T12:00:00Z');
    const cooldowns = new QuotaCooldownStore({ now: () => nowMs });
    const router = new QuotaRouter({
      getConfig: () => makeDefaultConfig(),
      cooldowns,
      getAdapters: () => makeFullAdapters(),
      getQuotaSnapshots: () => new Map(),
      now: () => nowMs,
    });

    // Explicit targetModel 'sonnet' with wrong targetAdapter 'agent-codex' -> skips codex (model_not_served) and selects native fallback (never sends 'sonnet' to codex!)
    const crossProvider = router.resolve({
      role: 'coder',
      targetAdapter: 'agent-codex',
      targetModel: 'sonnet',
    });
    assert.equal(crossProvider.ok, true);
    assert.notEqual(crossProvider.selected?.adapterId, 'agent-codex');
    assert.ok(crossProvider.skippedReasons.some((s) => s.candidate === 'agent-codex/sonnet' && s.reason === 'model_not_served'));

    // general role honors callerAdapterId
    const gen = router.resolve({ role: 'general', callerAdapterId: 'agent-claude' });
    assert.equal(gen.ok, true);
    assert.equal(gen.selected?.adapterId, 'agent-claude');

    // cooldown on primary triggers cooldown_fallback
    cooldowns.markCooldown({
      adapterId: 'agent-agy',
      quotaScope: 'gemini',
      errorClass: 'usage_limit',
      reason: 'Gemini limit',
    });
    const cdFallback = router.resolve({ role: 'planner' });
    assert.equal(cdFallback.ok, true);
    assert.equal(cdFallback.selected?.adapterId, 'agent-claude');
    assert.equal(cdFallback.provenance, 'cooldown_fallback');

    cooldowns.dispose();
  });

  it('enforces evaluateRouteFallback Stay/Hop/ContextOverflow invariant', () => {
    const retryable: AgentErrorClass[] = [
      'usage_limit',
      'rate_limited',
      'overloaded',
      'auth_required',
    ];
    for (const err of retryable) {
      assert.equal(
        evaluateRouteFallback({ textEmitted: false, toolDispatched: false }, err),
        'hop'
      );
      // Once text emitted -> strictly stay
      assert.equal(
        evaluateRouteFallback({ textEmitted: true, toolDispatched: false }, err),
        'stay'
      );
      // Once tool dispatched -> strictly stay
      assert.equal(
        evaluateRouteFallback({ textEmitted: false, toolDispatched: true }, err),
        'stay'
      );
      // Unsafe to retry -> strictly stay
      assert.equal(
        evaluateRouteFallback(
          { textEmitted: false, toolDispatched: false, unsafeToRetry: true },
          err
        ),
        'stay'
      );
    }

    assert.equal(
      evaluateRouteFallback({ textEmitted: false, toolDispatched: false }, 'context_overflow'),
      'context_overflow'
    );
    assert.equal(
      evaluateRouteFallback({ textEmitted: true, toolDispatched: false }, 'context_overflow'),
      'stay'
    );

    assert.equal(
      evaluateRouteFallback({ textEmitted: false, toolDispatched: false }, 'provider_error'),
      'stay'
    );
    assert.equal(
      evaluateRouteFallback({ textEmitted: false, toolDispatched: false }, 'permission_denied'),
      'stay'
    );
  });

  it('excludes Carbon from all ROLE_PRESETS and auto-switches Astra+Opus -> Opus x2 (Codex limit) or Astra x2 (Claude limit) -> Neon', () => {
    // 1. Zero Carbon anywhere in default ROLE_PRESETS
    for (const [role, rungs] of Object.entries(ROLE_PRESETS)) {
      for (const r of rungs) {
        assert.equal(
          r.model.toLowerCase().includes('carbon'),
          false,
          `ROLE_PRESETS.${role} must not contain Carbon model (${r.model})`
        );
      }
    }

    const nowMs = Date.parse('2026-12-01T12:00:00Z');
    const cooldowns = new QuotaCooldownStore({ now: () => nowMs });
    const quotaMap = new Map<string, AccountQuotaSnapshot>();
    let currentConfig = makeDefaultConfig({ orchestrationMode: 'performance', recipePreset: 'auto' });

    const router = new QuotaRouter({
      getConfig: () => currentConfig,
      cooldowns,
      getAdapters: () => makeFullAdapters(),
      getQuotaSnapshots: () => quotaMap,
      now: () => nowMs,
    });

    const legacy = new QuotaRouter({
      getConfig: () => currentConfig,
      cooldowns,
      getAdapters: () => makeFullAdapters().map(a => ({
        ...a, models: a.models.filter(m => m.value !== 'gpt-6.3-astra'),
      })),
      getQuotaSnapshots: () => quotaMap,
      now: () => nowMs,
    });
    assert.equal(legacy.resolve({ role: 'coder' }).selected?.model, 'gpt-6.2-astra');

    // Healthy 3-provider state: coder -> gpt-6.3-astra, reviewer -> opus
    const coderHealthy = router.resolve({ role: 'coder' });
    const reviewerHealthy = router.resolve({ role: 'reviewer' });
    assert.equal(coderHealthy.selected?.adapterId, 'agent-codex');
    assert.equal(coderHealthy.selected?.model, 'gpt-6.3-astra');
    assert.equal(reviewerHealthy.selected?.adapterId, 'agent-claude');
    assert.equal(reviewerHealthy.selected?.model, 'opus');

    // Scenario A: Codex quota exhausted (92% danger) -> BOTH coder & reviewer automatically become Claude Opus (Opus x2!)
    quotaMap.set(
      'agent-codex',
      makeQuotaSnap('agent-codex', [
        {
          id: 'codex-5h',
          group: 'codex',
          window: '5h',
          remainingFraction: 0.08,
          resetInSeconds: 3600,
          resetTime: null,
        },
      ])
    );
    quotaMap.set(
      'agent-claude',
      makeQuotaSnap('agent-claude', [
        {
          id: 'claude-5h',
          group: 'claude',
          window: '5h',
          remainingFraction: 0.8,
          resetInSeconds: 10800,
          resetTime: null,
        },
      ])
    );
    const coderAfterCodexLimit = router.resolve({ role: 'coder' });
    const reviewerAfterCodexLimit = router.resolve({ role: 'reviewer' });
    assert.equal(coderAfterCodexLimit.ok, true);
    assert.equal(coderAfterCodexLimit.selected?.adapterId, 'agent-claude');
    assert.equal(coderAfterCodexLimit.selected?.model, 'opus');
    assert.equal(coderAfterCodexLimit.provenance, 'quota_fallback');
    assert.equal(reviewerAfterCodexLimit.selected?.adapterId, 'agent-claude');
    assert.equal(reviewerAfterCodexLimit.selected?.model, 'opus');

    // Scenario B: Claude hits 429 cooldown while Codex is healthy -> BOTH coder & reviewer become Astra x2!
    quotaMap.delete('agent-codex');
    quotaMap.delete('agent-claude');
    cooldowns.markCooldown({
      adapterId: 'agent-claude',
      quotaScope: 'claude',
      errorClass: 'rate_limited',
      reason: '429 Claude rate limit',
    });
    const coderAfterClaudeCd = router.resolve({ role: 'coder' });
    const reviewerAfterClaudeCd = router.resolve({ role: 'reviewer' });
    assert.equal(coderAfterClaudeCd.selected?.adapterId, 'agent-codex');
    assert.equal(coderAfterClaudeCd.selected?.model, 'gpt-6.3-astra');
    assert.equal(reviewerAfterClaudeCd.selected?.adapterId, 'agent-codex');
    assert.equal(reviewerAfterClaudeCd.selected?.model, 'gpt-6.3-astra');
    assert.equal(reviewerAfterClaudeCd.provenance, 'cooldown_fallback');

    // Scenario C: Both Codex & Claude in cooldown -> falls back to Gemini 4 Neon High (NEVER Carbon!)
    cooldowns.markCooldown({
      adapterId: 'agent-codex',
      quotaScope: 'codex',
      errorClass: 'usage_limit',
      reason: 'Codex depleted',
    });
    const coderBothOut = router.resolve({ role: 'coder' });
    const reviewerBothOut = router.resolve({ role: 'reviewer' });
    assert.equal(coderBothOut.selected?.adapterId, 'agent-agy');
    assert.equal(coderBothOut.selected?.model, 'gemini-4-neon-high');
    assert.equal(reviewerBothOut.selected?.adapterId, 'agent-agy');
    assert.equal(reviewerBothOut.selected?.model, 'gemini-4-neon-high');

    // Scenario D: Explicit `performance_opus` recipe promotes Opus to coder primary, Astra fallback
    cooldowns.clearCooldown();
    currentConfig = makeDefaultConfig({
      orchestrationMode: 'performance',
      recipePreset: 'performance_opus',
    });
    const opusPresetCoder = router.resolve({ role: 'coder' });
    assert.equal(opusPresetCoder.selected?.adapterId, 'agent-claude');
    assert.equal(opusPresetCoder.selected?.model, 'opus');

    cooldowns.dispose();
  });

  it('resolves Carbon-free recipes cleanly across all installed CLI subsets', () => {
    for (const card of VERIFIED_RECIPES) {
      assert.equal(card.title.includes('카본'), false);
      assert.equal(card.workersLabel.includes('카본'), false);
    }

    assert.equal(
      resolveEffectiveRecipe({ mode: 'solo', installedAdapters: ['agent-agy', 'agent-claude', 'agent-codex'] }).id,
      'solo'
    );
    assert.equal(
      resolveEffectiveRecipe({ mode: 'efficiency', installedAdapters: ['agent-agy', 'agent-claude', 'agent-codex'] }).id,
      'efficiency_astra'
    );
    assert.equal(
      resolveEffectiveRecipe({ mode: 'performance', installedAdapters: ['agent-agy', 'agent-claude', 'agent-codex'] }).id,
      'performance_3way'
    );
    assert.equal(
      resolveEffectiveRecipe({ mode: 'performance', installedAdapters: ['agent-agy', 'agent-claude'] }).id,
      'performance_opus'
    );
    assert.equal(
      resolveEffectiveRecipe({ mode: 'efficiency', installedAdapters: ['agent-claude', 'agent-codex'] }).id,
      'claude_astra'
    );
    assert.equal(
      resolveEffectiveRecipe({ mode: 'performance', installedAdapters: ['agent-agy', 'agent-codex'] }).id,
      'efficiency_astra'
    );
    assert.equal(
      resolveEffectiveRecipe({ mode: 'efficiency', installedAdapters: ['agent-agy'] }).id,
      'single_cli'
    );
    assert.equal(
      resolveEffectiveRecipe({ mode: 'performance', installedAdapters: [] }).id,
      'single_cli'
    );
    // Pinned recipe requiring uninstalled CLI gracefully auto-matches with warning
    const degraded = resolveEffectiveRecipe({
      mode: 'performance',
      recipePreset: 'performance_3way',
      installedAdapters: ['agent-claude', 'agent-codex'],
    });
    assert.equal(degraded.id, 'claude_astra');
    assert.ok(degraded.warning);
  });

  it('computes Carbon-free Pareto frontier, sorts/filters 14-Way rows, and declares standalone pane manifest', () => {
    // Pareto frontier (fast & high-consensus) excludes Carbon (arm10)
    const frontier = computeParetoFrontierIds(OFFICIAL_14WAY_ROWS);
    assert.deepEqual(frontier, ['arm13', 'arm7', 'arm9']);
    assert.equal(frontier.includes('arm10'), false);

    // Filter modes
    assert.equal(filterOfficial14WayRows(OFFICIAL_14WAY_ROWS, 'all').length, OFFICIAL_14WAY_ROWS.length);
    assert.equal(filterOfficial14WayRows(OFFICIAL_14WAY_ROWS, 'recipes').length, 4);
    assert.equal(filterOfficial14WayRows(OFFICIAL_14WAY_ROWS, 'solo').length, 3);

    // Sort modes
    assert.equal(sortOfficial14WayRows(OFFICIAL_14WAY_ROWS, 'speed')[0]?.id, 'arm13');
    assert.equal(sortOfficial14WayRows(OFFICIAL_14WAY_ROWS, 'tokens')[0]?.id, 'arm4');
    assert.equal(sortOfficial14WayRows(OFFICIAL_14WAY_ROWS, 'gemini')[0]?.id, 'arm2');
    assert.equal(sortOfficial14WayRows(OFFICIAL_14WAY_ROWS, 'claude')[0]?.id, 'arm9');
    assert.equal(sortOfficial14WayRows(OFFICIAL_14WAY_ROWS, 'consensus')[0]?.rank, 1);

    // Standalone pane manifest declarations
    assert.ok(AGENT_ORCHESTRATOR_MANIFEST.contributes?.slots?.includes('pane.type'));
    assert.ok(AGENT_ORCHESTRATOR_MANIFEST.contributes?.slots?.includes('sidebar.section'));
    assert.equal(
      AGENT_ORCHESTRATOR_MANIFEST.contributes?.paneTypes?.some((p) => p.type === 'orchestrator'),
      true
    );
    assert.equal(
      AGENT_ORCHESTRATOR_MANIFEST.contributes?.commands?.some(
        (c) => c.id === 'agent-orchestrator:open-page' && c.defaultShortcut === 'Mod+Shift+O'
      ),
      true
    );
  });
});

// ============================================================================
// 4. slotBroker.ts
// ============================================================================

describe('slotBroker: ResizableSemaphore & ProviderSlotBroker', () => {
  it('orders queued waiters strictly by priority (person > work > recovery) and FIFO within tier', async () => {
    const sem = new ResizableSemaphore(1);
    const releaseInitial = await sem.acquire('work');
    assert.equal(sem.activeCount, 1);

    const order: string[] = [];
    const enqueue = (label: string, priority: 'person' | 'work' | 'recovery') =>
      sem.acquire(priority).then((rel) => {
        order.push(label);
        return rel;
      });

    const pR1 = enqueue('R1', 'recovery');
    const pW1 = enqueue('W1', 'work');
    const pP1 = enqueue('P1', 'person');
    const pW2 = enqueue('W2', 'work');
    const pP2 = enqueue('P2', 'person');
    const pR2 = enqueue('R2', 'recovery');
    assert.equal(sem.queuedCount, 6);

    // Release slots sequentially
    releaseInitial();
    const relP1 = await pP1;
    relP1();
    const relP2 = await pP2;
    relP2();
    const relW1 = await pW1;
    relW1();
    const relW2 = await pW2;
    relW2();
    const relR1 = await pR1;
    relR1();
    const relR2 = await pR2;
    relR2();

    assert.deepEqual(order, ['P1', 'P2', 'W1', 'W2', 'R1', 'R2']);
    assert.equal(sem.activeCount, 0);
    assert.equal(sem.queuedCount, 0);
  });

  it('supports in-place resize() upward (immediate admit) and downward (natural drain)', async () => {
    const sem = new ResizableSemaphore(1);
    const r1 = await sem.acquire('work');

    const admitted: string[] = [];
    const p2 = sem.acquire('work').then((r) => {
      admitted.push('w2');
      return r;
    });
    const p3 = sem.acquire('person').then((r) => {
      admitted.push('p3');
      return r;
    });
    const p4 = sem.acquire('recovery').then((r) => {
      admitted.push('r4');
      return r;
    });

    // Resize up 1 -> 3: admits highest-priority 2 waiters (p3, w2) immediately
    sem.resize(3);
    const [r3, r2] = await Promise.all([p3, p2]);
    assert.deepEqual(admitted, ['p3', 'w2']);
    assert.equal(sem.activeCount, 3);
    assert.equal(sem.queuedCount, 1);

    // Resize down 3 -> 1 while 3 slots are active: r4 must NOT be admitted until active drops < 1
    sem.resize(1);
    assert.equal(sem.limit, 1);
    r1(); // active: 3 -> 2 (still >= 1)
    assert.equal(sem.activeCount, 2);
    assert.equal(sem.queuedCount, 1);
    r2(); // active: 2 -> 1 (still >= 1)
    assert.equal(sem.activeCount, 1);
    assert.equal(sem.queuedCount, 1);

    // Releasing last active slot drops active to 0 < 1 -> admits r4!
    r3();
    const r4 = await p4;
    assert.deepEqual(admitted, ['p3', 'w2', 'r4']);
    assert.equal(sem.activeCount, 1);
    // Double release is idempotent
    r4();
    r4();
    assert.equal(sem.activeCount, 0);
  });

  it('prevents slot leaks when queued waiter aborts via AbortSignal', async () => {
    const sem = new ResizableSemaphore(1);
    const r1 = await sem.acquire('work');

    // Pre-aborted signal rejects immediately
    const preAborted = new AbortController();
    preAborted.abort(new Error('already aborted'));
    await assert.rejects(() => sem.acquire('work', preAborted.signal), /already aborted/);
    assert.equal(sem.activeCount, 1);
    assert.equal(sem.queuedCount, 0);

    // Queued waiter aborts -> immediately removed from queue
    const ac = new AbortController();
    const abortedWaiter = sem.acquire('person', ac.signal);
    const liveWaiter = sem.acquire('work');
    assert.equal(sem.queuedCount, 2);

    ac.abort(new Error('cancelled while waiting'));
    await assert.rejects(() => abortedWaiter, /cancelled while waiting/);
    assert.equal(sem.queuedCount, 1);

    // Releasing r1 wakes liveWaiter cleanly (no leaked slot to dead waiter)
    r1();
    const rLive = await liveWaiter;
    assert.equal(sem.activeCount, 1);
    assert.equal(sem.queuedCount, 0);
    rLive();
    assert.equal(sem.activeCount, 0);
  });

  it('ProviderSlotBroker tracks per-adapter snapshots and resizes in place', async () => {
    const broker = new ProviderSlotBroker({ 'agent-claude': 1, 'agent-codex': 2 });
    const lease1 = await broker.acquire('agent-claude', 'work');
    const pendingLease2 = broker.acquire('agent-claude', 'person');

    const snapBefore = broker.getSnapshots(['agent-claude', 'agent-codex']);
    assert.deepEqual(snapBefore, [
      { adapterId: 'agent-claude', active: 1, limit: 1, queued: 1 },
      { adapterId: 'agent-codex', active: 0, limit: 2, queued: 0 },
    ]);

    // In-place resize from 1 -> 2 wakes pendingLease2 while keeping lease1 counted
    broker.setLimit('agent-claude', 2);
    const lease2 = await pendingLease2;
    assert.equal(lease2.priority, 'person');
    const snapDuring = broker.getSnapshots(['agent-claude']);
    assert.deepEqual(snapDuring, [{ adapterId: 'agent-claude', active: 2, limit: 2, queued: 0 }]);

    // Idempotent release
    lease1.release();
    lease1.release();
    lease2.release();
    const snapAfter = broker.getSnapshots(['agent-claude']);
    assert.deepEqual(snapAfter, [{ adapterId: 'agent-claude', active: 0, limit: 2, queued: 0 }]);
  });
});

// ============================================================================
// 5. security.ts
// ============================================================================

describe('security: resolveDelegatedChatMode & evaluateMcpToolGate', () => {
  const ALL_MODES: readonly ChatMode[] = ['strict', 'plan', 'accept-edits', 'auto', 'turbo'];

  it('validates all 25 (parent, requested) ChatMode pairs plus inherit mode', () => {
    for (const parent of ALL_MODES) {
      // undefined inherits parent mode
      const inherited = resolveDelegatedChatMode(parent, undefined);
      assert.deepEqual(inherited, { ok: true, mode: parent });

      for (const requested of ALL_MODES) {
        const res = resolveDelegatedChatMode(parent, requested);
        if (CHAT_MODE_RANK[requested] <= CHAT_MODE_RANK[parent]) {
          assert.deepEqual(res, { ok: true, mode: requested });
        } else {
          assert.equal(res.ok, false);
          if (!res.ok) {
            assert.equal(res.code, 'mode_escalation_denied');
          }
        }
      }
    }
  });

  function makeScope(overrides: Partial<McpCallerScope> = {}): McpCallerScope {
    return {
      token: 'valid-secret-token',
      tabSessionId: 'sess-parent',
      adapterId: 'agent-agy',
      cwd: '/tmp/project',
      mode: 'accept-edits',
      depth: 0,
      maxDepth: 3,
      parentTaskId: null,
      allowedTools: ['*'],
      createdAtMs: Date.now(),
      ...overrides,
    };
  }

  it('fails closed on missing scope/token, unknown tools, and allowlist violations', () => {
    const noScope = evaluateMcpToolGate({
      scope: null,
      toolName: 'delegate_task',
      args: { prompt: 'hi' },
    });
    assert.equal(noScope.allowed, false);
    if (!noScope.allowed) assert.equal(noScope.code, 'unauthorized');

    const emptyToken = evaluateMcpToolGate({
      scope: makeScope({ token: '   ' }),
      toolName: 'orchestrator_capabilities',
      args: {},
    });
    assert.equal(emptyToken.allowed, false);
    if (!emptyToken.allowed) assert.equal(emptyToken.code, 'unauthorized');

    const unknownTool = evaluateMcpToolGate({
      scope: makeScope(),
      toolName: 'exec_shell_backdoor',
      args: {},
    });
    assert.equal(unknownTool.allowed, false);
    if (!unknownTool.allowed) assert.equal(unknownTool.code, 'forbidden_tool');

    const restricted = evaluateMcpToolGate({
      scope: makeScope({ allowedTools: ['task_status'] }),
      toolName: 'delegate_task',
      args: { prompt: 'do work' },
    });
    assert.equal(restricted.allowed, false);
    if (!restricted.allowed) assert.equal(restricted.code, 'forbidden_tool');
  });

  it('does not extend the worker send_message exemption to session creation or transcript access', () => {
    const onlyStatus = makeScope({ allowedTools: ['task_status'], parentTaskId: 'task-1' });
    for (const toolName of [
      'start_session', 'hand_off_to_session', 'list_sessions', 'get_session', 'list_events', 'search_session_transcripts',
    ]) {
      const blocked = evaluateMcpToolGate({ scope: onlyStatus, toolName, args: {} });
      assert.equal(blocked.allowed, false, toolName);
      if (!blocked.allowed) assert.equal(blocked.code, 'forbidden_tool');
    }
  });

  it('applies the delegation depth ceiling to start_session and hand_off_to_session', () => {
    for (const toolName of ['start_session', 'hand_off_to_session']) {
      const args = { title: 'Fixture', initiation: 'offer', remaining_plan: 'Check tests' };
      const denied = evaluateMcpToolGate({ scope: makeScope({ depth: 3, maxDepth: 3 }), toolName, args });
      assert.equal(denied.allowed, false);
      if (!denied.allowed) assert.equal(denied.code, 'max_depth_exceeded');
    }
  });

  it('blocks session-task permission and directory expansion, invalid depths and duplicate work', () => {
    for (const toolName of ['start_session', 'hand_off_to_session']) {
      const body = toolName === 'start_session'
        ? { initiation: 'user_asked', title: 'test', prompt: 'run checks' }
        : { title: 'test', remaining_plan: 'run checks' };
      for (const extra of [{ mode: 'turbo' }, { addDirs: ['..'] }, { use_worktree: true }]) {
        const result = evaluateMcpToolGate({ scope: makeScope({ mode: 'plan' }), toolName, args: { ...body, ...extra } });
        assert.equal(result.allowed, false);
      }
      for (const depth of [-1, 0.5, NaN, 4]) {
        assert.equal(evaluateMcpToolGate({ scope: makeScope({ depth, maxDepth: 99 }), toolName, args: body }).allowed, false);
      }
      const duplicate = evaluateMcpToolGate({
        scope: makeScope(), toolName, args: body,
        hasActiveDuplicateDelegation: (id, hash) => id === 'sess-parent' && hash === hashDelegationPrompt('run  checks'),
      });
      assert.equal(duplicate.allowed, false);
      if (!duplicate.allowed) assert.equal(duplicate.code, 'self_recursion_denied');
    }
  });

  it('grants send_message callback exemption only for delegated workers and logs audit entry', () => {
    const logs: Array<{ level: string; message: string }> = [];

    // Root caller (parentTaskId === null) without send_message in allowlist -> DENIED
    const rootDenied = evaluateMcpToolGate({
      scope: makeScope({ allowedTools: ['task_status'], parentTaskId: null }),
      toolName: 'send_message',
      args: { targetSessionId: 'sess-other', message: 'done' },
      onAuditLog: (e) => logs.push(e),
    });
    assert.equal(rootDenied.allowed, false);
    if (!rootDenied.allowed) assert.equal(rootDenied.code, 'forbidden_tool');

    // Delegated worker (parentTaskId !== null) -> EXEMPT ALLOWED + audited
    const workerAllowed = evaluateMcpToolGate({
      scope: makeScope({ allowedTools: ['task_status'], parentTaskId: 'task-42' }),
      toolName: 'send_message',
      args: { targetSessionId: 'sess-root', message: 'finished' },
      onAuditLog: (e) => logs.push(e),
    });
    assert.deepEqual(workerAllowed, { allowed: true, exempt: true });
    assert.ok(logs.some((l) => l.level === 'info' && l.message.includes('exemption')));

    // Even an exempt worker cannot send_message to itself (self-recursion blocked!)
    const selfMsg = evaluateMcpToolGate({
      scope: makeScope({
        tabSessionId: 'sess-worker-1',
        allowedTools: ['task_status'],
        parentTaskId: 'task-42',
      }),
      toolName: 'send_message',
      args: { targetSessionId: 'sess-worker-1', message: 'loop' },
    });
    assert.equal(selfMsg.allowed, false);
    if (!selfMsg.allowed) assert.equal(selfMsg.code, 'self_recursion_denied');
  });

  it('enforces max_depth_exceeded (including hard cap 4), prompt validation, mode escalation, and duplicate self-recursion', () => {
    // Depth == maxDepth -> denied
    const depthHit = evaluateMcpToolGate({
      scope: makeScope({ depth: 3, maxDepth: 3 }),
      toolName: 'delegate_task',
      args: { prompt: 'subtask' },
    });
    assert.equal(depthHit.allowed, false);
    if (!depthHit.allowed) assert.equal(depthHit.code, 'max_depth_exceeded');

    // Hard ceiling of 4 even if caller scope specifies maxDepth: 10
    const hardCapHit = evaluateMcpToolGate({
      scope: makeScope({ depth: 4, maxDepth: 10 }),
      toolName: 'delegate_task',
      args: { prompt: 'subtask' },
    });
    assert.equal(hardCapHit.allowed, false);
    if (!hardCapHit.allowed) assert.equal(hardCapHit.code, 'max_depth_exceeded');

    // Empty prompt -> invalid_arguments
    const emptyPrompt = evaluateMcpToolGate({
      scope: makeScope(),
      toolName: 'delegate_task',
      args: { prompt: '   ' },
    });
    assert.equal(emptyPrompt.allowed, false);
    if (!emptyPrompt.allowed) assert.equal(emptyPrompt.code, 'invalid_arguments');

    // Mode escalation (parent is 'accept-edits', child asks for 'turbo') -> forbidden_tool with mode_escalation_denied
    const escalation = evaluateMcpToolGate({
      scope: makeScope({ mode: 'accept-edits' }),
      toolName: 'delegate_task',
      args: { prompt: 'edit repo', mode: 'turbo' },
    });
    assert.equal(escalation.allowed, false);
    if (!escalation.allowed) {
      assert.equal(escalation.code, 'forbidden_tool');
      assert.match(escalation.reason, /mode_escalation_denied/);
    }

    // Active duplicate delegation with normalized whitespace -> self_recursion_denied
    const activeSet = new Set<string>([
      `sess-parent::${hashDelegationPrompt('Run   unit\ntests  now')}`,
    ]);
    const dup = evaluateMcpToolGate({
      scope: makeScope(),
      toolName: 'delegate_task',
      args: { prompt: '  Run unit tests now  ', mode: 'plan' },
      hasActiveDuplicateDelegation: (sid, hash) => activeSet.has(`${sid}::${hash}`),
    });
    assert.equal(dup.allowed, false);
    if (!dup.allowed) assert.equal(dup.code, 'self_recursion_denied');

    // Valid delegation passes
    const ok = evaluateMcpToolGate({
      scope: makeScope({ mode: 'auto', depth: 1, maxDepth: 3 }),
      toolName: 'delegate_task',
      args: { prompt: 'Implement module B', mode: 'accept-edits' },
      hasActiveDuplicateDelegation: (sid, hash) => activeSet.has(`${sid}::${hash}`),
    });
    assert.deepEqual(ok, { allowed: true });
  });
});

// ============================================================================
// 6. quotaOptimizer.ts & Dynamic Cost-Efficiency Routing
// ============================================================================

describe('quotaOptimizer: 3-provider abundance scoring, dynamic cost-efficiency combos, hysteresis & fast model resolution', () => {
  it('computes accurate weekly expiring surplus, 5h gate, and selects Opus x2 when Opus overflows', () => {
    // Reproduce real-world state:
    // - Claude: 5h 94% remaining, weekly 55% remaining with 30h left (~3.0x expiring surplus!), Fable 78%
    // - Codex: 5h 19% remaining (81% used), weekly 87% remaining with 6.8d left
    // - AGY Gemini: 5h 76.5% remaining, weekly 40.6% remaining with 4.7d left (over-burning!)
    const nowMs = Date.parse('2026-12-03T12:48:00Z');
    const quotaMap = new Map<string, AccountQuotaSnapshot>([
      [
        'agent-claude',
        makeQuotaSnap('agent-claude', [
          {
            id: 'claude-5h',
            group: 'claude',
            window: '5h',
            remainingFraction: 0.94,
            resetInSeconds: 6120,
            resetTime: '2026-12-03T14:30:00Z',
          },
          {
            id: 'claude-weekly',
            group: 'claude',
            window: 'weekly',
            remainingFraction: 0.55,
            resetInSeconds: 108_720,
            resetTime: '2026-12-04T19:00:00Z',
          },
          {
            id: 'claude-weekly-fable',
            group: 'claude',
            window: 'weekly',
            remainingFraction: 0.78,
            resetInSeconds: 108_720,
            resetTime: '2026-12-04T19:00:00Z',
          },
        ]),
      ],
      [
        'agent-codex',
        makeQuotaSnap('agent-codex', [
          {
            id: 'codex-5h',
            group: 'codex',
            window: '5h',
            remainingFraction: 0.19,
            resetInSeconds: 1680,
            resetTime: '2026-12-03T13:16:00Z',
          },
          {
            id: 'codex-weekly',
            group: 'codex',
            window: 'weekly',
            remainingFraction: 0.87,
            resetInSeconds: 588_480,
            resetTime: '2026-12-10T08:16:00Z',
          },
        ]),
      ],
      [
        'agent-agy',
        makeQuotaSnap('agent-agy', [
          {
            id: 'gemini-5h',
            group: 'gemini',
            window: '5h',
            remainingFraction: 0.765,
            resetInSeconds: 6420,
            resetTime: '2026-12-03T14:35:00Z',
          },
          {
            id: 'gemini-weekly',
            group: 'gemini',
            window: 'weekly',
            remainingFraction: 0.406,
            resetInSeconds: 409_020,
            resetTime: '2026-12-08T06:25:00Z',
          },
        ]),
      ],
    ]);

    const claudeEval = evaluateQuotaScope({
      adapterId: 'agent-claude',
      quotaScope: 'claude',
      snapshot: quotaMap.get('agent-claude'),
      nowMs,
    });
    assert.equal(claudeEval.weeklyRemainingPct, 55, 'primary claude-weekly must win over claude-weekly-fable');
    assert.equal(claudeEval.fiveHourRemainingPct, 94);
    assert.ok((claudeEval.weeklyAbundanceRatio ?? 0) >= 2.8, `expected ~3x surplus ratio, got ${claudeEval.weeklyAbundanceRatio}`);
    assert.ok((claudeEval.abundanceScore ?? 0) >= 88, `expected high abundanceScore, got ${claudeEval.abundanceScore}`);

    const plan = computeQuotaOptimalPlan({
      mode: 'efficiency',
      recipePreset: 'auto',
      installedAdapters: ['agent-agy', 'agent-claude', 'agent-codex'],
      quotaSnapshots: quotaMap,
      nowMs,
    });
    assert.equal(plan.activeRecipeId, 'performance_opus');
    assert.equal(plan.dynamicApplied, true);
    assert.equal(plan.coderOrder[0], 'agent-claude');
    assert.equal(plan.leadRecommendation?.adapterId, 'agent-claude');

    // Even AFTER Codex 5h resets to 100%, expiring Opus surplus still wins proactively (`quota_optimized`)!
    quotaMap.set(
      'agent-codex',
      makeQuotaSnap('agent-codex', [
        {
          id: 'codex-5h',
          group: 'codex',
          window: '5h',
          remainingFraction: 0.96,
          resetInSeconds: 17_000,
          resetTime: '2026-12-03T17:30:00Z',
        },
        {
          id: 'codex-weekly',
          group: 'codex',
          window: 'weekly',
          remainingFraction: 0.87,
          resetInSeconds: 588_480,
          resetTime: '2026-12-10T08:16:00Z',
        },
      ])
    );

    const cooldowns = new QuotaCooldownStore({ now: () => nowMs });
    const router = new QuotaRouter({
      getConfig: () => makeDefaultConfig({ orchestrationMode: 'efficiency', recipePreset: 'auto', quotaAutoOptimize: true }),
      cooldowns,
      getAdapters: () => makeFullAdapters(),
      getQuotaSnapshots: () => quotaMap,
      now: () => nowMs,
    });

    const coderDecision = router.resolve({ role: 'coder', orchestrationMode: 'efficiency' });
    assert.equal(coderDecision.ok, true);
    assert.equal(coderDecision.selected?.adapterId, 'agent-claude');
    assert.equal(coderDecision.selected?.model, 'opus');
    assert.equal(coderDecision.provenance, 'quota_optimized');

    // Respects manual recipe pin (`efficiency_astra`) without overriding
    const pinnedPlan = computeQuotaOptimalPlan({
      mode: 'efficiency',
      recipePreset: 'efficiency_astra',
      installedAdapters: ['agent-agy', 'agent-claude', 'agent-codex'],
      quotaSnapshots: quotaMap,
      nowMs,
    });
    assert.equal(pinnedPlan.activeRecipeId, 'efficiency_astra');
    assert.equal(pinnedPlan.dynamicApplied, false);

    cooldowns.dispose();
  });

  it('keeps Pareto baseline when balanced, selects 3-way mix on moderate Opus surplus, and applies hysteresis', () => {
    const nowMs = Date.parse('2026-12-03T12:00:00Z');
    const weekEnd = new Date(nowMs + 6.5 * 86_400_000).toISOString();

    // 1. Fresh balanced 3-provider quotas -> efficiency stays efficiency_astra, performance stays performance_3way
    const balancedMap = new Map<string, AccountQuotaSnapshot>([
      [
        'agent-claude',
        makeQuotaSnap('agent-claude', [
          { id: 'claude-5h', group: 'claude', window: '5h', remainingFraction: 0.95, resetInSeconds: 16_000, resetTime: null },
          { id: 'claude-weekly', group: 'claude', window: 'weekly', remainingFraction: 0.92, resetInSeconds: null, resetTime: weekEnd },
        ]),
      ],
      [
        'agent-codex',
        makeQuotaSnap('agent-codex', [
          { id: 'codex-5h', group: 'codex', window: '5h', remainingFraction: 0.95, resetInSeconds: 16_000, resetTime: null },
          { id: 'codex-weekly', group: 'codex', window: 'weekly', remainingFraction: 0.92, resetInSeconds: null, resetTime: weekEnd },
        ]),
      ],
      [
        'agent-agy',
        makeQuotaSnap('agent-agy', [
          { id: 'gemini-5h', group: 'gemini', window: '5h', remainingFraction: 0.95, resetInSeconds: 16_000, resetTime: null },
          { id: 'gemini-weekly', group: 'gemini', window: 'weekly', remainingFraction: 0.92, resetInSeconds: null, resetTime: weekEnd },
        ]),
      ],
    ]);

    const effBalanced = computeQuotaOptimalPlan({
      mode: 'efficiency',
      installedAdapters: ['agent-agy', 'agent-claude', 'agent-codex'],
      quotaSnapshots: balancedMap,
      nowMs,
    });
    assert.equal(effBalanced.activeRecipeId, 'efficiency_astra');
    assert.equal(effBalanced.dynamicApplied, false);

    const perfBalanced = computeQuotaOptimalPlan({
      mode: 'performance',
      installedAdapters: ['agent-agy', 'agent-claude', 'agent-codex'],
      quotaSnapshots: balancedMap,
      nowMs,
    });
    assert.equal(perfBalanced.activeRecipeId, 'performance_3way');

    // 2. Moderate Opus surplus (+14 abundance ahead of healthy Codex) -> efficiency promotes to 3-way (Opus + Astra)
    const moderateMap = new Map<string, AccountQuotaSnapshot>([
      [
        'agent-claude',
        makeQuotaSnap('agent-claude', [
          { id: 'claude-5h', group: 'claude', window: '5h', remainingFraction: 0.95, resetInSeconds: 16_000, resetTime: null },
          {
            id: 'claude-weekly',
            group: 'claude',
            window: 'weekly',
            remainingFraction: 0.65,
            resetInSeconds: null,
            resetTime: new Date(nowMs + 3.0 * 86_400_000).toISOString(), // ratio ~1.52
          },
        ]),
      ],
      [
        'agent-codex',
        makeQuotaSnap('agent-codex', [
          { id: 'codex-5h', group: 'codex', window: '5h', remainingFraction: 0.95, resetInSeconds: 16_000, resetTime: null },
          { id: 'codex-weekly', group: 'codex', window: 'weekly', remainingFraction: 0.90, resetInSeconds: null, resetTime: weekEnd },
        ]),
      ],
    ]);

    const effModerate = computeQuotaOptimalPlan({
      mode: 'efficiency',
      installedAdapters: ['agent-agy', 'agent-claude', 'agent-codex'],
      quotaSnapshots: moderateMap,
      nowMs,
    });
    assert.equal(effModerate.activeRecipeId, 'performance_3way');
    assert.equal(effModerate.dynamicApplied, true);
    assert.deepEqual(effModerate.parallelCoderMix, ['agent-claude', 'agent-codex']);

    // 3. Anti-flapping hysteresis holds previous healthy efficiency_astra when difference is tiny
    const held = computeQuotaOptimalPlan({
      mode: 'efficiency',
      installedAdapters: ['agent-agy', 'agent-claude', 'agent-codex'],
      quotaSnapshots: moderateMap,
      previousRecipeId: 'efficiency_astra',
      nowMs,
    });
    assert.equal(held.activeRecipeId, 'efficiency_astra');
  });

  it('resolves role="fast" on live Gemini 4 catalog to gemini-4-hydrogen-low instead of falling back to gemini-4-neon-high', () => {
    const cfg = makeDefaultConfig();
    const liveGemini4Adapters: RouterAdapterAvailability[] = [
      {
        adapterId: 'agent-agy',
        installed: true,
        models: [
          { value: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
          { value: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)' },
          { value: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen (Medium)' },
        ],
      },
    ];
    const snaps = buildRoleRoutingSnapshots(cfg, liveGemini4Adapters);
    assert.equal(snaps.fast.primary.adapterId, 'agent-agy');
    assert.equal(snaps.fast.primary.model, 'gemini-4-hydrogen-low');
  });

  it('evaluates multi-account Codex snapshots by selecting the healthiest available account and marking depleted only when all accounts are exhausted', () => {
    const nowMs = Date.parse('2026-12-06T12:00:00Z');
    const reset5h = new Date(nowMs + 2 * 3600_000).toISOString();
    const resetWeek = new Date(nowMs + 4 * 86_400_000).toISOString();

    // Account 1 depleted (5h 100% used), Account 2 healthy (5h 20% used, weekly 38% used)
    const mixedSnap = makeQuotaSnap('agent-codex', [
      {
        id: 'codex-acct1-5h',
        group: 'codex',
        window: '5h',
        accountId: 'acct1',
        remainingFraction: 0,
        resetInSeconds: 7200,
        resetTime: reset5h,
      },
      {
        id: 'codex-acct1-weekly',
        group: 'codex',
        window: 'weekly',
        accountId: 'acct1',
        remainingFraction: 0.64,
        resetInSeconds: 345_600,
        resetTime: resetWeek,
      },
      {
        id: 'codex-acct2-5h',
        group: 'codex',
        window: '5h',
        accountId: 'acct2',
        remainingFraction: 0.8,
        resetInSeconds: 7200,
        resetTime: reset5h,
      },
      {
        id: 'codex-acct2-weekly',
        group: 'codex',
        window: 'weekly',
        accountId: 'acct2',
        remainingFraction: 0.62,
        resetInSeconds: 345_600,
        resetTime: resetWeek,
      },
    ]);

    const mixedEval = evaluateQuotaScope({
      adapterId: 'agent-codex',
      quotaScope: 'codex',
      snapshot: mixedSnap,
      nowMs,
    });
    assert.equal(mixedEval.state, 'healthy');
    assert.equal(mixedEval.fiveHourRemainingPct, 80);
    assert.equal(mixedEval.weeklyRemainingPct, 62);

    // Both accounts depleted (5h 100% used on acct1 & acct2) -> depleted
    const bothDepletedSnap = makeQuotaSnap('agent-codex', [
      {
        id: 'codex-acct1-5h',
        group: 'codex',
        window: '5h',
        accountId: 'acct1',
        remainingFraction: 0,
        resetInSeconds: 7200,
        resetTime: reset5h,
      },
      {
        id: 'codex-acct1-weekly',
        group: 'codex',
        window: 'weekly',
        accountId: 'acct1',
        remainingFraction: 0.64,
        resetInSeconds: 345_600,
        resetTime: resetWeek,
      },
      {
        id: 'codex-acct2-5h',
        group: 'codex',
        window: '5h',
        accountId: 'acct2',
        remainingFraction: 0,
        resetInSeconds: 7200,
        resetTime: reset5h,
      },
      {
        id: 'codex-acct2-weekly',
        group: 'codex',
        window: 'weekly',
        accountId: 'acct2',
        remainingFraction: 0.62,
        resetInSeconds: 345_600,
        resetTime: resetWeek,
      },
    ]);

    const depletedEval = evaluateQuotaScope({
      adapterId: 'agent-codex',
      quotaScope: 'codex',
      snapshot: bothDepletedSnap,
      nowMs,
    });
    assert.equal(depletedEval.state, 'depleted');
    assert.equal(depletedEval.fiveHourRemainingPct, 0);
  });
});

it('preserves Pi edit approval under auto without changing other delegation modes', () => {
  assert.deepEqual(resolveDelegatedChatMode('auto', 'accept-edits', 'agent-pi'), { ok: true, mode: 'auto' });
  assert.deepEqual(resolveDelegatedChatMode('auto', 'accept-edits', 'agent-codex'), { ok: true, mode: 'accept-edits' });
  assert.deepEqual(resolveDelegatedChatMode('accept-edits', undefined, 'agent-pi'), { ok: true, mode: 'accept-edits' });
});

it('reports Pi-only and unmatched mixed installations and distinguishes Astra measurements from routing', () => {
  const title = (...installedAdapters: string[]) => resolveEffectiveRecipe({ mode: 'efficiency', installedAdapters }).title;
  assert.equal(title('agent-pi'), 'Pi (GPT-6.3 Astra) 단독 연결');
  for (const [adapter, name] of [['agent-agy', '반중력'], ['agent-codex', 'Codex'], ['agent-claude', 'Claude']]) {
    const mixed = title('agent-pi', adapter);
    assert.ok(mixed.includes('Pi') && mixed.includes(name));
  }
  for (const card of VERIFIED_RECIPES.filter(c => c.requiredAdapters.includes('agent-codex'))) {
    assert.match(card.workersLabel, /6\.2 아스트라 실측.*6\.3 아스트라.*라우팅/);
  }
});
