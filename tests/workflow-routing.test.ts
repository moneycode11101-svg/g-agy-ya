import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentAdapterHostService } from '../src/shared/agentProtocol';
import { saveWorkflowFile } from '../electron/plugins/agent-orchestrator/workflowFiles';
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { QuotaCooldownStore } from '../electron/plugins/agent-orchestrator/cooldownStore';
import { QuotaRouter } from '../electron/plugins/agent-orchestrator/quotaRouter';
import {
  DEFAULT_ORCHESTRATOR_CONFIG,
  OrchestratorCoreService,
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

it('isolates default and named workflow routing and injected agent metadata', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-routing-'));
  const previous = process.env.AGY_GEMINI_DIR;
  process.env.AGY_GEMINI_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.AGY_GEMINI_DIR;
    else process.env.AGY_GEMINI_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  for (const [index, id] of ['default', 'd4-baal'].entries()) {
    assert.ok(saveWorkflowFile({
      id, name: id, body: 'Instructions',
      agents: {
        worker: { enabled: true, models: [models[index]] },
        reviewer: { enabled: true, models: [models[1 - index]] },
        helper: { enabled: index === 1, models },
      },
    }).ok);
  }
  const globalAgent = { ...worker, name: 'Builder', personaMd: 'Build carefully', linkedRole: 'coder' as const };
  const decisions: (string | undefined)[] = [];
  const service = new OrchestratorCoreService({
    getConfig: () => ({ ...DEFAULT_ORCHESTRATOR_CONFIG, workflowHub: { agents: [globalAgent] } }),
    adapters: {
      getAdapters: () => models.map(({ adapterId, model }) => ({
        id: adapterId, listModels: async () => [{ value: model, label: model }],
      })) as unknown as AgentAdapterHostService[],
      getAdapter: () => undefined,
    },
    stdioBridgePath: 'unused',
    onRouteDecided: d => decisions.push(d.selected?.adapterId),
  });
  t.after(() => service.dispose());
  // Exercise prompt construction without binding a network socket.
  const transport = service['mcpServer'];
  t.mock.getter(transport, 'isListening', () => true);
  t.mock.getter(transport, 'endpointUrl', () => 'http://127.0.0.1:1234/mcp');
  service.setSessionWorkflow('A', 'default');
  service.setSessionWorkflow('B', 'd4-baal');
  for (const tabSessionId of ['A', 'B']) {
    const caller = { tabSessionId, cwd: root, mode: 'auto' as const, adapterId: 'agent-agy' };
    const prompt = service.prepareSessionInjection(caller)?.systemPromptAppend ?? '';
    assert.match(prompt, /Builder \(role=coder\)/);
    assert.equal(prompt.includes('- helper '), tabSessionId === 'B');
    assert.equal(service.getEffectiveConfigForSession(tabSessionId).workflowHub?.agents?.[0].personaMd, 'Build carefully');
    for (const role of ['coder', 'reviewer'] as const) {
      await service.delegateFromHost(caller, { role, prompt: 'Test routing' });
    }
  }
  assert.deepEqual(decisions, ['agent-pi', 'agent-claude', 'agent-claude', 'agent-pi']);
  assert.deepEqual(service.getEffectiveConfigForSession('unbound').workflowHub?.agents, [globalAgent]);
});
