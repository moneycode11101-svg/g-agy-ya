import { BUILTIN_PLUGIN_IDS, useLayoutStore } from '../../kernel/client';
import { ORCHESTRATOR_BUS, ORCHESTRATOR_PLUGIN_ID, ORCHESTRATOR_RPC } from '../agent-orchestrator/types';
import { useChatSessionStore } from './chatStore';
import { inWorkspace, quotedReference, tabLinkId, type SessionBridge, type SessionLink, type SessionUx, type SideStarted } from './sessionUx';

function chatTab(id: string) {
  return useChatSessionStore.getState().callbacks?.findTabBySessionId(id);
}

function openSessionTab(groupId: string, link: SessionLink): boolean {
  const { tabSessionId, title, adapterId, cwd, externalSessionId, mode, model, effort, profileId } = link;
  const layout = useLayoutStore.getState();
  const existing = chatTab(tabSessionId);
  if (existing) {
    if (existing.state.cwd !== cwd || existing.state.adapterId !== adapterId) return false;
    layout.setActiveTab(existing.groupId, existing.tabId);
    return true;
  }
  if (!layout.groups[groupId] || !tabLinkId('#tab_' + tabSessionId) || !cwd ||
      !['agent-agy', 'agent-claude', 'agent-codex', 'agent-pi'].includes(adapterId)) return false;
  return Boolean(layout.splitGroup(groupId, 'h', 'chat', {
    sessionId: tabSessionId, title, adapterId, cwd, externalSessionId, mode: mode ?? 'strict',
    model, effort, ...(profileId ? { profileId } : {}),
    ...(link.hidden === true || tabSessionId.startsWith('orch-child-') ? { delegatedObserver: true } : {}),
    source: externalSessionId ? 'cli' : 'app', inheritCwd: false,
  }));
}

export async function followTabLink(ctx: SessionBridge, sessionId: string, target: string) {
  const current = chatTab(sessionId);
  if (!current || !tabLinkId('#tab_' + target)) return false;
  const existing = chatTab(target);
  // Plain markdown is not evidence of a relationship to a different workspace.
  if (existing && existing.state.cwd === current.state.cwd && inWorkspace(current.state.cwd, existing.state.cwd)) {
    useLayoutStore.getState().setActiveTab(existing.groupId, existing.tabId);
    return true;
  }
  const ux = await ctx.rpc.invoke<SessionUx>(ORCHESTRATOR_RPC.SESSION_UX_GET, { tabSessionId: sessionId });
  const link = ux?.links?.find(row => row.tabSessionId === target);
  const live = chatTab(sessionId);
  return Boolean(link && live?.tabId === current.tabId && current.state.cwd === live.state.cwd &&
    (inWorkspace(current.state.cwd, link.cwd) || inWorkspace(link.cwd, current.state.cwd)) &&
    openSessionTab(live.groupId, link));
}

const received = new Set<string>();

export function bindSessionTabs(ctx: SessionBridge) {
  const off = ctx.bus.subscribe<SideStarted>(ORCHESTRATOR_BUS.SIDE_STARTED, ({ source, payload }) => {
    if (source !== ORCHESTRATOR_PLUGIN_ID || !payload?.childSessionId || !payload.parentSessionId) return;
    const parent = chatTab(payload.parentSessionId);
    if (!parent || chatTab(payload.childSessionId) || !inWorkspace(parent.state.cwd, payload.cwd)) return;
    if (openSessionTab(parent.groupId, { ...payload, tabSessionId: payload.childSessionId })) {
      const id = payload.childSessionId;
      useChatSessionStore.getState().attachStartedSession(id);
      const opened = chatTab(id);
      if (!opened || opened.state.externalSessionId) return;
      void ctx.rpc.invoke<SessionUx>(ORCHESTRATOR_RPC.SESSION_UX_GET, { tabSessionId: payload.parentSessionId })
        .then(ux => {
          const child = chatTab(id);
          const link = ux?.links?.find(row => row.tabSessionId === id && row.adapterId === payload.adapterId);
          const externalSessionId = link?.externalSessionId;
          if (externalSessionId && child?.tabId === opened.tabId && !child.state.externalSessionId &&
              link?.cwd === child.state.cwd && child.state.adapterId === payload.adapterId &&
              chatTab(payload.parentSessionId)?.state.cwd === parent.state.cwd) {
            useLayoutStore.getState().updateTabState(child.groupId, child.tabId, {
              externalSessionId, agyConversationId: externalSessionId, source: 'cli',
            });
          }
        }).catch(() => {});
    }
  });
  return () => { void off(); received.clear(); };
}

type Review = {
  requestId: string;
  text: string;
  source: 'diff' | 'webview';
  sourceTabId: string;
  targetTabId: string;
  cwd: string;
};

export function watchReviews(ctx: SessionBridge, tabId: string, insert: (text: string) => boolean) {
  return ctx.bus.subscribe<Review>('pane-chat:attach-review', ({ source, payload: p }) => {
    if (!p || !['diff', 'webview'].includes(p.source) ||
        source !== (p.source === 'diff' ? BUILTIN_PLUGIN_IDS.PANE_GIT_DIFF : BUILTIN_PLUGIN_IDS.PANE_WEBVIEW) ||
        typeof p.requestId !== 'string' || !p.requestId || p.requestId.length > 128 || received.has(p.requestId) ||
        typeof p.text !== 'string' || !p.text.trim() || p.text.length > 8000) return;
    // Never guess a destination from stale focus. Validate the sender's choice
    // against the current visible layout at delivery time, including cwd changes.
    if (p.targetTabId !== tabId || !p.sourceTabId || !inWorkspace(p.cwd, p.cwd)) return;
    const visible = Object.values(useLayoutStore.getState().groups).flatMap(g =>
      g.tabs.filter(t => t.id === g.activeTabId && t.state?.cwd === p.cwd));
    const origin = visible.find(t => t.id === p.sourceTabId && t.paneType === p.source);
    const targets = visible.filter(t => t.paneType === 'chat');
    if (!origin || targets.length !== 1 || targets[0].id !== tabId || !insert(quotedReference(p.source, p.text))) return;
    received.add(p.requestId);
    if (received.size > 128) received.delete(received.values().next().value!);
    ctx.bus.publish('pane-chat:review-attached', { requestId: p.requestId });
  });
}
