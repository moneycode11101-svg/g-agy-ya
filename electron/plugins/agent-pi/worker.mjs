import { getJagyaPaths } from '../shared/jagyaPaths.mjs';
import { evaluateToolGate, loadGlobalToolGates } from '../agent-core/toolGate.mjs';
import { withBashDefaultTimeout, withFileFeedback } from './oppiPlumbing.mjs';
import { createPiMcpRuntime } from './mcpProxy.mjs';
import { applyPatchShellInput, evaluatePiToolPolicy } from './approvalPolicy.mjs';
import { discoverProjectContextFiles } from './contextDiscovery.mjs';
import { fetchPiQuota } from './quota.ts';
import fs from 'node:fs';
import { PiPrompt, deskPreamble, displayPreamble, hasDeskPreamble } from './prompt.ts';
import path from 'node:path';
import os from 'node:os';
import { createServer } from 'node:net';
import { pathToFileURL } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { contextTool, jobTools, mediaTools, officialEntry, projectRepeatedResults, resourceTools } from './runtimeTools.mjs';
import { errorResultPolicy, resultPolicy, withLineSelection } from './resultPages.mjs';
import { deferredPrompt, initialTools, projectToolLoads, routerDefinition, sessionTools, toolGroups } from './router.mjs';
import { PiUsage } from './usage.ts';
import { isSubscriptionModel, loadSubscriptionModels, provider } from './catalog.mjs';
import { createClock, createReview, modeInstructions, reasoningPayload, reasoningPlan } from './reasoning.mjs';
import { piHarnessMode } from '../../../src/shared/piHarness.ts';
import { specialistInstructions, specialistCheck } from './specialists.mjs';
import { projectSpecialist } from './specialistContext.mjs';
import { streamRecovery } from './streamRecovery.mjs';

const editing = ['edit', 'write'];
const media = ['video_read', 'audio_read'];
// Pi 1.10 snapshots the allowlist at createAgentSession. These names are not
// definitions: register and expose only what the scoped server actually lists.
const orchestratorToolNames = [
  'delegate_task', 'delegate_parallel', 'wait_tasks', 'task_status', 'task_cancel',
  'send_message', 'load_orchestrator_tools', 'start_session', 'hand_off_to_session',
  'list_sessions', 'read_session', 'get_capabilities', 'list_peers', 'send_peer_message',
  'get_diagnostics', 'orchestrator_capabilities', 'list_tasks', 'get_session',
  'list_events', 'search_session_transcripts',
];

export function credentials(initial, save) {
  let current = initial;
  let lock = Promise.resolve();
  return {
    async read(id) { return id === provider ? current : undefined; },
    async list() { return current ? [{ providerId: provider, type: 'oauth' }] : []; },
    async modify(id, fn) {
      if (id !== provider) throw Error('subscription');
      const result = lock.then(async () => {
        const next = await fn(current);
        if (next?.type !== 'oauth' || !next.accountId || (current && current.accountId !== next.accountId)) {
          throw Error('subscription');
        }
        if (next !== current) await save(next);
        current = next;
        return current;
      });
      lock = result.catch(() => {});
      return result;
    },
    async delete() { throw Error('subscription'); },
  };
}

