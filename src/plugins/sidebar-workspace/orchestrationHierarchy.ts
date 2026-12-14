import type { SessionSummary } from '../../shared/types';
import type { OrchestrationMode, OrchestratorTaskRecord } from '../agent-orchestrator/types';
import type { ChatTabState } from '../pane-chat/chatStore';

export interface ChatActivityEntry {
  readonly running: boolean;
  readonly compacting: boolean;
  readonly permissionPending: boolean;
  readonly questionPending: boolean;
  readonly authPending: boolean;
}

export interface OpenChat {
  groupId: string;
  tabId: string;
  title: string;
  state: ChatTabState;
}

const priority = ['idle', 'cancelled', 'completed', 'queued', 'running', 'failed', 'attention'] as const;
type Status = typeof priority[number];

function higher(a: Status, b: Status): Status {
  return priority.indexOf(a) >= priority.indexOf(b) ? a : b;
}

function sessionStatus(activity?: ChatActivityEntry, task?: OrchestratorTaskRecord): Status {
  if (activity?.permissionPending || activity?.questionPending || activity?.authPending ||
      task?.status === 'awaiting_user') return 'attention';
  if (task?.status === 'stalled') return 'failed';
  return higher(activity?.running || activity?.compacting ? 'running' : 'idle', task?.status ?? 'idle');
}

function emptyCounts() {
  return { totalTasks: 0, runningCount: 0, attentionCount: 0, failedCount: 0, doneCount: 0 };
}

export interface HierarchyNode extends ReturnType<typeof emptyCounts> {
  key: string;
  title: string;
  tab?: OpenChat;
  summary?: SessionSummary;
  task?: OrchestratorTaskRecord;
  ownStatus: Status;
  status: Status;
  children: HierarchyNode[];
}

// Count each delegated task once, not its rolled-up status a second time.
function addSubtree(counts: ReturnType<typeof emptyCounts>, child: HierarchyNode) {
  counts.totalTasks += child.totalTasks + 1;
  counts.runningCount += child.runningCount + Number(child.ownStatus === 'running');
  counts.attentionCount += child.attentionCount + Number(child.ownStatus === 'attention');
  counts.failedCount += child.failedCount + Number(child.ownStatus === 'failed');
  counts.doneCount += child.doneCount + Number(child.ownStatus === 'completed');
}

export function conversationKey(adapterId: string | undefined, conversationId: string) {
  return JSON.stringify([adapterId || 'agent-agy', conversationId]);
}

export function buildOrchestrationHierarchy(
  sessions: readonly SessionSummary[],
  tabs: readonly OpenChat[],
  tasks: readonly OrchestratorTaskRecord[],
  activity: Readonly<Record<string, ChatActivityEntry>>,
  defaultMode?: OrchestrationMode,
) {
  const summaries = new Map(sessions.map(s => [conversationKey(s.adapterId, s.conversationId), s]));
  const open = new Map(tabs.filter(t => t.state.sessionId).map(t => [t.state.sessionId, t]));
  const byParent = new Map<string, OrchestratorTaskRecord[]>();
  const childIds = new Set<string>();
  for (const task of tasks) {
    const siblings = byParent.get(task.parentSessionId) ?? [];
    siblings.push(task);
    byParent.set(task.parentSessionId, siblings);
    childIds.add(task.childSessionId);
  }

  const visited = new Set<string>();
  const byConversation = new Map<string, HierarchyNode>();
  function visit(id: string, task?: OrchestratorTaskRecord): HierarchyNode {
    if (task) visited.add(task.taskId);
    const tab = open.get(id);
    // Only a tab can bridge an external conversation to an internal session.
    const external = tab?.state.externalSessionId ?? tab?.state.agyConversationId;
    const key = external && conversationKey(tab?.state.adapterId, external);
    const summary = key ? summaries.get(key) : undefined;
    const ownStatus = sessionStatus(activity[id], task);
    const node: HierarchyNode = {
      key: task ? 'task:' + task.taskId : 'lead:' + id,
      title: task?.title || summary?.title || tab?.title || (task ? '워커' : '새 대화'),
      tab, summary, task, ownStatus, status: ownStatus, children: [], ...emptyCounts(),
    };
    for (const child of byParent.get(id) ?? []) {
      if (visited.has(child.taskId)) continue;
      const next = visit(child.childSessionId, child);
      node.children.push(next);
      node.status = higher(node.status, next.status);
      addSubtree(node, next);
    }
    if (key && node.totalTasks) byConversation.set(key, node);
    return node;
  }

  const leads: HierarchyNode[] = [];
  const orphans: HierarchyNode[] = [];
  const counts = emptyCounts();
  for (const [id, tab] of open) {
    if (childIds.has(id)) continue;
    const mode = tab.state.orchestrationMode ?? defaultMode;
    if (tasks.length && !byParent.has(id) && mode !== 'efficiency' && mode !== 'performance' &&
        sessionStatus(activity[id]) === 'idle') continue;
    const lead = visit(id);
    leads.push(lead);
    for (const child of lead.children) addSubtree(counts, child);
  }

  // Start at missing parents even when snapshots arrive newest-child first.
  // A second pass retains closed cycles that have no natural root.
  function collectOrphan(task: OrchestratorTaskRecord) {
    if (visited.has(task.taskId)) return;
    const node = visit(task.childSessionId, task);
    orphans.push(node);
    addSubtree(counts, node);
  }
  for (const task of tasks) {
    if (!childIds.has(task.parentSessionId)) collectOrphan(task);
  }
  tasks.forEach(collectOrphan);
  return { leads, orphans, byConversation, counts };
}

export function shouldExpandHierarchyNode({
  leadOnly, autoExpandAttention, attentionCount, manuallyExpanded,
}: {
  leadOnly: boolean;
  autoExpandAttention: boolean;
  attentionCount: number;
  manuallyExpanded: boolean;
}) {
  if (leadOnly) return false;
  if (autoExpandAttention && attentionCount > 0) return true;
  return manuallyExpanded;
}
