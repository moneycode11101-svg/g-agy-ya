import type { ChatActivityEntry, HierarchyNode } from './orchestrationHierarchy';

export type SessionFeedStatus = 'attention' | 'running' | 'failed' | 'done' | 'idle';
export type SessionFilterMode = 'all' | 'active' | 'done';

const normalize = (text: string) => text.normalize('NFC').toLowerCase();
const cleanPath = (path: string) => path.normalize('NFC').replace(/\\/g, '/').replace(/\/+$/, '');

interface WorkspaceLike {
  key: string;
  label: string;
  folders: readonly string[];
  resolvedCwd?: string;
}

export function computeWorkspacePathHints(groups: readonly WorkspaceLike[], homeDir?: string) {
  const hints: Record<string, string | undefined> = {};
  const home = cleanPath(homeDir || '');
  const buckets = new Map<string, WorkspaceLike[]>();
  for (const group of groups) {
    hints[group.key] = undefined;
    const label = normalize(group.label.trim());
    const bucket = buckets.get(label) ?? [];
    bucket.push(group);
    buckets.set(label, bucket);
  }
  for (const bucket of buckets.values()) {
    if (bucket.length < 2) continue;
    const parents = bucket.map(group => {
      const path = cleanPath(group.resolvedCwd || group.folders[0] || '');
      const slash = path.lastIndexOf('/');
      const parent = slash < 0 ? '' : path.slice(0, slash) || '/';
      return home && (parent === home || parent.startsWith(home + '/'))
        ? '~' + parent.slice(home.length) : parent;
    });
    parents.forEach((parent, i) => {
      if (!parent) return;
      const parts = parent.split('/');
      let hint = parent;
      for (let start = parts.length - 1; start > 0; start--) {
        const suffix = parts.slice(start).join('/');
        if (parents.some((other, j) => i !== j && (other === suffix || other.endsWith('/' + suffix)))) continue;
        if (start > 1 || (parts[0] && parts[0] !== '~')) hint = suffix;
        break;
      }
      hints[bucket[i].key] = hint;
    });
  }
  return hints;
}

export function resolveSessionFeedStatus({ activity, hierarchyNode: node }: {
  activity?: ChatActivityEntry;
  hierarchyNode?: HierarchyNode;
}): SessionFeedStatus {
  if (activity?.permissionPending || activity?.questionPending || activity?.authPending ||
      (node?.attentionCount ?? 0) > 0) return 'attention';
  if (activity?.running || activity?.compacting || (node?.runningCount ?? 0) > 0) return 'running';
  if (node && node.failedCount > 0) return 'failed';
  if (node && node.totalTasks > 0 && node.doneCount === node.totalTasks) return 'done';
  return 'idle';
}

export interface FlatSessionLike {
  title: string;
  workspaceLabel: string;
  pathHint?: string;
  cwd?: string;
  model?: string;
  updatedAt: number;
  status: SessionFeedStatus;
}

const priority = { attention: 0, running: 1, failed: 2, done: 3, idle: 3 };

export function partitionFlatSessions<T extends FlatSessionLike>(entries: readonly T[], options: {
  filterMode: SessionFilterMode;
  query: string;
  nowMs: number;
  recentWindowMs?: number;
  minRecentCount?: number;
}) {
  const { filterMode, nowMs, recentWindowMs = 6 * 3600000, minRecentCount = 8 } = options;
  const query = normalize(options.query.trim());
  const working: T[] = [];
  const recent: T[] = [];
  const settled: T[] = [];
  const matches = entries.filter(entry => {
    const active = priority[entry.status] < priority.done;
    if (filterMode !== 'all' && active !== (filterMode === 'active')) return false;
    return !query || [entry.title, entry.workspaceLabel, entry.pathHint, entry.cwd, entry.model]
      .some(value => value && normalize(value).includes(query));
  });
  matches.sort((a, b) => priority[a.status] - priority[b.status] || b.updatedAt - a.updatedAt);
  for (const entry of matches) {
    if (priority[entry.status] < priority.done) working.push(entry);
    else if (query || filterMode !== 'all' || recent.length < minRecentCount ||
             nowMs - entry.updatedAt <= recentWindowMs) recent.push(entry);
    else settled.push(entry);
  }
  return { working, recent, settled };
}