function within(root, target) {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function pathVariants(file) {
  const logical = path.resolve(file);
  const paths = new Set([logical]);
  // A new file can still be under a symlinked parent.
  let parent = logical;
  while (true) {
    try {
      paths.add(path.resolve(fs.realpathSync(parent), path.relative(parent, logical)));
      break;
    } catch {
      if (path.dirname(parent) === parent) break;
      parent = path.dirname(parent);
    }
  }
  // On POSIX a backslash can also be a literal filename character.
  const variants = new Set();
  for (const p of paths) {
    variants.add(p.toLowerCase());
    variants.add(p.replace(/\\/g, '/').toLowerCase());
  }
  return [...variants];
}

function reserved(file, recursive = false) {
  const home = os.homedir();
  const targets = pathVariants(file);
  const roots = [
    getJagyaPaths({ homeDir: home }).userdataDir,
    getJagyaPaths().userdataDir,
    path.join(home, '.pi', 'agent'),
    path.join(home, '.gemini', 'antigravity', 'plugin-data', 'agent-pi'),
    path.join(home, '.codex'),
  ];
  for (const target of targets) {
    const relative = path.relative(home.toLowerCase(), target).replace(/\\/g, '/').toLowerCase();
    if (/^\.codex[^/]*(?:\/|$)/.test(relative)) return true;
  }
  // Discover named Codex profiles too: each may link to a different external tree.
  try {
    for (const name of fs.readdirSync(home)) {
      if (name.toLowerCase().startsWith('.codex')) roots.push(path.join(home, name));
    }
  } catch { /* still enforce the known roots */ }
  return roots.some(root => pathVariants(root).some(dir => targets.some(target =>
    within(dir, target) || (recursive && within(target, dir)))));
}

function canonicalDir(dir) {
  try { if (fs.statSync(dir).isDirectory()) return fs.realpathSync(dir); } catch {}
  return dir;
}

function canonicalOptions(options) {
  return { ...options, cwd: canonicalDir(options.cwd), addDirs: (options.addDirs ?? []).map(canonicalDir) };
}

function contained(roots, file, recursive) {
  if (typeof file !== 'string' || file.startsWith('~') || file.startsWith('@')) return false;
  let check = path.resolve(roots[0], file);
  if (reserved(check, recursive)) return false;
  while (!fs.lstatSync(check, { throwIfNoEntry: false })) {
    if (path.dirname(check) === check) return false;
    check = path.dirname(check);
  }
  const resolved = fs.realpathSync(check);
  return !reserved(resolved, recursive) && roots.some(root => within(root, resolved));
}

function summary(input) {
  return String(input?.command || input?.path || JSON.stringify(input) || '').slice(0, 1000);
}

function policyCall(toolName, input) {
  return toolName === 'run_job' ? { toolName: 'bash', input: { command: input.command } } : { toolName, input };
}

export function toolPolicy(roots, mode, name, input) {
  const call = policyCall(name, input);
  return evaluatePiToolPolicy({ roots, mode, name: call.toolName, input: call.input, containedFn: contained }).action;
}

export function trimDuplicateMedia(payload) {
  if (!Array.isArray(payload?.input)) return payload;
  const calls = new Map();
  for (const item of payload.input) {
    if (item?.type === 'function_call' && (media.includes(item.name) || item.name === 'video_view') &&
        typeof item.call_id === 'string' && typeof item.arguments === 'string') {
      calls.set(item.call_id, item);
    }
  }
  if (calls.size < 2) return payload;
  const kept = new Map();
  let input;
  let batchStart = 0;
  for (const [i, item] of payload.input.entries()) {
    if (item?.role === 'user') kept.clear();
    if (item?.type !== 'function_call_output') {
      batchStart = i + 1;
      continue;
    }
    if (!Array.isArray(item.output)) continue;
    const call = calls.get(item.call_id);
    if (!call) continue;
    const kind = call.name === 'audio_read' ? 'input_audio' : 'input_image';
    if (!item.output.some(part => part?.type === kind)) continue;
    const key = call.name + ':' + call.arguments;
    const prior = kept.get(key);
    if (prior && prior.item.call_id !== item.call_id && isDeepStrictEqual(item.output, prior.item.output)) {
      // Preserve the last copy within a parallel batch. A prior batch is
      // already part of a cached request and must never be rewritten.
      const sameBatch = prior.index >= batchStart;
      const index = sameBatch ? prior.index : i;
      input ??= payload.input.slice();
      input[index] = { ...payload.input[index],
        output: 'Identical media included in the ' + (sameBatch ? 'later ' : 'earlier ') + call.name + ' result.' };
      if (!sameBatch) continue;
    }
    kept.set(key, { index: i, item });
  }
  return input ? { ...payload, input } : payload;
}

export function prepareInput(message, options, mediaEntry) {
  const { cwd, addDirs, modelId } = options;
  const images = [];
  const files = [];
  let bytes = 0;
  for (const file of message.images ?? []) {
    if (typeof file !== 'string' || !path.isAbsolute(file) ||
        !fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw Error('attachment');
    const real = fs.realpathSync(file);
    if (reserved(real)) throw Error('attachment');
    const mimeType = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' }[path.extname(real).toLowerCase()];
    if (mimeType) {
      bytes += fs.statSync(real).size;
      if (bytes > 20000000) throw Error('image');
      images.push({ type: 'image', data: fs.readFileSync(real, 'base64'), mimeType });
      continue;
    }
    const video = /\.(mp4|m4v|mov|mkv|webm|avi|flv|mpg|mpeg)$/i.test(real);
    const audio = /\.(mp3|aac|wav|m4a|flac|ogg|opus|aiff?|caf|ac3)$/i.test(real);
    const local = within(cwd, real);
    if (!local && (video || audio || !addDirs.some(dir => within(dir, real)))) throw Error('attachment');
    if ((video || audio) && !mediaEntry) throw Error('media');
    const sound = modelId === 'gpt-6.3-astra';
    if (audio && !sound) throw Error('audio');
    const official = sound && video && /\.(mp4|webm)$/i.test(real) && officialEntry(mediaEntry);
    const tools = official ? ['video_view'] : video ? (sound ? media : ['video_read']) : audio ? ['audio_read'] : ['read'];
    files.push({ path: local ? path.relative(cwd, real) : real, tools });
  }
  const prompt = files.length ? [message.prompt, '[첨부 파일] ' + JSON.stringify(files)].filter(Boolean).join('\n\n') : message.prompt;
  return { prompt, images, preload: [...new Set(files.flatMap(file => file.tools))] };
}

export function harnessKey({ mode = 'custom', modules = {} } = {}) {
  const { router = true, mcpProxy = true, toolGate = true, oppiPlumbing = true, resultPages = true } = modules;
  return JSON.stringify([mode, router, mcpProxy, toolGate, oppiPlumbing, resultPages]);
}

export async function openChat(sdk, modelRuntime, options, approve, emit) {
  const { cwd, agentDir, id, dir, file, mediaEntry, modelId, mode, addDirs } = canonicalOptions(options);
  const model = modelRuntime.getModel(provider, modelId);
  if (!isSubscriptionModel(model) || model.id !== modelId) throw Error('model');
  const plan = reasoningPlan(model, options);
  const harness = piHarnessMode(options.piHarness);
  const procedure = specialistInstructions(harness);
  const check = specialistCheck(harness);
  let checkRecorded = false;
  const raw = options.harnessConfig?.mode === 'raw';
  const clock = !raw && plan.budget ? createClock(plan.budget) : undefined;
  const usage = new PiUsage(options.conversationId);
  const sessionManager = file ? sdk.SessionManager.open(file, dir) : sdk.SessionManager.create(cwd, dir, { id });
  if (sessionManager.getSessionId() !== id || canonicalDir(sessionManager.getCwd()) !== cwd) throw Error('workspace');
  const review = !raw && plan.reviewers ? createReview(modelRuntime, model, plan, result => {
    const customType = 'desk.pi.review';
    const data = { usage: result };
    sessionManager.appendCustomEntry(customType, data);
    const metrics = usage.record({ type: 'custom', customType, data });
    if (metrics) emit({ type: 'metrics', metrics });
  }) : undefined;
  const modeTools = clock?.tools ?? (review ? [review.tool] : []);
  const recovery = streamRecovery();
  const settingsManager = sdk.SettingsManager.inMemory({
    transport: 'auto', cacheWarming: 'streaming', retry: { enabled: false, maxRetries: 1, baseDelayMs: 800 },
  });
  const roots = [cwd, ...addDirs];
  const layerEnabled = key => !raw && options.harnessConfig?.modules?.[key] !== false;
  const routing = layerEnabled('router');
  const rules = layerEnabled('toolGate') ? loadGlobalToolGates({ projectDir: cwd }).rules : [];
  const audio = modelId === 'gpt-6.3-astra';
  const log = (kind, data) => {
    const customType = 'desk.pi.' + kind;
    sessionManager.appendCustomEntry(customType, data);
    const metrics = usage.record({ type: 'custom', customType, data });
    if (metrics) emit({ type: 'metrics', metrics });
  };
  const mediaRuntime = mediaEntry ? await mediaTools(mediaEntry, audio, id, {
    authorize: ({ file: source, profiles, size, unavailable }) => approve({
      toolName: 'video_view', input: { path: source, size }, profiles, unavailable,
    }),
    record: stats => log('video', { usage: stats, timestamp: Date.now() }),
  }) : undefined;
  const groups = toolGroups(mode, !!mediaEntry, audio, modeTools, mediaRuntime?.official);
  const history = file ? sessionManager.getBranch() : [];
  let priorCheck = history.findLast(row => row.type === 'custom' && row.customType === 'desk.pi.check')?.data?.text ?? '';
  // Keep existing sessions on their original prompt family. A new specialist
  // tab uses the general-purpose preamble even when starting read-only.
  const contextMarker = 'desk.pi.context_v1';
  const legacy = file ? !hasDeskPreamble(history) : !groups.shell && !procedure;
  const projectContext = !file || !legacy ||
    history.some(row => row.type === 'custom' && row.customType === contextMarker);
  const agentsFiles = projectContext ? discoverProjectContextFiles(cwd) : [];
  if (!file && agentsFiles.length) sessionManager.appendCustomEntry(contextMarker, {});
  const router = routerDefinition(groups, legacy);
  const deferred = deferredPrompt(groups, legacy);
  const tools = [...(routing ? [router.name] : []), ...Object.values(groups).flat()];
  const memory = contextTool(history, data => log('fold', data));
  const jobs = groups.jobs && jobTools(cwd);
  const resources = resourceTools(cwd, approve);
  let mcpRuntime, mcpInit, registerMcpTools;
  let mcpDegraded = false;
  if (layerEnabled('mcpProxy') && Array.isArray(options.mcpServers) && options.mcpServers.length > 0) {
    try {
      mcpRuntime = createPiMcpRuntime(options.mcpServers, {
        cwd, getTurnSignal: options.getTurnSignal,
        approve: req => approve({ toolName: `mcp:${req.server}/${req.tool}`, input: req.args }),
        onToolsChanged: updated => registerMcpTools(updated),
      });
      mcpInit = await mcpRuntime.init(options.getTurnSignal?.());
    } catch {
      mcpDegraded = true;
      await mcpRuntime?.dispose().catch(() => {});
      mcpRuntime = undefined;
    }
  }
  const mcpTools = [...(mcpInit?.directTools ?? []), ...(mcpInit?.proxyTool ? [mcpInit.proxyTool] : [])];
  const mcpNames = mcpTools.map(tool => tool.name);
  tools.push(...mcpNames);
  const allowedTools = layerEnabled('mcpProxy') && options.mcpServers?.some(server => server.internalOrchestrator)
    ? [...new Set([...tools, ...orchestratorToolNames])] : tools;
  let required = [];
  // Never expand a read-only workspace's permission surface.
  const directTools = ['read', 'edit', 'write', 'bash'].filter(name => tools.includes(name));
  directTools.push(...modeTools.map(tool => tool.name));
  let active = new Set([...(routing ? [router.name] : directTools), ...mcpNames]);
  let append = '';
  let systemPrompt = '';
  let reads = [];
  let retryPending = false;
  const reportContext = () => emit({ type: 'turn_context', context: {
    append, systemPrompt, servers: mcpInit?.serverNames ?? [], resources: [...reads], activeTools: [...active], availableTools: [...tools],
  } });
  let enable;
  const begin = names => {
    required = names;
    retryPending = false;
    recovery.begin();
    if (settingsManager.getRetryEnabled()) settingsManager.setRetryEnabled(false);
  };
  const resourceLoader = new sdk.DefaultResourceLoader({
    cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noContextFiles: true,
    agentsFilesOverride: () => ({ agentsFiles }),
    noThemes: true, noPromptTemplates: true, appendSystemPrompt: [], systemPrompt: legacy ? '' : deskPreamble,
    extensionFactories: [pi => {
      enable = (names, notify = true) => {
        if (!names.length) return;
        const next = new Set([...active, ...names]);
        if ([...next].some(name => !tools.includes(name))) throw Error('Tool unavailable');
        if (next.size === active.size) return;
        pi.setActiveTools([...next]);
        active = new Set(session.getActiveToolNames().filter(name => next.has(name) && session.getToolDefinition(name)));
        if (notify) reportContext();
      };
      if (groups.shell && sdk.createBashToolDefinition) {
        const bash = sdk.createBashToolDefinition(cwd);
        const selected = layerEnabled('resultPages') ? withLineSelection(bash) : bash;
        pi.registerTool(layerEnabled('oppiPlumbing') ? withBashDefaultTimeout(selected) : selected);
      }
      for (const [name, create] of [['edit', sdk.createEditToolDefinition], ['read', sdk.createReadToolDefinition],
        ['write', sdk.createWriteToolDefinition]]) {
        if (create && tools.includes(name)) {
          const tool = create(cwd);
          pi.registerTool(layerEnabled('oppiPlumbing') ? withFileFeedback(tool, cwd) : tool);
        }
      }
      if (routing) pi.registerTool({ ...router, prepareLoadout: deferred.prepareLoadout, async execute(_id, input) {
        if (!Array.isArray(input.groups) || !input.groups.length || input.groups.some(key => !Object.hasOwn(groups, key))) {
          throw Error('Select an available group.');
        }
        const names = [...new Set(input.groups.flatMap(key => groups[key]))];
        enable(names);
        return { content: [{ type: 'text', text: 'Available: ' + names.join(', ') }], details: { enabledTools: names } };
      } });
      for (const tool of [...modeTools, ...(jobs?.tools ?? []), ...resources, memory.tool, ...(mediaRuntime?.tools ?? [])]) pi.registerTool(tool);
      for (const tool of mcpTools) pi.registerTool(tool);
      registerMcpTools = updated => {
        const added = [];
        for (const tool of updated) {
          if (tools.includes(tool.name) || !allowedTools.includes(tool.name)) continue;
          pi.registerTool(tool);
          if (!session.getToolDefinition(tool.name)) continue;
          tools.push(tool.name);
          added.push(tool.name);
        }
        enable(added);
      };
      pi.on('context_with_system', (event, ctx) => {
        const visible = memory.project(event.messages);
        const projected = projectSpecialist(projectToolLoads(projectRepeatedResults(visible)), harness, !!groups.edit);
        const prompt = new PiPrompt();
        let checkText = '';
        for (const message of projected) {
          prompt.apply(message);
          if (message.role === 'system' && message.sections?.pi_check) checkText = message.sections.pi_check;
        }
        // The check only exists in the provider view. Preserve the displayed
        // text for the history inspector; never replay this metadata as input.
        if (checkText !== priorCheck) {
          log('check', { text: checkText });
          priorCheck = checkText;
        }
        const text = prompt.render() || ctx.getSystemPrompt();
        if (text !== systemPrompt) {
          systemPrompt = text;
          reportContext();
        }
        // A changed 'context' array collapses Pi's historic system updates into
        // the first message. Keep them in place when folding a later result.
        return { messages: projected };
      });
      pi.on('before_agent_start', event => {
        clock?.begin();
        review?.begin();
        checkRecorded = false;
        // Keep the tab's loadout across turns. Attachments may add tools.
        enable(required, false);
        event.systemPromptOptions.selectedTools = [...active];
        if (routing) deferred.apply(event.systemPromptOptions);
        // Keep dynamic mode instructions separate from the conversation preamble.
        event.systemPromptOptions.appendSystemPrompt = [
          mode === 'plan' ? 'Read and plan only. Do not make changes.' : '',
          raw ? '' : modeInstructions(plan), options.systemPromptAppend,
        ].filter(Boolean).join('\n');
        systemPrompt = '';
        reads = [];
        append = event.systemPromptOptions.appendSystemPrompt;
        reportContext();
        if (addDirs.length) event.systemPromptOptions.sections.additional_workspaces = JSON.stringify(addDirs);
        if (procedure) event.systemPromptOptions.sections.pi_task = procedure;
      });
      pi.on('before_provider_request', event => {
        const payload = mediaRuntime ? trimDuplicateMedia(mediaRuntime.attach(event.payload)) : event.payload;
        if (payload?.model !== modelId || !Array.isArray(payload.input)) return payload;
        // auto_retry_start precedes the cancellable delay. Count only attempts
        // that actually reach the next model request.
        if (retryPending) {
          retryPending = false;
          log('recovery', { phase: 'retry' });
        }
        recovery.start();
        return reasoningPayload(payload, plan, clock);
      });
      pi.on('provider_stream_event', event => {
        if (event.model === modelId) recovery.receive(event.data?.type);
      });
      pi.on('tool_result', event => {
        if (check && !checkRecorded && !event.isError && !event.parentToolCallId &&
            groups.edit && editing.includes(event.toolName)) {
          checkRecorded = true;
          return { details: { ...event.details, deskCheck: harness } };
        }
        if (!layerEnabled('resultPages')) return;
        const policy = resultPolicy(event) ?? errorResultPolicy(event);
        if (!policy) return;
        // Make retrieval available in the very next request. No tool call,
        // network fetch, extra model, or local file is needed to load it.
        const details = { ...event.details, deskResult: policy };
        if (['page', 'match', 'error'].includes(policy) && !active.has(memory.tool.name)) {
          enable([memory.tool.name]);
          details.deskContextAdded = true;
        }
        // Structured output may not survive conversion to a toolResult message.
        if (policy === 'error' && event.structuredContent?.truncated) details.deskPartial = true;
        if (policy === 'match') details.deskMatch = event.input.match;
        return { details };
      });
      pi.on('tool_call', async event => {
        if (!active.has(event.toolName)) return { block: true, reason: 'Load the tool first.' };
        if (layerEnabled('toolGate')) {
          const gate = await evaluateToolGate({ toolName: event.toolName, toolCallId: event.toolCallId,
            input: event.input, cwd, adapter: 'pi', rules, allowedScopeRoots: options.allowedScopeRoots ?? roots });
          if (!gate.allow) return { block: true, reason: 'Blocked by ' + gate.ruleId + ': ' + gate.reason };
          if (gate.warning) emit({ type: 'notice', level: 'warn', text: gate.warning });
        }
        if (event.toolName === 'wait_jobs' && jobs) return;
        if (event.toolName === 'run_job' && !jobs) return { block: true, reason: 'Shell unavailable.' };
        if (!['bash', 'run_job'].includes(event.toolName) &&
            (event.toolName === 'mcp' || mcpRuntime?.isInternalTool(event.toolName))) return;
        if ([router.name, memory.tool.name, ...resources.map(tool => tool.name), ...modeTools.map(tool => tool.name)].includes(event.toolName)) return;
        try {
          event = { ...event, ...policyCall(event.toolName, event.input) };
          const reason = event.toolName === 'bash' && applyPatchShellInput(event.input.command);
          if (reason) return { block: true, reason };
          const policy = evaluatePiToolPolicy({
            roots, mode, name: event.toolName, input: event.input,
            sessionGrants: options.sessionGrants, containedFn: contained,
          });
          if (policy.action === 'allow' || (policy.action === 'ask' && await approve({ ...event, policy }))) return;
        } catch {}
        return { block: true, reason: 'Workspace permission denied' };
      });
    }],
  });
  let session;
  const dispose = async () => {
    await Promise.allSettled([jobs?.dispose(), mcpRuntime?.dispose(), Promise.resolve().then(() => session?.dispose())]);
    mediaRuntime?.clear();
  };
  try {
    await resourceLoader.reload();
    if (resourceLoader.getExtensions().errors.length) throw Error('extensions');
    ({ session } = await sdk.createAgentSession({
      cwd, agentDir, modelRuntime, model, thinkingLevel: plan.thinkingLevel, resourceLoader, sessionManager, settingsManager, tools: allowedTools,
    }));
    await session.bindExtensions({});
    active = routing ? sessionTools(groups, session.messages, legacy) : new Set(directTools);
    for (const name of mcpNames) active.add(name);
    // Pi keeps the order of already active names. Start from an empty set so
    // reopening a worker uses the same order as the original conversation.
    session.setActiveToolsByName([]);
    session.setActiveToolsByName([...active]);
    const selected = session.getActiveToolNames();
    if (!isDeepStrictEqual(selected, [...active]) ||
      tools.some(name => !session.getToolDefinition(name))) throw Error('extensions');
    if (session.thinkingLevel !== plan.thinkingLevel) throw Error('effort');
    for (const row of history) usage.record(row);
    const { enabled, reserveTokens } = settingsManager.getCompactionSettings(model);
    const limits = { size: model.contextWindow, reserve: reserveTokens, enabled, model: modelId };
    const context = data => log('context', data);
    if (Object.entries(limits).some(([key, value]) => usage.limits?.[key] !== value)) context(limits);
    const started = new Map();
    let opened = Boolean(file);
    session.subscribe(event => {
      if (event.type === 'message_update') {
        const part = event.assistantMessageEvent;
        recovery.progress(part);
        if (part.type === 'text_delta' || part.type === 'thinking_delta') emit({ type: part.type, delta: part.delta });
      } else if (event.type === 'auto_retry_start') {
        session.setAutoRetryEnabled(false);
        retryPending = true;
        emit({ type: 'notice', level: 'info', text: 'Pi 응답이 시작되기 전에 연결이 끊겨 마지막 모델 요청만 한 번 다시 보냅니다.' });
      } else if (event.type === 'auto_retry_end' && event.success) {
        log('recovery', { phase: 'resumed' });
      } else if (event.type === 'tool_execution_start') {
        started.set(event.toolCallId, performance.now());
        emit({ type: 'tool_use', tool: { id: event.toolCallId, name: event.toolName,
          argsSummary: summary(event.args), status: 'running', startedAt: Date.now() } });
      } else if (event.type === 'tool_execution_end') {
        const resource = event.result?.details?.deskResource;
        if (event.toolName === 'read_resource' && !event.isError && resource) {
          const { label, kind, scope } = resource;
          reads.push({ label, kind, scope });
          reportContext();
        }
        const start = started.get(event.toolCallId);
        started.delete(event.toolCallId);
        log('tool', { toolCallId: event.toolCallId, toolName: event.toolName, isError: event.isError,
          elapsedMs: start === undefined ? undefined : Math.max(0, Math.round(performance.now() - start)) });
        const output = event.result?.content?.filter(item => item.type === 'text').map(item => item.text).join('\n') ?? '';
        emit({ type: 'tool_result', toolId: event.toolCallId, isError: event.isError, output: output.slice(0, 4000) });
      } else if (event.type === 'message_end') {
        if (event.message.role === 'assistant') {
          const fault = recovery.finish(event.message);
          // Let the SDK continue at the exact tool result boundary, preserving
          // approvals and context. Never call prompt() again to replay a job.
          const retry = !!fault?.retry;
          if (session.autoRetryEnabled !== retry) session.setAutoRetryEnabled(retry);
          if (fault) log('recovery', { phase: 'disconnect', idleMs: fault.idleMs, quietMs: fault.quietMs });
        }
        if (!opened && event.message.role === 'user') {
          queueMicrotask(() => {
            if (!opened && session.sessionFile && fs.existsSync(session.sessionFile)) {
              opened = true;
              emit({ type: 'opened' });
            }
          });
        }
        const metrics = usage.record({ type: 'message', message: event.message });
        if (metrics) emit({ type: 'metrics', metrics });
      } else if (event.type === 'compaction_start') {
        emit({ type: 'turn_state', phase: 'compacting' });
      } else if (event.type === 'compaction_end') {
        const success = event.result && !event.aborted;
        if (success) {
          context({ ...limits, estimate: event.result.estimatedTokensAfter, usage: event.result.usage, timestamp: Date.now() });
        }
        emit({ type: 'turn_state', phase: success ? 'compacted' : event.willRetry ? 'retrying' : 'idle' });
      }
    });
    return { session, clock, begin, recovery, enable: names => enable(names), dispose, mcpDegraded };
  } catch (error) {
    await dispose();
    throw error;
  }
}

export function callbackAvailable(port = 1455) {
  return new Promise(resolve => {
    const server = createServer(socket => socket.destroy());
    server.once('error', () => resolve(false));
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => server.close(() => resolve(true)));
  });
}

async function login(runtime, send) {
  if (!await callbackAvailable()) return send({ type: 'callback_unavailable' });
  await runtime.login(provider, 'oauth', {
    async prompt(request) {
      if (request.type === 'select') return 'browser';
      if (request.type !== 'manual_code') throw Error('unsupported');
      return new Promise((_, reject) => request.signal?.addEventListener('abort', () => reject(Error('cancelled')), { once: true }));
    },
    notify(event) { if (event.type === 'auth_url') send({ type: 'browser', url: event.url }); },
  });
}

function startWorker() {
  const send = value => { if (process.connected) process.send(value); };
  const turns = new Map();
  const sessions = new Map();
  const sessionGrants = new Map();
  const closing = new Set();
  const release = tab => {
    const entry = sessions.get(tab);
    if (!entry) return;
    sessions.delete(tab);
    const done = entry.dispose().finally(() => closing.delete(done));
    closing.add(done);
    return done;
  };
  const writes = new Map();
  const agentDir = process.env.PI_CODING_AGENT_DIR;
  let sdk;
  let runtime;
  let store;
  let mediaEntry;
  const save = credential => new Promise((resolve, reject) => {
    const key = randomUUID();
    writes.set(key, { resolve, reject });
    send({ type: 'save', key, credential });
  });
  const init = async message => {
    sdk = await import(pathToFileURL(message.sdk).href);
    mediaEntry = message.media;
    store = credentials(message.credential, save);
    runtime = await sdk.ModelRuntime.create({
      credentials: store, modelsPath: null,
      allowModelNetwork: false, refreshOnCreate: false,
    });
    if (message.login) await login(runtime, send);
    else send({ type: 'ready' });
  };
  const run = async message => {
    const { tab, turn, prompt, images, ...options } = canonicalOptions(message);
    const emit = event => send({ type: 'event', tab, turn, event });
    const current = { pending: new Map(), cancelled: false, turn, emit, turnAbort: new AbortController() };
    turns.set(tab, current);
    emit({ type: 'turn_state', phase: 'started', turnId: turn });
    if (sessionGrants.get(tab)?.id !== options.id) sessionGrants.set(tab, { id: options.id, grants: new Set() });
    options.sessionGrants = sessionGrants.get(tab).grants;
    const approve = event => new Promise(resolve => {
      if (current.cancelled) return resolve(false);
      const requestId = randomUUID();
      const profiles = event.toolName === 'video_view' ? event.profiles : undefined;
      const size = profiles && (event.input.size < 1048576
        ? Math.ceil(event.input.size / 1024) + ' KiB' : (event.input.size / 1048576).toFixed(1) + ' MiB');
      const choices = profiles
        ? profiles.map(name => ({ optionId: 'video:' + name, name: name + ' 계정으로 등록', kind: 'allow_once' }))
        : [{ optionId: 'once', name: '이번만 허용', kind: 'allow_once' }];
      if (event.policy?.optionIds.includes('session')) {
        choices.push({ optionId: 'session', name: '이 세션에서 허용', kind: 'allow_session' });
      }
      current.pending.set(requestId, option => {
        const match = choices.find(c => c.optionId === option);
        if (match && option === 'session') options.sessionGrants.add(event.toolName + '\0' + event.policy.tier);
        resolve(profiles ? (match && match.optionId.slice(6)) : !!match);
      });
      emit({ type: 'permission_request', request: {
        requestId, toolName: event.toolName, title: profiles ? '공식 영상 분석 · Codex 계정 선택' : 'Pi · ' + event.toolName + ' 실행 허용',
        argsSummary: profiles ? (event.unavailable ? event.unavailable + ' 계정에 영상 도구가 없어 업로드하지 않았습니다. 다른 계정을 선택하세요.\n' : '') +
          path.relative(options.cwd, event.input.path) + ' · ' + size +
          ' · OpenAI에 파일 전체를 업로드하며 등록에 선택한 Codex 구독을 사용합니다.' : summary(event.input),
        rawInput: JSON.stringify(event.input, null, 2).slice(0, 50000),
        options: [...choices, { optionId: 'deny', name: '거절', kind: 'reject_once' }],
      } });
    });
    current.approve = approve;
    let result;
    try {
      if (/^\/compact(?:\s|$)/.test(prompt) && images?.length) throw Error('compact');
      current.prepare = value => prepareInput(value, options, mediaEntry);
      const input = current.prepare(message);
      const key = JSON.stringify([options.id, options.cwd, options.addDirs, options.mode, options.modelId, piHarnessMode(options.piHarness),
        options.effort, options.multiAgentEffort, options.persistentBudget, harnessKey(options.harnessConfig),
        createHash('sha256').update(JSON.stringify([options.systemPromptAppend, options.mcpServers])).digest('hex')]);
      const cached = sessions.get(tab);
      if (cached && cached.key !== key) await release(tab);
      if (current.cancelled) return;
      if (!sessions.has(tab)) {
        const getTurnSignal = () => turns.get(tab)?.turnAbort.signal;
        const chat = await openChat(sdk, runtime, { ...options, agentDir, mediaEntry, getTurnSignal },
          event => turns.get(tab)?.approve(event) ?? false, event => turns.get(tab)?.emit(event));
        sessions.set(tab, { key, ...chat });
      }
      const entry = sessions.get(tab);
      const session = entry.session;
      current.session = session;
      entry.begin(input.preload);
      if (current.cancelled) return;
      if (options.file) emit({ type: 'opened' });
      if (/^\/compact(?:\s|$)/.test(prompt)) {
        if (!options.file) throw Error('compact');
        try {
          await session.compact(prompt.slice(8).trim() || undefined);
          emit({ type: 'text_delta', delta: '대화 문맥을 압축했습니다.' });
        } catch {
          throw Error('compact');
        }
        return;
      }
      await session.prompt(input.prompt, { images: input.images });
      const last = session.messages.at(-1);
      if (last?.stopReason === 'error') {
        result = /401|403|oauth|login|authentication|invalid_grant/i.test(last.errorMessage) ? 'login' :
          /429|usage_limit|rate limit/i.test(last.errorMessage) ? 'limit' : 'provider';
      } else if (last?.stopReason === 'aborted' || last?.stopReason === 'length') {
        result = 'interrupted';
      }
    } catch (error) {
      result = ['model', 'effort', 'compact', 'image', 'attachment', 'audio', 'media', 'workspace', 'extensions', 'subscription'].includes(error?.message) ? error.message : 'runtime';
    } finally {
      if (current.cancelled || result || sessions.get(tab)?.mcpDegraded) await release(tab);
      turns.delete(tab);
      send({ type: 'done', tab, turn, result: current.cancelled ? 'cancelled' : result });
    }
  };
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const current of turns.values()) {
      current.cancelled = true;
      current.turnAbort.abort();
    }
    for (const tab of sessions.keys()) release(tab);
    await Promise.race([
      Promise.allSettled([...closing, ...[...turns.values()].map(current => current.job)]),
      new Promise(resolve => setTimeout(resolve, 2000)),
    ]);
    process.exit(0);
  };
  process.once('disconnect', shutdown);
  process.once('SIGTERM', shutdown);
  process.on('message', message => {
    if (shuttingDown) return;
    const current = turns.get(message.tab);
    if (message.type === 'init') init(message).catch(() => send({ type: 'failed' }));
    if (message.type === 'quota') {
      const reply = buckets => send({ type: 'quota', key: message.key, buckets });
      void runtime.getAuth(provider, { signal: AbortSignal.timeout(8000) }).then(async resolved => {
        const current = await store.read(provider);
        if (!current || current.access !== resolved?.auth?.apiKey) throw Error('subscription');
        return fetchPiQuota(current);
      }).then(reply, () => reply());
    }
    if (message.type === 'models') {
      const reply = items => send({ type: 'models', key: message.key, items });
      void loadSubscriptionModels(runtime, store).then(reply, () => reply());
    }
    if (message.type === 'saved') {
      const pending = writes.get(message.key);
      writes.delete(message.key);
      if (message.ok) pending?.resolve();
      else pending?.reject(Error('subscription'));
    }
    if (message.type === 'run') {
      if (current) send({ type: 'done', tab: message.tab, turn: message.turn, result: 'busy' });
      else {
        const job = run(message);
        const started = turns.get(message.tab);
        if (started) started.job = job;
      }
    }
    if (message.type === 'release') {
      sessionGrants.delete(message.tab);
      if (!current) void release(message.tab);
    }
    if (message.type === 'steer') {
      const reply = ok => send({ type: 'steered', key: message.key, ok });
      if (!current?.session?.isStreaming || current.cancelled || message.turn !== current.turn) return reply(false);
      Promise.resolve().then(() => {
        const input = current.prepare(message);
        if (input.preload.length) sessions.get(message.tab)?.enable(input.preload);
        return current.session.steer(input.prompt, input.images);
      }).then(() => {
        if (turns.get(message.tab) === current) sessions.get(message.tab)?.clock?.wake();
        reply(true);
      }, () => reply(false));
    }
    if (message.type === 'answer') {
      current?.pending.get(message.requestId)?.(message.option ?? (message.allow ? 'once' : null));
      current?.pending.delete(message.requestId);
    }
    if (message.type === 'cancel' && current) {
      current.cancelled = true;
      current.turnAbort.abort();
      sessions.get(message.tab)?.recovery.stop();
      for (const resolve of current.pending.values()) resolve(false);
      current.session?.abortCompaction();
      void current.session?.abort();
    }
  });
}

