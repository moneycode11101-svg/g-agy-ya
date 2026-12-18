import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createServer } from 'node:net';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { PiUsage } from './usage.ts';
import { isSubscriptionModel, loadSubscriptionModels, provider } from './catalog.mjs';
import { createClock, createReview, modeInstructions, reasoningPayload, reasoningPlan } from './reasoning.mjs';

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
    if (item?.type === 'function_call' && media.includes(item.name) &&
        typeof item.call_id === 'string' && typeof item.arguments === 'string') {
      calls.set(item.call_id, item);
    }
  }
  if (calls.size < 2) return payload;
  const latest = new Map();
  let input;
  for (let i = payload.input.length - 1; i >= 0; i--) {
    const item = payload.input[i];
    if (item?.role === 'user') latest.clear();
    if (item?.type !== 'function_call_output' || !Array.isArray(item.output)) continue;
    const call = calls.get(item.call_id);
    if (!call) continue;
    const kind = call.name === 'audio_read' ? 'input_audio' : 'input_image';
    if (!item.output.some(part => part?.type === kind)) continue;
    const key = call.name + ':' + call.arguments;
    const next = latest.get(key);
    if (next && next.call_id !== item.call_id && isDeepStrictEqual(item.output, next.output)) {
      input ??= payload.input.slice();
      input[i] = { ...item, output: 'Identical media included in the later ' + call.name + ' result.' };
    } else {
      latest.set(key, item);
    }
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
    const tools = video ? (sound ? media : ['video_read']) : audio ? ['audio_read'] : ['read'];
    files.push({ path: local ? path.relative(cwd, real) : real, tools });
  }
  const prompt = files.length ? [message.prompt, '[첨부 파일] ' + JSON.stringify(files)].filter(Boolean).join('\n\n') : message.prompt;
  return { prompt, images };
}

export async function openChat(sdk, modelRuntime, options, approve, emit) {
  const { cwd, agentDir, id, dir, file, mediaEntry, modelId, mode, addDirs } = options;
  const model = modelRuntime.getModel(provider, modelId);
  if (!isSubscriptionModel(model) || model.id !== modelId) throw Error('model');
  const plan = reasoningPlan(model, options);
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
  const settingsManager = sdk.SettingsManager.inMemory({ transport: 'auto', cacheWarming: 'off', retry: { enabled: false } });
  const roots = [cwd, ...addDirs];
  const tools = [...readonly, ...modeTools.map(tool => tool.name)];
  if (mediaEntry) tools.push('video_read', ...(modelId === 'gpt-6.3-astra' ? ['audio_read'] : []));
  if (['auto', 'turbo', 'accept-edits'].includes(mode)) tools.push(...editing, 'bash');
  const resourceLoader = new sdk.DefaultResourceLoader({
    cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noContextFiles: true,
    noThemes: true, noPromptTemplates: true, additionalExtensionPaths: mediaEntry ? [mediaEntry] : [],
    systemPrompt: 'You are a coding assistant in a local workspace. Use the enabled tools when needed. ' +
      'Respect the user’s language and scope. Ask before destructive actions. Working directory: ' + cwd +
      (mode === 'plan' ? '\nPlan only. Do not modify anything.' : ''),
    extensionFactories: [pi => {
      for (const tool of modeTools) pi.registerTool(tool);
      pi.on('before_agent_start', event => {
        clock?.begin();
        review?.begin();
        const extra = modeInstructions(plan);
        if (extra) return { systemPrompt: event.systemPrompt + '\n\n' + extra };
      });
      pi.on('before_provider_request', event => {
        const payload = mediaEntry ? trimDuplicateMedia(event.payload) : event.payload;
        if (payload?.model !== modelId || !Array.isArray(payload.input)) return payload;
        return reasoningPayload(payload, plan, clock);
      });
      pi.on('tool_call', async event => {
        if (modeTools.some(tool => tool.name === event.toolName)) return;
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
    session.setActiveToolsByName(tools);
    const active = session.getActiveToolNames();
    if (tools.some(name => !active.includes(name)) || active.some(name => !tools.includes(name))) throw Error('extensions');
    if (session.thinkingLevel !== plan.thinkingLevel) throw Error('effort');
    if (file) for (const row of sessionManager.getBranch()) usage.record(row);
    const { enabled, reserveTokens } = settingsManager.getCompactionSettings(model);
    const limits = { size: model.contextWindow, reserve: reserveTokens, enabled, model: modelId };
    const context = data => {
      const customType = 'desk.pi.context';
      sessionManager.appendCustomEntry(customType, data);
      const metrics = usage.record({ type: 'custom', customType, data });
      if (metrics) emit({ type: 'metrics', metrics });
    };
    if (Object.entries(limits).some(([key, value]) => usage.limits?.[key] !== value)) context(limits);
    let opened = Boolean(file);
    session.subscribe(event => {
      if (event.type === 'message_update') {
        const part = event.assistantMessageEvent;
        if (part.type === 'text_delta' || part.type === 'thinking_delta') emit({ type: part.type, delta: part.delta });
      } else if (event.type === 'tool_execution_start') {
        emit({ type: 'tool_use', tool: { id: event.toolCallId, name: event.toolName,
          argsSummary: summary(event.args), status: 'running', startedAt: Date.now() } });
      } else if (event.type === 'tool_execution_end') {
        const output = event.result?.content?.filter(item => item.type === 'text').map(item => item.text).join('\n') ?? '';
        emit({ type: 'tool_result', toolId: event.toolCallId, isError: event.isError, output: output.slice(0, 4000) });
      } else if (event.type === 'message_end') {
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
    return { session, clock };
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
      current.pending.set(requestId, resolve);
      emit({ type: 'permission_request', request: {
        requestId, toolName: event.toolName, title: 'Pi · ' + event.toolName + ' 실행 허용',
        argsSummary: summary(event.input), rawInput: JSON.stringify(event.input, null, 2).slice(0, 50000),
        options: [{ optionId: 'once', name: '이번만 허용', kind: 'allow_once' }, { optionId: 'deny', name: '거절', kind: 'reject_once' }],
      } });
    });
    current.approve = approve;
    let result;
    try {
      if (/^\/compact(?:\s|$)/.test(prompt) && images?.length) throw Error('compact');
      current.prepare = value => prepareInput(value, options, mediaEntry);
      const input = current.prepare(message);
      const key = JSON.stringify([options.id, options.cwd, options.addDirs, options.mode, options.modelId,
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
  process.on('disconnect', () => process.exit(0));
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
        return current.session.steer(input.prompt, input.images);
      }).then(() => {
        if (turns.get(message.tab) === current) sessions.get(message.tab)?.clock?.wake();
        reply(true);
      }, () => reply(false));
    }
    if (message.type === 'answer') {
      current?.pending.get(message.requestId)?.(message.allow);
      current?.pending.delete(message.requestId);
    }
    if (message.type === 'cancel' && current) {
      current.cancelled = true;
      for (const resolve of current.pending.values()) resolve(false);
      current.session?.abortCompaction();
      void current.session?.abort();
    }
  });
}

if (process.send && path.resolve(process.argv[1]) === import.meta.filename) startWorker();
