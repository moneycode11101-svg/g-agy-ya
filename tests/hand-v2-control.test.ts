import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { HandV2Bridge } from '../electron/plugins/hand-v2-control/bridge';
import { handV2ControlManifest } from '../src/plugins/hand-v2-control/manifest';
import {
  applyContinuousEvent,
  createInitialContinuousSnapshot,
  parseContinuousEventLine,
  parseWindowOptions,
  redactSecrets,
  sanitizeApprovalSummary,
  shouldShowFloatingHud,
} from '../src/plugins/hand-v2-control/protocol';
import { useHandControlStore } from '../src/plugins/hand-v2-control/store';

function waitForSnapshot(
  bridge: HandV2Bridge,
  predicate: (snap: ReturnType<HandV2Bridge['getContinuousSnapshot']>) => boolean,
  timeoutMs = 3000
) {
  const current = bridge.getContinuousSnapshot();
  if (predicate(current)) return Promise.resolve(current);
  return new Promise<ReturnType<HandV2Bridge['getContinuousSnapshot']>>((resolve, reject) => {
    const timer = setTimeout(() => {
      bridge.off('continuous-update', onUpdate);
      reject(new Error('Timed out waiting for continuous snapshot condition'));
    }, timeoutMs);
    const onUpdate = (snap: ReturnType<HandV2Bridge['getContinuousSnapshot']>) => {
      if (!predicate(snap)) return;
      clearTimeout(timer);
      bridge.off('continuous-update', onUpdate);
      resolve(snap);
    };
    bridge.on('continuous-update', onUpdate);
  });
}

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

test('continuous engine missing path falls back gracefully without crashing', async (t) => {
  const bridge = new HandV2Bridge({
    continuousEnginePath: '/tmp/nonexistent-hand-v3-continuous-engine-' + process.pid + '.mjs',
    defaultBrainMode: 'auto',
  });
  t.after(() => bridge.dispose());

  const empty = await bridge.startRun({ goal: '   ', brainMode: 'auto' });
  assert.equal(empty.ok, false);
  assert.equal(empty.error, 'empty_goal');

  const res = await bridge.startRun({
    goal: 'Chrome에서 새 메일 초안 작성',
    targetApp: 'Google Chrome',
    brainMode: 'auto',
  });
  assert.equal(res.ok, false);
  assert.equal(res.unavailable, true);
  assert.equal(res.error, 'engine_not_found');
  assert.equal(res.snapshot.phase, 'unavailable');
  assert.equal(res.snapshot.engineAvailable, false);
  assert.equal(res.snapshot.tiers.externalL4.status, 'offline');
  assert.equal(res.snapshot.tiers.cloudWs.status, 'offline');
});

