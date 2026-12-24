import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { HandV2Bridge } from '../electron/plugins/hand-v2-control/bridge';
import { handV2ControlManifest } from '../src/plugins/hand-v2-control/manifest';

test('hand-v2 is opt-in', () => {
  assert.equal(handV2ControlManifest.defaultEnabled, false);
});

test('lazy hand-v2 UDS session, one-shot approval and teardown', { timeout: 5000 }, async (t) => {
  const socketPath = './hand-v2-test-' + process.pid + '.sock';
  const requests: Array<{ kind: string; text?: string; confirmed?: boolean; requireConfirm?: boolean }> = [];
  let connections = 0;
  let disconnected!: () => void;
  const closed = new Promise<void>((resolve) => { disconnected = resolve; });
  let held!: () => void;
  const received = new Promise<void>((resolve) => { held = resolve; });
  const server = createServer((socket) => {
    connections++;
    socket.once('close', disconnected);
    createInterface({ input: socket }).on('line', (line) => {
      const msg = JSON.parse(line);
      requests.push(msg);
      const send = (data: object) => socket.write(JSON.stringify(data) + '\n');
      if (msg.kind === 'hold') return held();
      if (msg.kind === 'subscribe') {
        send({ kind: 'input', source: 'mouse' });
        send({ kind: 'escalation', reason: 'test' });
      }
      if (msg.kind === 'compact' && !msg.confirmed) {
        return send({ id: msg.id, ok: false, confirmationRequired: true, confirmationReason: '앱 종료' });
      }
      send({ id: msg.id, ok: true, message: msg.kind });
    });
  });
  server.listen(socketPath);
  await once(server, 'listening');
  const bridge = new HandV2Bridge({ socketPath, binaryPath: './no-real-daemon' });
  t.after(() => { bridge.dispose(); server.close(); });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(connections, 0);
  assert.equal(bridge.getStatus().connected, false);
  assert.equal(bridge.getStatus().daemonPid, undefined);

  const input = once(bridge, 'preempted');
  const escalation = once(bridge, 'escalation');
  const replies = await Promise.all([
    bridge.doctor(), bridge.windows(), bridge.look({}), bridge.detect({}), bridge.unloadModels(),
  ]);
  assert.deepEqual(replies.map((r) => r.message), ['doctor', 'windows', 'look', 'detect', 'unloadModels']);
  assert.equal((await input)[0].source, 'mouse');
  assert.equal((await escalation)[0].reason, 'test');
  assert.equal(connections, 1);

  const confirmed = () => requests.filter((msg) => msg.confirmed);
  const command = 'k cmd+q';
  const event = once(bridge, 'confirmation-required');
  const first = await bridge.exec({ command, dryRun: false, requireConfirm: true });
  assert.equal(first.ok, false);
  assert.equal(first.confirmationRequired, true);
  assert.ok(first.pendingId);
  assert.equal(requests.find((msg) => msg.kind === 'compact')?.requireConfirm, true);
  const [record] = await event;
  assert.equal(record.command, command);
  assert.equal(record.reason, '앱 종료');
  assert.equal(record.id, first.pendingId);
  assert.deepEqual(bridge.getStatus().pendingConfirmations, [record]);
  assert.equal(confirmed().length, 0);
  assert.deepEqual(await bridge.approvePending(first.pendingId, false), { ok: false, rejected: true });
  assert.equal(bridge.pendingConfirmations.size, 0);
  assert.equal(confirmed().length, 0);

  const second = await bridge.exec({ command, dryRun: false });
  assert.ok(second.pendingId);
  assert.equal((await bridge.approvePending(second.pendingId, true)).ok, true);
  assert.equal((await bridge.approvePending(second.pendingId, true)).ok, false);
  assert.deepEqual(confirmed().map((msg) => msg.text), [command]);
  assert.equal(requests.filter((msg) => msg.kind === 'compact').length, 3);

  const cancelled = assert.rejects(bridge.request({ kind: 'hold' }), /disposed/);
  await received;
  bridge.dispose();
  await Promise.all([cancelled, closed]);
  assert.equal(bridge.getStatus().connected, false);
});
