import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const version = '2025-03-26';
const initialize = { protocolVersion: version, capabilities: {}, clientInfo: { name: 'agy-desk-pi', version: '1' } };
const result = (details) => ({ content: [{ type: 'text', text: JSON.stringify(details) }], details });

function secretRedactor(servers) {
  const secrets = new Set();
  for (const { http, stdio } of servers) {
    for (const [name, value] of [...Object.entries(http?.headers ?? {}), ...Object.entries(stdio?.env ?? {})]) {
      if (typeof value !== 'string' || !value.trim()) continue;
      const bearer = value.match(/^\s*Bearer\s+(\S+)/i);
      if (bearer) secrets.add(bearer[1]);
      if (bearer || /authorization|token|secret|api[-_]?key|key|password|passwd|auth|bearer/i.test(name)) {
        secrets.add(value.trim());
      }
    }
  }
  const ordered = [...secrets].sort((a, b) => b.length - a.length);
  return function redactSecrets(text) {
    for (const secret of ordered) text = text.replaceAll(secret, '[REDACTED]');
    return text;
  };
}

// A caller may be waiting for a shared handshake or approval, not just I/O.
function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function unwrap(message) {
  if (message.error) {
    const { message: text, data, code } = message.error;
    throw Object.assign(new Error(data == null ? text : text + ': ' + JSON.stringify(data)), { code });
  }
  return message.result;
}

// Consume only the POST response. Closing the iterator cancels an open SSE body.
async function readEvent(body, id, signal) {
  let buffer = '';
  for await (const chunk of body.pipeThrough(new TextDecoderStream(), { signal })) {
    buffer += chunk;
    let boundary;
    while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
      const event = buffer.slice(0, boundary.index);
      buffer = buffer.slice(boundary.index + boundary[0].length);
      const data = event.split(/\r?\n/).filter(line => line.startsWith('data:'))
        .map(line => line.slice(5)).join('\n');
      if (!data) continue;
      const message = JSON.parse(data);
      if (message.id === id) return message;
    }
  }
  throw new Error('MCP stream closed without a matching response');
}

function httpClient(config, timeout) {
  const lifetime = new AbortController();
  let session, initializing, generation = 0, sequence = 0;
  async function post(method, params, callSignal, notification = false) {
    const id = notification ? undefined : ++sequence;
    const headers = new Headers(config.headers);
    headers.set('Content-Type', 'application/json');
    headers.set('Accept', 'application/json, text/event-stream');
    if (session) headers.set('Mcp-Session-Id', session);
    if (method !== 'initialize') headers.set('MCP-Protocol-Version', version);
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(timeout), callSignal]);
    const response = await fetch(config.url, {
      method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw Object.assign(new Error(`MCP HTTP ${response.status}`), { status: response.status });
    }
    if (notification) {
      await response.body?.cancel();
      return;
    }
    const message = response.headers.get('content-type')?.includes('text/event-stream')
      ? await readEvent(response.body, id, signal) : await response.json();
    const value = unwrap(message);
    if (message.id !== id) throw new Error('Mismatched MCP response ID');
    if (method === 'initialize') session = response.headers.get('mcp-session-id');
    return value;
  }

  function start(signal) {
    return initializing ??= (async () => {
      session = undefined;
      await post('initialize', initialize, signal);
      await post('notifications/initialized', {}, signal, true);
      generation++;
    })().finally(() => { initializing = undefined; });
  }

  return {
    start,
    async request(method, params, signal) {
      if (initializing) await abortable(initializing, signal);
      const before = generation;
      const hadSessionId = Boolean(session);
      try {
        return await post(method, params, signal);
      } catch (error) {
        const expired = error.status === 404 || error.status === 400 ||
          (error.code === -32000 && /not initialized/i.test(error.message));
        if (!hadSessionId || !expired) throw error;
        // A slower concurrent failure may arrive after the new handshake finished.
        if (generation === before) await abortable(start(signal), signal);
        return post(method, params, signal);
      }
    },
    close: () => lifetime.abort(),
  };
}

