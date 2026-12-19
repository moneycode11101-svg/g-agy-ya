import fs from 'node:fs';
import { PiPrompt, deskPreamble, displayPreamble, hasDeskPreamble } from './prompt.ts';
import path from 'node:path';
import os from 'node:os';
import { createServer } from 'node:net';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { contextTool, mediaTools, officialEntry, projectRepeatedResults, resourceTools } from './runtimeTools.mjs';
import { resultPolicy, withLineSelection } from './resultPages.mjs';
import { deferredPrompt, initialTools, projectToolLoads, routerDefinition, sessionTools, toolGroups } from './router.mjs';
import { PiUsage } from './usage.ts';
import { isSubscriptionModel, loadSubscriptionModels, provider } from './catalog.mjs';
import { createClock, createReview, modeInstructions, reasoningPayload, reasoningPlan } from './reasoning.mjs';
import { piHarnessMode } from '../../../src/shared/piHarness.ts';
import { specialistInstructions, specialistCheck } from './specialists.mjs';
import { projectSpecialist } from './specialistContext.mjs';
import { streamRecovery } from './streamRecovery.mjs';

const readonly = ['read', 'ls', 'grep', 'find'];
const editing = ['edit', 'write'];
const media = ['video_read', 'audio_read'];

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

function reserved(file, recursive = false) {
  const home = os.homedir();
  const relative = path.relative(home, file).toLowerCase();
  if (/^\.(?:codex(?:-[^/]+)?|pi\/agent|gemini\/antigravity\/plugin-data\/agent-pi)(?:\/|$)/.test(relative)) return true;
  if (recursive && (within(file, home) || within(file, path.join(home, '.pi', 'agent')) ||
      within(file, path.join(home, '.gemini', 'antigravity', 'plugin-data', 'agent-pi')))) return true;
  return false;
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

export function toolPolicy(roots, mode, name, input) {
  if (name === 'get_metadata' || name === 'video_view') {
    if (name === 'video_view' && !input.path && /^video-[a-f0-9-]{36}$/.test(input.source_ref)) return 'allow';
    return !input.source_ref && input.path && contained(roots.slice(0, 1), input.path) ? 'allow' : 'deny';
  }
  if (readonly.includes(name) || media.includes(name)) {
    return contained(media.includes(name) ? roots.slice(0, 1) : roots, input.path ?? '.', name === 'grep' || name === 'find') ? 'allow' : 'deny';
  }
  if (!['auto', 'turbo', 'accept-edits'].includes(mode)) return 'deny';
  if (name === 'bash') return 'ask';
  if (editing.includes(name) && contained(roots, input.path)) {
    return mode === 'auto' ? 'ask' : 'allow';
  }
  return 'deny';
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

export async function openChat(sdk, modelRuntime, options, approve, emit) {
  const { cwd, agentDir, id, dir, file, mediaEntry, modelId, mode, addDirs } = options;
  const model = modelRuntime.getModel(provider, modelId);
  if (!isSubscriptionModel(model) || model.id !== modelId) throw Error('model');
  const plan = reasoningPlan(model, options);
  const harness = piHarnessMode(options.piHarness);
  const procedure = specialistInstructions(harness);
  const check = specialistCheck(harness);
  let checkRecorded = false;
  const clock = plan.budget && createClock(plan.budget);
  const usage = new PiUsage(options.conversationId);
  const sessionManager = file ? sdk.SessionManager.open(file, dir) : sdk.SessionManager.create(cwd, dir, { id });
  if (sessionManager.getSessionId() !== id || sessionManager.getCwd() !== cwd) throw Error('workspace');
  const review = plan.reviewers && createReview(modelRuntime, model, plan, result => {
    const customType = 'desk.pi.review';
    const data = { usage: result };
    sessionManager.appendCustomEntry(customType, data);
    const metrics = usage.record({ type: 'custom', customType, data });
    if (metrics) emit({ type: 'metrics', metrics });
  });
  const modeTools = clock?.tools ?? (review ? [review.tool] : []);
  const recovery = streamRecovery();
  const settingsManager = sdk.SettingsManager.inMemory({
    transport: 'auto', cacheWarming: 'off', retry: { enabled: false, maxRetries: 1, baseDelayMs: 800 },
  });
  const roots = [cwd, ...addDirs];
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
  const legacy = file ? !hasDeskPreamble(history) : !groups.shell && !procedure;
  const router = routerDefinition(groups, legacy);
  const deferred = deferredPrompt(groups, legacy);
  const tools = [router.name, ...Object.values(groups).flat()];
  const memory = contextTool(history, data => log('fold', data));
  const resources = resourceTools(cwd, approve);
  let required = [];
  let active = new Set([router.name]);
  let append = '';
  let systemPrompt = '';
  let reads = [];
  let retryPending = false;
  const reportContext = () => emit({ type: 'turn_context', context: {
    append, systemPrompt, servers: [], resources: [...reads], activeTools: [...active], availableTools: tools,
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
    noThemes: true, noPromptTemplates: true, appendSystemPrompt: [], systemPrompt: legacy ? '' : deskPreamble,
    extensionFactories: [pi => {
      enable = (names, notify = true) => {
        if (!names.length) return;
        const next = new Set([...active, ...names]);
        if ([...next].some(name => !tools.includes(name))) throw Error('Tool unavailable');
        if (next.size === active.size) return;
        pi.setActiveTools([...next]);
        active = next;
        if (notify) reportContext();
      };
      if (groups.shell && sdk.createBashToolDefinition) {
        pi.registerTool(withLineSelection(sdk.createBashToolDefinition(cwd)));
      }
      pi.registerTool({ ...router, prepareLoadout: deferred.prepareLoadout, async execute(_id, input) {
        if (!Array.isArray(input.groups) || !input.groups.length || input.groups.some(key => !Object.hasOwn(groups, key))) {
          throw Error('Select an available group.');
        }
        const names = [...new Set(input.groups.flatMap(key => groups[key]))];
        enable(names);
        return { content: [{ type: 'text', text: 'Available: ' + names.join(', ') }], details: { enabledTools: names } };
      } });
      for (const tool of [...modeTools, ...resources, memory.tool, ...(mediaRuntime?.tools ?? [])]) pi.registerTool(tool);
      pi.on('session_shutdown', () => mediaRuntime?.clear());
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
        deferred.apply(event.systemPromptOptions);
        // Keep dynamic mode instructions separate from the conversation preamble.
        event.systemPromptOptions.appendSystemPrompt = [
          mode === 'plan' ? 'Read and plan only. Do not make changes.' : '',
          modeInstructions(plan),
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
        const policy = resultPolicy(event);
        if (!policy) return;
        // Make retrieval available in the very next request. No tool call,
        // network fetch, extra model, or local file is needed to load it.
        const details = { ...event.details, deskResult: policy };
        if ((policy === 'page' || policy === 'match') && !active.has(memory.tool.name)) {
          enable([memory.tool.name]);
          details.deskContextAdded = true;
        }
        if (policy === 'match') details.deskMatch = event.input.match;
        return { details };
      });
      pi.on('tool_call', async event => {
        if (!active.has(event.toolName)) return { block: true, reason: 'Load the tool first.' };
        if ([router.name, memory.tool.name, ...resources.map(tool => tool.name), ...modeTools.map(tool => tool.name)].includes(event.toolName)) return;
        try {
          const action = toolPolicy(roots, mode, event.toolName, event.input);
          if (action === 'allow' || (action === 'ask' && await approve(event))) return;
        } catch {}
        return { block: true, reason: 'Workspace permission denied' };
      });
    }],
  });
  await resourceLoader.reload();
  if (resourceLoader.getExtensions().errors.length) throw Error('extensions');
  const { session } = await sdk.createAgentSession({
    cwd, agentDir, modelRuntime, model, thinkingLevel: plan.thinkingLevel, resourceLoader, sessionManager, settingsManager, tools,
  });
  try {
    await session.bindExtensions({});
    active = sessionTools(groups, session.messages, legacy);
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
    return { session, clock, begin, recovery, enable: names => enable(names) };
  } catch (error) {
    session.dispose();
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
  const release = tab => {
    const entry = sessions.get(tab);
    if (!entry) return;
    clearTimeout(entry.timeout);
    entry.session.dispose();
    sessions.delete(tab);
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
    const { tab, turn, prompt, images, ...options } = message;
    const emit = event => send({ type: 'event', tab, turn, event });
    const current = { pending: new Map(), cancelled: false, turn, emit };
    turns.set(tab, current);
    const approve = event => new Promise(resolve => {
      if (current.cancelled) return resolve(false);
      const requestId = randomUUID();
      const profiles = event.toolName === 'video_view' ? event.profiles : undefined;
      const size = profiles && (event.input.size < 1048576
        ? Math.ceil(event.input.size / 1024) + ' KiB' : (event.input.size / 1048576).toFixed(1) + ' MiB');
      const choices = profiles
        ? profiles.map(name => ({ optionId: 'video:' + name, name: name + ' 계정으로 등록', kind: 'allow_once' }))
        : [{ optionId: 'once', name: '이번만 허용', kind: 'allow_once' }];
      current.pending.set(requestId, option => {
        const match = choices.find(c => c.optionId === option);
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
        options.effort, options.multiAgentEffort, options.persistentBudget]);
      const cached = sessions.get(tab);
      if (cached && cached.key !== key) release(tab);
      if (!sessions.has(tab)) {
        const chat = await openChat(sdk, runtime, { ...options, agentDir, mediaEntry },
          event => turns.get(tab)?.approve(event) ?? false, event => turns.get(tab)?.emit(event));
        sessions.set(tab, { key, ...chat });
      }
      const entry = sessions.get(tab);
      clearTimeout(entry.timeout);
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
      const entry = sessions.get(tab);
      if (current.cancelled || result) release(tab);
      else if (entry) entry.timeout = setTimeout(() => release(tab), 60000);
      turns.delete(tab);
      send({ type: 'done', tab, turn, result: current.cancelled ? 'cancelled' : result });
    }
  };
  const shutdown = () => { for (const tab of sessions.keys()) release(tab); process.exit(0); };
  process.once('disconnect', shutdown);
  process.once('SIGTERM', shutdown);
  process.on('message', message => {
    const current = turns.get(message.tab);
    if (message.type === 'init') init(message).catch(() => send({ type: 'failed' }));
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
      else void run(message);
    }
    if (message.type === 'release' && !current) release(message.tab);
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
  const { buildSystemPrompt } = await import(pathToFileURL(path.join(path.dirname(process.argv[3]), 'core/system-prompt.js')).href);
  const { cwd, addDirs, model, effort, mode, piHarness } = JSON.parse(process.argv[4]);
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
    cwd, model: { id: model.value, name: model.label, provider },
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