test('continuous runner full JSONL protocol: startRun, telemetry, steer, pause/resume, 1-time approval, preemption, emergencyStop', { timeout: 8000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hand-v3-bridge-test-'));
  const runnerPath = join(dir, 'mock-continuous-engine.mjs');
  const socketPath = join(dir, 'daemon.sock');

  // Lightweight mock continuous-engine.mjs speaking the exact JSONL protocol.
  writeFileSync(
    runnerPath,
    `
import { createInterface } from 'node:readline';

const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
const args = process.argv.slice(2);
const argVal = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
};

const runId = argVal('--run-id') || 'mock-run';
emit({
  type: 'session_started',
  runId,
  message: 'Mock v3 engine booted for ' + (argVal('--target-app') || 'auto') + ' (' + argVal('--brain-mode') + ')',
  tiers: {
    localMac: { status: 'connected', label: 'ax-local', latencyMs: 4 },
    externalL4: { status: 'fallback', label: 'qwen-vl-l4', latencyMs: 85 },
    cloudWs: { status: 'active', label: 'gemini-ws', latencyMs: 140 },
  },
});

emit({
  type: 'telemetry',
  ttftMs: 132,
  p50LatencyMs: 204,
  lastLatencyMs: 190,
  actionIntervalMs: 310,
  aiWaitPct: 41.6,
  stepCount: 3,
  cacheHits: { l1Frame: 88.2, l2Visual: 67.5, l3Kv: 94.1, l4Action: 52.0 },
});

// Emit a stderr line containing a secret to verify redaction.
process.stderr.write('debug token=sk-ant-supersecret1234567890 Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature123\\n');

// Emit a risky action approval request containing a sensitive password in summary.
emit({
  type: 'approval_required',
  approvalId: 'apr-auth-1',
  category: 'auth',
  reason: '로그인 양식에 민감 정보 입력 전 승인 필요',
  actionSummary: 'type SuperSecretPassword99! --api-key=sk-1234567890abcdef',
  step: 4,
  target: 'Google Chrome',
});

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  if (cmd.type === 'approve') {
    emit({ type: 'approval_resolved', approvalId: cmd.approvalId, approved: true });
    emit({ type: 'action', step: 4, summary: 'Approved action executed (one-time)', latencyMs: 165, actionIntervalMs: 280 });
    emit({
      type: 'approval_required',
      approvalId: 'apr-del-2',
      category: 'destructive',
      reason: '휴지통 영구 비우기',
      actionSummary: 'Empty Trash in Finder',
      step: 5,
    });
  } else if (cmd.type === 'reject') {
    emit({ type: 'approval_resolved', approvalId: cmd.approvalId, approved: false });
    emit({ type: 'action', step: 5, summary: 'Skipped rejected destructive step' });
  } else if (cmd.type === 'steer') {
    emit({ type: 'steer_ack', text: cmd.text, source: cmd.source, accepted: true });
  } else if (cmd.type === 'pause') {
    emit({ type: 'paused', reason: 'user_paused' });
  } else if (cmd.type === 'resume') {
    emit({ type: 'resumed' });
  } else if (cmd.type === 'stop') {
    emit({ type: 'stopped', reason: cmd.reason });
    process.exit(0);
  } else if (cmd.type === 'emergency_stop') {
    emit({ type: 'stopped', reason: 'emergency_stop_ack' });
    setTimeout(() => process.exit(0), 20);
  }
});

// Trigger a simulated human preemption after a short delay if requested via extra arg
if (args.includes('--emit-preempt')) {
  setTimeout(() => {
    emit({ type: 'preempted', generation: 4, detectionLatencyMs: 9, source: 'mouse', reason: 'cursor_moved' });
  }, 60);
}
`,
    'utf8'
  );

  // Mock UDS daemon to verify emergencyStop sends cancel_lease immediately when connected.
  const udsMessages: Array<Record<string, unknown>> = [];
  const server = createServer((socket) => {
    createInterface({ input: socket }).on('line', (line) => {
      const msg = JSON.parse(line);
      udsMessages.push(msg);
      if (msg.kind === 'doctor') {
        socket.write(JSON.stringify({ id: msg.id, ok: true, message: 'healthy' }) + '\n');
      }
    });
  });
  server.listen(socketPath);
  await once(server, 'listening');

  const bridge = new HandV2Bridge({
    socketPath,
    continuousEnginePath: runnerPath,
    continuousEngineExtraArgs: ['--emit-preempt'],
  });
  t.after(() => {
    bridge.dispose();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // Connect UDS daemon first so we can assert cancel_lease on emergencyStop.
  assert.equal((await bridge.doctor()).ok, true);

  const started = await bridge.startRun({
    goal: 'Chrome에서 테스트 메일 초안 작성',
    targetApp: 'Google Chrome',
    targetWindowId: 'w-101',
    targetWindowTitle: 'Inbox',
    brainMode: 'auto',
  });
  assert.equal(started.ok, true);
  assert.ok(started.runId);
  assert.ok(started.snapshot.pid);

  // Wait for telemetry + first approval + stderr line to arrive.
  const snapWithApproval = await waitForSnapshot(
    bridge,
    (s) => s.telemetry.ttftMs === 132 && s.pendingApprovals.some((a) => a.id === 'apr-auth-1')
  );

  assert.equal(snapWithApproval.phase, 'awaiting_approval');
  assert.equal(snapWithApproval.tiers.localMac.status, 'connected');
  assert.equal(snapWithApproval.tiers.externalL4.status, 'fallback');
  assert.equal(snapWithApproval.tiers.cloudWs.status, 'active');
  assert.equal(snapWithApproval.telemetry.p50LatencyMs, 204);
  assert.equal(snapWithApproval.telemetry.actionIntervalMs, 310);
  assert.equal(snapWithApproval.telemetry.aiWaitPct, 41.6);
  assert.deepEqual(snapWithApproval.telemetry.cacheHits, {
    l1Frame: 88.2,
    l2Visual: 67.5,
    l3Kv: 94.1,
    l4Action: 52,
  });

  // Verify secret redaction in approval summary and stderr logs.
  const authApproval = snapWithApproval.pendingApprovals.find((a) => a.id === 'apr-auth-1')!;
  assert.equal(authApproval.category, 'auth');
  assert.equal(authApproval.oneTime, true);
  assert.ok(!authApproval.actionSummary.includes('SuperSecretPassword99!'));
  assert.ok(!authApproval.actionSummary.includes('sk-1234567890abcdef'));
  const allLogs = snapWithApproval.recentEvents.map((e) => e.text).join('\n');
  assert.ok(!allLogs.includes('sk-ant-supersecret1234567890'));
  assert.ok(!allLogs.includes('eyJhbGciOiJIUzI1NiJ9'));

  // 1-time approve first risky action, ensure duplicate approval fails.
  const approved1 = await bridge.resolveApproval('apr-auth-1', true);
  assert.equal(approved1.ok, true);
  assert.equal(approved1.approved, true);
  assert.equal(approved1.source, 'continuous');
  const dupApprove = await bridge.resolveApproval('apr-auth-1', true);
  assert.equal(dupApprove.ok, false);
  assert.equal(dupApprove.error, 'unknown_approval_id');

  // Wait for second approval and reject it.
  await waitForSnapshot(bridge, (s) => s.pendingApprovals.some((a) => a.id === 'apr-del-2'));
  const rejected2 = await bridge.resolveApproval('apr-del-2', false, '위험해서 거절');
  assert.equal(rejected2.ok, true);
  assert.equal(rejected2.approved, false);

  // Wait for simulated human preemption event.
  const preemptSnap = await waitForSnapshot(bridge, (s) => Boolean(s.preemption?.active));
  assert.equal(preemptSnap.phase, 'preempted');
  assert.equal(preemptSnap.preemption?.generation, 4);
  assert.equal(preemptSnap.preemption?.detectionLatencyMs, 9);
  assert.equal(preemptSnap.preemption?.source, 'mouse');
  assert.ok(preemptSnap.recentEvents.some((e) => e.text.includes('사용자 개입 감지 — 즉시 중단됨')));

  // Resume from preemption.
  const resumed = await bridge.resume();
  assert.equal(resumed.ok, true);
  assert.equal(resumed.snapshot.phase, 'running');
  assert.equal(resumed.snapshot.preemption?.active, false);

  // Mid-task voice steering without session restart.
  const pidBeforeSteer = bridge.getContinuousSnapshot().pid;
  const steered = await bridge.steer('두 번째 탭 대신 첫 번째 메일을 열어줘', 'voice');
  assert.equal(steered.ok, true);
  assert.equal(steered.snapshot.lastSteer?.source, 'voice');
  assert.equal(steered.snapshot.pid, pidBeforeSteer);
  await waitForSnapshot(bridge, (s) => s.recentEvents.some((e) => e.text.includes('방향 수정 적용: 두 번째 탭')));

  // Pause & Resume.
  const paused = await bridge.pause();
  assert.equal(paused.ok, true);
  assert.equal(paused.snapshot.phase, 'paused');
  const resumed2 = await bridge.resume();
  assert.equal(resumed2.ok, true);
  assert.equal(resumed2.snapshot.phase, 'running');

  // Emergency Stop: cancels UDS lease + terminates process immediately.
  const stopped = await bridge.emergencyStop('user_panic_stop');
  assert.equal(stopped.ok, true);
  assert.equal(stopped.snapshot.phase, 'idle');
  assert.equal(stopped.snapshot.pid, undefined);
  assert.equal(stopped.snapshot.pendingApprovals.length, 0);

  // Give UDS socket a tick to receive cancel_lease frame.
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.ok(udsMessages.some((m) => m.kind === 'cancel_lease'));
});

test('HUD telemetry parsing, secret redaction, window parsing, and UI state transitions', () => {
  // Secret redaction
  const dirty =
    'Authorization: Bearer abcdef1234567890 password=myPass123 https://user:pw@tunnel.example.com/ws?tunnel_token=tok_999 key=AIzaSyA1234567890123456789012';
  const clean = redactSecrets(dirty);
  assert.ok(!clean.includes('abcdef1234567890'));
  assert.ok(!clean.includes('myPass123'));
  assert.ok(!clean.includes('user:pw@'));
  assert.ok(!clean.includes('tok_999'));
  assert.ok(!clean.includes('AIzaSyA1234567890123456789012'));

  const maskedAuth = sanitizeApprovalSummary('type hunter2password', 'auth');
  assert.ok(!maskedAuth.includes('hunter2password'));
  assert.ok(maskedAuth.includes('[민감 입력 숨김]'));

  // Malformed JSONL ignored safely
  assert.equal(parseContinuousEventLine('not json'), null);
  assert.equal(parseContinuousEventLine('   '), null);
  assert.equal(parseContinuousEventLine('[1,2,3]'), null);

  // Telemetry aliases + ratio normalization + clamping
  let snap = createInitialContinuousSnapshot({ brainMode: 'l4-fast', localConnected: true });
  snap = applyContinuousEvent(snap, {
    type: 'telemetry',
    ttft_ms: 95.4,
    p50_ms: 140.2,
    intervalMs: 250,
    ai_wait_ratio: 0.362,
    cache_hits: {
      l1_frame_rate: 0.91,
      l2_visual_rate: 0.725,
      l3_kv: 120, // clamps to 100
      l4_action: -5, // clamps to 0
    },
  });
  assert.equal(snap.telemetry.ttftMs, 95);
  assert.equal(snap.telemetry.p50LatencyMs, 140);
  assert.equal(snap.telemetry.actionIntervalMs, 250);
  assert.equal(snap.telemetry.aiWaitPct, 36.2);
  assert.deepEqual(snap.telemetry.cacheHits, {
    l1Frame: 91,
    l2Visual: 72.5,
    l3Kv: 100,
    l4Action: 0,
  });

  // Floating HUD visibility transitions
  const idleSnap = createInitialContinuousSnapshot();
  assert.equal(shouldShowFloatingHud(idleSnap, { hudPinned: false, showFloatingHud: true }), false);
  assert.equal(shouldShowFloatingHud(idleSnap, { hudPinned: true, showFloatingHud: false }), true);

  const runningSnap = applyContinuousEvent(idleSnap, { type: 'session_started', runId: 'r-1' });
  assert.equal(shouldShowFloatingHud(runningSnap, { hudPinned: false, showFloatingHud: true }), true);
  assert.equal(shouldShowFloatingHud(runningSnap, { hudPinned: false, showFloatingHud: false }), false);

  const preemptedSnap = applyContinuousEvent(runningSnap, { type: 'preempted', generation: 2, detectionLatencyMs: 7 });
  assert.equal(preemptedSnap.phase, 'preempted');
  assert.equal(shouldShowFloatingHud(preemptedSnap, { hudPinned: false, showFloatingHud: true }), true);

  // Window list parsing + redaction + dedupe
  const windows = parseWindowOptions({
    ok: true,
    windows: [
      { id: '1', app: 'Google Chrome', title: 'OAuth ?token=secret123' },
      { id: '1', app: 'Google Chrome', title: 'Duplicate' },
      { id: '2', app: 'Finder', title: 'Downloads' },
    ],
  });
  assert.equal(windows.length, 2);
  assert.ok(!windows[0].title.includes('secret123'));
  assert.equal(windows[1].label, 'Finder — Downloads');

  // Zustand UI store transitions
  const store = useHandControlStore.getState();
  store.reset();
  assert.equal(useHandControlStore.getState().hudPinned, false);
  store.toggleHudPinned();
  assert.equal(useHandControlStore.getState().hudPinned, true);
  store.setSnapshot(preemptedSnap);
  assert.equal(useHandControlStore.getState().snapshot.preemption?.generation, 2);
  store.setHudPinned(false);
  store.reset();
});
