import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import test from 'node:test';
import type { DeskHostContext } from '../src/kernel/shared/types';
import type { AgentAdapterHostService, AgentSendPromptRequest } from '../src/shared/agentProtocol';
import { ORCHESTRATOR_SERVICE_TOKEN } from '../src/plugins/agent-orchestrator/types';
import { OrchestratorMcpServer } from '../electron/plugins/agent-orchestrator/mcpServer';
import { OrchestratorCoreService, DEFAULT_ORCHESTRATOR_CONFIG } from '../electron/plugins/agent-orchestrator/service';
import { createPiMcpRuntime } from '../electron/plugins/agent-pi/mcpProxy.mjs';
import { discoverPi } from '../electron/plugins/agent-pi/runtime';
import { credentials, openChat } from '../electron/plugins/agent-pi/worker.mjs';

const request = {
  tabSessionId: 'pi-root', adapterId: 'agent-pi', cwd: process.cwd(), mode: 'auto',
  orchestrationMode: 'efficiency', prompt: 'hello', model: 'default', effort: 'medium', agyConversationId: null,
} as const;

test('Pi exposes scoped orchestrator tools over loopback and expands sessions on demand', async () => {
  const service = new OrchestratorCoreService({
    adapters: { getAdapters: () => [], getAdapter: () => undefined },
    getConfig: () => ({ ...DEFAULT_ORCHESTRATOR_CONFIG, orchestrationMode: 'efficiency' }),
    stdioBridgePath: path.resolve('dist-electron/mcp-stdio-bridge.cjs'),
  });
  const clients: ReturnType<typeof createPiMcpRuntime>[] = [];
  try {
    await service.start();
    const root = service.prepareSessionInjection(request);
    const leaf = service.prepareSessionInjection({
      ...request, tabSessionId: 'pi-leaf',
      delegatedFrom: {
        taskId: 'task', parentSessionId: request.tabSessionId, parentAdapterId: 'agent-pi',
        parentMode: 'auto', depth: 3, maxDepth: 3, isUnattended: true,
      },
    });
    assert.ok(root && leaf);
    const names = (tools: { name: string }[]) => tools.map(tool => tool.name);
    let expanded: string[] = [];
    const lead = createPiMcpRuntime([root.mcpServer], {
      onToolsChanged: (tools: { name: string }[]) => { expanded = names(tools); },
    });
    const worker = createPiMcpRuntime([leaf.mcpServer]);
    clients.push(lead, worker);
    const { directTools, proxyTool } = await lead.init();
    assert.ok(!proxyTool);
    assert.deepEqual(names(directTools), [
      'delegate_task', 'delegate_parallel', 'wait_tasks', 'task_status',
      'task_cancel', 'send_message', 'load_orchestrator_tools',
    ]);
    await directTools.find((tool: { name: string }) => tool.name === 'load_orchestrator_tools')
      .execute('load', { group: 'sessions' });
    assert.ok(expanded.includes('start_session'));
    assert.ok(expanded.includes('list_sessions'));
    assert.deepEqual(names((await worker.init()).directTools).sort(), ['send_message', 'task_status']);
  } finally {
    await Promise.all(clients.map(client => client.dispose()));
    await service.dispose();
  }
});

