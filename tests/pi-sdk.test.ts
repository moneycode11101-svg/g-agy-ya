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
  const aiUrl = new URL('../node_modules/@earendil-works/pi-ai/dist/providers/faux.js', sdkUrl).href;
  const media = pi.ffmpeg && pi.media ? pi.media : undefined;
  const fakeSdk = path.join(root, 'offline.mjs');
  fs.writeFileSync(fakeSdk, `
    export * from ${JSON.stringify(sdkUrl)};
    import { ModelRuntime as Runtime } from ${JSON.stringify(sdkUrl)};
    import { createFauxCore, fauxAssistantMessage as msg, fauxToolCall as call } from ${JSON.stringify(aiUrl)};
    export class ModelRuntime {
      static async create(options) {
        const runtime = await Runtime.create(options);
        const model = createFauxCore({tokensPerSecond: 100000});
        const responses = [
          msg([call('write', { path: 'refused.txt', content: 'blocked' })], { stopReason: 'toolUse' }),
          msg('declined'),
          msg([call('write', { path: 'approved.txt', content: 'approved' })], { stopReason: 'toolUse' }),
          context => msg(context.messages.some(m => m.content?.[0]?.text === 'declined') ? 'resumed' : 'missing'),
          msg([call('video_read', { path: 'clip.mp4' }), call('audio_read', { path: 'clip.mp4' })], { stopReason: 'toolUse' }),
          msg('media done'),
        ];
        model.setResponses(responses);
        runtime.streamSimple = model.streamSimple;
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
    assert.equal(ask.toolName, 'write');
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
  if (media) {
    const made = spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=s=128x96:d=1',
      '-f', 'lavfi', '-i', 'sine=frequency=400:duration=1', '-c:v', 'mpeg4', '-c:a', 'aac', 'clip.mp4'], {
      cwd: root, env: { PATH: pi.searchPath, HOME: root },
    });
    assert.equal(made.status, 0);
    events.length = 0;
    assert.ok((await bridge.send({ ...request, prompt: 'C' })).ok);
    const done = await waitFor('done');
    assert.equal(done.exitCode, 0, done.error);
    const tools = events.filter(event => event.type === 'tool_result');
    assert.equal(tools.length, 2);
    assert.ok(tools.every(tool => !tool.isError));
    assert.ok(tools.every(tool => tool.output.length < 4096));
  }
  assert.equal(fs.existsSync(path.join(accounts.profile(profileId).homePath, 'auth.json')), false);
});
