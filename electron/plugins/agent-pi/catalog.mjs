import { PI_FIXED_EFFORTS } from '../../../src/plugins/agent-pi/models.ts';

export const provider = 'openai-codex';
export const isSubscriptionModel = model => model?.provider === provider &&
  model.api === 'openai-codex-responses' && model.baseUrl === 'https://chatgpt.com/backend-api';

export function fixedEfforts(model) {
  if (!isSubscriptionModel(model) || !model.reasoning) return [];
  return PI_FIXED_EFFORTS.filter(level => {
    const map = model.thinkingLevelMap?.[level];
    return map === level || (map === undefined && level !== 'xhigh' && level !== 'max');
  });
}

function turnBudget(raw) {
  const seconds = raw?.budget_seconds;
  const refreshSeconds = raw?.refresh_interval_seconds ?? 0;
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 86400 ||
      !Number.isSafeInteger(refreshSeconds) || refreshSeconds < 0 || refreshSeconds > seconds) return;
  return { seconds, refreshSeconds };
}

// Intersect the subscription's public menu with models the installed Pi can
// actually route. Do not send provider URLs, prompts, or account data over IPC.
export function subscriptionModels(runtime, entries) {
  if (!Array.isArray(entries)) throw Error('catalog');
  const items = new Map();
  for (const row of [...entries].sort((a, b) => (a?.priority ?? 999) - (b?.priority ?? 999))) {
    const value = row?.slug;
    if (row?.visibility !== 'list' || typeof value !== 'string' || !/^[a-z0-9._-]{1,100}$/i.test(value) ||
        items.has(value) || !Array.isArray(row.supported_reasoning_levels)) continue;
    const installed = runtime.getModel(provider, value);
    if (installed?.id !== value) continue;
    const offered = row.supported_reasoning_levels.map(level => typeof level === 'string' ? level : level?.effort);
    const fixed = fixedEfforts(installed).filter(effort => offered.includes(effort));
    if (!fixed.length) continue;
    const multiAgentEffort = offered.includes('ultra')
      ? fixed.includes(row.multi_agent_reasoning_effort) ? row.multi_agent_reasoning_effort : fixed.at(-1) : undefined;
    const persistentBudget = offered.includes('persistent')
      ? turnBudget(row.model_messages?.persistent_turn_budget) : undefined;
    items.set(value, {
      value, label: installed.name || value, isDefault: !items.size,
      supportedEfforts: [...fixed, ...(multiAgentEffort ? ['ultra'] : []), ...(persistentBudget ? ['persistent'] : [])],
      defaultEffort: fixed.includes(row.default_reasoning_level) ? row.default_reasoning_level : fixed[0],
      multiAgentEffort, persistentBudget,
    });
  }
  return [...items.values()];
}

export async function loadSubscriptionModels(runtime, store) {
  // Use the same OAuth refresh lock and provider as this profile's turns.
  const signal = AbortSignal.timeout(8000);
  const resolved = await runtime.getAuth(provider, { signal });
  const current = await store.read(provider);
  if (current?.type !== 'oauth' || !current.accountId || !current.access ||
      current.access !== resolved?.auth?.apiKey) throw Error('subscription');
  const response = await fetch('https://chatgpt.com/backend-api/codex/models?client_version=0.179.0', {
    signal, redirect: 'error',
    headers: {
      accept: 'application/json', originator: 'pi',
      authorization: 'Bearer ' + current.access, 'chatgpt-account-id': current.accountId,
    },
  });
  if (!response.ok) throw Error('catalog');
  return subscriptionModels(runtime, (await response.json()).models);
}
