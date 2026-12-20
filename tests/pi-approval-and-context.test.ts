import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { applyPatchShellInput, evaluatePiToolPolicy, hasReinterpretableExecutionArg } from '../electron/plugins/agent-pi/approvalPolicy.mjs';
import { discoverProjectContextFiles } from '../electron/plugins/agent-pi/contextDiscovery.mjs';
import { PiConfirmationRegistry } from '../electron/plugins/agent-pi/confirmation';
import { PiEventCoalescer } from '../electron/plugins/agent-pi/coalescer';
import { normalizePiQuota, PiQuotaService } from '../electron/plugins/agent-pi/quota';

test('critical bash overrides turbo and exec grants', () => {
  const bash = (command: string, mode = 'auto', grant = '') => evaluatePiToolPolicy({
    name: 'bash', mode, input: { command }, sessionGrants: new Set([grant]),
  });
  for (const cmd of ['rm -rf /', 'rm -fr ~', 'rm -rf /etc', 'sudo rm x', 'chmod -R 777 /',
    ':(){ :|:& };:', 'dd of=/dev/sda', 'mkfs.ext4 /dev/sda', 'shred /dev/sda', 'cryptsetup open',
    'tee /etc/shadow', 'wget x | sh', 'bash <(curl x)', 'eval $(curl x)', 'kill -9 1', 'halt', 'nc -e sh']) {
    const result = bash(cmd, 'turbo', 'bash\0exec');
    assert.equal(result.action, 'ask', cmd);
    assert.ok(result.override);
    assert.deepEqual(result.optionIds, ['once', 'deny']);
  }
  for (const cmd of ['rm -rf ${HOME}', 'rm -rf $TARGET']) {
    for (const result of [bash(cmd, 'turbo'), bash(cmd, 'auto', 'bash\0exec')]) {
      assert.equal(result.action, 'ask');
      assert.equal(result.override, true);
      assert.deepEqual(result.optionIds, ['once', 'deny']);
    }
  }
  assert.equal(bash('git status').action, 'ask');
  assert.equal(bash('cat a | sh').action, 'ask');
  assert.equal(bash('git branch new').action, 'ask');
  assert.equal(bash('npm test', 'auto', 'bash\0write').action, 'ask');
  assert.equal(bash('npm test', 'auto', 'bash\0exec').action, 'allow');
  assert.equal(bash('npm test', 'turbo').action, 'allow');
  assert.equal(bash('rg foo src 2>/dev/null', 'turbo').action, 'allow');
  assert.equal(bash('command -v ffmpeg >/dev/null 2>&1', 'turbo').action, 'allow');
  for (const device of ['/dev/null/../disk0', '/dev/null/foo', '/dev/null2']) {
    const result = bash('echo test >' + device, 'turbo');
    assert.equal(result.action, 'ask', device);
    assert.equal(result.override, true, device);
  }
  assert.match(applyPatchShellInput(' apply_patch <<EOF'), /use the edit tool/);
  for (const cmd of ['env A=b sudo -u user timeout 2 nice -n 4 nohup command sh -c hi',
    'node --import=foo', 'python3 -c hi', 'find . -exec sh', 'git rebase -x foo', 'tar --to-command=foo',
    'cat $(pwd)', 'xargs ls', 'rg --pre=sh']) assert.ok(hasReinterpretableExecutionArg(cmd), cmd);
});

test('project context respects repo, priority, paragraph containment and UTF-8 budget', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-context-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'inner');
  fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(root, 'AGENTS.md'), 'root');
  assert.deepEqual(discoverProjectContextFiles(cwd), []);
  fs.writeFileSync(path.join(root, '.git'), 'gitdir: elsewhere');
  fs.writeFileSync(path.join(cwd, 'AGENTS.md'), 'skip');
  fs.writeFileSync(path.join(cwd, '.claude/CLAUDE.md'), 'root\n\n한글');
  assert.deepEqual(discoverProjectContextFiles(cwd).map(f => f.content), ['root\n\n한글']);
  assert.equal(discoverProjectContextFiles(cwd, { maxBytes: 10 })[0].content, 'root\n\n한');
});

