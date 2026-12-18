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
  assert.match(initial.input.at(-1).content, /2026-01-02 00:00:00 UTC/);
  ms += 43200000;
  assert.match(clock.reminder(), /2026-01-02 12:00:00 UTC/);
  ms += 5000;
  clock.begin();
  assert.match(clock.reminder(), /2026-01-02 12:00:05 UTC/);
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
