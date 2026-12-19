import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PI_MODELS, piSelection } from '../src/plugins/agent-pi/models';
import { groupModelsIntoFamilies, resolveConcreteModelSelection } from '../src/plugins/pane-chat/modelCatalog';
import { subscriptionModels, loadSubscriptionModels } from '../electron/plugins/agent-pi/catalog.mjs';
import { createClock, createReview, reasoningPlan, reasoningPayload } from '../electron/plugins/agent-pi/reasoning.mjs';

const astra = {
  baseUrl: 'https://chatgpt.com/backend-api', api: 'openai-codex-responses', provider: 'openai-codex',
  id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', reasoning: true, thinkingLevelMap: { max: 'max', xhigh: 'xhigh' },
};
const info = {
  slug: astra.id, priority: 1, visibility: 'list', default_reasoning_level: 'medium', multi_agent_reasoning_effort: 'xhigh',
  supported_reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'].map(effort => ({ effort })),
  model_messages: { persistent_turn_budget: { budget_seconds: 86400, refresh_interval_seconds: 43200 }, instructions_template: 'private' },
};
const runtime = {
  getModel(provider: string, id: string) {
    assert.equal(provider, 'openai-codex');
    if (id === 'new') return { ...astra, id, name: 'New', thinkingLevelMap: { high: null } };
    if (id === 'other') return { ...astra, id, baseUrl: 'https://invalid.example' };
    return id === astra.id ? astra : undefined;
  },
};

test('Pi intersects the installed SDK with visible ChatGPT models and their actual modes', async t => {
  const models = [
    { ...info, slug: 'other' }, { ...info, slug: 'missing' }, { ...info, visibility: 'hide' },
    { ...info, slug: 'new', default_reasoning_level: 'low', priority: 2, supported_reasoning_levels: ['low', 'high', 'max'] },
    info, info,
  ];
  const credential = { type: 'oauth', access: 'dummy', accountId: 'isolated' };
  const sdk = { ...runtime, getAuth: () => ({ auth: { apiKey: credential.access } }) };
  const mock = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(new URL(url).origin, 'https://chatgpt.com');
    assert.equal(new URL(url).pathname, '/backend-api/codex/models');
    assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('chatgpt-account-id'), 'isolated');
    return Response.json({ models });
  });
  const result = await loadSubscriptionModels(sdk, { read: () => credential });
  assert.deepEqual(result.map((m: any) => m.value), [astra.id, 'new']);
  assert.deepEqual(result[1].supportedEfforts, ['low']);
  assert.deepEqual(result[0].supportedEfforts, PI_MODELS[0].supportedEfforts);
  assert.ok(!JSON.stringify(result).includes('private'));
  assert.deepEqual(subscriptionModels(runtime, []), []);
  assert.throws(() => subscriptionModels(runtime, null));
  await assert.rejects(loadSubscriptionModels(sdk, { read: () => ({ ...credential, access: 'other' }) }));
  assert.equal(mock.mock.calls.length, 1);
  const choices = groupModelsIntoFamilies(result);
  assert.equal(choices[0].variants.at(-1)?.tierLabel, '퍼시스턴트');
  assert.equal(resolveConcreteModelSelection({ models: result, currentModel: astra.id, currentEffort: 'persistent' }).effort, 'persistent');
  assert.throws(() => piSelection(result, 'new', 'persistent'), /effort/);
  assert.throws(() => piSelection(result, 'other', 'max'), /model/);
  assert.equal(piSelection(result, 'new', 'default').effort, 'low');
  const withoutBudget = subscriptionModels(runtime, [{ ...info, model_messages: {} }]);
  assert.ok(!withoutBudget[0].supportedEfforts.includes('persistent'));
});

