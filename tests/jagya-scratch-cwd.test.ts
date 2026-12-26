import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import type { PaneTypeDefinition } from '../src/kernel/shared/types';
import { ensureJagyaDirs } from '../electron/plugins/shared/jagyaPaths.mjs';
import {
  createAntigravityProject,
  deleteAntigravityProject,
  getDefaultProjectsDir,
  listAntigravityProjects,
  updateAntigravityProject,
} from '../electron/plugins/shared/projectStore';

function withJagyaHome(run: (root: string) => void): void {
  const previous = process.env.JAGYA_HOME;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jagya-cwd-'));
  const root = path.join(tmp, '.jagya');
  try {
    process.env.JAGYA_HOME = root;
    run(root);
  } finally {
    if (previous === undefined) delete process.env.JAGYA_HOME;
    else process.env.JAGYA_HOME = previous;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

it('resolves the default project registry at call time for each JAGYA_HOME', () => {
  withJagyaHome((root) => {
    const projectsDir = path.join(root, 'userdata', 'projects');
    assert.equal(getDefaultProjectsDir(), projectsDir);
    const { id } = createAntigravityProject({ name: 'First', folders: [path.dirname(root)] });
    assert.ok(fs.existsSync(path.join(projectsDir, id + '.json')));
    process.env.JAGYA_HOME = path.join(root, 'other');
    assert.deepEqual(listAntigravityProjects(), []);
    process.env.JAGYA_HOME = root;
    updateAntigravityProject({ id, name: 'Renamed', folders: [path.dirname(root)] });
    assert.deepEqual(listAntigravityProjects().map(p => p.name), ['Renamed']);
    assert.equal(deleteAntigravityProject(id), true);
    assert.deepEqual(listAntigravityProjects(), []);
  });
});

it('creates an isolated scratch cwd without a project', () => {
  withJagyaHome((root) => {
    const { scratchDir } = ensureJagyaDirs();
    assert.equal(scratchDir, path.join(root, 'scratch'));
    assert.notEqual(scratchDir, os.homedir());
    assert.ok(fs.statSync(scratchDir).isDirectory());
    assert.deepEqual(listAntigravityProjects(), []);
  });
});

it('launcher leaves chat cwd unset unless a folder was selected or inherited', async t => {
  const { paneLauncherClient, launcherPaneInit } = await import('../src/plugins/pane-launcher');
  const { paneChatClientPlugin } = await import('../src/plugins/pane-chat/client');
  const panes = new Map<string, PaneTypeDefinition>();
  const config = { defaultCwd: '' };
  const disposers: Array<() => void> = [];
  const ctx = {
    panes: { registerType(def: PaneTypeDefinition) { panes.set(def.type, def); } },
    commands: { register() {} },
    config: { get: () => config },
    scope: { onDispose: (fn: () => void) => disposers.push(fn) },
    services: { getAll: () => [], whenAvailable() {}, provide() {} },
    bus: { subscribe: () => () => {} },
    slots: { register() {} },
  };
  const env = { homeDir: '/home', scratchDir: '/scratch' };
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else Reflect.deleteProperty(globalThis, 'window');
    for (const dispose of disposers.reverse()) dispose();
  });
  await paneLauncherClient.activate(ctx as never);
  await paneChatClientPlugin.activate(ctx as never);
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { deskKernel: { env } } });
  const launch = (cwd?: string) => {
    const { state } = panes.get('launcher')!.createDefaultState({ cwd });
    const init = launcherPaneInit('chat', state);
    assert.equal(init.cwd, cwd);
    return panes.get('chat')!.createDefaultState(init).state.cwd;
  };
  assert.equal(launch(), '/scratch');
  config.defaultCwd = ' /configured ';
  assert.equal(launch(), '/configured');
  assert.equal(launch('/project'), '/project');
  assert.equal(launch('/home'), '/home');
  config.defaultCwd = '';
  env.scratchDir = '';
  assert.equal(launch(), '/home');
});
