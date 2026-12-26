#!/usr/bin/env node
/**
 * Real Electron GUI E2E verification harness for 제제이야 (agy-desk).
 *
 * Launches the built Electron app (`dist-electron/main.cjs` + `dist/index.html`)
 * with an isolated `--user-data-dir` and ephemeral `--remote-debugging-port`,
 * drives the live renderer over Chrome DevTools Protocol (CDP), captures all
 * Main stderr/exceptions and Renderer console.error/pageerror events, takes
 * verification screenshots, and cleans up the Electron process, temporary profile,
 * and config backups on exit.
 *
 * Usage:
 *   node scripts/e2e-electron-gui.mjs [--skip-build] [--screenshot-dir <dir>]
 */

import { getJagyaPaths } from '../electron/plugins/shared/jagyaPaths.mjs';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

const args = process.argv.slice(2);
const SKIP_BUILD = args.includes('--skip-build');
const screenshotDirIdx = args.indexOf('--screenshot-dir');
const SCREENSHOT_DIR =
  screenshotDirIdx >= 0 && args[screenshotDirIdx + 1]
    ? path.resolve(args[screenshotDirIdx + 1])
    : path.join(getJagyaPaths().cachesDir, 'e2e-screenshots');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function checkExistingAgyDeskProcesses() {
  try {
    const out = execFileSync('ps', ['aux'], { encoding: 'utf8' });
    const lines = out
      .split('\n')
      .filter((line) => {
        const lower = line.toLowerCase();
        const isElectronBinary =
          lower.includes('electron.app/contents/macos/electron') ||
          lower.includes('electron helper') ||
          lower.includes('/.bin/electron');
        return (
          isElectronBinary &&
          (lower.includes('agy-desk') || lower.includes('g-agy-ya') || lower.includes('제제이야')) &&
          !line.includes('e2e-electron-gui')
        );
      });
    return lines;
  } catch {
    return [];
  }
}

class CdpClient {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.eventHandlers = new Map();
    this.consoleErrors = [];
    this.consoleWarnings = [];
    this.pageErrors = [];
    this.logErrors = [];
  }

  async connect() {
    await new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.addEventListener('open', () => resolve(), { once: true });
      ws.addEventListener('error', (ev) => reject(new Error(`CDP WebSocket error: ${ev.message || 'unknown'}`)), {
        once: true,
      });
      ws.addEventListener('message', (ev) => {
        let msg;
        try {
          msg = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
        } catch {
          return;
        }
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve: res, reject: rej } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) {
            rej(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
          } else {
            res(msg.result);
          }
          return;
        }
        if (msg.method) {
          this.handleEvent(msg.method, msg.params);
        }
      });
      ws.addEventListener('close', () => {
        for (const [, p] of this.pending) {
          p.reject(new Error('CDP WebSocket closed'));
        }
        this.pending.clear();
      });
    });

    await this.send('Runtime.enable');
    await this.send('Log.enable');
    await this.send('Page.enable');
    await this.send('DOM.enable');
  }

  handleEvent(method, params) {
    if (method === 'Runtime.consoleAPICalled') {
      const text = (params.args || [])
        .map((a) => {
          if (a.value !== undefined) return String(a.value);
          if (a.description) return a.description;
          return a.type || '';
        })
        .join(' ');
      if (params.type === 'error') {
        this.consoleErrors.push({
          ts: Date.now(),
          text,
          stackTrace: params.stackTrace || null,
        });
      } else if (params.type === 'warning') {
        this.consoleWarnings.push({ ts: Date.now(), text });
      }
    } else if (method === 'Runtime.exceptionThrown') {
      const details = params.exceptionDetails || {};
      const text =
        details.exception?.description ||
        details.text ||
        JSON.stringify(details);
      this.pageErrors.push({
        ts: Date.now(),
        text,
        url: details.url || '',
        lineNumber: details.lineNumber,
        columnNumber: details.columnNumber,
      });
    } else if (method === 'Log.entryAdded') {
      const entry = params.entry || {};
      if (entry.level === 'error') {
        this.logErrors.push({
          ts: Date.now(),
          source: entry.source,
          text: entry.text,
          url: entry.url || '',
        });
      }
    }
    const listeners = this.eventHandlers.get(method);
    if (listeners) {
      for (const fn of listeners) fn(params);
    }
  }

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error(`CDP socket not open for ${method}`));
        return;
      }
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const wrapped = `(async () => { return (${expression}); })()`;
    const res = await this.send('Runtime.evaluate', {
      expression: wrapped,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    if (res.exceptionDetails) {
      const desc =
        res.exceptionDetails.exception?.description ||
        res.exceptionDetails.text ||
        'Evaluation threw';
      throw new Error(`Renderer eval error: ${desc}`);
    }
    return res.result?.value;
  }

  async waitFor(fnExpr, { timeoutMs = 15_000, intervalMs = 120, label = 'condition' } = {}) {
    const start = Date.now();
    let lastVal = null;
    while (Date.now() - start < timeoutMs) {
      try {
        lastVal = await this.eval(fnExpr);
        if (lastVal) return lastVal;
      } catch {
        // retry until timeout
      }
      await sleep(intervalMs);
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${label} (last=${JSON.stringify(lastVal)})`);
  }

  async clickPoint(x, y) {
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved',
      x,
      y,
      button: 'none',
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      clickCount: 1,
    });
    await this.send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      clickCount: 1,
    });
  }

  async pressKey({ key, code, windowsVirtualKeyCode, modifiers = 0 }) {
    await this.send('Input.dispatchKeyEvent', {
      type: 'rawKeyDown',
      key,
      code,
      windowsVirtualKeyCode,
      nativeVirtualKeyCode: windowsVirtualKeyCode,
      modifiers,
    });
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key,
      code,
      windowsVirtualKeyCode,
      nativeVirtualKeyCode: windowsVirtualKeyCode,
      modifiers,
    });
  }

  async screenshot(outPath) {
    const res = await this.send('Page.captureScreenshot', { format: 'png' });
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, Buffer.from(res.data, 'base64'));
    return outPath;
  }

  close() {
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
  }
}

async function waitForRendererTarget(port, timeoutMs = 25_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const resp = await fetch(`http://127.0.0.1:${port}/json/list`);
      if (resp.ok) {
        const targets = await resp.json();
        const page = targets.find(
          (t) =>
            t.type === 'page' &&
            typeof t.webSocketDebuggerUrl === 'string' &&
            (String(t.url || '').startsWith('desk-app://') || String(t.url || '').startsWith('http://'))
        );
        if (page) return page;
      }
    } catch {
      // keep polling
    }
    await sleep(180);
  }
  throw new Error(`Timed out waiting for Electron CDP page target on port ${port}`);
}

