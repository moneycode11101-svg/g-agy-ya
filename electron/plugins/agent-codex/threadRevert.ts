// Adapted from t3code CodexThreadRevert and CodexAdapter (MIT, © 2026 T3 Tools Inc.; see steerReceipts.ts).
import type { CodexAppServerClient } from './rpcClient';

type Client = Pick<CodexAppServerClient, 'request'>;
type Result = { thread: { id: string; historyMode?: string; status?: { type: string } } };
export interface RunningChild {
  threadId: string;
  turnId?: string;
  active?: boolean;
  processIds: string[];
}

export async function revertCodexThread(client: Client, threadId: string, boundary: number | string,
  children: RunningChild[] = [], clearUsage?: () => void) {
  if (typeof boundary === 'number' ? !Number.isSafeInteger(boundary) || boundary < 0 : typeof boundary !== 'string' || !boundary) {
    throw new Error('Invalid Codex revert boundary');
  }
  for (const child of children) {
    let turnId = child.turnId;
    // A child can start before the parent announces its thread ID. Never roll back
    // underneath an unaccounted-for writer if its start notification was missed.
    if (child.active && !turnId) {
      const page = await client.request<{ data: { id: string; status: string }[] }>('thread/turns/list', {
        threadId: child.threadId, cursor: null, limit: 1, sortDirection: 'desc', itemsView: 'summary',
      });
      const latest = page.data[0];
      if (latest?.status === 'inProgress') turnId = latest.id;
      else if (!latest || !['completed', 'interrupted', 'failed'].includes(latest.status)) {
        throw new Error('Cannot confirm Codex subagent turn before revert');
      }
    }
    if (turnId) {
      await client.request('turn/interrupt', { threadId: child.threadId, turnId }, 10_000);
    }
    for (const processId of child.processIds) {
      const result = await client.request<{ terminated: boolean }>('thread/backgroundTerminals/terminate',
        { threadId: child.threadId, processId }, 10_000);
      if (result?.terminated === false) throw new Error('Could not terminate Codex background command');
    }
  }
  const metadata = await client.request<Result>('thread/read', { threadId, includeTurns: false });
  if (metadata.thread.historyMode !== 'paginated') throw new Error('Cannot revert Codex thread: legacy history is unsupported');
  if (metadata.thread.status?.type === 'notLoaded') {
    await client.request('thread/resume', { threadId, excludeTurns: true });
  }
  let cursor: string | null = null;
  let beforeTurnId: string | undefined;
  const seen = new Set<string | null>();
  let remaining = typeof boundary === 'number' ? boundary : Infinity;
  let found = false;
  while (remaining > 0) {
    if (seen.has(cursor)) throw new Error('Thread history pagination repeated a cursor');
    seen.add(cursor);
    const page: { data: { id: string }[]; nextCursor?: string | null } = await client.request('thread/turns/list', {
      threadId, cursor, limit: Math.min(remaining, 100), sortDirection: 'desc', itemsView: 'summary',
    });
    for (const turn of page.data) {
      if (turn.id === boundary) { found = true; break; }
      beforeTurnId = turn.id;
      remaining--;
      if (!remaining) break;
    }
    cursor = page.nextCursor ?? null;
    if (found || cursor === null) break;
  }
  if (typeof boundary === 'string' && !found) throw new Error('Turn not found in Codex thread: ' + boundary);
  const result = beforeTurnId ? await client.request<Result>('thread/revert', { threadId, beforeTurnId }) : metadata;
  clearUsage?.();
  return result;
}

export function revertCodexThreadAfterTurn(client: Client, threadId: string, keptTurnId: string,
  children: RunningChild[] = [], clearUsage?: () => void) {
  return revertCodexThread(client, threadId, keptTurnId, children, clearUsage);
}

export async function forkCodexThread(client: Client, threadId: string, lastTurnId?: string) {
  const fork = () => client.request<Result>('thread/fork', { threadId, excludeTurns: true, ...(lastTurnId ? { lastTurnId } : {}) });
  try { return await fork(); } catch (err) {
    if (!/session .*is archived|codex unarchive/i.test(String(err))) throw err;
    await client.request('thread/unarchive', { threadId });
    return fork();
  }
}
