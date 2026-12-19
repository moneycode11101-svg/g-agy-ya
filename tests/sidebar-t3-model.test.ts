import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';
import { createElement } from 'react';
import {
  computeWorkspacePathHints, groupSidebarSessions, partitionFlatSessions, resolveSessionFeedStatus, type FlatSessionLike,
} from '../src/plugins/sidebar-workspace/sidebarModel';
import type { HierarchyNode } from '../src/plugins/sidebar-workspace/orchestrationHierarchy';
import {
  BranchGlyphIcon, CheckCircleIcon, ComposeIcon, DashedSpinnerIcon, FilterLinesIcon,
  resolveWorkspaceIconKey, ShieldAlertIcon, SwarmIcon, WorkspaceGlyph, WorkspacePlusIcon,
} from '../src/plugins/sidebar-workspace/SidebarIcons';

const { renderToStaticMarkup } = createRequire(resolve('package.json'))('react-dom/server') as typeof import('react-dom/server');

test('same-named folders and missing paths never inherit another session directory', () => {
  const conversation = (id: string, cwd?: string, projectId = 'default-cli-project') => ({
    source: 'cli' as const, updatedAt: 1, model: 'test', currentContext: 0, projectId, projectLabel: 'studio',
    adapterId: 'agent-codex', title: id, cwd, conversationId: id,
  });
  const { projectGroups, pathHints } = groupSidebarSessions([
    conversation('one', '/work/studio'), conversation('two', '/cut/studio'), conversation('three'),
    conversation('four', '/work/studio/'), conversation('five', '/Work/studio', 'studio'),
    conversation('six', '/work/addon', 'studio'),
  ], [{ id: 'studio', name: 'studio', updatedAt: 0, folders: ['/work/studio', '/work/addon'] }], ['/work/studio/']);
  assert.deepEqual(projectGroups.map(g => [g.resolvedCwd, g.items.map(s => s.conversationId)]), [
    ['/work/studio', ['one', 'four', 'six']], ['/cut/studio', ['two']], [undefined, ['three']], ['/Work/studio', ['five']],
  ]);
  assert.equal(new Set(projectGroups.map(g => g.key)).size, 4);
  assert.equal(pathHints['dir:/cut/studio'], '/cut');
  assert.equal(projectGroups[0].pinnedFolderPath, '/work/studio/');
});

test('duplicate workspace labels use the shortest distinguishing parent', () => {
  const groups = [
    { key: 'a', label: 'gemini-writer', folders: ['/Users/lee/work/gemini-writer/'] },
    { key: 'b', label: 'Gemini-Writer', folders: [], resolvedCwd: '/Users/lee/exp/gemini-writer' },
    { key: 'c', label: 'desk', folders: ['/Users/lee/desk'] },
  ];
  assert.deepEqual(computeWorkspacePathHints(groups, '/Users/lee/'), { a: '~/work', b: '~/exp', c: undefined });
  assert.deepEqual(computeWorkspacePathHints([
    { key: 'a', label: 'café', folders: ['/data/work/src/app'] },
    { key: 'b', label: 'cafe\u0301', folders: ['/data/exp/src/app'] },
  ]), { a: 'work/src', b: 'exp/src' });
});

test('live chat and delegated tasks resolve attention before running, failure and completion', () => {
  const activity = { running: false, compacting: false, permissionPending: false, questionPending: false, authPending: false };
  const node: HierarchyNode = {
    key: 'lead', title: 'test', children: [], ownStatus: 'idle', status: 'completed',
    attentionCount: 0, runningCount: 0, failedCount: 0, doneCount: 2, totalTasks: 2,
  };
  for (const key of ['permissionPending', 'questionPending', 'authPending']) {
    assert.equal(resolveSessionFeedStatus({ activity: { ...activity, running: true, [key]: true } }), 'attention');
  }
  assert.equal(resolveSessionFeedStatus({ activity: { ...activity, compacting: true } }), 'running');
  assert.equal(resolveSessionFeedStatus({ activity: { ...activity, running: true }, hierarchyNode: node }), 'running');
  assert.equal(resolveSessionFeedStatus({ hierarchyNode: { ...node, attentionCount: 1, runningCount: 1 } }), 'attention');
  assert.equal(resolveSessionFeedStatus({ hierarchyNode: { ...node, runningCount: 1, failedCount: 1 } }), 'running');
  assert.equal(resolveSessionFeedStatus({ hierarchyNode: { ...node, failedCount: 1 } }), 'failed');
  assert.equal(resolveSessionFeedStatus({ hierarchyNode: node }), 'done');
  assert.equal(resolveSessionFeedStatus({ hierarchyNode: { ...node, totalTasks: 0, doneCount: 0 } }), 'idle');
  assert.equal(resolveSessionFeedStatus({}), 'idle');
});