async function terminateProcessTree(child) {
  if (!child || child.exitCode !== null || child.killed) return;
  try {
    child.kill('SIGTERM');
  } catch {
    // ignore
  }
  const start = Date.now();
  while (child.exitCode === null && Date.now() - start < 5_000) {
    await sleep(100);
  }
  if (child.exitCode === null) {
    try {
      child.kill('SIGKILL');
    } catch {
      // ignore
    }
    await sleep(300);
  }
}

const results = [];
function record(name, pass, detail) {
  results.push({ name, pass, detail });
  const icon = pass ? 'PASS' : 'FAIL';
  console.log(`[E2E:${icon}] ${name} — ${detail}`);
}

async function main() {
  const existingProcs = checkExistingAgyDeskProcesses();
  if (existingProcs.length > 0) {
    console.log(`[E2E] Detected ${existingProcs.length} existing agy-desk Electron process(es); isolating profile & port.`);
  } else {
    console.log('[E2E] Confirmed 0 running agy-desk Electron processes before test.');
  }

  if (!SKIP_BUILD) {
    console.log('[E2E] Running `npm run build`...');
    execFileSync('npm', ['run', 'build'], { cwd: PROJECT_ROOT, stdio: 'inherit' });
  }

  const cdpPort = await getFreePort();
  const USER_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-desk-e2e-profile-'));
  // Default to an ephemeral Jagya profile; an explicit JAGYA_HOME can supply a fixture.
  const jagya = getJagyaPaths({ jagyaHome: process.env.JAGYA_HOME?.trim() || path.join(USER_DATA_DIR, '.jagya') });
  const BACKUP_TARGET_FILES = [jagya.pluginsConfigPath, jagya.workspaceBackupPath];

  // Backup user config files so E2E mutations (plugin toggle, theme, pendingMessageMode, tabs) leave zero trace
  const configBackups = new Map();
  for (const filePath of BACKUP_TARGET_FILES) {
    if (fs.existsSync(filePath)) {
      configBackups.set(filePath, fs.readFileSync(filePath));
    } else {
      configBackups.set(filePath, null);
    }
  }

  const electronBin = path.join(PROJECT_ROOT, 'node_modules', '.bin', 'electron');

  const mainStdout = [];
  const mainStderr = [];
  const mainFatalLines = [];
  const mainRendererErrors = [];
  const mainLeakWarnings = [];
  const mainDeprecationWarnings = [];

  const spawnEnv = { ...process.env, JAGYA_HOME: jagya.root };
  delete spawnEnv.ELECTRON_RUN_AS_NODE;

  console.log(`[E2E] Launching Electron with --user-data-dir=${USER_DATA_DIR} --remote-debugging-port=${cdpPort}`);
  const child = spawn(
    electronBin,
    [
      '.',
      `--user-data-dir=${USER_DATA_DIR}`,
      `--remote-debugging-port=${cdpPort}`,
      '--no-first-run',
    ],
    {
      cwd: PROJECT_ROOT,
      env: spawnEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );

  child.stdout.on('data', (chunk) => {
    const str = chunk.toString('utf8');
    for (const line of str.split(/\r?\n/)) {
      if (!line.trim()) continue;
      mainStdout.push(line);
    }
  });

  child.stderr.on('data', (chunk) => {
    const str = chunk.toString('utf8');
    for (const line of str.split(/\r?\n/)) {
      if (!line.trim()) continue;
      mainStderr.push(line);
      if (
        /uncaughtException|UnhandledPromiseRejection|ReferenceError|TypeError|SyntaxError|FATAL:|Cannot find module/i.test(
          line
        )
      ) {
        mainFatalLines.push(line);
      }
      if (/\[renderer:(3|error|fail-load)\]/.test(line)) {
        mainRendererErrors.push(line);
      }
      if (/MaxListenersExceededWarning/i.test(line)) {
        mainLeakWarnings.push(line);
      }
      if (/console-message.*deprecated/i.test(line)) {
        mainDeprecationWarnings.push(line);
      }
    }
  });

  let cdp = null;
  const screenshotPaths = {
    mainDrawer: path.join(SCREENSHOT_DIR, 'e2e-main-orchestrator-drawer.png'),
    settingsScorecard: path.join(SCREENSHOT_DIR, 'e2e-settings-scorecard.png'),
    standalonePage: path.join(SCREENSHOT_DIR, 'e2e-orchestrator-standalone.png'),
    standalonePareto: path.join(SCREENSHOT_DIR, 'e2e-orchestrator-pareto.png'),
    pluginStudio: path.join(SCREENSHOT_DIR, 'e2e-plugin-studio.png'),
  };

  try {
    // =========================================================================
    // 검증 1: 부팅 & 커널 건강
    // =========================================================================
    const target = await waitForRendererTarget(cdpPort, 25_000);
    cdp = new CdpClient(target.webSocketDebuggerUrl);
    await cdp.connect();

    // Wait for React root & kernel hydration
    await cdp.waitFor(
      `(() => {
        const root = document.getElementById('root');
        if (!root || root.innerText.trim().length === 0) return false;
        if (root.innerText.includes('워크스페이스 커널 준비 중')) return false;
        const header = document.querySelector('header');
        const main = document.querySelector('main');
        return Boolean(window.deskKernel && header && main && header.getBoundingClientRect().height > 0);
      })()`,
      { timeoutMs: 20_000, label: 'renderer kernel hydration' }
    );

    // Allow initial async plugin warmups & RPCs to settle
    await sleep(1500);

    const bootSnap = await cdp.eval(`window.deskKernel.introspection.getSnapshot()`);
    const erroredPlugins = Object.values(bootSnap?.plugins || {}).filter(
      (p) => p.lifecycleState === 'error' || p.lifecycleState === 'quarantined' || (p.health?.errorCount || 0) > 0
    );

    const profileFiles = fs.existsSync(USER_DATA_DIR) ? fs.readdirSync(USER_DATA_DIR) : [];
    const userDataRespected = profileFiles.length > 0;
    if (!userDataRespected) {
      console.warn(
        `[E2E:WARN] --user-data-dir (${USER_DATA_DIR}) has 0 files — electron/main.ts may be overriding app.setPath('userData', ...)!`
      );
    }

    const bootHealthy =
      child.exitCode === null &&
      mainFatalLines.length === 0 &&
      cdp.pageErrors.length === 0 &&
      cdp.consoleErrors.length === 0 &&
      cdp.logErrors.length === 0 &&
      erroredPlugins.length === 0;

    record(
      '검증 1: 부팅 & 커널 건강',
      bootHealthy,
      `plugins=${Object.keys(bootSnap?.plugins || {}).length}, errored=${erroredPlugins.length}, mainFatal=${mainFatalLines.length}, pageErrors=${cdp.pageErrors.length}, consoleErrors=${cdp.consoleErrors.length}, logErrors=${cdp.logErrors.length}, userDataIsolated=${userDataRespected}`
    );

    // =========================================================================
    // 검증 2: 오케스트레이터 UI 실동작
    // =========================================================================
    // Wait until orchestrator chip renders in header and MCP server is listening
    await cdp.waitFor(
      `(() => {
        const btn = document.querySelector('header button[data-orchestrator-chip="true"]');
        return Boolean(btn && btn.getBoundingClientRect().width > 0);
      })()`,
      { timeoutMs: 12_000, label: 'orchestrator titlebar chip' }
    );

    const statusBefore = await cdp.eval(`window.deskKernel.rpc.invoke('agent-orchestrator:status.get')`);
    if (!statusBefore || !statusBefore.mcpListening || !statusBefore.mcpPort) {
      throw new Error(`ORCHESTRATOR_RPC.STATUS_GET invalid: ${JSON.stringify(statusBefore)}`);
    }

    // Check titlebar right-side layout for overlap
    const titlebarOverlap = await cdp.eval(`(() => {
      const header = document.querySelector('header');
      const btns = Array.from(header.querySelectorAll('button')).filter(b => {
        const r = b.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      const overlaps = [];
      for (let i = 0; i < btns.length; i++) {
        const a = btns[i].getBoundingClientRect();
        for (let j = i + 1; j < btns.length; j++) {
          const b = btns[j].getBoundingClientRect();
          const ox = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const oy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (ox > 1 && oy > 1) {
            overlaps.push({ a: btns[i].title || btns[i].innerText, b: btns[j].title || btns[j].innerText, ox, oy });
          }
        }
      }
      return overlaps;
    })()`);

    // Click titlebar orchestrator chip via real CDP mouse event
    const chipRect = await cdp.eval(`(() => {
      const btn = document.querySelector('header button[data-orchestrator-chip="true"]');
      const r = btn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, title: btn.title };
    })()`);
    await cdp.clickPoint(chipRect.x, chipRect.y);

    // Wait for drawer popover to open and position inside viewport
    const drawerInfo = await cdp.waitFor(
      `(() => {
        const spans = Array.from(document.querySelectorAll('.fixed span'));
        const titleSpan = spans.find(s => s.textContent?.trim() === '멀티모델 협업');
        if (!titleSpan) return null;
        const panel = titleSpan.closest('.fixed');
        if (!panel) return null;
        const r = panel.getBoundingClientRect();
        if (r.top < 0 || r.left < 0 || r.width < 200) return null;
        return {
          text: panel.innerText,
          rect: { top: r.top, left: r.left, right: r.right, bottom: r.bottom, width: r.width, height: r.height },
          vw: window.innerWidth,
          vh: window.innerHeight,
        };
      })()`,
      { timeoutMs: 8_000, label: 'orchestrator drawer open' }
    );

    const drawerHasPort = drawerInfo.text.includes(`:${statusBefore.mcpPort}`);
    const drawerInViewport =
      drawerInfo.rect.left >= 0 &&
      drawerInfo.rect.top >= 0 &&
      drawerInfo.rect.right <= drawerInfo.vw + 1 &&
      drawerInfo.rect.bottom <= drawerInfo.vh + 1;

    // Click `슬롯 · 쿨다운` tab
    const healthTabPt = await cdp.eval(`(() => {
      const btn = Array.from(document.querySelectorAll('.fixed button')).find(b => b.textContent?.includes('슬롯 · 쿨다운'));
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (!healthTabPt) throw new Error('Could not find 슬롯 · 쿨다운 tab in orchestrator drawer');
    await cdp.clickPoint(healthTabPt.x, healthTabPt.y);

    const healthPanelText = await cdp.waitFor(
      `(() => {
        const titleSpan = Array.from(document.querySelectorAll('.fixed span')).find(s => s.textContent?.trim() === '멀티모델 협업');
        const panel = titleSpan?.closest('.fixed');
        if (!panel) return null;
        const txt = panel.innerText;
        return txt.includes('프로바이더 동시성 슬롯') ? txt : null;
      })()`,
      { timeoutMs: 5_000, label: 'health tab content' }
    );

    const slotsMatched = statusBefore.slots.every((s) => {
      const label = s.adapterId === 'agent-agy' ? '반중력' : s.adapterId === 'agent-claude' ? 'Claude' : 'Codex';
      return healthPanelText.includes(label) && healthPanelText.includes(`${s.active}/${s.limit}`);
    });
    const quotaStatesShown =
      statusBefore.quotaStates.length === 0 || healthPanelText.includes('쿼타 풀 상태');

    // Capture Screenshot 1: Main window + live Orchestrator Drawer open on health tab
    await sleep(300);
    await cdp.screenshot(screenshotPaths.mainDrawer);
    console.log(`[E2E] Saved screenshot 1 -> ${screenshotPaths.mainDrawer}`);

    // Click `역할 라우팅` tab and verify live ROUTING_PREVIEW data
    const routingTabPt = await cdp.eval(`(() => {
      const btn = Array.from(document.querySelectorAll('.fixed button')).find(b => b.textContent?.includes('역할 라우팅'));
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (!routingTabPt) throw new Error('Could not find 역할 라우팅 tab');
    await cdp.clickPoint(routingTabPt.x, routingTabPt.y);

    const routingPanelText = await cdp.waitFor(
      `(() => {
        const titleSpan = Array.from(document.querySelectorAll('.fixed span')).find(s => s.textContent?.trim() === '멀티모델 협업');
        const panel = titleSpan?.closest('.fixed');
        if (!panel) return null;
        const txt = panel.innerText;
        return (txt.includes('기획') && txt.includes('구현') && txt.includes('리뷰') && txt.includes('조사') && txt.includes('고속')) ? txt : null;
      })()`,
      { timeoutMs: 8_000, label: 'routing preview content' }
    );

    // Click `재계산` button inside routing tab
    const recalcPt = await cdp.eval(`(() => {
      const titleSpan = Array.from(document.querySelectorAll('.fixed span')).find(s => s.textContent?.trim() === '멀티모델 협업');
      const panel = titleSpan?.closest('.fixed');
      const btn = Array.from(panel.querySelectorAll('button')).find(b => b.textContent?.includes('재계산'));
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (recalcPt) {
      await cdp.clickPoint(recalcPt.x, recalcPt.y);
      await sleep(400);
    }

    // Click `상태 새로고침` button in drawer header
    const drawerRefreshPt = await cdp.eval(`(() => {
      const btn = document.querySelector('.fixed button[title="상태 새로고침"]');
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (drawerRefreshPt) {
      await cdp.clickPoint(drawerRefreshPt.x, drawerRefreshPt.y);
      await sleep(250);
    }

    // Verify direct RPCs: ROUTING_PREVIEW (all 5 roles), BRAKE_RESET, COOLDOWNS_CLEAR, TASKS_LIST, CLI_CHECK
    const rpcChecks = await cdp.eval(`(async () => {
      const roles = ['planner', 'coder', 'reviewer', 'researcher', 'fast'];
      const previews = {};
      for (const role of roles) {
        previews[role] = await window.deskKernel.rpc.invoke('agent-orchestrator:routing.preview', { role });
      }
      const brakeRes = await window.deskKernel.rpc.invoke('agent-orchestrator:brake.reset', { reason: 'e2e-check' });
      const cdRes = await window.deskKernel.rpc.invoke('agent-orchestrator:cooldowns.clear', {});
      const tasks = await window.deskKernel.rpc.invoke('agent-orchestrator:tasks.list', { limit: 10 });
      const cliCheck = await window.deskKernel.rpc.invoke('agent-orchestrator:cli.check');
      return { previews, brakeRes, cdRes, tasksCount: Array.isArray(tasks) ? tasks.length : -1, cliCheck };
    })()`);
    const allRolePreviewsOk = Object.values(rpcChecks?.previews || {}).every((d) => d && d.ok && d.selected?.adapterId);
    const cliCheckOk = Boolean(rpcChecks?.cliCheck && Array.isArray(rpcChecks.cliCheck.adapters) && rpcChecks.cliCheck.adapters.length >= 3);

    // Click Settings icon in drawer header
    const settingsBtnPt = await cdp.eval(`(() => {
      const btn = document.querySelector('.fixed button[title="오케스트레이터 설정 열기"]');
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (!settingsBtnPt) throw new Error('Could not find 오케스트레이터 설정 열기 button');
    await cdp.clickPoint(settingsBtnPt.x, settingsBtnPt.y);

    // Verify core settings + built-in 14-Way bench scorecard + collapsible Advanced Settings
    const orchSettingsText = await cdp.waitFor(
      `(() => {
        const body = document.body.textContent || '';
        return body.includes('검증된 우승 레시피') && body.includes('공식 검증 벤치 스코어카드') && body.includes('14-Way 듀얼 심판') ? body : null;
      })()`,
      { timeoutMs: 6_000, label: 'orchestrator settings section' }
    );
    const advancedCollapsedInitially = !orchSettingsText.includes('실시간 런타임 상태');

    await sleep(250);
    await cdp.screenshot(screenshotPaths.settingsScorecard);
    console.log(`[E2E] Saved screenshot settings -> ${screenshotPaths.settingsScorecard}`);

    // Expand `고급 설정` drawer and verify MCP host:port is shown inside
    const advTogglePt = await cdp.eval(`(() => {
      const btn = document.querySelector('button[data-orchestrator-advanced-toggle="true"]');
      if (!btn) return null;
      btn.scrollIntoView({ block: 'center' });
      const r = btn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (!advTogglePt) throw new Error('Could not find 고급 설정 toggle button');
    await cdp.clickPoint(advTogglePt.x, advTogglePt.y);

    const expandedSettingsText = await cdp.waitFor(
      `(() => {
        const body = document.body.textContent || '';
        return body.includes('실시간 런타임 상태') && body.includes('브레이크') ? body : null;
      })()`,
      { timeoutMs: 5_000, label: 'orchestrator advanced settings expanded' }
    );
    const settingsShowsMcp = expandedSettingsText.includes(`127.0.0.1:${statusBefore.mcpPort}`);

    // Close settings modal with Escape and confirm it unmounted
    await cdp.pressKey({ key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await cdp.waitFor(
      `!(document.body.textContent || '').includes('공식 검증 벤치 스코어카드')`,
      { timeoutMs: 5_000, label: 'settings modal closed' }
    );
    await sleep(200);

    // Open Standalone Orchestrator Page via Sidebar 1st-class entry button
    const sidebarOrchPt = await cdp.eval(`(() => {
      const btn = document.querySelector('aside button[data-orchestrator-sidebar-entry="true"]');
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return r.width > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
    })()`);
    if (!sidebarOrchPt) throw new Error('Could not find sidebar 멀티모델 협업 button');
    await cdp.clickPoint(sidebarOrchPt.x, sidebarOrchPt.y);

    await cdp.waitFor(
      `(() => {
        const page = document.querySelector('[data-orchestrator-page="true"]');
        if (!page) return false;
        const txt = page.textContent || '';
        return txt.includes('협업 모드 & 안전 제어') && txt.includes('검증된 우승 레시피') && txt.includes('14-Way 듀얼 심판') && txt.includes('역할별 실시간 라우팅 프리뷰');
      })()`,
      { timeoutMs: 6_000, label: 'orchestrator standalone page open' }
    );
    await sleep(300);
    await cdp.screenshot(screenshotPaths.standalonePage);
    console.log(`[E2E] Saved screenshot standalone -> ${screenshotPaths.standalonePage}`);

    // Test 14-Way sort (`속도순`) & 2D Pareto Map tab inside standalone page
    const speedSortPt = await cdp.eval(`(() => {
      const page = document.querySelector('[data-orchestrator-page="true"]');
      const btn = Array.from(page?.querySelectorAll('button') || []).find(b => b.textContent?.trim() === '속도순');
      if (!btn) return null;
      btn.scrollIntoView({ block: 'center' });
      const r = btn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    let standaloneSpeedSortOk = false;
    if (speedSortPt) {
      await cdp.clickPoint(speedSortPt.x, speedSortPt.y);
      await sleep(200);
      standaloneSpeedSortOk = await cdp.eval(`(() => {
        const list = document.querySelector('[data-orchestrator-bench-list="true"]');
        const txt = list?.textContent || '';
        const idxFast = txt.indexOf('페이블 → 6.2 아스트라 × 2');
        const idxOpus = txt.indexOf('네온 → 오푸스 × 2');
        return idxFast > 0 && idxOpus > 0 && idxFast < idxOpus;
      })()`);
    }

    const paretoTabPt = await cdp.eval(`(() => {
      const page = document.querySelector('[data-orchestrator-page="true"]');
      const btn = Array.from(page?.querySelectorAll('button') || []).find(b => b.textContent?.trim() === '2D 파레토 맵');
      if (!btn) return null;
      btn.scrollIntoView({ block: 'center' });
      const r = btn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    let standaloneParetoOk = false;
    if (paretoTabPt) {
      await cdp.clickPoint(paretoTabPt.x, paretoTabPt.y);
      await sleep(250);
      standaloneParetoOk = await cdp.eval(`(() => {
        const page = document.querySelector('[data-orchestrator-page="true"]');
        const svg = page?.querySelector('svg[aria-label*="2D 파레토 맵"]');
        return Boolean(svg && svg.querySelector('polyline') && svg.querySelectorAll('circle').length >= 9);
      })()`);
      await cdp.screenshot(screenshotPaths.standalonePareto);
      console.log(`[E2E] Saved screenshot pareto -> ${screenshotPaths.standalonePareto}`);
    }

    // Expand standalone page's Advanced Settings & check horizontal overflow
    const paneAdvPt = await cdp.eval(`(() => {
      const btn = document.querySelector('button[data-orchestrator-pane-advanced-toggle="true"]');
      if (!btn) return null;
      btn.scrollIntoView({ block: 'center' });
      const r = btn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    let standaloneAdvMcpOk = false;
    if (paneAdvPt) {
      await cdp.clickPoint(paneAdvPt.x, paneAdvPt.y);
      await sleep(220);
      standaloneAdvMcpOk = await cdp.eval(`(() => {
        const page = document.querySelector('[data-orchestrator-page="true"]');
        return Boolean(page && (page.textContent || '').includes('127.0.0.1:' + ${JSON.stringify(String(statusBefore.mcpPort || ''))}));
      })()`);
    }
    const standaloneOverflowX = await cdp.eval(`document.documentElement.scrollWidth > window.innerWidth`);
    const standalonePageOk =
      standaloneSpeedSortOk && standaloneParetoOk && standaloneAdvMcpOk && !standaloneOverflowX;

    // Close standalone tab (`⌘W`) before Plugin Studio hot-toggle test
    await cdp.pressKey({ key: 'w', code: 'KeyW', windowsVirtualKeyCode: 87, modifiers: 4 });
    await sleep(250);

    const orchOk =
      drawerHasPort &&
      drawerInViewport &&
      titlebarOverlap.length === 0 &&
      slotsMatched &&
      quotaStatesShown &&
      Boolean(routingPanelText) &&
      allRolePreviewsOk &&
      cliCheckOk &&
      advancedCollapsedInitially &&
      rpcChecks?.brakeRes?.ok === true &&
      rpcChecks?.brakeRes?.snapshot?.brakeState === 'closed' &&
      rpcChecks?.cdRes?.ok === true &&
      rpcChecks?.tasksCount >= 0 &&
      settingsShowsMcp &&
      standalonePageOk;

    record(
      '검증 2: 오케스트레이터 UI & 단독 페이지 & RPC 실동작',
      orchOk,
      `mcpPort=:${statusBefore.mcpPort}, slots=${statusBefore.slots.map((s) => `${s.adapterId}:${s.active}/${s.limit}`).join(',')}, quotaStates=${statusBefore.quotaStates.length}, rolesOk=${allRolePreviewsOk}, cliCheckOk=${cliCheckOk}, advCollapsed=${advancedCollapsedInitially}, drawerInViewport=${drawerInViewport}, titlebarOverlaps=${titlebarOverlap.length}, brakeResetOk=${rpcChecks?.brakeRes?.ok}, settingsMcp=${settingsShowsMcp}, standaloneOk=${standalonePageOk}(speedSort=${standaloneSpeedSortOk},pareto=${standaloneParetoOk},advMcp=${standaloneAdvMcpOk},overflowX=${standaloneOverflowX})`
    );

    // =========================================================================
    // 검증 3: Plugin Studio 핫 토글 (⌘⇧P → Off 언마운트 → On 복구)
    // =========================================================================
    // Open Plugin Studio via ⌘⇧P (Meta=4, Shift=8 => modifiers=12)
    await cdp.pressKey({ key: 'P', code: 'KeyP', windowsVirtualKeyCode: 80, modifiers: 12 });
    let studioOpenedByShortcut = true;
    const studioReadyExpr = `(() => {
      const txt = document.body.textContent || '';
      return txt.includes('Tier 1 · Core Kernel') && txt.includes('Tier 2 · App Plugins') && txt.includes('Tier 3 · Runtime Context Assets');
    })()`;
    try {
      await cdp.waitFor(studioReadyExpr, { timeoutMs: 5_000, label: 'Plugin Studio via Cmd+Shift+P' });
    } catch {
      studioOpenedByShortcut = false;
      // Fallback: click titlebar Plugin Studio button
      const studioBtnPt = await cdp.eval(`(() => {
        const btn = document.querySelector('header button[title*="플러그인 스튜디오"]');
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      if (!studioBtnPt) throw new Error('Plugin Studio titlebar button not found');
      await cdp.clickPoint(studioBtnPt.x, studioBtnPt.y);
      await cdp.waitFor(studioReadyExpr, { timeoutMs: 8_000, label: 'Plugin Studio via button' });
    }

    // Locate `agent-orchestrator` card and scroll it into view
    const orchCardFound = await cdp.waitFor(
      `(() => {
        const cards = Array.from(document.querySelectorAll('[data-studio-selectable="true"]'));
        const card = cards.find(c => (c.textContent || '').includes('agent-orchestrator'));
        if (!card) return null;
        card.scrollIntoView({ block: 'center' });
        const sw = card.querySelector('button[role="switch"]');
        return sw ? { ariaChecked: sw.getAttribute('aria-checked'), text: (card.textContent || '').slice(0, 120) } : null;
      })()`,
      { timeoutMs: 8_000, label: 'agent-orchestrator card in Plugin Studio' }
    );

    // Wait briefly for SVG edges to settle & capture Screenshot 2: Plugin Studio
    await sleep(450);
    await cdp.screenshot(screenshotPaths.pluginStudio);
    console.log(`[E2E] Saved screenshot 2 -> ${screenshotPaths.pluginStudio}`);

    // Click Off toggle for `agent-orchestrator`
    const toggleOffPt = await cdp.eval(`(() => {
      const cards = Array.from(document.querySelectorAll('[data-studio-selectable="true"]'));
      const card = cards.find(c => (c.textContent || '').includes('agent-orchestrator'));
      const sw = card?.querySelector('button[role="switch"]');
      if (!sw) return null;
      const r = sw.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (!toggleOffPt) throw new Error('agent-orchestrator switch not found');
    await cdp.clickPoint(toggleOffPt.x, toggleOffPt.y);

    // Verify switch becomes false & titlebar chip + drawer + composer badge cleanly unmount
    await cdp.waitFor(
      `(() => {
        const cards = Array.from(document.querySelectorAll('[data-studio-selectable="true"]'));
        const card = cards.find(c => (c.textContent || '').includes('agent-orchestrator'));
        const sw = card?.querySelector('button[role="switch"]');
        return sw?.getAttribute('aria-checked') === 'false';
      })()`,
      { timeoutMs: 8_000, label: 'agent-orchestrator toggled OFF' }
    );
    await sleep(450);

    const afterOffState = await cdp.eval(`(async () => {
      const chipCount = document.querySelectorAll('header button[data-orchestrator-chip="true"]').length;
      const sidebarEntryCount = document.querySelectorAll('aside button[data-orchestrator-sidebar-entry="true"]').length;
      const drawerCount = document.querySelectorAll('[data-orchestrator-drawer="true"]').length;
      const badgeCount = document.querySelectorAll('[data-orchestrator-composer="true"]').length;
      const snap = await window.deskKernel.introspection.getSnapshot();
      const lifecycle = snap?.plugins?.['agent-orchestrator']?.lifecycleState;
      let rpcRejectedWhileOff = false;
      try {
        await window.deskKernel.rpc.invoke('agent-orchestrator:status.get');
      } catch {
        rpcRejectedWhileOff = true;
      }
      return { chipCount, sidebarEntryCount, drawerCount, badgeCount, lifecycle, rpcRejectedWhileOff };
    })()`);

    // Toggle `agent-orchestrator` back ON
    const toggleOnPt = await cdp.eval(`(() => {
      const cards = Array.from(document.querySelectorAll('[data-studio-selectable="true"]'));
      const card = cards.find(c => (c.textContent || '').includes('agent-orchestrator'));
      card?.scrollIntoView({ block: 'center' });
      const sw = card?.querySelector('button[role="switch"]');
      if (!sw) return null;
      const r = sw.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    await cdp.clickPoint(toggleOnPt.x, toggleOnPt.y);

    await cdp.waitFor(
      `(() => {
        const cards = Array.from(document.querySelectorAll('[data-studio-selectable="true"]'));
        const card = cards.find(c => (c.textContent || '').includes('agent-orchestrator'));
        const sw = card?.querySelector('button[role="switch"]');
        return sw?.getAttribute('aria-checked') === 'true';
      })()`,
      { timeoutMs: 8_000, label: 'agent-orchestrator toggled ON' }
    );

    // Close Plugin Studio overlay
    const closeStudioPt = await cdp.eval(`(() => {
      const btn = document.querySelector('button[title*="플러그인 스튜디오 닫기"]');
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (closeStudioPt) {
      await cdp.clickPoint(closeStudioPt.x, closeStudioPt.y);
    } else {
      await cdp.pressKey({ key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    }
    await sleep(400);

    // Verify chip restored and live drawer reopens cleanly with active MCP server
    await cdp.waitFor(
      `document.querySelectorAll('header button[data-orchestrator-chip="true"]').length === 1`,
      { timeoutMs: 8_000, label: 'orchestrator titlebar chip restored after re-enable' }
    );
    const statusRestored = await cdp.eval(`window.deskKernel.rpc.invoke('agent-orchestrator:status.get')`);

    const chipRect2 = await cdp.eval(`(() => {
      const btn = document.querySelector('header button[data-orchestrator-chip="true"]');
      const r = btn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    await cdp.clickPoint(chipRect2.x, chipRect2.y);
    const reopenedDrawerOk = await cdp.waitFor(
      `(() => {
        const titleSpan = Array.from(document.querySelectorAll('.fixed span')).find(s => s.textContent?.trim() === '멀티모델 협업');
        const panel = titleSpan?.closest('.fixed');
        return Boolean(panel && (panel.textContent || '').includes(':' + ${JSON.stringify(String(statusRestored?.mcpPort || ''))}));
      })()`,
      { timeoutMs: 5_000, label: 'orchestrator drawer reopened after re-enable' }
    );
    await cdp.pressKey({ key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await sleep(250);

    const studioOk =
      orchCardFound?.ariaChecked === 'true' &&
      afterOffState.chipCount === 0 &&
      afterOffState.sidebarEntryCount === 0 &&
      afterOffState.drawerCount === 0 &&
      afterOffState.badgeCount === 0 &&
      afterOffState.lifecycle === 'disabled' &&
      afterOffState.rpcRejectedWhileOff === true &&
      Boolean(statusRestored?.mcpListening && statusRestored?.mcpPort) &&
      reopenedDrawerOk === true;

    record(
      '검증 3: Plugin Studio 핫 토글 (Off 언마운트 → On 복구)',
      studioOk,
      `shortcutOpened=${studioOpenedByShortcut}, offChip=${afterOffState.chipCount}, offDrawer=${afterOffState.drawerCount}, offBadge=${afterOffState.badgeCount}, offLifecycle=${afterOffState.lifecycle}, rpcOffRejected=${afterOffState.rpcRejectedWhileOff}, restoredMcpPort=:${statusRestored?.mcpPort}, reopenedDrawer=${reopenedDrawerOk}`
    );

    // =========================================================================
    // 검증 4: 채팅창 3사 전환 & 설정 UI (pendingMessageMode + 다크/라이트 테마)
    // =========================================================================
    // Open a new empty chat tab via ⌘N (Meta=4)
    await cdp.pressKey({ key: 'n', code: 'KeyN', windowsVirtualKeyCode: 78, modifiers: 4 });
    let emptyChatReady = false;
    try {
      await cdp.waitFor(`document.body.innerText.includes('무엇을 작업할까요?')`, {
        timeoutMs: 4_000,
        label: 'new empty chat via Cmd+N',
      });
      emptyChatReady = true;
    } catch {
      // Try clicking sidebar "새 채팅" or pane '+' button
      const newChatPt = await cdp.eval(`(() => {
        const btns = Array.from(document.querySelectorAll('button'));
        const btn = btns.find(b => b.textContent?.includes('새 채팅') || b.title?.includes('새 채팅') || b.title?.includes('새 탭'));
        if (!btn) return null;
        const r = btn.getBoundingClientRect();
        return r.width > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
      })()`);
      if (newChatPt) {
        await cdp.clickPoint(newChatPt.x, newChatPt.y);
        await cdp.waitFor(`document.body.innerText.includes('무엇을 작업할까요?')`, {
          timeoutMs: 6_000,
          label: 'new empty chat via button',
        });
        emptyChatReady = true;
      }
    }

    const providerSwitchResults = [];
    if (emptyChatReady) {
      for (const label of ['반중력', 'Claude', 'Codex', '반중력']) {
        const pt = await cdp.eval(`(() => {
          const btns = Array.from(document.querySelectorAll('main button'));
          const pill = btns.find(b => !b.title && b.textContent?.trim() === ${JSON.stringify(label)} && b.querySelector('.rounded-full'));
          if (!pill) return null;
          const r = pill.getBoundingClientRect();
          return r.width > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
        })()`);
        if (!pt) {
          providerSwitchResults.push({ label, ok: false, reason: 'button not found' });
          continue;
        }
        await cdp.clickPoint(pt.x, pt.y);
        await sleep(300);
        const stateInfo = await cdp.eval(`(() => {
          const badge = document.querySelector('main button[title*="에이전트 엔진"]');
          const nextEl = badge?.nextElementSibling;
          const modelBtn = nextEl?.tagName === 'BUTTON' ? nextEl : nextEl?.querySelector('button') || null;
          const mr = modelBtn ? modelBtn.getBoundingClientRect() : null;
          return {
            badgeText: badge ? badge.innerText.trim() : null,
            modelBtnText: modelBtn ? modelBtn.innerText.trim() : null,
            modelBtnPt: mr && mr.width > 0 ? { x: mr.left + mr.width / 2, y: mr.top + mr.height / 2 } : null,
          };
        })()`);
        let modelPickerOpened = false;
        if (stateInfo.modelBtnPt) {
          await cdp.clickPoint(stateInfo.modelBtnPt.x, stateInfo.modelBtnPt.y);
          try {
            await cdp.waitFor(
              `Boolean((document.body.textContent || '').includes('사용량 보기'))`,
              { timeoutMs: 2_500, label: `model picker for ${label}` }
            );
            modelPickerOpened = true;
          } catch {
            modelPickerOpened = false;
          }
          await cdp.pressKey({ key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
          await sleep(180);
        }
        providerSwitchResults.push({
          label,
          ok: stateInfo.badgeText === label && modelPickerOpened,
          badgeText: stateInfo.badgeText,
          modelBtnText: stateInfo.modelBtnText,
          modelPickerOpened,
        });
      }
    }

    // Verify new chat composer 3-mode switch (`단독 | 효율 | 성능` + `문샷`) is scoped PER SESSION
    let composerModeSwitchOk = false;
    if (emptyChatReady) {
      const initialSnap = await cdp.eval(`window.deskKernel.rpc.invoke('agent-orchestrator:status.get')`);
      const initialGlobalMode = initialSnap?.orchestrationMode || 'efficiency';
      const activeSessionId = await cdp.eval(`(() => {
        const el = document.querySelector('[data-orchestrator-composer="true"]');
        return el?.getAttribute('data-orchestrator-session-id') || '';
      })()`);
      const modesToTest = ['performance', 'solo', 'efficiency'];
      const observedModes = [];
      let globalUntouchedOk = true;
      let moonshotToggledOk = false;
      for (const m of modesToTest) {
        const pt = await cdp.eval(`(() => {
          const btn = document.querySelector('[data-orchestrator-composer="true"] button[data-orchestrator-mode="' + ${JSON.stringify(m)} + '"]');
          if (!btn) return null;
          const r = btn.getBoundingClientRect();
          return r.width > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
        })()`);
        if (!pt) break;
        await cdp.clickPoint(pt.x, pt.y);
        await sleep(220);
        const snap = await cdp.eval(`window.deskKernel.rpc.invoke('agent-orchestrator:status.get')`);
        const sessionEntry = activeSessionId ? snap?.sessionModes?.[activeSessionId] : null;
        observedModes.push(sessionEntry?.orchestrationMode);
        if (snap?.orchestrationMode !== initialGlobalMode) {
          globalUntouchedOk = false;
        }
        if (m === 'performance') {
          const msPt = await cdp.eval(`(() => {
            const btn = document.querySelector('[data-orchestrator-composer="true"] button[data-orchestrator-moonshot="true"]');
            if (!btn) return null;
            const r = btn.getBoundingClientRect();
            return r.width > 0 ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
          })()`);
          if (msPt) {
            await cdp.clickPoint(msPt.x, msPt.y);
            await sleep(180);
            const sOn = await cdp.eval(`window.deskKernel.rpc.invoke('agent-orchestrator:status.get')`);
            await cdp.clickPoint(msPt.x, msPt.y);
            await sleep(180);
            const sOff = await cdp.eval(`window.deskKernel.rpc.invoke('agent-orchestrator:status.get')`);
            moonshotToggledOk =
              sOn?.sessionModes?.[activeSessionId]?.moonshotBoost === true &&
              sOff?.sessionModes?.[activeSessionId]?.moonshotBoost === false &&
              sOn?.moonshotBoost === false;
          }
        }
      }
      composerModeSwitchOk =
        Boolean(activeSessionId) &&
        globalUntouchedOk &&
        observedModes.join(',') === 'performance,solo,efficiency' &&
        moonshotToggledOk;
    }

    // Open Settings Modal (`⌘,` or sidebar `설정` button)
    const sidebarSettingsPt = await cdp.eval(`(() => {
      const btns = Array.from(document.querySelectorAll('aside button'));
      const btn = btns.find(b => b.textContent?.trim() === '설정');
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (sidebarSettingsPt) {
      await cdp.clickPoint(sidebarSettingsPt.x, sidebarSettingsPt.y);
    } else {
      await cdp.pressKey({ key: ',', code: 'Comma', windowsVirtualKeyCode: 188, modifiers: 4 });
    }

    await cdp.waitFor(`document.body.innerText.includes('설정 검색 (⌘F)') || Boolean(document.querySelector('input[placeholder*="설정 검색"]'))`, {
      timeoutMs: 6_000,
      label: 'settings modal open',
    });

    // Navigate to `채팅 · 입력` and verify/toggle `pendingMessageMode` -> `자동 (스티어링·대기열)`
    const chatSectionPt = await cdp.eval(`(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      const btn = btns.find(b => b.textContent?.trim() === '채팅 · 입력');
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (!chatSectionPt) throw new Error('채팅 · 입력 section button not found in Settings');
    await cdp.clickPoint(chatSectionPt.x, chatSectionPt.y);

    await cdp.waitFor(`document.body.innerText.includes('자동 (스티어링·대기열)')`, {
      timeoutMs: 5_000,
      label: 'pendingMessageMode option visible',
    });

    // Click `대기열에 추가` first, then `자동 (스티어링·대기열)` to verify round-trip config persistence
    for (const optLabel of ['대기열에 추가', '자동 (스티어링·대기열)']) {
      const optPt = await cdp.eval(`(() => {
        const btns = Array.from(document.querySelectorAll('button'));
        const btn = btns.find(b => b.textContent?.trim() === ${JSON.stringify(optLabel)});
        if (!btn) return null;
        btn.scrollIntoView({ block: 'center' });
        const r = btn.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      if (!optPt) throw new Error(`Option button not found: ${optLabel}`);
      await cdp.clickPoint(optPt.x, optPt.y);
      await sleep(300);
    }

    const pendingModePersisted = await cdp.eval(`(async () => {
      const snap = await window.deskKernel.introspection.getSnapshot();
      return snap?.plugins?.['pane-chat']?.currentConfig?.pendingMessageMode ?? null;
    })()`);

    // Navigate to `테마 · 화면` and test dark <-> light theme toggle
    const themeSectionPt = await cdp.eval(`(() => {
      const btns = Array.from(document.querySelectorAll('button'));
      const btn = btns.find(b => b.textContent?.trim() === '테마 · 화면');
      if (!btn) return null;
      const r = btn.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (!themeSectionPt) throw new Error('테마 · 화면 section button not found in Settings');
    await cdp.clickPoint(themeSectionPt.x, themeSectionPt.y);
    await cdp.waitFor(`document.body.innerText.includes('화면 테마')`, {
      timeoutMs: 5_000,
      label: 'theme settings visible',
    });

    const themeStates = {};
    for (const [label, expected] of [
      ['어둡게', 'dark'],
      ['밝게', 'light'],
    ]) {
      const pt = await cdp.eval(`(() => {
        const btns = Array.from(document.querySelectorAll('button'));
        const btn = btns.find(b => b.textContent?.trim() === ${JSON.stringify(label)});
        if (!btn) return null;
        btn.scrollIntoView({ block: 'center' });
        const r = btn.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`);
      if (!pt) throw new Error(`Theme button not found: ${label}`);
      await cdp.clickPoint(pt.x, pt.y);
      await sleep(300);
      themeStates[expected] = await cdp.eval(`(() => {
        const root = document.documentElement;
        const cs = getComputedStyle(root);
        return {
          datasetTheme: root.dataset.theme,
          bgVar: cs.getPropertyValue('--bg').trim(),
          fgVar: cs.getPropertyValue('--fg').trim(),
          overflowX: root.scrollWidth > window.innerWidth,
        };
      })()`);
    }

    // Close Settings modal
    await cdp.pressKey({ key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await sleep(300);

    const allProvidersSwitched =
      providerSwitchResults.length === 4 && providerSwitchResults.every((r) => r.ok);
    const themeOk =
      themeStates.dark?.datasetTheme === 'dark' &&
      !themeStates.dark?.overflowX &&
      themeStates.light?.datasetTheme === 'light' &&
      !themeStates.light?.overflowX;
    const pendingOk = pendingModePersisted === 'auto';

    record(
      '검증 4: 채팅창 3사·3모드 전환 & 설정 UI (pendingMessageMode + 다크/라이트)',
      emptyChatReady && allProvidersSwitched && composerModeSwitchOk && pendingOk && themeOk,
      `switches=${providerSwitchResults.map((r) => `${r.label}:${r.ok}(badge=${r.badgeText},picker=${r.modelPickerOpened})`).join(',')}, composer3Mode=${composerModeSwitchOk}, pendingMessageMode=${pendingModePersisted}, dark=${themeStates.dark?.datasetTheme}(${themeStates.dark?.bgVar}), light=${themeStates.light?.datasetTheme}(${themeStates.light?.bgVar})`
    );

    // =========================================================================
    // 최종 에러 & 리크 전수 감사
    // =========================================================================
    await sleep(500);
    const cdpLeakWarnings = cdp.consoleWarnings.filter((w) => /MaxListenersExceededWarning/i.test(w.text));
    const zeroErrors =
      mainFatalLines.length === 0 &&
      mainRendererErrors.length === 0 &&
      mainLeakWarnings.length === 0 &&
      mainDeprecationWarnings.length === 0 &&
      cdpLeakWarnings.length === 0 &&
      cdp.pageErrors.length === 0 &&
      cdp.consoleErrors.length === 0 &&
      cdp.logErrors.length === 0 &&
      userDataRespected;

    record(
      '전수 에러·격리 감사 (Main + Renderer CDP)',
      zeroErrors,
      `mainFatal=${mainFatalLines.length}, mainRendererErr=${mainRendererErrors.length}, maxListenerLeaks=${mainLeakWarnings.length + cdpLeakWarnings.length}, deprecations=${mainDeprecationWarnings.length}, pageErrors=${cdp.pageErrors.length}, consoleErrors=${cdp.consoleErrors.length}, logErrors=${cdp.logErrors.length}, userDataIsolated=${userDataRespected}`
    );

    if (!zeroErrors) {
      console.error('\n--- COLLECTED ERRORS / AUDIT FAILURES ---');
      if (!userDataRespected) console.error(`--user-data-dir (${USER_DATA_DIR}) was ignored by electron/main.ts`);
      if (mainFatalLines.length) console.error('Main fatal lines:', mainFatalLines);
      if (mainRendererErrors.length) console.error('Main [renderer:error/fail-load] errors:', mainRendererErrors);
      if (mainLeakWarnings.length) console.error('Main MaxListenersExceededWarning:', mainLeakWarnings);
      if (mainDeprecationWarnings.length) console.error('Main deprecation warnings:', mainDeprecationWarnings);
      if (cdpLeakWarnings.length) console.error('CDP MaxListenersExceededWarning:', cdpLeakWarnings);
      if (cdp.pageErrors.length) console.error('CDP pageErrors:', cdp.pageErrors);
      if (cdp.consoleErrors.length) console.error('CDP consoleErrors:', cdp.consoleErrors);
      if (cdp.logErrors.length) console.error('CDP logErrors:', cdp.logErrors);
    }

    if (cdp.consoleWarnings.length > 0) {
      console.log('\n--- COLLECTED WARNINGS (informational) ---');
      for (const w of cdp.consoleWarnings.slice(0, 20)) {
        console.log(`  [warn] ${w.text}`);
      }
    }
    if (mainStderr.length > 0) {
      console.log(`\n--- MAIN STDERR (${mainStderr.length} lines, showing up to 25) ---`);
      for (const l of mainStderr.slice(0, 25)) {
        console.log(`  [stderr] ${l}`);
      }
    }
  } finally {
    if (cdp) cdp.close();
    await terminateProcessTree(child);

    // Clean up temporary user-data-dir
    fs.rmSync(USER_DATA_DIR, { recursive: true, force: true });

    // Restore original user config files so E2E leaves zero config drift
    for (const [filePath, originalBuf] of configBackups.entries()) {
      if (originalBuf !== null) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, originalBuf);
      } else if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    }
    console.log('[E2E] Cleanup complete: Electron exited, temporary profile removed, user configs restored.');
  }

  const allPassed = results.length > 0 && results.every((r) => r.pass);
  console.log('\n=== SUMMARY ===');
  console.log(JSON.stringify({ allPassed, results, screenshots: screenshotPaths }, null, 2));
  process.exit(allPassed ? 0 : 1);
}

main().catch((err) => {
  console.error('[E2E:FATAL]', err);
  process.exit(1);
});
