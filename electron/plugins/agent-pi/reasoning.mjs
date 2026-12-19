import { setTimeout as sleep } from 'node:timers/promises';
import { fixedEfforts } from './catalog.mjs';

const utc = ms => new Date(ms).toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
// ISO 8601 basic format to whole seconds. Both instants are absolute UTC,
// so a model can recover the deadline even on a fresh or compacted request.
const stamp = ms => new Date(ms).toISOString().slice(0, 19).replace(/[-:]/g, '');
const text = value => ({ content: [{ type: 'text', text: value }], details: {} });

// Pi 1.10 clamps unknown levels to the first supported value. Keep the two
// Codex harness modes separate from Pi's fixed thinking-level enum.
export function reasoningPlan(model, { effort, persistentBudget, multiAgentEffort }) {
  const fixed = fixedEfforts(model);
  if (effort === 'persistent' && persistentBudget && fixed.length) {
    return { thinkingLevel: fixed.at(-1), wire: 'disabled', budget: persistentBudget };
  }
  if (effort === 'ultra' && fixed.includes(multiAgentEffort)) {
    return { thinkingLevel: multiAgentEffort, wire: multiAgentEffort, reviewers: true };
  }
  if (!fixed.includes(effort)) throw Error('effort');
  return { thinkingLevel: effort, wire: effort };
}

export function createClock(budget, now = Date.now) {
  let start = now();
  let wake = new AbortController();
  const interval = budget.refreshSeconds * 1000;
  const maxWait = Math.min(43200, budget.refreshSeconds || budget.seconds) * 1000;
  return {
    begin() { start = now(); },
    reminder() {
      const current = now();
      // Like Codex, renew once at the observed wake time after a long pause.
      if (interval && current - start >= interval) start = current;
      return 'UTC ' + stamp(current) + ' deadline ' + stamp(start + budget.seconds * 1000);
    },
    wake() {
      wake.abort();
      wake = new AbortController();
    },
    tools: [{
      name: 'clock_now', label: '현재 시각', description: 'Read the current UTC time.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute() { return text(utc(now())); },
    }, {
      name: 'clock_sleep', label: '대기', description: 'Wait for a time-dependent check. User instructions interrupt this wait.',
      parameters: { type: 'object', properties: { duration_ms: { type: 'integer', minimum: 1, maximum: maxWait } },
        required: ['duration_ms'], additionalProperties: false },
      async execute(_id, { duration_ms }, signal) {
        if (!Number.isSafeInteger(duration_ms) || duration_ms < 1 || duration_ms > maxWait) throw Error('Invalid duration');
        const interrupted = wake.signal;
        const before = now();
        try {
          await sleep(duration_ms, undefined, { signal: signal ? AbortSignal.any([signal, interrupted]) : interrupted });
        } catch (error) {
          if (signal?.aborted || !interrupted.aborted) throw error;
        }
        return text(JSON.stringify({ elapsed_ms: now() - before, interrupted: interrupted.aborted, utc: utc(now()) }));
      },
    }],
  };
}

// Reviewers receive a bounded, self-contained question on this subscription.
// They have no tools, inherited history, write access or delegation of their own.
export function createReview(runtime, model, plan, onUsage) {
  let remaining = 0;
  return {
    begin() { remaining = 2; },
    tool: {
      name: 'delegate_review', label: '독립 검토',
      description: 'Ask an independent reviewer on this model to analyze a self-contained question. Up to two per request. No workspace or tools.',
      parameters: { type: 'object', properties: { question: { type: 'string', minLength: 1, maxLength: 12000 } },
        required: ['question'], additionalProperties: false },
      async execute(_id, { question }, signal) {
        if (!remaining || !question?.trim() || question.length > 12000) throw Error('Review request unavailable');
        signal?.throwIfAborted();
        remaining--;
        const result = await runtime.completeSimple(model, {
          systemPrompt: 'Review the supplied question independently. Report findings and uncertainties concisely in the user’s language.',
          messages: [{ role: 'user', content: question, timestamp: Date.now() }],
        }, { reasoning: plan.thinkingLevel, signal, maxTokens: 8192, maxRetries: 0 });
        if (result.usage) onUsage(result.usage);
        if (result.stopReason === 'error' || result.stopReason === 'aborted') throw Error('Review failed');
        return text(result.content.filter(part => part.type === 'text').map(part => part.text).join('\n').slice(0, 16000));
      },
    },
  };
}

export function modeInstructions(plan) {
  if (plan.budget) return [
    '<persistent_mode>',
    'Work through the requested task, verify the result, and try alternatives when blocked. Use the time budget when useful.',
    'Respect scope, permissions, user limits and stop requests. Finish once the goal is met. Do not create background jobs.',
    'For requested monitoring or pending work, check the clock and use clock_sleep between checks. Reassess after new user input.',
    plan.budget.refreshSeconds ? 'The deadline is renewed while this turn remains active.' : '',
    '</persistent_mode>',
  ].filter(Boolean).join('\n');
  if (plan.reviewers) return 'For complex work, proactively use delegate_review for independent, parallel checks when useful. Verify the findings. Respect user limits and do not delegate sensitive information.';
  return '';
}

// Codex subscription requests use the native resolved effort, not the public
// Responses API's experimental.persistent shape. Remove replayed effort
// overrides from earlier turns while retaining messages and tool calls.
export function reasoningPayload(payload, plan, clock) {
  const input = payload.input.filter(item => item.type !== 'configuration_update' || !item.reasoning?.effort);
  if (clock) input.push({ role: 'developer', content: clock.reminder() });
  return { ...payload, input, reasoning: { ...payload.reasoning, effort: plan.wire } };
}