const options = { filterMode: 'all', nowMs: 1000, recentWindowMs: 100, minRecentCount: 3, query: '' } as const;
const entry = (status: FlatSessionLike['status'], updatedAt: number) => ({
  title: status, workspaceLabel: 'desk', status, updatedAt,
});

test('working priority, recent floor, time window and active/done filters', () => {
  const working = [entry('attention', 1), entry('running', 5), entry('running', 2), entry('failed', 900)];
  const recent = [entry('done', 990), entry('idle', 900), entry('idle', 200)];
  const settled = [entry('done', 100)];
  const entries = [...working, ...recent, ...settled].reverse();
  assert.deepEqual(partitionFlatSessions(entries, options), { working, recent, settled });
  assert.deepEqual(partitionFlatSessions(entries, { ...options, minRecentCount: 0 }).recent, recent.slice(0, 2));
  assert.deepEqual(partitionFlatSessions(entries, { ...options, filterMode: 'active' }), { working, recent: [], settled: [] });
  assert.deepEqual(partitionFlatSessions(entries, { ...options, filterMode: 'done' }), {
    working: [], recent: [...recent, ...settled], settled: [],
  });
  const old = Array.from({ length: 10 }, (_, i) => entry('idle', i));
  assert.equal(partitionFlatSessions(old, { filterMode: 'all', query: '', nowMs: 86400000 }).recent.length, 8);
});

test('NFC case-insensitive search covers workspace, title, hint, cwd and model without folding', () => {
  const match = { ...entry('idle', 0), title: '요약', workspaceLabel: 'Cafe\u0301', pathHint: '~/Work', cwd: '/src', model: 'Model' };
  for (const query of ['요약'.normalize('NFD'), ' CAFÉ ', '~/work', '/SRC', 'model']) {
    assert.deepEqual(partitionFlatSessions([entry('idle', 991), match], { ...options, query, minRecentCount: 0 }),
      { working: [], recent: [match], settled: [] });
  }
});

test('workspace glyphs use semantic colors by default and support monochrome geometric SVGs', () => {
  const samples = { core: 'cube', writer: 'nib', 실험: 'flask', design: 'compass', shell: 'terminal', desk: 'code' };
  for (const [name, key] of Object.entries(samples)) {
    assert.equal(resolveWorkspaceIconKey(name), key);
    const colored = renderToStaticMarkup(createElement(WorkspaceGlyph, { name }));
    assert.ok(colored.includes(`color:var(--ws-${key})`));
    const mono = renderToStaticMarkup(createElement(WorkspaceGlyph, { name, tone: 'mono' }));
    assert.doesNotMatch(mono, /color:/);
  }
  assert.equal(resolveWorkspaceIconKey('xyz', '/lab'), 'flask');
  const icons = [
    ...Object.keys(samples).map(name => createElement(WorkspaceGlyph, { name })),
    ...[DashedSpinnerIcon, ShieldAlertIcon, CheckCircleIcon, FilterLinesIcon, ComposeIcon, WorkspacePlusIcon,
      SwarmIcon, BranchGlyphIcon].map(icon => createElement(icon, {})),
  ];
  for (const icon of icons) {
    const svg = renderToStaticMarkup(icon);
    assert.match(svg, /^<svg .*<\/svg>$/);
    assert.match(svg, /stroke="currentColor"/);
    assert.match(svg, /stroke-width="1.8"/);
    assert.match(svg, /fill="none"/);
    assert.doesNotMatch(svg, /#4285F4|#D97757|#10A37F/i);
  }
  assert.match(renderToStaticMarkup(createElement(DashedSpinnerIcon, {})), /stroke-dasharray="4 4"/);
});
