import assert from 'node:assert/strict';
import { it } from 'node:test';
import { QuotaCooldownStore } from '../electron/plugins/agent-orchestrator/cooldownStore';
import { QuotaRouter } from '../electron/plugins/agent-orchestrator/quotaRouter';
import {
  DEFAULT_ORCHESTRATOR_CONFIG,
  buildOrchestratorSystemPromptAppend,
  buildOrchestratorTurnDirective,
} from '../electron/plugins/agent-orchestrator/service';
import type { WorkflowHubConfig } from '../src/plugins/workflow-hub/workflowTypes';

const models = [
  { id: 'pi', adapterId: 'agent-pi', model: 'gpt-6.3-astra' },
  { id: 'claude', adapterId: 'agent-claude', model: 'opus' },
] as const;
const worker = {
  id: 'worker', name: 'Worker', enabled: true, models,
  whenToUse: '', personaMd: '', agentMd: '',
};

function routerFor(cooldowns: QuotaCooldownStore, workflowHub?: WorkflowHubConfig) {
  return new QuotaRouter({
    cooldowns,
    getConfig: () => ({ ...DEFAULT_ORCHESTRATOR_CONFIG, quotaAutoOptimize: true, workflowHub }),
    getQuotaSnapshots: () => new Map(),
    getAdapters: () => [
      ...models,
      { adapterId: 'agent-codex' as const, model: 'gpt-6.2-astra' },
      { adapterId: 'agent-agy' as const, model: 'gemini-4-neon-high' },
    ].map(({ adapterId, model }) => ({
      adapterId, installed: true, models: [{ value: model, label: model }],
    })),
  });
}

it('uses the Worker chain before quota optimization and falls back on Pi cooldown', (t) => {
  const cooldowns = new QuotaCooldownStore({});
  t.after(() => cooldowns.dispose());
  const router = routerFor(cooldowns, { agents: [worker] });
  const first = router.resolve({ role: 'coder' });
  assert.equal(first.provenance, 'user_role_override');
  assert.equal(first.selected?.adapterId, 'agent-pi');
  assert.equal(first.selected?.model, 'gpt-6.3-astra');
  cooldowns.markCooldown({
    adapterId: 'agent-pi', quotaScope: 'codex', errorClass: 'usage_limit', reason: 'Pi limit',
  });
  const next = router.resolve({ role: 'coder' });
  assert.equal(next.selected?.adapterId, 'agent-claude');
  assert.equal(next.selected?.model, 'opus');
});

it('ignores disabled Worker and Explore chains', (t) => {
  const cooldowns = new QuotaCooldownStore({});
  t.after(() => cooldowns.dispose());
  const defaults = routerFor(cooldowns);
  const disabled = routerFor(cooldowns, {
    agents: [{ ...worker, enabled: false }],
    routes: { explore: { enabled: false, models } },
  });
  for (const role of ['coder', 'planner'] as const) {
    const expected = defaults.resolve({ role });
    assert.ok(expected.selected);
    const actual = disabled.resolve({ role });
    assert.deepEqual(actual.selected, expected.selected);
    assert.equal(actual.provenance, expected.provenance);
  }
});

it('shows AGY call_mcp_tool examples in both lead prompts', () => {
  const callerAdapterId = 'agent-agy';
  const prompts = [
    buildOrchestratorSystemPromptAppend({ callerAdapterId, depth: 0, maxDepth: 3, parentTaskId: null }),
    buildOrchestratorTurnDirective({ callerAdapterId, orchestrationMode: 'efficiency' }),
  ];
  assert.ok(prompts[0]!.length < 1000);
  for (const prompt of prompts) {
    for (const tool of ['delegate_task', 'delegate_parallel', 'wait_tasks']) {
      assert.ok(prompt.includes(`call_mcp_tool(ServerName="agy-desk-orchestrator", ToolName="${tool}", Arguments={`));
    }
  }
});
