import type { AgentModelOption } from '../../shared/agentProtocol';

export interface PiModel extends AgentModelOption {
  supportedEfforts: string[];
  defaultEffort: string;
  multiAgentEffort?: string;
  persistentBudget?: { seconds: number; refreshSeconds: number };
}

export const PI_FIXED_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

// Display without unlocking a keychain. Replaced by the selected subscription's
// catalog on demand. Keep only public model metadata here, never a Codex home.
const snapshot: [string, string, string, string?][] = [
  ['gpt-6.3-astra', 'GPT-6.3 Astra', 'medium', 'xhigh'],
  ['gpt-6.2-astra', 'GPT-6.2 Astra', 'low', 'xhigh'],
  ['gpt-6.2-sol', 'GPT-6.2 Sol', 'low', 'xhigh'],
  ['gpt-6.1-terra', 'GPT-6.1 Terra', 'low', 'xhigh'],
  ['gpt-6.1-sol', 'GPT-6.1 Sol', 'low', 'xhigh'],
  ['gpt-6-astra', 'GPT-6 Astra', 'medium', 'xhigh'],
  ['gpt-6-sol', 'GPT-6 Sol', 'medium', 'max'],
  ['gpt-6-luna', 'GPT-6 Luna', 'medium'],
  ['gpt-5.6-luna', 'GPT-5.6 Luna', 'medium'],
];

export const PI_MODELS: PiModel[] = snapshot.map(([value, label, defaultEffort, multiAgentEffort], index) => {
  const persistentBudget = value === 'gpt-6.3-astra' ? { seconds: 86400, refreshSeconds: 43200 } : undefined;
  return {
    value, label, defaultEffort, multiAgentEffort, persistentBudget, isDefault: index === 0,
    supportedEfforts: [...PI_FIXED_EFFORTS, ...(multiAgentEffort ? ['ultra'] : []), ...(persistentBudget ? ['persistent'] : [])],
  };
});

export function piSelection(items: PiModel[], value?: string, effort?: string) {
  const model = !value || value === 'default'
    ? items.find(m => m.isDefault) ?? items[0] : items.find(m => m.value === value);
  if (!model) throw Error('model');
  const selected = !effort || effort === 'default' ? model.defaultEffort : effort;
  if (!model.supportedEfforts.includes(selected)) throw Error('effort');
  return { model, effort: selected };
}
