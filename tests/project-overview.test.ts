import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { listProjectFiles, projectContext, projectReference } from '../electron/plugins/pane-launcher/project';
import { quickPanes } from '../src/plugins/pane-launcher/types';
import { sidebarSessions } from '../src/plugins/sidebar-workspace/sidebarModel';
import type { ChatTabState } from '../src/plugins/pane-chat/chatStore';

test('project explorer keeps folder boundaries and sends metadata only', async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'overview-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const cwd = path.join(home, 'studio');
  await mkdir(path.join(home, '.pi/agent'), { recursive: true });
  await mkdir(path.join(cwd, '.pi/skills/script'), { recursive: true });
  await mkdir(path.join(cwd, 'work'));
  await symlink(home, path.join(cwd, 'alias'));
  await symlink(home, path.join(cwd, '.agents'));
  for (const file of ['.pi/agent/AGENTS.md', 'studio/AGENTS.md', 'studio/.pi/skills/script/SKILL.md',
    'studio/auth.json', 'studio/.env', 'studio/private.key', 'studio/work/first.md']) {
    await writeFile(path.join(home, file), 'PRIVATE_VALUE');
  }
  await writeFile(path.join(cwd, 'requirements.txt'), 'numpy==2.1.0\n--index-url https://PRIVATE_VALUE\n');
  await writeFile(path.join(cwd, 'package.json'), JSON.stringify({
    dependencies: { library: '^1.2.3', repo: 'https://PRIVATE_VALUE' }, devDependencies: { build: '1.0' },
    scripts: { start: 'PRIVATE_VALUE' },
  }));
  assert.deepEqual((await listProjectFiles({ cwd })).entries.map(e => e.name),
    ['work', 'AGENTS.md', 'package.json', 'requirements.txt']);
  for (const item of ['..', '.', 'work/..', '/work', '.pi', 'alias', 'work\\..']) {
    await assert.rejects(listProjectFiles({ cwd, parts: [item] }));
  }
  assert.deepEqual((await listProjectFiles({ cwd, parts: ['work'] })).entries, [{ name: 'first.md', folder: false }]);
  const ctx = await projectContext(cwd, home);
  assert.deepEqual(ctx.instructions.map(d => d.scope), ['project', 'global']);
  assert.deepEqual(ctx.skills.map(d => d.label), ['script']);
  assert.deepEqual(ctx.dependencies.map(dep => dep.version), ['^1.2.3', '', '1.0', '==2.1.0']);
  assert.ok(!JSON.stringify(ctx).includes('PRIVATE_VALUE'));
  for (const ref of [...ctx.instructions, ...ctx.skills]) {
    assert.equal(await projectReference(cwd, ref.path, home), 'PRIVATE_VALUE');
  }
  await assert.rejects(projectReference(cwd, path.join(cwd, 'auth.json'), home));
});

test('sidebar focuses open tabs, dedupes history by engine, keeps drafts and separate scoped ids', () => {
  const tab = (id: string, external: string | null, adapterId = 'agent-pi') => ({
    tabId: id, groupId: 'group', title: id, state: {
      sessionId: id, adapterId, externalSessionId: external, cwd: '/p/' + id,
    } as ChatTabState,
  });
  const saved = { conversationId: 'pi1:alpha:x', adapterId: 'agent-pi', projectLabel: '', title: 'saved',
    source: 'app' as const, updatedAt: 4, currentContext: 90, model: 'gpt', projectId: '/p/first' };
  const { rows, open } = sidebarSessions([saved, { ...saved, adapterId: 'agent-codex' }], [
    tab('first', 'pi1:alpha:x'), tab('second', 'pi1:bravo:x'), tab('third', null), tab('four', null),
  ]);
  assert.deepEqual(rows.map(r => r.title), ['first', 'second', 'third', 'four', 'saved']);
  assert.equal(rows[0].currentContext, 90);
  assert.equal(open.get(rows[2])?.tabId, 'third');
  assert.equal(open.size, 4);
  assert.deepEqual(quickPanes(['other', 'launcher', 'terminal', 'chat', 'webview', 'diff'].map(type => ({ type })))
    .map(p => p.type), ['chat', 'terminal', 'webview', 'diff', 'launcher']);
});