function stdioClient(config, timeout, cwd, redactSecrets, disconnected) {
  const child = spawn(config.command, config.args, {
    cwd: config.cwd ?? cwd, env: { ...process.env, ...config.env }, stdio: 'pipe',
  });
  const pending = new Map();
  let sequence = 0, stderr = '', failure;
  child.stderr.setEncoding('utf8').on('data', chunk => {
    stderr = redactSecrets(stderr + chunk).slice(-8192);
  });
  const closed = new Promise(resolve => child.once('close', resolve));
  function fail(error) {
    failure ??= error;
    for (const finish of pending.values()) finish(error);
    disconnected();
  }
  child.once('error', fail);
  child.stdin.on('error', fail);
  child.once('close', code => fail(new Error(`MCP exited (${code}): ${stderr}`)));
  createInterface({ input: child.stdout }).on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (!message.method) pending.get(message.id)?.(null, message);
  });

  async function request(method, params, signal, notification = false) {
    signal.throwIfAborted();
    if (failure) throw failure;
    const id = notification ? undefined : ++sequence;
    const line = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    if (notification) return void child.stdin.write(line);
    const message = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error(`MCP timeout: ${method}`)), timeout);
      const abort = () => finish(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      function finish(error, value) {
        signal.removeEventListener('abort', abort);
        clearTimeout(timer);
        pending.delete(id);
        if (error) reject(error);
        else resolve(value);
      }
      pending.set(id, finish);
      child.stdin.write(line);
    });
    return unwrap(message);
  }
  return {
    request,
    async start(signal) {
      await request('initialize', initialize, signal);
      await request('notifications/initialized', {}, signal, true);
    },
    async close() {
      fail(new Error('MCP disposed'));
      child.stdin.end();
      const timer = setTimeout(() => child.kill('SIGKILL'), 1000);
      await closed;
      clearTimeout(timer);
    },
  };
}

async function list(client, signal) {
  const tools = [];
  let cursor;
  do {
    const page = await client.request('tools/list', { cursor }, signal);
    tools.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor);
  return tools;
}

function search(entries, query) {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  return entries.flatMap(({ config, tools }) => tools.map(({ name, description = '' }) => {
    const score = terms.reduce((sum, word) => sum +
      (name.toLowerCase() === word ? 10 : name.toLowerCase().includes(word) ? 5 : 0) +
      (description.toLowerCase().includes(word) ? 2 : 0) +
      (config.name.toLowerCase().includes(word) ? 1 : 0), 0);
    return { server: config.name, name, description, score };
  })).filter(item => !terms.length || item.score).sort((a, b) => b.score - a.score);
}

