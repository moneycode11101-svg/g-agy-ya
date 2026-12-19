import type { SessionSummary } from '../../shared/types';
import type { WorkspaceProjectRecord } from './types';
import type { ChatActivityEntry, HierarchyNode } from './orchestrationHierarchy';

import type { ChatTabState } from '../pane-chat/chatStore';

interface OpenChat {
  groupId: string;
  tabId: string;
  title: string;
  state: ChatTabState;
}

// History providers prefix titles with the account label. Keep it searchable,
// but display it as metadata and leave user-renamed tab titles intact.
export function sessionHeading(item: Pick<SessionSummary, 'adapterId' | 'conversationId' | 'title'>, tabTitle?: string) {
  const profiled = (item.adapterId === 'agent-codex' && item.conversationId.startsWith('cx1:')) ||
    (item.adapterId === 'agent-pi' && item.conversationId.startsWith('pi1:'));
  const prefix = profiled && item.title.match(/^\[([^\]]+)\] (?=\S)/);
  if (!prefix) return { title: tabTitle || item.title, account: '' };
  return {
    title: tabTitle && tabTitle !== item.title ? tabTitle : item.title.slice(prefix[0].length),
    account: prefix[1],
  };
}

export function sidebarSessions(history: readonly SessionSummary[], tabs: readonly OpenChat[]) {
  const key = (adapter: string | undefined, id: string) => JSON.stringify([adapter || 'agent-agy', id]);
  const stored = new Map(history.map(item => [key(item.adapterId, item.conversationId), item]));
  const open = new Map<SessionSummary, OpenChat>();
  const headings = new Map<SessionSummary, ReturnType<typeof sessionHeading>>();
  const rows: SessionSummary[] = [];
  const seen = new Set<string>();
  for (const tab of tabs) {
    const state = tab.state;
    const external = state.externalSessionId ?? state.agyConversationId;
    const id = external || 'draft:' + tab.tabId;
    const k = key(state.adapterId, id);
    if (seen.has(k)) continue;
    seen.add(k);
    const saved = external ? stored.get(k) : undefined;
    const cwd = state.cwd || saved?.cwd;
    const item: SessionSummary = {
      conversationId: id, adapterId: state.adapterId, cwd, source: saved?.source ?? 'app',
      title: tab.title || saved?.title || '새 채팅', model: state.model || saved?.model || '',
      projectId: saved?.projectId || cwd || '', projectLabel: state.projectLabel || saved?.projectLabel || '',
      updatedAt: saved?.updatedAt ?? 0, currentContext: saved?.currentContext ?? 0,
    };
    open.set(item, tab);
    if (saved) headings.set(item, sessionHeading(saved, tab.title));
    rows.push(item);
  }
  for (const [id, saved] of stored) if (!seen.has(id)) {
    rows.push(saved);
    headings.set(saved, sessionHeading(saved));
  }
  return { rows, open, headings };
}

export type SessionFeedStatus = 'attention' | 'running' | 'failed' | 'done' | 'idle';
export type SessionFilterMode = 'all' | 'active' | 'done';

const normalize = (text: string) => text.normalize('NFC').toLowerCase();
const cleanPath = (path: string) => path.normalize('NFC').replace(/\\/g, '/').replace(/\/+$/, '') || (path.startsWith('/') ? '/' : '');

interface WorkspaceLike {
  key: string;
  label: string;
  folders: readonly string[];
  resolvedCwd?: string;
}

export interface MergedProjectGroup extends WorkspaceLike {
  projectRecord?: WorkspaceProjectRecord;
  pinnedFolderPath?: string;
  folders: string[];
  items: SessionSummary[];
}

export function folderBasename(dir: string) {
  const path = cleanPath(dir);
  return path.split('/').pop() || dir;
}

export function groupSidebarSessions(
  sessions: readonly SessionSummary[], projects: readonly WorkspaceProjectRecord[], pinned: readonly string[], home?: string,
) {
  const projectGroups: MergedProjectGroup[] = [];
  const standaloneSessions: SessionSummary[] = [];
  const byProject = new Map<string, MergedProjectGroup>();
  const byPath = new Map<string, MergedProjectGroup>();
  const withoutFolder = new Map<string, MergedProjectGroup>();
  const register = (group: MergedProjectGroup) => {
    projectGroups.push(group);
    if (group.projectRecord) byProject.set(group.projectRecord.id, group);
    for (const dir of group.folders) {
      const key = cleanPath(dir);
      if (!byPath.has(key)) byPath.set(key, group);
    }
    return group;
  };
  for (const project of projects) {
    const folders = project.folders.filter(Boolean);
    register({ key: 'proj:' + project.id, projectRecord: project, label: project.name.normalize('NFC'),
      folders, resolvedCwd: folders[0], items: [] });
  }
  for (const dir of pinned) {
    const key = cleanPath(dir);
    const group = byPath.get(key) ?? register({ key: 'pin:' + key, label: folderBasename(dir),
      folders: [dir], resolvedCwd: dir, items: [] });
    group.pinnedFolderPath ??= dir;
  }
  for (const item of sessions) {
    const cwd = [item.cwd, item.projectId].find(value => value?.startsWith('/'));
    const path = cwd && cleanPath(cwd);
    const label = item.projectLabel?.normalize('NFC') || (cwd && folderBasename(cwd));
    const registered = byProject.get(item.projectId);
    if (registered && (!cwd || registered.folders.some(dir => cleanPath(dir) === path))) {
      registered.items.push(item);
    } else if (cwd && path && label) {
      const group = byPath.get(path) ?? register({ key: 'dir:' + path, label, folders: [cwd], resolvedCwd: cwd, items: [] });
      group.items.push(item);
    } else if (label) {
      const key = JSON.stringify([item.adapterId, item.projectId, label]);
      const group = withoutFolder.get(key) ?? register({ key: 'label:' + key, label, folders: [], items: [] });
      withoutFolder.set(key, group);
      group.items.push(item);
    } else standaloneSessions.push(item);
  }
  return { projectGroups, standaloneSessions, pathHints: computeWorkspacePathHints(projectGroups, home) };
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
  isOpen?: boolean;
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
  matches.sort((a, b) => priority[a.status] - priority[b.status] ||
    Number(!!b.isOpen) - Number(!!a.isOpen) || b.updatedAt - a.updatedAt);
  for (const entry of matches) {
    if (priority[entry.status] < priority.done) working.push(entry);
    else if (entry.isOpen || query || filterMode !== 'all' || recent.length < minRecentCount ||
             nowMs - entry.updatedAt <= recentWindowMs) recent.push(entry);
    else settled.push(entry);
  }
  return { working, recent, settled };
}