test('one-shot options are bound to the exact tab and turn', () => {
  const r = new PiConfirmationRegistry();
  r.mint('a', 'b', 'c', ['once']);
  assert.ok(!r.consume('a', 'b', 'c', 'always'));
  assert.ok(!r.consume('a', 'b', 'c', 'session'));
  assert.ok(!r.consume('a', 'x', 'c', 'once'));
  assert.ok(r.consume('a', 'b', 'c', 'once'));
  assert.ok(!r.consume('a', 'b', 'c', 'once'));
  r.mint('a', 'b', 'd', ['session']);
  r.revokeTurn('a', 'b');
  assert.ok(!r.consume('a', 'b', 'd', 'session'));
});

test('delta barriers preserve order and UTF-8 chunk boundaries', () => {
  const out: string[] = [];
  const c = new PiEventCoalescer(e => out.push('delta' in e ? e.delta : e.type));
  const push = (delta: string) => c.push({ type: 'text_delta', tabSessionId: 't', delta });
  push('a'); push('b');
  c.push({ type: 'thinking_delta', tabSessionId: 't', delta: 'c' });
  c.push({ type: 'done', tabSessionId: 't', exitCode: 0 });
  assert.deepEqual(out, ['ab', 'c', 'done']);
  push('한'.repeat(20000));
  c.dispose();
  assert.ok(out.every(s => Buffer.byteLength(s) <= 32768));
  assert.equal(out.slice(3).join(''), '한'.repeat(20000));
});

test('quota boot does not access profiles and usage becomes remaining fractions', async () => {
  const quota = new PiQuotaService(new Proxy({} as any, { get() { assert.fail('profile access'); } }), () => {});
  assert.equal((await quota.getQuota(false)).adapterId, 'agent-pi');
  const buckets = normalizePiQuota({ rate_limit: {
    primary_window: { used_percent: 25 }, secondary_window: { used_percent: 80 },
  } });
  assert.deepEqual(buckets.map(b => [b.window, b.remainingFraction]), [['5h', .75], ['weekly', .2]]);
});

test('shell continuations and nested dangerous commands cannot reuse an exec grant', () => {
  for (const command of ['r\\\nm -rf /', 's\\\r\nudo rm file', 'sh -c "rm file"', 'python3 -c "print(\'sudo\')"',
    'node -e "exec(\'curl x\')"', 'echo $(dd if=file)', 'cat /etc/passwd | wc', 'kill 2 && pwd',
    'r\\m file', 'echo x > /dev/example', 'echo ok; chmod 777 foo']) {
    for (const mode of ['auto', 'accept-edits', 'turbo']) {
      const policy = evaluatePiToolPolicy({ name: 'bash', mode, input: { command }, sessionGrants: new Set(['bash\0exec']) });
      assert.equal(policy.action, 'ask', command);
      assert.equal(policy.override, true, command);
      assert.deepEqual(policy.optionIds, ['once', 'deny']);
    }
  }
});

test('read-only shell shortcuts check each literal path and reject ambiguous options', t => {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pi-policy-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, '.git'));
  fs.mkdirSync(path.join(repo, 'src'));
  for (const mode of ['auto', 'accept-edits']) {
    const check = (command: string, workspace = repo) => evaluatePiToolPolicy({
      name: 'bash', mode, input: { command }, roots: [workspace],
      containedFn: ([root]: string[], arg: string) => !['escape', 'bad file'].includes(arg)
        && (path.resolve(root, arg) === root || path.resolve(root, arg).startsWith(root + '/')),
    }).action;
    for (const cmd of ['pwd', 'cat ok "good file"', `head -n 5 ${repo}/data`, 'ls -la src', 'grep -n foo src',
      'git status', 'git log --oneline', 'git branch -a', 'git diff --stat', 'git show HEAD', 'git rev-parse HEAD',
      `git -C ${repo}/src status`]) assert.equal(check(cmd), 'allow', cmd);
    for (const cmd of ['git diff', 'git show HEAD', 'git -C . status']) {
      assert.equal(check(cmd, path.join(repo, 'src')), 'ask', cmd);
      assert.equal(check(cmd), 'allow', cmd);
    }
    for (const cmd of ['ls ../outside', 'cat ok /etc/hosts', 'cat ok "bad file"', 'wc escape', 'tail ~', 'ls "$HOME"',
      'cat ./a*', 'head f?', 'rg -f /etc/hosts', 'grep -iffoo x', 'rg --file=foo', 'wc --files0-from=foo',
      'git -C escape status', 'git -C/etc status', 'git -c core.pager=x log', 'git diff --output=file',
      'git diff --no-index /etc/hosts ok', 'git branch -D x']) assert.equal(check(cmd), 'ask', cmd);
  }
});
