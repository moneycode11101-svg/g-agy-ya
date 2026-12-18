import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';

const provider = 'openai-codex';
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

function contained(roots, file) {
  if (typeof file !== 'string' || file.startsWith('~') || file.startsWith('@')) return false;
  let check = path.resolve(roots[0], file);
  while (!fs.lstatSync(check, { throwIfNoEntry: false })) {
    if (path.dirname(check) === check) return false;
    check = path.dirname(check);
  }
  const resolved = fs.realpathSync(check);
  return roots.some(root => resolved === root || resolved.startsWith(root + path.sep));
}

function summary(input) {
  return String(input?.command || input?.path || JSON.stringify(input) || '').slice(0, 1000);
}

export function toolPolicy(roots, mode, name, input) {
  if (readonly.includes(name) || media.includes(name)) {
    return contained(roots, input.path ?? '.') ? 'allow' : 'deny';
  }
  if (!['auto', 'turbo', 'accept-edits'].includes(mode)) return 'deny';
  if (name === 'bash') return 'ask';
  if (editing.includes(name) && contained(roots, input.path)) {
    return mode === 'auto' ? 'ask' : 'allow';
  }
  return 'deny';
}

function attachments(images) {
  let total = 0;
  return (images ?? []).map(file => {
    const stat = fs.lstatSync(file);
    const mimeType = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' }[path.extname(file).toLowerCase()];
    total += stat.size;
    if (!path.isAbsolute(file) || !stat.isFile() || !mimeType || total > 20000000) throw Error('image');
    return { type: 'image', data: fs.readFileSync(file, 'base64'), mimeType };
  });
}

export async function openChat(sdk, modelRuntime, options, approve, emit) {
  const { cwd, agentDir, id, dir, file, mediaEntry, modelId, effort, mode, addDirs } = options;
  const model = modelRuntime.getModel(provider, modelId);
  if (model?.provider !== provider || model.api !== 'openai-codex-responses' ||
      model.baseUrl !== 'https://chatgpt.com/backend-api') throw Error('model');
  const settingsManager = sdk.SettingsManager.inMemory({ transport: 'auto', cacheWarming: 'off', retry: { enabled: false } });
  const roots = [cwd, ...addDirs];
  const tools = [...readonly];
  if (mediaEntry) tools.push('video_read', ...(modelId === 'gpt-6.3-astra' ? ['audio_read'] : []));
  if (['auto', 'turbo', 'accept-edits'].includes(mode)) tools.push(...editing, 'bash');
  const resourceLoader = new sdk.DefaultResourceLoader({
    cwd, agentDir, settingsManager, noExtensions: true, noSkills: true, noContextFiles: true,
    noThemes: true, noPromptTemplates: true, additionalExtensionPaths: mediaEntry ? [mediaEntry] : [],
    systemPrompt: 'You are a coding assistant in a local workspace. Use the enabled tools when needed. ' +
      'Respect the user’s language and scope. Ask before destructive actions. Working directory: ' + cwd +
      (mode === 'plan' ? '\nPlan only. Do not modify anything.' : ''),
    extensionFactories: [pi => pi.on('tool_call', async event => {
      try {
        const action = toolPolicy(roots, mode, event.toolName, event.input);
        if (action === 'allow' || (action === 'ask' && await approve(event))) return;
      } catch {}
      return { block: true, reason: 'Workspace permission denied' };
    })],
  });
  await resourceLoader.reload();
  if (resourceLoader.getExtensions().errors.length) throw Error('extensions');
  const sessionManager = file ? sdk.SessionManager.open(file, dir) : sdk.SessionManager.create(cwd, dir, { id });
  if (sessionManager.getSessionId() !== id || sessionManager.getCwd() !== cwd) throw Error('workspace');
  const { session } = await sdk.createAgentSession({
    cwd, agentDir, modelRuntime, model, thinkingLevel: effort, resourceLoader, sessionManager, settingsManager, tools,
  });
  try {
    await session.bindExtensions({});
    session.setActiveToolsByName(tools);
    const active = session.getActiveToolNames();
    if (tools.some(name => !active.includes(name)) || active.some(name => !tools.includes(name))) throw Error('extensions');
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
      } else if (event.type === 'message_end' && event.message.role === 'assistant') {
        const { input, cacheRead, cacheWrite, output } = event.message.usage;
        emit({ type: 'tokens', input, cacheRead, cacheWrite, output, size: model.contextWindow });
      } else if (event.type === 'auto_compaction_start' || event.type === 'auto_compaction_end') {
        emit({ type: 'turn_state', phase: event.type === 'auto_compaction_start' ? 'compacting' : 'compacted' });
      }
    });
    return session;
  } catch (error) {
    session.dispose();
    throw error;
  }
}

async function login(runtime, send) {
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
  let mediaEntry;
  const save = credential => new Promise((resolve, reject) => {
    const key = randomUUID();
    writes.set(key, { resolve, reject });
    send({ type: 'save', key, credential });
  });
  const init = async message => {
    sdk = await import(pathToFileURL(message.sdk).href);
    mediaEntry = message.media;
    runtime = await sdk.ModelRuntime.create({
      credentials: credentials(message.credential, save), modelsPath: null,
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
      const input = attachments(images);
      const key = JSON.stringify([options.id, options.cwd, options.addDirs, options.mode, options.modelId, options.effort]);
      const cached = sessions.get(tab);
      if (cached && cached.key !== key) release(tab);
      if (!sessions.has(tab)) {
        const session = await openChat(sdk, runtime, { ...options, agentDir, mediaEntry },
          event => turns.get(tab)?.approve(event) ?? false, event => turns.get(tab)?.emit(event));
        sessions.set(tab, { key, session });
      }
      const entry = sessions.get(tab);
      clearTimeout(entry.timeout);
      const session = entry.session;
      current.session = session;
      if (current.cancelled) return;
      emit({ type: 'opened' });
      if (/^\/compact(?:\s|$)/.test(prompt)) {
        if (!options.file) throw Error('compact');
        emit({ type: 'turn_state', phase: 'compacting' });
        try {
          await session.compact(prompt.slice(8).trim() || undefined);
          emit({ type: 'text_delta', delta: '대화 문맥을 압축했습니다.' });
        } catch {
          throw Error('compact');
        } finally {
          emit({ type: 'turn_state', phase: 'compacted' });
        }
        return;
      }
      await session.prompt(prompt, { images: input });
      const last = session.messages.at(-1);
      if (last?.stopReason === 'error') {
        result = /401|403|oauth|login|authentication|invalid_grant/i.test(last.errorMessage) ? 'login' :
          /429|usage_limit|rate limit/i.test(last.errorMessage) ? 'limit' : 'provider';
      }
    } catch (error) {
      result = ['model', 'compact', 'image', 'workspace', 'extensions', 'subscription'].includes(error?.message) ? error.message : 'runtime';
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
      Promise.resolve().then(() => current.session.steer(message.prompt, attachments(message.images))).then(() => reply(true), () => reply(false));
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