test('installed Pi SDK registers, activates and executes start_session after scoped lazy load', async t => {
  const pi = discoverPi();
  assert.ok(pi.sdk, 'requires installed Pi SDK');
  const sdk = await import(pathToFileURL(pi.sdk).href);
  const runtime = await sdk.ModelRuntime.create({
    credentials: credentials(undefined, () => {}), modelsPath: null,
    allowModelNetwork: false, refreshOnCreate: false,
  });
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pi-lazy-')));
  const service = new OrchestratorCoreService({
    adapters: { getAdapters: () => [], getAdapter: () => undefined },
    getConfig: () => ({ ...DEFAULT_ORCHESTRATOR_CONFIG, orchestrationMode: 'efficiency' }),
    stdioBridgePath: path.resolve('dist-electron/mcp-stdio-bridge.cjs'),
  });
  t.after(async () => {
    await service.dispose();
    fs.rmSync(cwd, { recursive: true, force: true });
  });
  await service.start();
  const root = service.prepareSessionInjection({ ...request, cwd });
  assert.ok(root);
  const events: any[] = [];
  const chat = await openChat(sdk, runtime, {
    cwd, dir: cwd, agentDir: cwd, id: randomUUID(), addDirs: [], mode: 'auto',
    modelId: 'gpt-6.3-astra', effort: 'medium', mcpServers: [root.mcpServer],
  }, () => false, (event: unknown) => events.push(event));
  const { session } = chat;
  try {
    assert.equal(chat.mcpDegraded, false);
    assert.ok(!session.getToolDefinition('start_session'));
    assert.ok(!session.getActiveToolNames().includes('start_session'));
    const load = session.getToolDefinition('load_orchestrator_tools');
    await load.execute('load', { group: 'sessions' });
    const start = session.getToolDefinition('start_session');
    assert.ok(start);
    assert.ok(session.getActiveToolNames().includes('start_session'));
    assert.ok(!session.getActiveToolNames().includes('orchestrator_capabilities'));
    assert.deepEqual(events.findLast(e => e.type === 'turn_context').context.activeTools, session.getActiveToolNames());
    const offered = await start.execute('offer', { initiation: 'offer', title: 'Check test coverage' });
    assert.equal(JSON.parse(offered.content[0].text).ok, true);
  } finally {
    await chat.dispose();
  }
  await assert.rejects(session.getToolDefinition('load_orchestrator_tools').execute('again', {}), /disposed/);
});

// Bundle the real host with Electron stubbed so no desktop process or login is required.
async function loadHost() {
  const esbuild: typeof import('esbuild') = createRequire(path.resolve('package.json'))('esbuild');
  const { outputFiles } = await esbuild.build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        export { agentPiHostPlugin } from './electron/plugins/agent-pi/host';
        export { PiBridge } from './electron/plugins/agent-pi/bridge';
      `,
    },
    bundle: true, platform: 'node', format: 'esm', write: false,
    plugins: [{
      name: 'stub-electron',
      setup(build) {
        build.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }));
        build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'module.exports = {}' }));
      },
    }],
  });
  return import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`);
}

