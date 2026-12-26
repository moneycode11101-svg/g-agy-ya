import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertNoSymlinkEscape, getJagyaPaths } from '../shared/jagyaPaths.mjs';

const localDirs = ['.agy/gates', '.omp/rules', '.claude/gates', '.cursor/rules'];
const inside = (root, file) => {
  const rel = path.relative(root, file);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
};

function unsafeCommand(command, project) {
  if (typeof command === 'string') {
    // Reject relative executable paths, including quoted paths and shell stages.
    return /(?:^|[\s;|&(`'"])[^\s/;|&()`'":]+\//.test(command);
  }
  const file = command?.[0];
  if (!Array.isArray(command) || !file || typeof file !== 'string') return true;
  if (!path.isAbsolute(file)) return file.includes(path.sep);
  return project && (inside(project, file) || (fs.existsSync(file) && inside(project, fs.realpathSync(file))));
}

export function loadGlobalToolGates({ globalDir = getJagyaPaths().gatesDir, projectDir } = {}) {
  const rules = [], rejectedProjectRules = [];
  const scanned = new Set();
  function scan(dir, project) {
    if (scanned.has(dir)) return;
    scanned.add(dir);
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch { return; }
    for (const entry of entries) {
      const file = path.join(dir, entry.name);
      if (project && entry.isDirectory()) { scan(file, true); continue; }
      if (!entry.isFile() || !file.endsWith('.json')) continue;
      try {
        // Project data is untrusted and only read for rejection diagnostics.
        if (project && fs.statSync(file).size > 1024 * 1024) {
          rejectedProjectRules.push({ file, source: 'project' });
          continue;
        }
        const rule = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!rule || !Object.hasOwn(rule, 'command')) continue;
        if (project || rule.source === 'project') {
          rejectedProjectRules.push({ id: rule.id, file, source: 'project' });
        } else if (rule.id && rule.gate === 'before' && rule.enabled !== false && Array.isArray(rule.tools)) {
          if (!unsafeCommand(rule.command, project)) rules.push({ ...rule, source: 'global', trustedDir: dir });
        }
      } catch { /* Ignore unreadable or invalid JSON. */ }
    }
  }
  const project = projectDir && fs.existsSync(projectDir) ? fs.realpathSync(projectDir) : null;
  if (project) {
    for (const dir of localDirs) {
      const local = path.resolve(project, dir);
      // Never recurse through a project-controlled symlink into another tree.
      if (fs.existsSync(local) && fs.realpathSync(local) === local) scan(local, true);
    }
  }
  globalDir = path.resolve(globalDir);
  if (fs.existsSync(globalDir)) {
    try {
      const root = [getJagyaPaths().root, os.homedir(), os.tmpdir()]
        .find(dir => inside(dir, globalDir)) ?? path.parse(globalDir).root;
      assertNoSymlinkEscape(root, globalDir);
      const real = fs.realpathSync(globalDir);
      scan(real, !!project && inside(project, real));
    } catch {
      rejectedProjectRules.push({ file: globalDir, source: 'project' });
    }
  }
  return { rules, rejectedProjectRules };
}

const transfer = /(?:^|[\s/;&|(`'"])(?:(?:curl|wget|nc|ncat|ssh|scp|rsync)|gh\s+(?:issue|pr|gist)|git\s+push)(?=$|[\s;&|<>)'"])/i;
const sensitive = /sk-(?:proj|ant|svcacct|live|test)-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{30,}|xox[baprs]-[0-9A-Za-z-]{10,}|BEGIN (?:RSA|OPENSSH|EC|PGP) PRIVATE KEY|(?:\.codex(?:-workers)?|auth\.json|\.env(?!\.(?:example|sample|template|dist)\b))\b/;

// Keep quoted arguments and nested command substitutions with their pipeline.
function* pipelines(command) {
  let start = 0, quote = '';
  const stack = [];
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === '\\' && quote !== "'") { i++; continue; }
    if (quote !== "'" && (c === '`' || command.startsWith('$(', i))) {
      if (c === '`' && stack.at(-1)?.end === c) quote = stack.pop().quote;
      else {
        stack.push({ quote, end: c === '`' ? c : ')' });
        quote = '';
        if (c === '$') i++;
      }
    } else if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") quote = c;
    else if (stack.length) {
      if (c === stack.at(-1).end) quote = stack.pop().quote;
    } else if (c === ';' || c === '\n' || ((c === '&' || c === '|') && command[i+1] === c)) {
      yield command.slice(start, i);
      if (c === '&' || c === '|') i++;
      start = i + 1;
    }
  }
  yield command.slice(start);
}

function externalTransfer(command) {
  if (typeof command !== 'string' || !sensitive.test(command)) return false;
  for (const pipeline of pipelines(command)) {
    if (!sensitive.test(pipeline)) continue;
    // A literal search for "curl" in a local file is not a curl invocation.
    if (pipeline.split(/[;&|\n(`]/).some(stage =>
      !/^\s*(?:cat|head|tail|grep|rg|echo|printf)\s/.test(stage) && transfer.test(stage))) return true;
  }
  return false;
}

function inScope(cwd, target, roots) {
  if (!target || typeof target !== 'string' || /^[@~]/.test(target)) return false;
  const file = path.resolve(cwd, target);
  let existing = file;
  while (!fs.lstatSync(existing, { throwIfNoEntry: false })) {
    if (path.dirname(existing) === existing) return false;
    existing = path.dirname(existing);
  }
  const real = fs.realpathSync(existing);
  return roots.some(root => {
    const dir = path.resolve(cwd, root);
    return inside(dir, file) && inside(fs.realpathSync(dir), real);
  });
}

function run(rule, ctx) {
  const { toolName: tool, toolCallId, input: args, cwd, adapter } = ctx;
  const [file, ...argv] = Array.isArray(rule.command) ? rule.command : ['/bin/sh', '-c', rule.command];
  const ms = rule.timeoutMs ?? ctx.timeoutMs;
  const timeout = Number.isFinite(ms) && ms > 0 ? Math.min(ms, 15000) : 5000;
  const payload = JSON.stringify({ tool, toolCallId, arguments: args, cwd, adapter });
  const project = fs.realpathSync(cwd);
  const defaultDir = getJagyaPaths().gatesDir;
  const trustedCwd = fs.realpathSync(rule.trustedDir || (fs.existsSync(defaultDir) ? defaultDir : os.homedir()));
  if (trustedCwd !== rule.trustedDir && inside(project, trustedCwd)) return 'Gate directory changed';
  if (unsafeCommand(rule.command, project)) return 'Unsafe gate command';
  const safeDirs = value => value.split(path.delimiter).flatMap(p => {
    if (!path.isAbsolute(p) || inside(project, p)) return [];
    try {
      const real = fs.realpathSync(p);
      return inside(project, real) || real.includes(path.delimiter) ? [] : [real];
    } catch { return []; }
  });
  const dirs = safeDirs(process.env.PATH || '');
  if (!dirs.length) dirs.push(...safeDirs('/usr/bin:/bin'));
  if (!dirs.length) throw new Error('No trusted PATH');
  if (!path.isAbsolute(file) && dirs.some(dir => unsafeCommand([path.join(dir, file)], project))) {
    return 'Unsafe gate executable';
  }
  const env = { PATH: dirs.join(path.delimiter), HOME: os.homedir(), LANG: 'en_US.UTF-8' };
  return new Promise((resolve, reject) => {
    const child = spawn(file, argv, { cwd: trustedCwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    const timer = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch { child.kill('SIGKILL'); }
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      reject(Object.assign(new Error('Tool gate timed out'), { killed: true }));
    }, timeout);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => {
      clearTimeout(timer);
      if (code === 0) resolve(null);
      else if (code === null) reject(new Error('Tool gate terminated'));
      else resolve(rule.message || stderr.trim() || 'Blocked by deterministic tool gate');
    });
    child.stdout.resume();
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => {
      if (stderr.length < 65536) stderr += chunk.slice(0, 65536 - stderr.length);
    });
    child.stdin.on('error', () => {}); // early exit can close the pipe before stdin drains
    child.stdin.end(payload);
  });
}

export async function evaluateToolGate(ctx) {
  const { toolName, input, cwd = process.cwd(), rules = [], allowedScopeRoots } = ctx;
  const block = (ruleId, reason) => ({ allow: false, ruleId, reason });
  if (ctx.dlp !== false && ['bash', 'run_job'].includes(toolName) &&
      externalTransfer(input?.command)) {
    return block('builtin:dlp', 'DLP: external transfer references credentials or sensitive files.');
  }
  if (allowedScopeRoots && ['edit', 'write'].includes(toolName)) {
    try {
      if (!inScope(cwd, input?.path, allowedScopeRoots)) return block('builtin:scope', 'Outside allowed scope.');
    } catch { return block('builtin:scope', 'Cannot verify allowed scope.'); }
  }
  const warnings = [];
  for (const rule of rules) {
    if (rule.enabled === false || rule.gate !== 'before' || !rule.tools?.includes(toolName)) continue;
    if (rule.source === 'project') return block(rule.id, 'Project command rules are forbidden.');
    try {
      const reason = await run(rule, { ...ctx, cwd });
      if (reason) return block(rule.id, reason);
    } catch (error) {
      const reason = error.killed ? 'Tool gate timed out' : 'Tool gate execution failed';
      if (rule.onError === 'block') return block(rule.id, rule.message || reason);
      warnings.push(rule.id + ': ' + reason);
    }
  }
  return warnings.length ? { allow: true, warnings, warning: warnings.join('; ') } : { allow: true };
}