test('persistent requests use a rolling clock, keep history and retire older effort pins', async () => {
  let ms = Date.UTC(2026, 0, 1);
  const plan = reasoningPlan(astra, { ...PI_MODELS[0], effort: 'persistent' });
  const clock = createClock(plan.budget, () => ms);
  const original = { input: [{ type: 'configuration_update', reasoning: { effort: 'medium' } }, { role: 'user', content: 'A' }],
    reasoning: { effort: 'max', summary: 'auto' } };
  const initial = reasoningPayload(original, plan, clock);
  assert.deepEqual(initial.reasoning, { effort: 'disabled', summary: 'auto' });
  assert.equal(initial.input.length, 2);
  assert.equal(initial.input[0].content, 'A');
  assert.equal(initial.input.at(-1).content, 'UTC 20260101T000000 deadline 20260102T000000');
  ms += 43200000;
  assert.equal(clock.reminder(), 'UTC 20260101T120000 deadline 20260102T120000');
  ms += 5000;
  clock.begin();
  assert.equal(clock.reminder(), 'UTC 20260101T120005 deadline 20260102T120005');
  const waiting = clock.tools[1].execute('1', { duration_ms: 60000 });
  clock.wake();
  assert.equal(JSON.parse((await waiting).content[0].text).interrupted, true);
  const cancel = new AbortController();
  const secondWait = clock.tools[1].execute('2', { duration_ms: 60000 }, cancel.signal);
  cancel.abort();
  await assert.rejects(secondWait, /abort/i);
  const normal = reasoningPayload(original, reasoningPlan(astra, { effort: 'high' }));
  assert.equal(normal.reasoning.effort, 'high');
  assert.deepEqual(normal.input, [original.input[1]]);
  assert.equal(original.reasoning.effort, 'max');
  assert.throws(() => reasoningPlan(astra, { effort: 'persistent' }), /effort/);
  assert.throws(() => reasoningPlan(astra, { effort: 'unknown' }), /effort/);
});

test('persistent clock replaces an unsent tail and keeps separate deadlines across tabs', () => {
  let ms = Date.UTC(2028, 1, 28, 23, 59, 59, 500);
  const budget = { seconds: 86400, refreshSeconds: 43200 };
  const a = createClock(budget, () => ms);
  const b = createClock(budget, () => ms);
  const plan = reasoningPlan(astra, { ...PI_MODELS[0], effort: 'persistent' });
  const history = [{ role: 'user', content: 'keep this' }];
  const input = { input: history, reasoning: { effort: 'low' }, prompt_cache_key: 'tab-a' };
  const first = reasoningPayload(input, plan, a);
  assert.equal(first.input.at(-1).content, 'UTC 20280228T235959 deadline 20280229T235959');
  assert.deepEqual(reasoningPayload(input, plan, a), first);
  ms += 1000;
  b.begin();
  const next = reasoningPayload(input, plan, a);
  assert.equal(next.input.at(-1).content, 'UTC 20280229T000000 deadline 20280229T235959');
  assert.equal(b.reminder(), 'UTC 20280229T000000 deadline 20280301T000000');
  assert.deepEqual(first.input.slice(0, -1), next.input.slice(0, -1));
  assert.equal(next.input.length, 2);
  assert.equal(next.prompt_cache_key, 'tab-a');
  assert.equal(history.length, 1);
  // Several missed refresh periods produce a single fresh budget on wake.
  ms += 3 * 43200000 + 79000;
  assert.equal(a.reminder(), 'UTC 20280301T120119 deadline 20280302T120119');
  ms += 43199999;
  assert.match(a.reminder(), /deadline 20280302T120119$/);
  ms++;
  assert.equal(a.reminder(), 'UTC 20280302T000119 deadline 20280303T000119');
});

test('persistent clock keeps a fixed prefix across tool calls and refreshes at the interval', () => {
  let ms = Date.UTC(2027, 1, 1);
  const clock = createClock({ seconds: 86400, refreshSeconds: 43200 }, () => ms);
  const user = { role: 'user', content: 'walk the tree' };
  const tool = (n: number) => ({ type: 'function_call_output', call_id: 'c' + n, output: String(n) });
  const first = clock.project([user]);
  ms += 179999;
  const second = clock.project([user, tool(1)]);
  assert.deepEqual(second, [...first, tool(1)]);
  ms++;
  const third = clock.project([user, tool(1), tool(2)]);
  assert.deepEqual(third.slice(0, -1), [...second, tool(2)]);
  assert.match(third.at(-1).content, /T000300 deadline 20270202T000000/);
  // Changing something before the last reading must drop that reading, but
  // previously committed clocks in a common prefix may remain.
  ms += 1000;
  const changed = clock.project([user, tool(1), tool(4), tool(5)]);
  assert.deepEqual(changed.slice(0, -1), [...first, tool(1), tool(4), tool(5)]);
  assert.match(changed.at(-1).content, /T000301 deadline/);
  ms++;
  const folded = clock.project([{ role: 'user', content: 'summary' }, tool(6)]);
  assert.equal(folded.length, 3);
  assert.equal(folded.filter((x: any) => x.role === 'developer').length, 1);
  ms -= 2000;
  const backward = clock.project([{ role: 'user', content: 'summary' }, tool(6), tool(7)]);
  assert.match(backward.at(-1).content, /T000259 deadline/);
});