test('Pi host registers both adapter tokens and shares injection between service and RPC', async t => {
  const { agentPiHostPlugin, PiBridge } = await loadHost();
  const sent: AgentSendPromptRequest[] = [];
  t.mock.method(PiBridge.prototype, 'send', async (req: AgentSendPromptRequest) => {
    sent.push(req);
    if (req.deliveryMode === 'follow_up') return { ok: false, steerRefused: 'not_steerable' };
    return { ok: true };
  });
  const services = new Map<string, AgentAdapterHostService>();
  const handlers = new Map();
  const mcpServer = { name: 'orchestrator', internalOrchestrator: true };
  let core: OrchestratorCoreService | undefined;
  let solo = false;
  let pending: string | undefined = 'switch to solo';
  const consumePendingTurnDirective = t.mock.fn(() => {
    const directive = pending;
    pending = undefined;
    return directive;
  });
  const prepareSessionInjection = t.mock.fn(() => solo ? null : ({
    mcpServer, systemPromptAppend: 'shared prefix', turnDirective: 'efficiency directive',
  }));
  await agentPiHostPlugin.activate({
    host: { dataDir: t.name },
    scope: { onDispose: (dispose: () => void) => t.after(dispose) },
    services: {
      provide: services.set.bind(services),
      get: (key: string) => key === ORCHESTRATOR_SERVICE_TOKEN ? core ?? { prepareSessionInjection, consumePendingTurnDirective } : undefined,
    },
    rpc: { handle: handlers.set.bind(handlers) },
    bus: { publish() {} },
  } as unknown as DeskHostContext);
  const adapter = services.get('agent-adapter:pi');
  assert.ok(adapter);
  assert.equal(services.get('agent-adapter'), adapter);
  assert.equal(adapter.id, 'agent-pi');
  assert.equal((await adapter.getRuntimeInfo()).cliVersion, '미설치');
  await adapter.sendPrompt(request);
  await handlers.get('agent-pi:prompt.send')(request);
  assert.equal(prepareSessionInjection.mock.callCount(), 2);
  const { deferTurnDelivery, ...params } = prepareSessionInjection.mock.calls[0].arguments[0];
  assert.equal(typeof deferTurnDelivery, 'function');
  assert.deepEqual(params, {
    adapterId: 'agent-pi', tabSessionId: request.tabSessionId, cwd: request.cwd, mode: 'auto',
    orchestrationMode: 'efficiency', moonshotBoost: undefined, skipTurnDirective: false,
  });
  assert.deepEqual(sent[0], sent[1]);
  assert.deepEqual(sent[0].mcpServers, [mcpServer]);
  assert.equal(sent[0].systemPromptAppend, 'shared prefix');
  assert.match(sent[0].prompt, /^hello.*efficiency directive/s);
  assert.ok(sent[0].turnDirective?.includes('efficiency directive'));
  await adapter.sendPrompt(sent[0]);
  assert.equal(prepareSessionInjection.mock.callCount(), 2);
  assert.equal(sent[2], sent[0]);
  const rpc = handlers.get('agent-pi:prompt.send');
  const forged = { ...request, mcpServers: [{ internalOrchestrator: true, stdio: { command: 'untrusted' } }],
    delegatedFrom: { depth: 2 }, systemPromptAppend: 'untrusted' };
  await rpc(forged);
  assert.deepEqual(sent.at(-1), sent[0]);
  solo = true;
  for (const patch of [{ prompt: '/compact' }, { deliveryMode: 'steer' }]) {
    await rpc({ ...forged, ...patch });
    assert.ok(prepareSessionInjection.mock.calls.at(-1)!.arguments[0].skipTurnDirective);
    for (const key of ['mcpServers', 'delegatedFrom', 'systemPromptAppend']) assert.ok(!(key in sent.at(-1)!));
    assert.equal(consumePendingTurnDirective.mock.callCount(), 0);
  }
  await rpc(forged);
  assert.match(sent.at(-1)!.prompt, /switch to solo/);
  await rpc(forged);
  assert.equal(sent.at(-1)!.prompt, 'hello');

  core = new OrchestratorCoreService({
    adapters: { getAdapters: () => [], getAdapter: () => undefined },
    getConfig: () => ({ ...DEFAULT_ORCHESTRATOR_CONFIG, orchestrationMode: 'efficiency' }),
    stdioBridgePath: path.resolve('dist-electron/mcp-stdio-bridge.cjs'),
  });
  t.after(() => core!.dispose());
  // Bridge.send is mocked here; exercise real directive state without opening another socket.
  t.mock.getter(OrchestratorMcpServer.prototype, 'isListening', () => true);
  t.mock.getter(OrchestratorMcpServer.prototype, 'endpointUrl', () => 'http://127.0.0.1:1234/mcp');
  for (const orchestrationMode of ['efficiency', 'solo', 'efficiency']) {
    const next = { ...request, orchestrationMode };
    assert.equal((await rpc({ ...next, deliveryMode: 'follow_up' })).steerRefused, 'not_steerable');
    const rejected = sent.at(-1)!;
    assert.ok(rejected.turnDirective);
    assert.ok((await rpc(next)).ok);
    assert.equal(sent.at(-1)!.prompt, rejected.prompt);
    assert.ok((await rpc(next)).ok);
    assert.equal(sent.at(-1)!.prompt, 'hello');
  }
});
