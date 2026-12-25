import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'node:test';
import { CORE_EMPTY_PANE_TYPE, useLayoutStore as store } from '../src/kernel/client/layoutStore';
import { useSlotRegistry } from '../src/kernel/client/slotRegistry';
import { ThumbnailCache } from '../src/plugins/pane-chat/AttachmentThumbnail';

const group = (id: string, ...ids: string[]) => ({
  id, activeTabId: ids[0], tabs: ids.map(id => ({
    id, title: id, paneType: 'webview', ownerPluginId: 'pane-webview', pinned: id === 'pin',
    state: { url: 'https://example.org', nested: { opaque: true } },
  })),
});
const state = store.getState;

afterEach(() => {
  state().flushPersist();
  store.setState(store.getInitialState(), true);
});

test('hydrate freezes background tabs in each group; manual freeze preserves state until wake', async t => {
  t.after(useSlotRegistry.getState().registerPaneType('pane-webview', {
    type: 'webview', label: 'web', icon: () => null, Component: () => null,
    createDefaultState: () => ({ title: 'web', state: {} }),
    hibernation: { policy: 'manual' },
  }));
  const workspace = {
    schemaVersion: 4, layout: { type: 'leaf', groupId: 'g' }, focusedGroupId: 'g',
    groups: { g: group('g', 'a', 'b'), h: group('h', 'c', 'pin') },
  };
  const old = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, value: { getItem: () => JSON.stringify(workspace), setItem() {} },
  });
  t.after(() => {
    if (old) Object.defineProperty(globalThis, 'localStorage', old);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
  await state().hydrateWorkspace();
  assert.deepEqual(Object.keys(state().frozenTabs), ['b', 'pin']);
  assert.equal(state().frozenTabs.b.reason, 'startup-lazy');
  const original = state().groups.g.tabs[1].state;
  state().setActiveTab('g', 'b');
  assert.ok(!state().frozenTabs.b);
  state().freezeTab('g', 'b', 'manual');
  state().setActiveTab('g', 'a');
  state().setActiveTab('g', 'b');
  assert.equal(state().frozenTabs.b.reason, 'manual');
  state().wakeTab('g', 'b');
  assert.ok(!state().frozenTabs.b);
  assert.equal(state().groups.g.tabs[1].state, original);
  assert.deepEqual(original, workspace.groups.g.tabs[1].state);
});

test('manual webviews ignore idle and pressure sweeps; single and batch closes forget metadata', async t => {
  t.after(useSlotRegistry.getState().registerPaneType('pane-webview', {
    type: 'webview', label: 'web', icon: () => null, Component: () => null,
    createDefaultState: () => ({ title: 'web', state: {} }),
    hibernation: { policy: 'manual', maxWarm: 0, idleMs: 1 },
  }));
  store.setState({
    groups: { g: group('g', 'a', 'b', 'c', 'd') },
    lastActiveAtByTabId: { a: 1, b: 1, c: 1, d: 1 },
  });
  state().sweepIdleTabs(1_000_000);
  assert.deepEqual(state().frozenTabs, {});
  state().sweepIdleTabs(1_000_001, { forcePressure: true });
  assert.deepEqual(state().frozenTabs, {});

  for (const id of ['b', 'c', 'd']) state().freezeTab('g', id, 'manual');
  assert.equal(state().frozenTabs.b.reason, 'manual');
  await state().closeTab('g', 'b');
  assert.deepEqual(Object.keys(state().frozenTabs), ['c', 'd']);
  assert.deepEqual(Object.keys(state().lastActiveAtByTabId), ['a', 'c', 'd']);
  await state().closeOtherTabs('g', 'a');
  assert.deepEqual(state().frozenTabs, {});
  assert.deepEqual(Object.keys(state().lastActiveAtByTabId), ['a']);
});

test('LRU spans groups; idle and forced pressure protect visible and pinned tabs', t => {
  t.after(useSlotRegistry.getState().registerPaneType('pane-webview', {
    type: 'webview', label: 'web', icon: () => null, Component: () => null,
    createDefaultState: () => ({ title: 'web', state: {} }),
    hibernation: { policy: 'lru', maxWarm: 2, idleMs: 100 },
  }));
  store.setState({
    groups: { g: group('g', 'a', 'old', 'new'), h: group('h', 'b', 'mid', 'pin') },
    lastActiveAtByTabId: { old: 10, mid: 20, new: 30, pin: 1 },
  });
  state().sweepIdleTabs(40);
  assert.deepEqual(state().frozenTabs.old, { reason: 'lru', frozenAt: 40 });
  state().sweepIdleTabs(120);
  assert.equal(state().frozenTabs.mid.reason, 'idle');
  assert.ok(!state().frozenTabs.new);
  state().sweepIdleTabs(121, { forcePressure: true });
  assert.equal(state().frozenTabs.new.reason, 'pressure');
  assert.deepEqual(Object.keys(state().frozenTabs).sort(), ['mid', 'new', 'old']);
  state().setActiveTab('g', 'new');
  assert.equal(state().frozenTabs.new.reason, 'pressure');
  state().setActiveTab('g', 'old');
  assert.ok(!state().frozenTabs.old);
});