export function createPiMcpRuntime(servers, opts = {}) {
  const timeout = opts.requestTimeoutMs ?? 900_000;
  const entries = servers.map(config => ({ config, tools: [], inFlight: 0, lastUsed: 0 }));
  const internal = entries.filter(entry => entry.config.internalOrchestrator);
  const external = entries.filter(entry => !entry.config.internalOrchestrator);
  const redactSecrets = secretRedactor(servers);
  const lifetime = new AbortController();
  const closing = new Set();
  let disposed = false;

  async function execute(callSignal, action) {
    const signal = AbortSignal.any([lifetime.signal, callSignal, opts.getTurnSignal?.()].filter(Boolean));
    try {
      signal.throwIfAborted();
      return await action(signal);
    } catch (error) {
      const safe = new Error(redactSecrets(String(error?.message ?? error)));
      if (signal.aborted) safe.name = 'AbortError';
      throw safe;
    }
  }

  async function disconnect(entry) {
    const client = entry.client;
    entry.client = entry.ready = undefined;
    if (!client) return;
    const done = client.close();
    if (done) {
      closing.add(done);
      try { await done; } finally { closing.delete(done); }
    }
  }

  async function connect(entry, signal) {
    const { config } = entry;
    const client = config.http ? httpClient(config.http, timeout)
      : stdioClient(config.stdio, timeout, opts.cwd, redactSecrets, () => {
        if (entry.client === client) void disconnect(entry);
      });
    entry.client = client;
    try {
      await client.start(signal);
      entry.tools = await list(client, signal);
      return client;
    } catch (error) {
      if (entry.client === client) await disconnect(entry);
      throw error;
    }
  }

  async function use(entry, signal, action) {
    if (disposed) throw new Error('MCP disposed');
    entry.inFlight++;
    try {
      signal.throwIfAborted();
      const client = await abortable(entry.ready ??= connect(entry, signal), signal);
      signal.throwIfAborted();
      return await action(client);
    } finally {
      entry.lastUsed = Date.now();
      entry.inFlight--;
    }
  }

  const timer = setInterval(() => {
    for (const entry of entries) {
      const idle = entry.config.idleTimeoutMs ?? 600_000;
      if (entry.client && idle && !entry.inFlight && Date.now() - entry.lastUsed >= idle)
        void disconnect(entry);
    }
  }, 30_000).unref();

  async function call(entry, client, name, args, signal) {
    if (!entry.tools.some(tool => tool.name === name)) throw new Error(`Unknown tool: ${name}`);
    if (!entry.config.internalOrchestrator && opts.approve &&
        !await abortable(Promise.resolve(opts.approve({ server: entry.config.name, tool: name, args })), signal))
      throw new Error(`MCP approval denied: ${name}`);
    if (disposed) throw new Error('MCP disposed');
    const response = await client.request('tools/call', { name, arguments: args }, signal);
    if (response.isError) throw new Error(response.content?.map(c => c.text).join('\n') || 'MCP tool failed');
    if (entry.config.internalOrchestrator && name === 'load_orchestrator_tools') {
      const tools = await list(client, signal);
      const added = tools.some(tool => !entry.tools.some(old => old.name === tool.name));
      if (added) {
        entry.tools = tools;
        opts.onToolsChanged?.(directTools());
      }
    }
    return { content: response.content, details: response };
  }

  function directTools() {
    return internal.flatMap(entry => entry.tools.map(tool => ({
      name: tool.name, label: tool.title ?? tool.name, description: tool.description ?? '',
      parameters: tool.inputSchema ?? { type: 'object', properties: {} },
      execute: (_, args = {}, callSignal) => execute(callSignal, signal =>
        use(entry, signal, client => call(entry, client, tool.name, args, signal))),
    })));
  }

  const proxyTool = external.length ? {
    name: 'mcp', label: 'MCP',
    description: 'List MCP servers with {}. Search tools with search, optionally scoped by server. Set server and connect:true to list tools, describe to read a schema, or tool and args to execute.',
    parameters: {
      type: 'object', properties: {
        server: { type: 'string', enum: external.map(e => e.config.name) },
        search: { type: 'string' }, describe: { type: 'string' }, connect: { type: 'boolean' },
        tool: { type: 'string' }, args: { type: 'object', additionalProperties: true },
      },
    },
    execute: (_, input = {}, callSignal) => execute(callSignal, async signal => {
      const { server, search: query, describe, connect, tool, args = {} } = input;
      if (disposed) throw new Error('MCP disposed');
      const targets = external.filter(e => !server || e.config.name === server);
      if (!targets.length) throw new Error(`Unknown server: ${server}`);
      if (query !== undefined || connect || server && !tool && !describe) {
        await Promise.all(targets.map(e => use(e, signal, () => {})));
        return result(search(targets, query ?? ''));
      }
      if (!describe && !tool) return result(targets.map(e => e.config.name));
      if (targets.length !== 1) throw new Error('Specify an MCP server');
      const entry = targets[0];
      return use(entry, signal, client => {
        if (tool) return call(entry, client, tool, args, signal);
        const metadata = entry.tools.find(t => t.name === describe);
        if (!metadata) throw new Error(`Unknown tool: ${describe}`);
        return result(metadata);
      });
    }),
  } : null;

  return {
    init: callSignal => execute(callSignal, async signal => {
      await Promise.all(internal.map(e => use(e, signal, () => {})));
      return { directTools: directTools(), proxyTool, serverNames: servers.map(s => s.name) };
    }),
    isInternalTool: name => internal.some(e => e.tools.some(t => t.name === name)),
    async dispose() {
      disposed = true;
      lifetime.abort(new Error('MCP disposed'));
      clearInterval(timer);
      await Promise.allSettled([...entries.map(disconnect), ...closing]);
    },
  };
}
