#!/usr/bin/env node
/**
 * 4대 엔진 라이브 헬스·프로토콜 검증기 (agy / codex / claude / pi)
 * 실제 설치된 CLI/SDK 바이너리·버전·인증/설정·모델 카탈로그·툴 팩토리를 비파괴로 점검한다.
 * 기본 출력에는 개인 계정명·이메일을 노출하지 않는다.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const jsonOut = process.argv.includes('--json');

async function runCmd(bin, args, opts = {}) {
  const started = Date.now();
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      timeout: opts.timeout ?? 15_000,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, ...(opts.env ?? {}) },
    });
    return { ok: true, stdout: stdout.trim(), stderr: stderr.trim(), ms: Date.now() - started };
  } catch (err) {
    return {
      ok: false,
      error: err?.message ?? String(err),
      stdout: String(err?.stdout ?? '').trim(),
      stderr: String(err?.stderr ?? '').trim(),
      ms: Date.now() - started,
    };
  }
}

function findExecutable(candidates) {
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const c of candidates) {
    if (path.isAbsolute(c)) {
      if (fs.existsSync(c)) return c;
      continue;
    }
    for (const dir of pathDirs) {
      const full = path.join(dir, c);
      try {
        fs.accessSync(full, fs.constants.X_OK);
        if (fs.statSync(full).isFile()) return fs.realpathSync(full);
      } catch {}
    }
  }
  return null;
}

async function verifyAgy() {
  const bin = findExecutable([
    path.join(os.homedir(), '.local/bin/agy'),
    'agy',
  ]);
  if (!bin) return { engine: 'agent-agy', ok: false, error: 'agy binary not found' };
  const ver = await runCmd(bin, ['--version']);
  const models = await runCmd(bin, ['models'], { timeout: 20_000 });
  const modelLines = models.ok
    ? models.stdout.split('\n').filter((l) => l.includes('\t')).map((l) => l.split('\t')[0].trim())
    : [];
  const cliDb = path.join(os.homedir(), '.gemini/antigravity-cli/conversation_summaries.db');
  const appDb = path.join(os.homedir(), '.gemini/antigravity/conversation_summaries.db');
  const claudeViaAgy = modelLines.filter((m) => /^claude-/i.test(m)).length;
  return {
    engine: 'agent-agy',
    ok: ver.ok && modelLines.length > 0,
    version: ver.stdout || null,
    modelCount: modelLines.length,
    claudeModelsViaAgy: claudeViaAgy,
    cliDbExists: fs.existsSync(cliDb),
    appDbExists: fs.existsSync(appDb),
    ms: ver.ms + models.ms,
    ...(ver.ok && modelLines.length > 0 ? {} : { error: ver.error || models.error || 'no models listed' }),
  };
}

async function verifyCodex() {
  const configured = path.join(
    os.homedir(),
    '.local/share/codex-cli/0.177.3/node_modules/@openai/codex-darwin-arm64/vendor/aarch64-apple-darwin/bin/codex',
  );
  const bin = findExecutable([configured, path.join(os.homedir(), '.local/bin/codex'), 'codex']);
  if (!bin) return { engine: 'agent-codex', ok: false, error: 'codex binary not found' };
  const ver = await runCmd(bin, ['--version']);
  const appServerHelp = await runCmd(bin, ['app-server', '--help']);
  const workersRoot = path.join(os.homedir(), '.codex-workers');
  let workerAccountCount = 0;
  try {
    workerAccountCount = fs
      .readdirSync(workersRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory() && fs.existsSync(path.join(workersRoot, d.name, 'auth.json')))
      .length;
  } catch {}
  const defaultAuth = fs.existsSync(path.join(os.homedir(), '.codex', 'auth.json'));
  const authReady = defaultAuth || workerAccountCount > 0;
  return {
    engine: 'agent-codex',
    ok: ver.ok && appServerHelp.ok && authReady,
    version: ver.stdout || null,
    appServerReady: appServerHelp.ok,
    authReady,
    workerAccountCount,
    ms: ver.ms + appServerHelp.ms,
    ...(ver.ok && appServerHelp.ok && authReady
      ? {}
      : { error: ver.error || appServerHelp.error || 'no Codex auth.json found' }),
  };
}

async function verifyClaude() {
  const bin = findExecutable([path.join(os.homedir(), '.local/bin/claude'), 'claude']);
  if (!bin) return { engine: 'agent-claude', ok: false, error: 'claude binary not found' };
  const ver = await runCmd(bin, ['--version']);
  const authCmd = await runCmd(bin, ['auth', 'status'], { timeout: 10_000 });
  let loggedIn = false;
  let subscriptionType = null;
  if (authCmd.ok) {
    try {
      const start = authCmd.stdout.indexOf('{');
      const end = authCmd.stdout.lastIndexOf('}');
      if (start >= 0 && end > start) {
        const parsed = JSON.parse(authCmd.stdout.slice(start, end + 1));
        loggedIn = Boolean(parsed.loggedIn);
        subscriptionType = parsed.subscriptionType || null;
      }
    } catch {}
  }
  let sdkVersion = null;
  try {
    const pkgPath = path.resolve(
      path.dirname(new URL(import.meta.url).pathname),
      '../node_modules/@anthropic-ai/claude-agent-sdk/package.json',
    );
    sdkVersion = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version;
  } catch {}
  const configExists = fs.existsSync(path.join(os.homedir(), '.claude.json'));
  const authReady = configExists && loggedIn;
  return {
    engine: 'agent-claude',
    ok: ver.ok && Boolean(sdkVersion) && authReady,
    version: ver.stdout || null,
    sdkVersion,
    configExists,
    loggedIn,
    subscriptionType,
    note: 'live billing/quota is only verified on an actual inference turn',
    ms: ver.ms + authCmd.ms,
    ...(ver.ok && sdkVersion && authReady
      ? {}
      : { error: ver.error || (!sdkVersion ? 'SDK missing' : 'Claude CLI not logged in') }),
  };
}

const REQUIRED_PI_FACTORIES = [
  'createAgentSession',
  'createBashToolDefinition',
  'createEditToolDefinition',
  'createReadToolDefinition',
  'createWriteToolDefinition',
];

async function verifyPi() {
  const bin = findExecutable(['pi', path.join(os.homedir(), '.nvm/versions/node/v24.19.0/bin/pi')]);
  if (!bin) return { engine: 'agent-pi', ok: false, error: 'pi binary not found' };
  const ver = await runCmd(bin, ['--version']);
  const root = path.dirname(path.dirname(path.dirname(bin)));
  const sdkPath = path.join(root, 'dist', 'index.js');
  let sdkExports = [];
  if (fs.existsSync(sdkPath)) {
    try {
      const mod = await import(`file://${sdkPath}`);
      sdkExports = REQUIRED_PI_FACTORIES.filter((k) => typeof mod[k] === 'function');
    } catch (err) {
      return { engine: 'agent-pi', ok: false, version: ver.stdout, error: err?.message ?? String(err) };
    }
  }
  const missingFactories = REQUIRED_PI_FACTORIES.filter((k) => !sdkExports.includes(k));
  const builtWorker = path.resolve(
    path.dirname(new URL(import.meta.url).pathname),
    '../dist-electron/pi-worker.mjs',
  );
  const builtWorkerExists = fs.existsSync(builtWorker);
  const ok = ver.ok && missingFactories.length === 0 && builtWorkerExists;
  return {
    engine: 'agent-pi',
    ok,
    version: ver.stdout || null,
    sdkLoaded: sdkExports.includes('createAgentSession'),
    factoriesPresent: sdkExports.length,
    factoriesRequired: REQUIRED_PI_FACTORIES.length,
    missingFactories,
    builtWorkerExists,
    ms: ver.ms,
    ...(ok ? {} : { error: ver.error || (missingFactories.length ? `missing factories: ${missingFactories.join(',')}` : 'pi-worker.mjs not built') }),
  };
}

const results = await Promise.all([verifyAgy(), verifyCodex(), verifyClaude(), verifyPi()]);
const allOk = results.every((r) => r.ok);

if (jsonOut) {
  console.log(JSON.stringify({ ok: allOk, checkedAt: new Date().toISOString(), engines: results }, null, 2));
} else {
  console.log('=== 제제이야 4대 엔진 라이브 헬스체크 ===');
  for (const r of results) {
    const icon = r.ok ? 'PASS' : 'FAIL';
    const extra = r.engine === 'agent-agy'
      ? `models=${r.modelCount} (claudeViaAgy=${r.claudeModelsViaAgy}) cliDb=${r.cliDbExists} appDb=${r.appDbExists}`
      : r.engine === 'agent-codex'
        ? `appServer=${r.appServerReady} auth=${r.authReady} workerAccounts=${r.workerAccountCount}`
        : r.engine === 'agent-claude'
          ? `sdk=${r.sdkVersion} loggedIn=${r.loggedIn} tier=${r.subscriptionType || 'unknown'}`
          : `sdk=${r.sdkLoaded} factories=${r.factoriesPresent}/${r.factoriesRequired} workerBuilt=${r.builtWorkerExists}`;
    console.log(`[${icon}] ${r.engine.padEnd(13)} | ${String(r.version || '-').padEnd(26)} | ${extra} (${r.ms ?? 0}ms)`);
    if (r.error) console.log(`       error: ${r.error}`);
  }
}

process.exitCode = allOk ? 0 : 1;