test('convert disposes original before replacement and forgets runtime metadata', t => {
  const dispose = t.mock.fn(() => assert.equal(state().groups.g.tabs[0].id, 'a'));
  t.after(useSlotRegistry.getState().registerPaneType('pane-webview', {
    type: 'webview', label: 'web', icon: () => null, Component: () => null,
    createDefaultState: () => ({ title: 'web', state: {} }), onTabDispose: dispose,
  }));
  store.setState({ groups: { g: group('g', 'a') } });
  state().freezeTab('g', 'a', 'manual');
  state().convertTab('g', 'a', CORE_EMPTY_PANE_TYPE);
  assert.equal(dispose.mock.callCount(), 1);
  assert.ok(!state().frozenTabs.a);
  assert.ok(state().lastActiveAtByTabId[state().groups.g.activeTabId]);
});

test('restoring a snapshot disposes only tabs absent from the saved layout', t => {
  const disposed: string[] = [];
  t.after(useSlotRegistry.getState().registerPaneType('pane-webview', {
    type: 'webview', label: 'web', icon: () => null, Component: () => null,
    createDefaultState: () => ({ title: 'web', state: {} }),
    onTabDispose: tab => { disposed.push(tab.id); },
  }));
  store.setState({ focusedGroupId: 'g', groups: { g: group('g', 'a', 'b') } });
  state().saveLayoutSnapshot();
  const added = state().openTab('webview');
  assert.ok(added);
  state().restoreLayoutSnapshot();
  assert.deepEqual(disposed, [added]);
  assert.deepEqual(state().groups.g.tabs.map(tab => tab.id), ['a', 'b']);
});

test('thumbnail cache defaults to 160 entries and 48 MiB', () => {
  const cache = new ThumbnailCache();
  for (let i = 0; i < 160; i++) cache.set(String(i), null);
  assert.ok(cache.has('0'));
  cache.set('160', null);
  assert.ok(!cache.has('0') && cache.has('1'));

  const full = 'x'.repeat(24 * 1024 * 1024 - 1);
  cache.set('a', full);
  assert.ok(cache.has('a') && !cache.has('160'));
  cache.set('ab', full);
  assert.ok(!cache.has('ab') && cache.has('a'));
  cache.set('b', null);
  assert.ok(!cache.has('a') && cache.has('b'));
});

test('thumbnail cache evicts least recently read by custom count and estimated bytes', () => {
  const cache = new ThumbnailCache(80, 16 * 1024 * 1024);
  for (let i = 0; i < 80; i++) cache.set(String(i), 'data:');
  cache.get('0');
  cache.set('80', null);
  assert.ok(cache.has('0') && !cache.has('1'));
  const large = 'x'.repeat(5 * 1024 * 1024);
  cache.set('first', large);
  cache.set('second', large);
  assert.ok(!cache.has('first') && cache.has('second'));
  cache.set('huge', large + large);
  assert.ok(!cache.has('huge') && cache.has('second'));
});

test('listFiles yields during directory I/O and scans addDirs and allowed dotfiles', async t => {
  const require = createRequire(path.resolve('package.json'));
  const esbuild: typeof import('esbuild') = require('esbuild');
  const { outputFiles } = await esbuild.build({
    entryPoints: ['electron/plugins/agent-group.ts'], bundle: true, platform: 'node',
    format: 'esm', write: false, plugins: [{
      name: 'stub-hosts',
      setup(build) {
        build.onResolve({ filter: /^electron$|agent-[^/]+\/host$/ }, args => ({ path: args.path, namespace: 'stub' }));
        build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'module.exports = {}' }));
      },
    }],
  });
  const { listWorkspaceFilesForMention } = await import(
    'data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64')
  );
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mention-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, 'main');
  const extra = path.join(dir, 'extra');
  fs.mkdirSync(path.join(cwd, '.github'), { recursive: true });
  fs.mkdirSync(extra);
  fs.writeFileSync(path.join(cwd, '.github', 'issue.md'), '');
  fs.writeFileSync(path.join(extra, '.env'), '');
  const read = t.mock.method(fs.promises, 'readdir');
  const result = listWorkspaceFilesForMention(cwd, '', 30, [extra]);
  assert.equal(read.mock.callCount(), 1);
  assert.deepEqual((await result).map(item => item.name).sort(), ['.env', '.github', 'issue.md']);
});
