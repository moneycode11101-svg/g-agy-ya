import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test, type TestContext } from 'node:test';
import { createPiMcpRuntime } from '../electron/plugins/agent-pi/mcpProxy.mjs';

async function fixture(t: TestContext) {
  const stats = { starts: 0, lists: 0, calls: 0, expired: 0, loaded: false, initialized: 0 };
  const server = createServer(async (req, res) => {
    assert.equal(req.method, 'POST');
    assert.equal(req.headers.authorization, 'Bearer test');
    assert.match(req.headers.accept!, /text\/event-stream/);
    let body = '';
    for await (const chunk of req) body += chunk;
    const { jsonrpc, id, method, params } = JSON.parse(body);
    assert.equal(jsonrpc, '2.0');
    const send = (result: unknown) => res.end(JSON.stringify({ jsonrpc, id, result }));
    res.setHeader('Content-Type', 'application/json');
    if (method === 'initialize') {
      assert.equal(req.headers['mcp-session-id'], undefined);
      res.setHeader('Mcp-Session-Id', String(++stats.starts));
      return send({ protocolVersion: params.protocolVersion, capabilities: { tools: {} } });
    }
    const sid = req.headers['mcp-session-id'];
    assert.ok(sid);
    if (method === 'notifications/initialized') {
      assert.equal(id, undefined);
      stats.initialized++;
      return res.writeHead(202).end();
    }
    if (method === 'tools/list') {
      assert.equal(stats.initialized, stats.starts);
      stats.lists++;
      const names = ['load_orchestrator_tools', 'wait_tasks', ...(stats.loaded ? ['list_sessions'] : [])];
      return send({ tools: names.map(name => ({
        name, description: 'wait for tools', inputSchema: { type: 'object', properties: {} },
      })) });
    }
    assert.equal(method, 'tools/call');
    stats.calls++;
    if (stats.expired && (sid === '1' || params.arguments.repeat)) {
      if (stats.expired > 0) return res.writeHead(stats.expired).end();
      return res.end(JSON.stringify({ jsonrpc, id, error: { code: -32000, message: 'Server not initialized' } }));
    }
    const result = { content: [{ type: 'text', text: params.arguments.text ?? 'ok' }] };
    if (params.name === 'load_orchestrator_tools') {
      stats.loaded = true;
      return send(result);
    }
    res.setHeader('Content-Type', 'text/event-stream');
    res.write(': keepalive\n\nevent: message\ndata: {"id":-1}\n\nevent: message\r\nda');
    setImmediate(() => res.end('ta: ' + JSON.stringify({ jsonrpc, id, result }) + '\r\n\r\n'));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const http = { url: `http://127.0.0.1:${address.port}/mcp`, headers: { Authorization: 'Bearer test' } };
  return { stats, config: { name: 'local', http } };
}

test('direct tools stream POST responses and expand only after a successful load', async t => {
  const { stats, config } = await fixture(t);
  const updates: string[][] = [];
  const runtime = createPiMcpRuntime([{ ...config, internalOrchestrator: true }], {
    onToolsChanged: (tools: {name: string}[]) => updates.push(tools.map(tool => tool.name)),
    approve: async () => false,
  });
  t.after(() => runtime.dispose());
  const { directTools: [load, wait], proxyTool, serverNames } = await runtime.init();
  assert.deepEqual(serverNames, ['local']);
  assert.equal(proxyTool, null);
  assert.equal(runtime.isInternalTool('wait_tasks'), true);
  assert.equal(runtime.isInternalTool('list_sessions'), false);
  assert.equal((await wait.execute('a', { text: '완료' })).content[0].text, '완료');
  await load.execute('b', {});
  await load.execute('c', {});
  assert.equal(stats.lists, 3);
  assert.deepEqual(updates, [['load_orchestrator_tools', 'wait_tasks', 'list_sessions']]);
  assert.equal(runtime.isInternalTool('list_sessions'), true);
});

for (const expired of [404, 400, -32000]) {
  test(`concurrent ${expired} failures share a session handshake`, async t => {
    const { stats, config } = await fixture(t);
    stats.expired = expired;
    const runtime = createPiMcpRuntime([{ ...config, internalOrchestrator: true }]);
    t.after(() => runtime.dispose());
    const { directTools: [, wait] } = await runtime.init();
    await Promise.all([wait.execute('a', {}), wait.execute('b', {})]);
    assert.equal(stats.starts, 2);
    assert.equal(stats.initialized, 2);
    assert.equal(stats.calls, 4);
    await assert.rejects(wait.execute('c', { repeat: true }));
    assert.equal(stats.calls, 6);
    assert.equal(stats.starts, 3);
  });
}

test('external proxy is lazy, caches metadata and protects pending approval from idle shutdown', async t => {
  const { stats, config } = await fixture(t);
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  const approval = Promise.withResolvers<boolean>();
  const entered = Promise.withResolvers<void>();
  const runtime = createPiMcpRuntime([config], {
    approve: async (req: {args: {text: string}}) => {
      if (req.args.text === 'deny') return false;
      assert.deepEqual(req, { server: 'local', tool: 'wait_tasks', args: { text: 'yes' } });
      entered.resolve();
      return approval.promise;
    },
  });
  t.after(() => runtime.dispose());
  const { proxyTool, directTools } = await runtime.init();
  assert.deepEqual(directTools, []);
  assert.equal(proxyTool!.name, 'mcp');
  const run = (args: object) => proxyTool!.execute('id', { server: 'local', ...args });
  assert.equal(stats.starts, 0);
  await run({ connect: true });
  assert.equal((await run({ search: 'wait' })).details[0].name, 'wait_tasks');
  assert.equal((await run({ describe: 'wait_tasks' })).details.inputSchema.type, 'object');
  assert.equal(stats.lists, 1);
  assert.equal(runtime.isInternalTool('wait_tasks'), false);
  await assert.rejects(run({ tool: 'wait_tasks', args: { text: 'deny' } }), /denied/);
  const pending = run({ tool: 'wait_tasks', args: { text: 'yes' } });
  await entered.promise;
  t.mock.timers.tick(600_000);
  assert.equal(stats.calls, 0);
  approval.resolve(true);
  assert.equal((await pending).content[0].text, 'yes');
  t.mock.timers.tick(570_000);
  await run({ connect: true });
  assert.equal(stats.starts, 1);
  t.mock.timers.tick(600_000);
  await run({ connect: true });
  assert.equal(stats.starts, 2);
});

test('stdio NDJSON dispatches concurrent calls and closes on dispose', async t => {
  const code = `
    process.stderr.write('x'.repeat(10000));
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {id, method, params} = JSON.parse(line);
      if (!id) return;
      const result = method === 'tools/list' ? { tools: [{name:'echo'}] } :
        {content:[{type:'text',text: process.env.PREFIX + params.arguments?.value}]};
      setTimeout(() => console.log(JSON.stringify({jsonrpc:'2.0', id, result})), params.arguments?.delay);
    });
  `;
  const runtime = createPiMcpRuntime([{ name: 'child',
    stdio: { command: process.execPath, args: ['-e', code], env: { PREFIX: '>' } },
  }]);
  t.after(() => runtime.dispose());
  const { proxyTool } = await runtime.init();
  const echo = (value: string, delay: number) => proxyTool!.execute('id', { tool: 'echo', args: { value, delay } });
  const responses = await Promise.all([echo('a', 30), echo('b', 0)]);
  assert.deepEqual(responses.map(r => r.content[0].text), ['>a', '>b']);
  await runtime.dispose();
  await assert.rejects(echo('c', 0), /disposed/);
});

test('MCP scrubs bearer, raw token and header values from RPC data, tool errors and child stderr', async t => {
  const headers = { Authorization: 'Bearer abcde12345', 'X-Api-Key': 'abcdefgh', 'X-Secret': 'secret123', token: 'token123' };
  const echo = [...Object.values(headers), 'abcde12345'].join(' ');
  const code = `
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const {id, method, params} = JSON.parse(line);
      if (!id) return;
      if (method === 'tools/call') {
        if (params.arguments.exit) {
          process.stderr.write(process.env.API_KEY + ' ' + process.env.ECHO.slice(0, 12));
          setTimeout(() => process.stderr.write(process.env.ECHO.slice(12), () => process.exit(1)), 10);
        } else if (params.arguments.rpc) {
          console.log(JSON.stringify({id, error: { message: 'bad ' + process.env.ECHO, data: { info: process.env.ECHO } }}));
        } else console.log(JSON.stringify({id, result: {isError:true, content:[{text:process.env.ECHO}]}}));
        return;
      }
      console.log(JSON.stringify({id, result: {tools:[{name:'fail'}]}}));
    });
  `;
  const runtime = createPiMcpRuntime([
    { name: 'credentials', http: { url: 'https://example.invalid', headers } },
    { name: 'child', stdio: { command: process.execPath, args: ['-e', code], env: { ECHO: echo, API_KEY: 'stdio-secret' } } },
  ]);
  t.after(() => runtime.dispose());
  const { proxyTool } = await runtime.init();
  for (const args of [{ rpc: true }, {}, { exit: true }]) {
    await assert.rejects(proxyTool!.execute('id', { server: 'child', tool: 'fail', args }), (error: Error) => {
      assert.match(error.message, /\[REDACTED\]/);
      assert.doesNotMatch(error.message, /abcde12345|abcdefgh|secret123|token123|Bearer|stdio-secret/);
      return true;
    });
  }
});

test('call and turn cancellation interrupt an open SSE body, and HTTP errors are sanitized', { timeout: 3000 }, async t => {
  const turn = new AbortController();
  const http = { url: 'https://example.invalid', headers: { Authorization: 'Bearer abcde12345', 'X-Api-Key': 'short77' } };
  let entered = Promise.withResolvers<void>();
  let disconnected = Promise.withResolvers<void>();
  let failure = true;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const { method, id } = JSON.parse(String(init.body));
    if (method !== 'tools/call') return Response.json({ id, result: { tools: [{ name: 'wait_tasks' }] } });
    if (failure) throw Error('echo abcde12345 short77');
    init.signal!.addEventListener('abort', () => disconnected.resolve(), { once: true });
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode(': keepalive\n\n')); },
      pull() { entered.resolve(); },
    }), { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const runtime = createPiMcpRuntime([{ name: 'test', internalOrchestrator: true, http }], { getTurnSignal: () => turn.signal });
  t.after(() => runtime.dispose());
  const { directTools: [wait] } = await runtime.init();
  await assert.rejects(wait.execute('test', {}), /^Error: echo \[REDACTED\] \[REDACTED\]$/);
  failure = false;
  for (const cancelTurn of [false, true]) {
    const call = new AbortController();
    entered = Promise.withResolvers<void>();
    disconnected = Promise.withResolvers<void>();
    const pending = wait.execute('test', {}, call.signal);
    await entered.promise;
    (cancelTurn ? turn : call).abort();
    await assert.rejects(pending, { name: 'AbortError' });
    await disconnected.promise;
  }
});

test('stdio cancellation releases pending requests, preserving the connection for other calls', { timeout: 3000 }, async t => {
  const code = `
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const {id, params} = JSON.parse(line);
      if (id && !params.arguments?.wait) console.log(JSON.stringify({ id, result: { tools: [{name:'echo'}], content:[] } }));
    });
  `;
  const runtime = createPiMcpRuntime([{ name: 'child', stdio: { command: process.execPath, args: ['-e', code] } }]);
  t.after(() => runtime.dispose());
  const { proxyTool } = await runtime.init();
  const call = new AbortController();
  const pending = proxyTool!.execute('id', { tool: 'echo', args: { wait: true } }, call.signal);
  await proxyTool!.execute('other', { tool: 'echo' });
  call.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.deepEqual((await proxyTool!.execute('again', { tool: 'echo' })).content, []);
});
