import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentAdapterHostService } from '../src/shared/agentProtocol';
import { canonicalizeExistingDir, discoverProjectEntrypoints } from '../electron/plugins/agent-orchestrator/projectScripts';
import { saveWorkflowFile } from '../electron/plugins/agent-orchestrator/workflowFiles';
import assert from 'node:assert/strict';
import { it, type TestContext } from 'node:test';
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

function useWorkflowRoot(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-routing-'));
  const previous = process.env.AGY_GEMINI_DIR;
  process.env.AGY_GEMINI_DIR = root;
  t.after(() => {
    if (previous === undefined) delete process.env.AGY_GEMINI_DIR;
    else process.env.AGY_GEMINI_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return root;
}

it('isolates default and named workflow routing and injected agent metadata', async (t) => {
  const root = useWorkflowRoot(t);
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

it('keeps hidden Pi worker links private to their parent before and after archival', (t) => {
  const service = new OrchestratorCoreService({
    getConfig: () => DEFAULT_ORCHESTRATOR_CONFIG,
    adapters: { getAdapters: () => [], getAdapter: () => undefined },
    stdioBridgePath: 'unused',
  });
  t.after(() => service.dispose());
  const { ux } = service;
  const tab = { cwd: os.tmpdir(), mode: 'auto' as const, adapterId: 'agent-pi' as const };
  ux.register({ ...tab, tabSessionId: 'parent' });
  ux.register({ ...tab, tabSessionId: 'stranger' });
  ux.register({
    ...tab, tabSessionId: 'child', parentSessionId: 'parent', visible: false,
    model: 'gpt-6.3-astra', effort: 'high', profileId: 'prof-1', externalSessionId: 'external-1',
  });

  function assertPrivateLink() {
    const parent = ux.snapshot('parent');
    const child = parent.links.find(link => link.tabSessionId === 'child');
    assert.ok(child);
    assert.equal(child.adapterId, 'agent-pi');
    assert.equal(child.hidden, true);
    assert.equal(child.model, 'gpt-6.3-astra');
    assert.equal(child.effort, 'high');
    assert.equal(child.profileId, 'prof-1');
    assert.equal(child.externalSessionId, 'external-1');
    assert.ok(!parent.peerCandidates.some(peer => peer.tabSessionId === 'child'));
    assert.ok(!ux.snapshot('stranger').links.some(link => link.tabSessionId === 'child'));
  }
  assertPrivateLink();
  ux.close('child', true);
  assertPrivateLink();
});

it('discovers bounded project commands without exposing manifest values', (t) => {
  const root = useWorkflowRoot(t);
  assert.equal(discoverProjectEntrypoints(root), null);
  fs.mkdirSync(path.join(root, 'scripts'));
  for (const name of ['scripts/test.sh', 'scripts/build-app.sh', 'Package.swift']) {
    fs.writeFileSync(path.join(root, name), '');
  }
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    scripts: { test: 'secret', build: 'secret', typecheck: 'secret', deploy: 'secret' },
  }));
  fs.writeFileSync(path.join(root, 'Makefile'), 'test:\nrebuild:\n');
  const result = discoverProjectEntrypoints(root);
  assert.ok(result && result.length <= 360 && result.split('\n').length <= 4);
  assert.match(result, /^\[Project Entrypoints\]/);
  for (const command of ['./scripts/test.sh', './scripts/build-app.sh', 'npm test', 'npm run build',
    'npm run typecheck', 'make test', 'SwiftPM', 'prefer ./scripts/test.sh']) {
    assert.ok(result.includes(command), command);
  }
  assert.doesNotMatch(result, /secret|deploy|make build|scripts\/build\.sh/);
});

it('resolves directory aliases but preserves missing, file and relative paths', (t) => {
  const root = useWorkflowRoot(t);
  const alias = path.join(root, 'alias');
  const dir = path.join(root, 'dir');
  fs.mkdirSync(dir);
  fs.symlinkSync(dir, alias, 'junction');
  assert.equal(canonicalizeExistingDir(alias), fs.realpathSync(dir));
  const file = path.join(alias, 'file');
  assert.equal(canonicalizeExistingDir(file), file);
  fs.writeFileSync(file, '');
  assert.equal(canonicalizeExistingDir(file), file);
  assert.equal(canonicalizeExistingDir('.'), '.');
  assert.equal(discoverProjectEntrypoints(file), null);
});

it('merges only existing workflow directories into the delegated worker prompt', { timeout: 5000 }, async (t) => {
  const root = useWorkflowRoot(t);
  const reference = path.join(root, 'reference');
  const explicit = path.join(root, 'explicit');
  fs.mkdirSync(reference);
  fs.mkdirSync(explicit);
  assert.ok(saveWorkflowFile({
    id: 'with-dirs', name: 'With dirs', body: './scripts/test.sh via /Applications/D4/launcher',
    addDirs: [reference, path.join(root, 'missing')],
    agents: { worker: { enabled: true, models: [models[0]] } },
  }).ok);

  fs.writeFileSync(path.join(root, 'Package.swift'), '');
  type Request = Parameters<AgentAdapterHostService['sendPrompt']>[0];
  let capture!: (request: Request) => void;
  const sent = new Promise<Request>(resolve => { capture = resolve; });
  const adapter = {
    id: 'agent-pi',
    listModels: async () => [{ value: models[0].model, label: models[0].model }],
    sendPrompt: async (request: Request) => {
      capture(request);
      return { ok: true };
    },
    closeSession: async () => {},
  } as unknown as AgentAdapterHostService;
  const service = new OrchestratorCoreService({
    getConfig: () => ({ ...DEFAULT_ORCHESTRATOR_CONFIG, workflowHub: { agents: [worker] } }),
    adapters: { getAdapters: () => [adapter], getAdapter: id => id === adapter.id ? adapter : undefined },
    stdioBridgePath: 'unused',
  });
  t.after(() => service.dispose());
  t.mock.getter(service['mcpServer'], 'isListening', () => true);
  t.mock.getter(service['mcpServer'], 'endpointUrl', () => 'http://127.0.0.1:1234/mcp');
  service.setSessionWorkflow('parent', 'with-dirs');
  await service.delegateFromHost(
    { tabSessionId: 'parent', cwd: root, mode: 'auto', adapterId: 'agent-agy' },
    { role: 'coder', prompt: 'Read references', waitMode: 'async', addDirs: [explicit] },
  );
  const request = await sent;
  assert.equal(request.cwd, fs.realpathSync(root));
  assert.ok(service.ux.snapshot('parent').links.some(link => link.tabSessionId === request.tabSessionId));
  assert.deepEqual(request.addDirs, [fs.realpathSync(explicit), fs.realpathSync(reference)]);
  assert.ok(request.systemPromptAppend?.includes('[Active Workflow Reference: With dirs]\n./scripts/test.sh via /Applications/D4/launcher'));
  assert.ok(request.systemPromptAppend?.includes('[Project Entrypoints]'));
  const scope = service['mcpServer'].issueScope({
    tabSessionId: 'parent', cwd: root, mode: 'auto', adapterId: 'agent-agy',
    depth: 0, maxDepth: 3, parentTaskId: null, allowedTools: ['*'],
  });
  const waiting = service.waitTasks(scope, { taskIds: [request.delegatedFrom!.taskId] });
  service.onAgentEvent({ type: 'done', adapterId: 'agent-pi', tabSessionId: request.tabSessionId, exitCode: 0 });
  assert.equal((await waiting).allSettled, true);
  assert.equal(service['inbox'].getPendingCount('parent'), 0);
});

it('bounds hidden links by parent mode, directory and session lifetime', (t) => {
  const service = new OrchestratorCoreService({
    getConfig: () => DEFAULT_ORCHESTRATOR_CONFIG,
    adapters: { getAdapters: () => [], getAdapter: () => undefined },
    stdioBridgePath: 'unused',
  });
  t.after(() => service.dispose());
  const { ux } = service;
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-parent-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const parent = { cwd, mode: 'auto' as const, adapterId: 'agent-pi' as const, tabSessionId: 'parent' };
  const child = { ...parent, parentSessionId: 'parent', visible: false, externalSessionId: 'external' };
  const links = () => ux.snapshot('parent').links.map(link => link.tabSessionId);
  ux.register(parent);
  ux.register({ ...child, tabSessionId: 'outside', cwd: path.dirname(cwd) });
  ux.register({ ...child, tabSessionId: 'higher', mode: 'turbo' });
  assert.deepEqual(links(), []);
  ux.close('outside');
  ux.close('higher');
  assert.deepEqual(links(), []);
  const sub = path.join(cwd, 'sub');
  fs.mkdirSync(sub);
  ux.register({ ...child, tabSessionId: 'live', cwd: sub });
  ux.register({ ...child, tabSessionId: 'saved' });
  ux.close('saved');
  assert.deepEqual(links(), ['live', 'saved']);
  ux.register({ ...parent, mode: 'strict' });
  assert.deepEqual(links(), []);
  ux.register(parent);
  assert.deepEqual(links(), []);
  ux.register({ ...child, tabSessionId: 'next' });
  assert.deepEqual(links(), ['next']);
  ux.close('parent');
  ux.register(parent);
  ux.close('next');
  assert.deepEqual(links(), []);
});

it('routes same-role agents through independent preset chains and instructions', { timeout: 5000 }, async (t) => {
  const root = useWorkflowRoot(t);
  const computer = { id: 'codex', adapterId: 'agent-codex', model: 'gpt-6.1-terra' } as const;
  assert.ok(saveWorkflowFile({
    id: 'split', name: 'Split', body: 'Instructions',
    agents: {
      'computer-use': { enabled: true, models: [computer] },
      worker: { enabled: true, models: [models[0]] },
    },
  }).ok);
  const agents = [
    { ...worker, linkedRole: 'coder' as const, agentMd: 'Worker instructions' },
    { ...worker, id: 'computer-use', name: 'Computer', agentMd: 'Computer instructions' },
  ];
  type Sent = Parameters<AgentAdapterHostService['sendPrompt']>[0];
  let capture!: (value: { adapterId: string; request: Sent }) => void;
  const adapters = [computer, models[0]].map(({ adapterId, model }) => ({
    id: adapterId,
    listModels: async () => [{ value: model, label: model }],
    sendPrompt: async (request: Sent) => {
      capture({ adapterId, request });
      return { ok: true };
    },
    closeSession: async () => {},
  })) as unknown as AgentAdapterHostService[];
  const service = new OrchestratorCoreService({
    getConfig: () => ({ ...DEFAULT_ORCHESTRATOR_CONFIG, workflowHub: { agents } }),
    adapters: { getAdapters: () => adapters, getAdapter: id => adapters.find(a => a.id === id) },
    stdioBridgePath: 'unused',
  });
  t.after(() => service.dispose());
  t.mock.getter(service['mcpServer'], 'isListening', () => true);
  t.mock.getter(service['mcpServer'], 'endpointUrl', () => 'http://127.0.0.1:1234/mcp');
  service.setSessionWorkflow('parent', 'split');
  const caller = { tabSessionId: 'parent', cwd: root, mode: 'auto' as const, adapterId: 'agent-agy' };
  const prompt = service.prepareSessionInjection(caller)?.systemPromptAppend ?? '';
  assert.match(prompt, /Computer \(agent="computer-use", role=coder\)/);
  for (const [agent, expected, other] of [
    [agents[1], computer, agents[0]],
    [agents[0], models[0], agents[1]],
  ] as const) {
    const sent = new Promise<{ adapterId: string; request: Sent }>(resolve => { capture = resolve; });
    await service.delegateFromHost(caller, {
      role: 'coder', agent: agent.id, title: other.name, prompt: 'Run ' + agent.id, waitMode: 'async',
    });
    const { adapterId, request } = await sent;
    assert.equal(adapterId, expected.adapterId);
    assert.equal(request.model, expected.model);
    assert.ok(request.systemPromptAppend?.includes(agent.agentMd));
    assert.ok(!request.systemPromptAppend?.includes(other.agentMd));
  }
});
