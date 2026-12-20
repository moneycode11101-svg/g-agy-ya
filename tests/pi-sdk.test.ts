import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { PiAccounts } from '../electron/plugins/agent-pi/accounts';
import { previewPiPrompt } from '../electron/plugins/agent-pi/process';
import { PiBridge } from '../electron/plugins/agent-pi/bridge';
import { listPiSessions, loadPiSession } from '../electron/plugins/agent-pi/history';
import { discoverPi, workerEnv } from '../electron/plugins/agent-pi/runtime';
import type { AgentEvent } from '../src/shared/types';
import type { AgentSendPromptRequest } from '../src/shared/agentProtocol';

const pi = discoverPi();

test('installed Pi SDK streams tools, permissions, isolated media and restored context through worker IPC', {
  skip: !pi.sdk, timeout: 30000,
}, async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'desk-pi-sdk-')));
  const sdkUrl = pathToFileURL(pi.sdk!).href;
  const moduleDir = [path.join(path.dirname(pi.sdk!), '..', 'node_modules'), path.join(path.dirname(pi.sdk!), '../../..')]
    .find(dir => fs.existsSync(path.join(dir, '@earendil-works/pi-ai/dist/index.js')));
  assert.ok(moduleDir);
  const aiUrl = pathToFileURL(path.join(moduleDir, '@earendil-works/pi-ai/dist/index.js')).href;
  const media = pi.ffmpeg && pi.media ? pi.media : undefined;
  const trace = path.join(root, 'requests.jsonl');
  fs.mkdirSync(path.join(root, '.pi'));
  fs.writeFileSync(path.join(root, '.pi', 'APPEND_SYSTEM.md'), 'unexpected-project-prompt');
  const fakeSdk = path.join(root, 'offline.mjs');
  fs.writeFileSync(fakeSdk, `
    export * from ${JSON.stringify(sdkUrl)};
    import { ModelRuntime as Runtime } from ${JSON.stringify(sdkUrl)};
    import { createFauxCore, fauxAssistantMessage as msg, fauxToolCall as call } from ${JSON.stringify(aiUrl)};
    import { convertResponsesMessages, prepareResponsesPrompt } from ${JSON.stringify(new URL('api/openai-responses-shared.js', aiUrl).href)};
    import { appendFileSync } from 'node:fs';
    import { createHash } from 'node:crypto';
    import { getCurrentTools, getCurrentSystemPrompt } from ${JSON.stringify(new URL('utils/transcript.js', aiUrl).href)};
    export class ModelRuntime {
      static async create(options) {
        const runtime = await Runtime.create(options);
        const model = createFauxCore({tokensPerSecond: 100000});
        const inspect = async (context, opts, _, selected) => {
          const { input } = prepareResponsesPrompt(selected, context, new Set(['openai-codex']), selected.compat);
          const payload = await opts.onPayload({ model: selected.id, input, reasoning: { effort: opts.reasoning } });
          const tools = getCurrentTools(context.messages).map(t => t.name);
          return msg(JSON.stringify({
            wire: payload.reasoning.effort,
            budget: payload.input.some(x => x.role === 'developer' && typeof x.content === 'string' &&
              /^UTC [0-9]{8}T[0-9]{6} deadline [0-9]{8}T[0-9]{6}$/.test(x.content)),
            clock: tools.includes('clock_now'), review: tools.includes('delegate_review'),
            last: context.messages.at(-1).toolName,
          }));
        };
        const load = () => msg([call('load_tools', { groups: ['edit'] })], { stopReason: 'toolUse' });
        const use = (name, args) => msg([call(name, args)], { stopReason: 'toolUse' });
        let foldId;
        const responses = [
          load(),
          msg([call('write', { path: 'refused.txt', content: 'blocked' })], { stopReason: 'toolUse' }),
          msg('declined'),
          msg([call('write', { path: 'approved.txt', content: 'approved' })], { stopReason: 'toolUse' }),
          context => msg(context.messages.some(m => m.content?.[0]?.text === 'declined') ? 'resumed' : 'missing'),
          ...(${!!media} ? [
            context => {
              const text = context.messages.at(-1).content[0].text;
              const [video] = JSON.parse(text.split('[첨부 파일] ')[1]);
              return msg([...video.tools, ...video.tools].map((name, i) => call(name, { path: video.path }, {
                id: 'call_media' + i + '|fc_result' + i,
              })), { stopReason: 'toolUse' });
            },
            async (context, opts, _, model) => {
              const input = convertResponsesMessages(model, context, new Set(['openai-codex']));
              const payload = await opts.onPayload({input}, model);
              const parts = payload.input.filter(p => p.type === 'function_call_output').slice(-4);
              return msg(JSON.stringify(parts.map(item => Array.isArray(item.output) ? item.output.map(p => p.type) : item.output.startsWith('Identical media') ? 'omitted' : item.output.slice(0, 90))));
            },
          ] : []),
          msg('long prompt'),
          msg('prior summary'),
          msg('after summary'),
          msg([call('clock_now', {})], { stopReason: 'toolUse' }), inspect,
          inspect,
          msg([call('delegate_review', { question: 'test' })], { stopReason: 'toolUse' }), inspect,
          inspect,
          msg('planned'), msg('returned'), msg('independent'),
          use('load_tools', { groups: ['files', 'context'] }),
          use('read', { path: 'table.csv' }), use('read', { path: 'table.csv' }),
          use('manage_context', { action: 'list' }),
          context => {
            const listed = JSON.parse(context.messages.at(-1).content[0].text);
            foldId = listed[0].id;
            return use('manage_context', { action: 'fold', ids: [foldId] });
          },
          () => use('manage_context', { action: 'restore', ids: [foldId] }),
          msg('replayed'),
          use('read', { path: 'long-output.txt' }),
          context => {
            const value = context.messages.find(m => m.role === 'toolResult' && m.toolName === 'read').content[0].text;
            const id = value.match(/[a-f0-9]{16}/)?.[0];
            if (!id || value.includes('marked=183') || !getCurrentTools(context.messages).some(t => t.name === 'manage_context')) {
              return msg('no preview');
            }
            return use('manage_context', { action: 'page', ids: [id], query: 'marked=' });
          },
          context => msg(context.messages.at(-1).content[0].text.includes('marked=183') ? 'via page' : 'no match'),
          use('bash', { command: 'cat lookup.txt | cat', match: 'target=' }),
          context => {
            const value = context.messages.find(m => m.role === 'toolResult' && m.toolName === 'bash').content[0].text;
            const id = value.match(/[a-f0-9]{16}/)?.[0];
            if (!id || !value.includes('target=42') || value.includes('other=93')) return msg('bad selection');
            return use('manage_context', { action: 'page', ids: [id], query: 'other=' });
          },
          context => msg(context.messages.at(-1).content[0].text.includes('other=93') ? 'found both' : 'missing'),
          msg('read only'), msg('continued'),
          load(),
          use('write', { path: 'model-a.txt', content: 'a' }),
          use('write', { path: 'model-b.txt', content: 'b' }),
          msg('saved both'), msg('resumed'), msg('new field'), msg('back to default'),
          msg('plan'), msg('resume'), msg('degraded'), use('load_orchestrator_tools', { group: 'sessions' }),
          use('start_session', { title: 'offline' }), msg('expanded'),
          use('wait_tasks', {}),
        ];
        model.setResponses(responses);
        runtime.streamSimple = (selected, context, opts) => {
          const { requestTools, input } = prepareResponsesPrompt(selected, context, new Set(['openai-codex']), selected.compat);
          const wire = [...requestTools, ...input.filter(x => x.type === 'additional_tools').flatMap(x => x.tools)];
          appendFileSync(${JSON.stringify(trace)}, JSON.stringify({
            router: getCurrentTools(context.messages).find(t => t.name === 'load_tools')?.description,
            prompt: getCurrentSystemPrompt(context.messages), tools: getCurrentTools(context.messages).map(t => t.name),
            instructions: input.filter(x => x.role === 'developer').map(x => x.content).join(' '),
            tail: input.slice(-2).map(x => x.type || x.role),
            prefix: input.map(x => createHash('sha256').update(JSON.stringify(x)).digest('hex')),
            wire: wire.map(t => t.name),
            lineSelection: wire.find(t => t.name === 'bash')?.parameters?.properties?.match,
            guidelines: wire.filter(t => ['edit', 'write'].includes(t.name)).map(t => t.description).join(' '),
            reads: context.messages.filter(m => m.role === 'toolResult' && m.toolName === 'read').map(m => m.content[0].text.slice(0, 10)),
          }) + '\\n');
          return model.streamSimple(selected, context, opts);
        };
        runtime.completeSimple = async () => msg('independent', { usage: { input: 2, output: 4, cacheRead: 0, cacheWrite: 0 } });
        return runtime;
      }
    }
  `);
  const vault = new Map<string, string>();
  const accounts = new PiAccounts(path.join(root, 'profiles'), {
    isEncryptionAvailable: () => true,
    encryptString(value) { const key = randomUUID(); vault.set(key, value); return Buffer.from(key); },
    decryptString(data) { return vault.get(data.toString())!; },
  });
  const events: AgentEvent[] = [];
  const profileId = accounts.save('test', {
    accountId: 'offline', type: 'oauth', access: randomUUID(), refresh: randomUUID(), expires: Date.now() + 3600000,
  });
  const bridge = new PiBridge(accounts, event => events.push(event), async () => assert.fail(), (dir, login, credential) => {
    assert.equal(login, false);
    const child = fork(path.resolve('electron/plugins/agent-pi/worker.mjs'), [], {
      execPath: pi.node, execArgv: [], cwd: root,
      env: { ...workerEnv(pi.searchPath, dir), HOME: root },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    child.send({ type: 'init', sdk: fakeSdk, credential, media });
    return child;
  });
  t.after(() => { bridge.dispose(); fs.rmSync(root, { recursive: true, force: true }); });
  const request: AgentSendPromptRequest = {
    tabSessionId: 'studio', profileId, prompt: 'A', agyConversationId: null, cwd: root,
    mode: 'auto', model: 'gpt-6.3-astra', effort: 'medium',
  };
  const waitFor = async <K extends AgentEvent['type']>(type: K) => {
    for (let i = 0; i < 500; i++) {
      const event = events.find(e => e.type === type);
      if (event) return event as Extract<AgentEvent, { type: K }>;
      const failure = events.find(e => e.type === 'done');
      if (failure) assert.fail(failure.error ?? 'Unexpected completion');
      await delay(20);
    }
    throw new Error('Missing Pi event ' + type);
  };
  for (const [index, option] of ['deny', 'once'].entries()) {
    events.length = 0;
    const result = await bridge.send(request);
    assert.ok(result.ok, result.error);
    const { request: ask } = await waitFor('permission_request');
    assert.ok(events.some(e => e.type === 'turn_state' && e.phase === 'started'));
    assert.equal(ask.toolName, 'write');
    assert.deepEqual(ask.options?.map(o => o.optionId), ['once', 'session', 'deny']);
    assert.equal(bridge.respond('studio', ask.requestId, 'always'), false);
    assert.ok(bridge.respond('studio', ask.requestId, option));
    const done = await waitFor('done');
    assert.equal(done.exitCode, 0, done.error);
    assert.ok(events.some(e => e.type === 'metrics'));
    const { agyConversationId } = await waitFor('session_init');
    if (index) assert.equal(agyConversationId, request.agyConversationId);
    request.agyConversationId = agyConversationId;
    request.prompt = 'B';
  }
  assert.equal(fs.existsSync(path.join(root, 'refused.txt')), false);
  assert.equal(fs.readFileSync(path.join(root, 'approved.txt'), 'utf8'), 'approved');
  const history = await listPiSessions(accounts, 5);
  assert.equal(history.length, 1);
  const loaded = await loadPiSession(accounts, request.agyConversationId!);
  assert.deepEqual(loaded.messages.map(m => m.text), ['A', 'declined', 'B', 'resumed']);
  assert.equal(loaded.metrics?.invocations, 5);
  assert.equal(loaded.metrics?.lastTurnCalls, 2);
  assert.equal(loaded.metrics?.piStats?.toolCalls, 3);
  assert.equal(loaded.metrics?.piStats?.toolErrors, 1);
  assert.deepEqual(loaded.metrics?.piStats?.tools.map(tool => [tool.name, tool.count]), [['write', 2], ['load_tools', 1]]);
  const readTrace = () => fs.readFileSync(trace, 'utf8').trim().split('\n').map(s => JSON.parse(s));
  const requests = readTrace();
  assert.equal(requests.length, 5);
  const live = events.filter(e => e.type === 'turn_context' && e.context.systemPrompt);
  const last = live.at(-1);
  assert.ok(last?.type === 'turn_context');
  assert.equal(last.context.systemPrompt, requests.at(-1).prompt);
  assert.equal(loaded.messages.at(-1)?.turnContext?.systemPrompt, requests.at(-1).prompt);
  const preview = await previewPiPrompt(request, path.resolve('electron/plugins/agent-pi/worker.mjs'));
  assert.match(preview, /running inside pi/);
  assert.doesNotMatch(preview, /You are a coding assistant|<docs>/);
  assert.match(preview, /Reuse confirmed facts/);
  assert.match(preview, /output format/);
  assert.equal(preview, requests[0].prompt);
  assert.ok(preview.includes(root) && preview.includes('load_tools'));
  const core = ['bash', 'find', 'grep', 'load_tools', 'ls', 'read'];
  const editing = [...core, 'edit', 'write'].sort();
  assert.deepEqual(requests[1].tail, ['function_call', 'function_call_output']);
  assert.match(requests[1].guidelines, /Batch changes to one file/);
  assert.match(requests[1].guidelines, /only for new files or complete rewrites/);
  for (const [i, row] of requests.entries()) {
    assert.equal(row.prompt, preview);
    assert.match(row.prompt, /running inside pi/);
    assert.ok(row.prompt.includes(root));
    assert.ok(!row.prompt.includes('unexpected-project-prompt'));
    assert.deepEqual(row.tools.sort(), i === 0 ? core : editing);
    // A second user turn must not append the same tool declarations again.
    assert.deepEqual(row.wire.sort(), row.tools);
    if (i) assert.deepEqual(row.prefix.slice(0, requests[i - 1].prefix.length), requests[i - 1].prefix);
  }
  assert.equal(loaded.metrics?.autoCompactThreshold, loaded.metrics!.contextWindow - 16384);
  assert.equal(loaded.metrics?.isAutoCompactEnabled, true);
  assert.deepEqual(loaded.metrics, events.filter(e => e.type === 'metrics').at(-1)?.metrics);
  assert.equal(loaded.metrics?.recentTurns[0].invocation, 5);
  events.length = 0;
  assert.ok((await bridge.send({ ...request, prompt: '/compact' })).ok);
  assert.equal((await waitFor('done')).exitCode, 1);
  assert.ok(!events.some(e => e.type === 'turn_state' && e.phase === 'compacted'));
  assert.deepEqual((await loadPiSession(accounts, request.agyConversationId!)).metrics, loaded.metrics);
  const resumed = [...editing, ...(media ? ['audio_read', 'video_read'] : [])].sort();
  if (media) {
    const made = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=128x96:d=1',
      '-f', 'lavfi', '-i', 'sine=frequency=400:duration=1', '-c:v', 'mpeg4', '-c:a', 'aac', 'clip.mp4'], {
      cwd: root, env: { PATH: pi.searchPath, HOME: root },
    });
    assert.equal(made.status, 0);
    events.length = 0;
    assert.ok((await bridge.send({ ...request, prompt: 'C', images: [path.join(root, 'clip.mp4')] })).ok);
    const done = await waitFor('done');
    assert.equal(done.exitCode, 0, done.error);
    const tools = events.filter(event => event.type === 'tool_result');
    assert.equal(tools.length, 4);
    assert.match(readTrace()[5].prompt, /running inside pi/);
    assert.deepEqual(readTrace()[5].tools.sort(), resumed);
    assert.deepEqual(tools.filter(tool => tool.isError).map(tool => tool.output), []);
    const text = events.filter(e => e.type === 'text_delta').map(e => e.delta).join('');
    assert.deepEqual(JSON.parse(text), ['omitted', 'omitted', ['input_text', 'input_image', 'input_image'], ['input_text', 'input_audio']]);
    assert.ok(tools.every(tool => tool.output.length < 4096));
  }
  const send = async (prompt: string) => {
    events.length = 0;
    assert.ok((await bridge.send({ ...request, prompt })).ok);
    const result = await waitFor('done');
    assert.equal(result.exitCode, 0, result.error);
    const metrics = events.filter(e => e.type === 'metrics').at(-1)?.metrics;
    assert.ok(metrics);
    assert.deepEqual((await loadPiSession(accounts, request.agyConversationId!)).metrics, metrics);
    return metrics;
  };
  const before = await send('x'.repeat(82000));
  assert.deepEqual(readTrace()[5].prefix.slice(0, requests[4].prefix.length), requests[4].prefix);
  assert.deepEqual(readTrace()[5].tools.sort(), resumed);
  assert.deepEqual(readTrace()[5].wire.sort(), resumed);
  assert.equal(readTrace()[5].prompt, preview);
  const compact = await send('/compact');
  assert.deepEqual(events.filter(e => e.type === 'turn_state').map(e => e.phase), ['started', 'compacting', 'compacted']);
  assert.equal(compact.contextEstimated, true);
  assert.equal(compact.recentTurns[0].compacted, true);
  assert.ok(compact.sessionCumulative > before.sessionCumulative);
  const after = await send('resume');
  assert.equal(after.contextEstimated, false);
  assert.equal(after.recentTurns[0].cacheMiss, false);
  assert.equal(after.invocations, compact.invocations + 1);
  for (const [effort, wire, tool] of [
    ['persistent', 'disabled', 'clock_now'], ['low', 'low', ''],
    ['ultra', 'xhigh', 'delegate_review'], ['max', 'max', ''],
  ]) {
    request.effort = effort;
    await send('mode ' + effort);
    const actual = JSON.parse(events.filter(e => e.type === 'text_delta').map(e => e.delta).join(''));
    assert.deepEqual(actual, {
      wire, budget: effort === 'persistent', clock: effort === 'persistent', review: effort === 'ultra',
      ...(tool && { last: tool }),
    });
    const outputs = events.filter(e => e.type === 'tool_result');
    if (tool) {
      assert.equal(outputs.length, 1);
      assert.equal(outputs[0].isError, false, outputs[0].output);
      if (tool === 'delegate_review') assert.equal(outputs[0].output, 'independent');
    }
  }
  request.mode = 'plan';
  await send('plan without edits');
  const planning = readTrace().at(-1).tools;
  assert.match(readTrace().at(-1).prompt, /Read and plan only/);
  assert.match(readTrace().at(-1).prompt, /Reuse confirmed facts/);
  assert.ok(planning.includes('grep'));
  for (const name of ['bash', 'edit', 'write', 'clock_now', 'delegate_review']) assert.ok(!planning.includes(name));
  request.mode = 'auto';
  await send('return to auto');
  const reopened = readTrace().at(-1).tools;
  assert.doesNotMatch(readTrace().at(-1).prompt, /Read and plan only/);
  assert.ok(reopened.includes('bash') && !reopened.includes('write') && !reopened.includes('edit'));
  events.length = 0;
  assert.ok((await bridge.send({ ...request, tabSessionId: 'new-tab', agyConversationId: null, prompt: 'unrelated' })).ok);
  assert.equal((await waitFor('done')).exitCode, 0);
  assert.deepEqual(readTrace().at(-1).tools.sort(), core);
  assert.notEqual((await waitFor('session_init')).agyConversationId, request.agyConversationId);
  const source = 'id,quantity\n' + 'x,10\n'.repeat(128);
  fs.writeFileSync(path.join(root, 'table.csv'), source);
  events.length = 0;
  assert.ok((await bridge.send({ ...request, tabSessionId: 'new-tab', agyConversationId: null, prompt: 'check' })).ok);
  const end = await waitFor('done');
  assert.equal(end.exitCode, 0, end.error);
  const results = events.filter(e => e.type === 'tool_result');
  assert.deepEqual(results.filter(e => e.isError).map(e => e.output), []);
  assert.deepEqual(results.slice(1, 3).map(e => e.output), [source, source]);
  const [start, enabled, first, second, list, folded, restored] = readTrace().slice(-7);
  const full = source.slice(0, 10);
  assert.deepEqual(first.reads, [full]);
  assert.deepEqual(second.reads, [full, '[Identical']);
  assert.match(folded.reads[0], /^\[Folded /);
  assert.equal(folded.reads[1], full);
  assert.deepEqual(restored.reads, second.reads);
  assert.ok(enabled.tools.includes('grep') && enabled.tools.includes('manage_context'));
  for (const row of [enabled, first, second, list, folded, restored]) {
    assert.equal(row.prompt, start.prompt);
    assert.deepEqual(row.prefix.slice(0, enabled.prefix.length), enabled.prefix);
  }
  assert.deepEqual(restored.prefix.slice(0, list.prefix.length), list.prefix);
  fs.writeFileSync(path.join(root, 'long-output.txt'), 'p'.repeat(6700) + 'marked=183' + 'q'.repeat(6900));
  events.length = 0;
  assert.ok((await bridge.send({ ...request, tabSessionId: 'large', agyConversationId: null, prompt: 'inspect' })).ok);
  const completed = await waitFor('done');
  assert.equal(completed.exitCode, 0, completed.error);
  const [empty, previewed, paged] = readTrace().slice(-3);
  assert.deepEqual(empty.tools.sort(), core);
  assert.match(previewed.reads[0], /^\[Preview/);
  assert.ok(previewed.wire.includes('manage_context'));
  assert.deepEqual(previewed.tail, ['function_call', 'function_call_output']);
  assert.deepEqual(previewed.prefix.slice(0, empty.prefix.length), empty.prefix);
  assert.deepEqual(paged.prefix.slice(0, previewed.prefix.length), previewed.prefix);
  assert.equal(paged.prompt, empty.prompt);
  const lookup = events.filter(e => e.type === 'tool_result');
  assert.equal(lookup.length, 2);
  assert.match(lookup[1].output, /marked=183/);
  const saved = await loadPiSession(accounts, (await waitFor('session_init')).agyConversationId!);
  assert.equal(saved.messages.at(-1)?.text, 'via page');
  fs.writeFileSync(path.join(root, 'lookup.txt'), 'row\n'.repeat(260) + 'target=42\nother=93\n');
  events.length = 0;
  assert.ok((await bridge.send({ ...request, tabSessionId: 'match', agyConversationId: null, prompt: 'lookup' })).ok);
  const { request: permission } = await waitFor('permission_request');
  assert.equal(permission.toolName, 'bash');
  assert.ok(bridge.respond('match', permission.requestId, 'once'));
  const matched = await waitFor('done');
  assert.equal(matched.exitCode, 0, matched.error);
  const [opened, selected, retrieved] = readTrace().slice(-3);
  assert.ok((opened.lineSelection?.anyOf ?? [opened.lineSelection]).some((s: any) => s?.type === 'string'));
  assert.ok(selected.wire.includes('manage_context'));
  assert.deepEqual(selected.tail, ['function_call', 'function_call_output']);
  assert.deepEqual(retrieved.prefix.slice(0, selected.prefix.length), selected.prefix);
  assert.equal(opened.prompt, preview);
  const rows = events.filter(e => e.type === 'tool_result');
  assert.equal(rows.length, 2);
  assert.match(rows[0].output, /target=42\nother=93/);
  assert.match(rows[1].output, /other=93/);
  const focused = await loadPiSession(accounts, (await waitFor('session_init')).agyConversationId!);
  assert.equal(focused.messages.at(-1)?.text, 'found both');
  // A session started with a smaller, read-only tool set keeps Pi's stock
  // preamble, even if the tab later permits shell use.
  const planned = { ...request, tabSessionId: 'initial-plan', agyConversationId: null,
    mode: 'plan' as const, prompt: 'read only' };
  const planPreview = await previewPiPrompt(planned, path.resolve('electron/plugins/agent-pi/worker.mjs'));
  events.length = 0;
  assert.ok((await bridge.send(planned)).ok);
  assert.equal((await waitFor('done')).exitCode, 0);
  const firstPlan = readTrace().at(-1);
  assert.equal(firstPlan.prompt, planPreview);
  assert.match(planPreview, /Read and plan only/);
  assert.doesNotMatch(planPreview, /Reuse confirmed facts/);
  assert.ok(!firstPlan.tools.includes('bash') && firstPlan.tools.includes('grep'));
  const planId = (await waitFor('session_init')).agyConversationId;
  events.length = 0;
  assert.ok((await bridge.send({ ...planned, agyConversationId: planId, mode: 'auto', prompt: 'continue' })).ok);
  assert.equal((await waitFor('done')).exitCode, 0);
  const continued = readTrace().at(-1);
  assert.ok(continued.tools.includes('bash'));
  assert.doesNotMatch(continued.prompt, /Read and plan only|Reuse confirmed facts/);
  assert.deepEqual(continued.prefix.slice(0, firstPlan.prefix.length), firstPlan.prefix);
  // Verify the provider projection, not just the UI selection or prompt builder.
  const specialized: AgentSendPromptRequest = {
    ...request, tabSessionId: 'specialist', agyConversationId: null, prompt: 'fit',
    mode: 'accept-edits', piHarness: 'neural', effort: 'low',
  };
  const specialistPreview = await previewPiPrompt(specialized, path.resolve('electron/plugins/agent-pi/worker.mjs'));
  const designPreview = await previewPiPrompt({ ...specialized, mode: 'plan', piHarness: 'design' },
    path.resolve('electron/plugins/agent-pi/worker.mjs'));
  assert.doesNotMatch(designPreview, /You are a coding assistant|<docs>/);
  assert.match(designPreview, /Read and plan only/);
  assert.match(designPreview, /<pi_task>.*criteria/s);
  const run = async (next: Partial<AgentSendPromptRequest>) => {
    events.length = 0;
    const count = readTrace().length;
    const result = await bridge.send({ ...specialized, ...next });
    assert.ok(result.ok, result.error);
    const done = await waitFor('done');
    assert.equal(done.exitCode, 0, done.error);
    specialized.agyConversationId = (await waitFor('session_init')).agyConversationId;
    const rows = readTrace().slice(count);
    const session = await loadPiSession(accounts, specialized.agyConversationId!);
    assert.equal(session.messages.at(-1)?.turnContext?.systemPrompt, rows.at(-1).prompt);
    assert.ok(session.messages.every(m => !m.text.includes('<pi_')));
    return rows;
  };
  const edits = await run({});
  assert.equal(edits.length, 4);
  assert.equal(edits[0].prompt, specialistPreview);
  assert.match(specialistPreview, /<pi_task>.*training data/s);
  assert.doesNotMatch(specialistPreview, /You are a coding assistant|Check results against the request/);
  assert.deepEqual(edits.map(row => (row.instructions.match(/<pi_check>/g) ?? []).length), [0, 0, 1, 1]);
  assert.ok(edits.every(row => (row.instructions.match(/<pi_task>/g) ?? []).length === 1));
  assert.equal(fs.readFileSync(path.join(root, 'model-b.txt'), 'utf8'), 'b');
  const later = await run({ effort: 'persistent', prompt: 'inspect the change' });
  assert.equal(later.length, 1);
  assert.match(later[0].prompt, /<pi_check>.*<persistent_mode>/s);
  const switched = await run({ piHarness: 'twin', mode: 'plan', prompt: 'check the measurements' });
  assert.equal(switched.length, 1);
  assert.match(switched[0].instructions, /<pi_task>.*measured signals/s);
  assert.match(switched[0].prompt, /Read and plan only/);
  assert.doesNotMatch(switched[0].instructions, /training data|<pi_check>/);
  const plain = await run({ piHarness: 'efficiency', prompt: 'done' });
  assert.equal(plain.length, 1);
  assert.match(plain[0].prompt, /Check results against the request/);
  assert.doesNotMatch(plain[0].instructions, /<pi_task>|<pi_check>|training data|measured signals/);
  assert.equal(fs.existsSync(path.join(accounts.profile(profileId).homePath, 'auth.json')), false);

  // Start a read-only session with project guidance. First handshake fails,
  // so an identical second turn must actually reopen the SDK and reconnect.
  const project = path.join(root, 'project');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'AGENTS.md'), 'workspace-guidance-v1');
  const guided = { ...planned, cwd: project, tabSessionId: 'guided', piHarness: 'efficiency' as const };
  events.length = 0;
  assert.ok((await bridge.send(guided)).ok);
  assert.equal((await waitFor('done')).exitCode, 0);
  const guidedId = (await waitFor('session_init')).agyConversationId;
  assert.ok(guidedId);
  bridge.close(guided.tabSessionId);
  events.length = 0;
  assert.ok((await bridge.send({ ...guided, tabSessionId: 'guided-resume', agyConversationId: guidedId })).ok);
  assert.equal((await waitFor('done')).exitCode, 0);
  const [initial, guidedResume] = readTrace().slice(-2);
  assert.ok(initial.router);
  assert.equal(guidedResume.router, initial.router);
  for (const turn of [initial, guidedResume]) {
    assert.doesNotMatch(turn.prompt, /Reuse confirmed facts/);
    assert.match(turn.prompt, /<project_instructions[^>]*>\s*workspace-guidance-v1/);
  }
  const code = `
    const fs = require('node:fs');
    if (!fs.existsSync('attempt')) {
      fs.writeFileSync('attempt', '1');
      process.exit(1);
    }
    let loaded = false;
    process.stdin.on('end', () => fs.writeFileSync('mcp-closed', 'yes'));
    require('node:readline').createInterface({input: process.stdin}).on('line', line => {
      const { id, method, params } = JSON.parse(line);
      if (!id) return;
      if (params.name === 'load_orchestrator_tools') loaded = true;
      if (params.name === 'wait_tasks') { fs.writeFileSync('waiting', 'yes'); return; }
      const names = ['load_orchestrator_tools', 'wait_tasks', ...(loaded ? ['start_session'] : [])];
      const result = method === 'tools/list'
        ? { tools: names.map(name => ({ name, inputSchema: { type: 'object', properties: {} } })) }
        : { content: [{type: 'text', text: params.name || 'ok'}] };
      console.log(JSON.stringify({ id, result }));
    });
  `;
  const retry = { ...planned, cwd: project, tabSessionId: 'retry', piHarness: 'efficiency' as const,
    mcpServers: [{ name: 'internal', internalOrchestrator: true, stdio: { type: 'stdio' as const, command: process.execPath, args: ['-e', code] } }] };
  events.length = 0;
  assert.ok((await bridge.send(retry)).ok);
  assert.equal((await waitFor('done')).exitCode, 0);
  assert.match(readTrace().at(-1).prompt, /workspace-guidance-v1/);
  assert.ok(!readTrace().at(-1).tools.includes('load_orchestrator_tools'));
  fs.writeFileSync(path.join(project, 'AGENTS.md'), 'workspace-guidance-v2');
  events.length = 0;
  assert.ok((await bridge.send(retry)).ok);
  const retried = await waitFor('done');
  assert.equal(retried.exitCode, 0, retried.error);
  const [beforeLoad, afterLoad, afterStart] = readTrace().slice(-3);
  assert.match(beforeLoad.prompt, /workspace-guidance-v2/);
  assert.ok(beforeLoad.tools.includes('load_orchestrator_tools') && !beforeLoad.tools.includes('start_session'));
  assert.ok(afterLoad.tools.includes('start_session'));
  assert.ok(afterStart.tools.includes('start_session'));
  assert.ok(events.some(e => e.type === 'tool_result' && !e.isError && e.output === 'start_session'));
  events.length = 0;
  assert.ok((await bridge.send(retry)).ok);
  for (let i = 0; i < 200 && !fs.existsSync(path.join(project, 'waiting')); i++) await delay(10);
  assert.ok(fs.existsSync(path.join(project, 'waiting')));
  const cancelAt = Date.now();
  await bridge.cancel(retry.tabSessionId);
  assert.ok(Date.now() - cancelAt < 2000);
  assert.equal((await waitFor('done')).exitCode, 130);
  assert.ok(fs.existsSync(path.join(project, 'mcp-closed')));
});