if (process.send && path.resolve(process.argv[1]) === import.meta.filename) startWorker();

// Preview a fresh turn with the installed SDK, without opening a profile or sending a message.
if (!process.send && process.argv[2] === '--preview-prompt' && path.resolve(process.argv[1]) === import.meta.filename) {
  void previewPrompt();
}

async function previewPrompt() {
  const { buildSystemPrompt } = await import(pathToFileURL(path.join(path.dirname(process.argv[3]), 'core/system-prompt.js')).href);
  const { cwd, addDirs, model, effort, mode, piHarness } = canonicalOptions(JSON.parse(process.argv[4]));
  const procedure = specialistInstructions(piHarnessMode(piHarness));
  const plan = { budget: effort === 'persistent' && model.persistentBudget, reviewers: effort === 'ultra' };
  const groups = toolGroups(mode, false, false);
  const legacy = !groups.shell && !procedure;
  const router = routerDefinition(groups, legacy);
  const builtins = await import(pathToFileURL(path.join(path.dirname(process.argv[3]), 'core/tools/index.js')).href);
  const selected = initialTools(groups, legacy);
  const definitions = [router, ...selected.filter(name => builtins.allToolNames.has(name))
    .map(name => builtins.createToolDefinition(name, cwd))];
  process.stdout.write(buildSystemPrompt({
    customPrompt: legacy ? undefined : displayPreamble(deskPreamble, !!procedure),
    cwd, contextFiles: discoverProjectContextFiles(cwd), model: { id: model.value, name: model.label, provider },
    selectedTools: [...selected, ...(plan.budget ? ['clock_now', 'clock_sleep'] : plan.reviewers ? ['delegate_review'] : [])],
    toolSnippets: Object.fromEntries(definitions.map(t => [t.name, t.promptSnippet])),
    toolGuidelines: Object.fromEntries(definitions.map(t => [t.name, t.promptGuidelines ?? []])),
    sections: {
      ...(addDirs?.length && { additional_workspaces: JSON.stringify(addDirs) }),
      ...(procedure && { pi_task: procedure }),
    },
    appendSystemPrompt: [mode === 'plan' ? 'Read and plan only. Do not make changes.' : '', modeInstructions(plan)].filter(Boolean).join('\n'),
  }));
}