test('persistent clock stays fresh on wake and does not accumulate one-off questions', async () => {
  let ms = Date.UTC(2027, 1, 1);
  const clock = createClock({ seconds: 86400, refreshSeconds: 43200 }, () => ms);
  const input = [];
  for (let i = 0; i < 30; i++) {
    ms += 1000;
    clock.begin();
    input.push({ role: 'user', content: String(i) });
    const body = clock.project(input);
    assert.equal(body.length, input.length + 1);
    input.push({ role: 'assistant', content: 'ok' });
  }
  await clock.tools[1].execute('delay', { duration_ms: 1 });
  ms += 5000;
  assert.match(clock.project(input).at(-1).content, /T000035 deadline 20270202T000030/);
  clock.wake();
  ms += 5000;
  input.push({ role: 'user', content: 'steer' });
  assert.match(clock.project(input).at(-1).content, /T000040 deadline 20270202T000030/);
  ms += 13 * 3600000;
  input.push({ role: 'assistant', content: 'stop' });
  assert.match(clock.project(input).at(-1).content, /T130040 deadline 20270202T130040/);
});

test('fixed deadlines shorter than the reminder interval stay visible', () => {
  let now = Date.UTC(2027, 1, 1);
  const clock = createClock({ seconds: 30, refreshSeconds: 0 }, () => now);
  const item = { role: 'user', content: 'wait' };
  clock.project([item]);
  now += 29000;
  assert.match(clock.project([item, item]).at(-1).content, /T000029 deadline 20270201T000030/);
});

test('fixed clocks bound deadline reminders, refresh at expiry and forget the previous deadline on restart', () => {
  const start = Date.UTC(2027, 1, 1);
  let now = start;
  const clock = createClock({ seconds: 179, refreshSeconds: 0 }, () => now);
  const input = [{ role: 'user', content: 'wait' }];
  for (let i = 0; i < 179; ++i) {
    now = start + i * 1000;
    input.push({ role: 'assistant', content: String(i) });
    const body = clock.project(input);
    assert.equal(body.length - input.length, 1 + Math.floor(i / 15));
  }
  now += 1000;
  input.push({ role: 'assistant', content: 'expired' });
  assert.match(clock.project(input).at(-1).content, /T000259 deadline 20270201T000259/);
  clock.begin();
  input.push({ role: 'user', content: 'fresh' });
  const clean = clock.project(input);
  assert.equal(clean.length, input.length + 1);
  assert.match(clean.at(-1).content, /deadline 20270201T000558/);
});

test('a fixed persistent deadline does not slide when reminders are requested or a year changes', () => {
  let ms = Date.UTC(2026, 11, 31, 23, 59, 50);
  const clock = createClock({ seconds: 30, refreshSeconds: 0 }, () => ms);
  assert.equal(clock.reminder(), 'UTC 20261231T235950 deadline 20270101T000020');
  ms += 31000;
  assert.equal(clock.reminder(), 'UTC 20270101T000021 deadline 20270101T000020');
});

test('Ultra follows the catalog effort and bounds its independent reviews', async () => {
  const plan = reasoningPlan(astra, { ...PI_MODELS[0], effort: 'ultra' });
  assert.equal(plan.wire, 'xhigh');
  let calls = 0;
  const reviews = createReview({
    async completeSimple(model: unknown, context: any, options: any) {
      assert.equal(model, astra);
      assert.equal(options.reasoning, 'xhigh');
      assert.equal(context.tools, undefined);
      assert.equal(context.messages.length, 1);
      return { content: [{ type: 'text', text: context.messages[0].content }], usage: { input: 3 } };
    },
  }, astra, plan, () => { calls++; });
  reviews.begin();
  const review = (question: string) => reviews.tool.execute('id', { question });
  const results = await Promise.all([review('one'), review('two')]);
  assert.deepEqual(results.map(r => r.content[0].text), ['one', 'two']);
  await assert.rejects(review('third'));
  assert.equal(calls, 2);
});
