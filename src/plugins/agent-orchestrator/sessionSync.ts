import type { PaneTabRecord } from '../../kernel/shared/types';
import type { OrchestrationMode, OrchestratorPluginConfig } from './types';

export interface ChatOrchStateShape {
  sessionId?: string;
  externalSessionId?: string | null;
  agyConversationId?: string | null;
  orchestrationMode?: OrchestrationMode;
  orchestrationModePinned?: boolean;
  moonshotBoost?: boolean;
  moonshotBoostPinned?: boolean;
}

export function normalizeOrchMode(
  raw: unknown,
  fallback: OrchestrationMode = 'efficiency'
): OrchestrationMode {
  return raw === 'solo' || raw === 'efficiency' || raw === 'performance' ? raw : fallback;
}

export function resolveFocusedChatOrchestration(
  groups: Record<string, { tabs: readonly PaneTabRecord[]; activeTabId: string | null }>,
  focusedGroupId: string,
  cfg: Pick<OrchestratorPluginConfig, 'orchestrationMode' | 'moonshotBoost'>
): {
  focusedGroupId: string;
  focusedTab: PaneTabRecord | null;
  focusedChatState: ChatOrchStateShape | null;
  globalMode: OrchestrationMode;
  mode: OrchestrationMode;
  rawMoonshot: boolean;
  moonshotBoost: boolean;
} {
  const globalMode = normalizeOrchMode(cfg.orchestrationMode, 'efficiency');
  const focusedGroup = groups[focusedGroupId];
  const focusedTab = focusedGroup?.tabs.find((t) => t.id === focusedGroup.activeTabId) ?? null;
  const focusedChatState =
    focusedTab?.paneType === 'chat' ? ((focusedTab.state || {}) as ChatOrchStateShape) : null;
  const mode = focusedChatState
    ? normalizeOrchMode(focusedChatState.orchestrationMode, globalMode)
    : globalMode;
  const rawMoonshot =
    focusedChatState && typeof focusedChatState.moonshotBoost === 'boolean'
      ? focusedChatState.moonshotBoost
      : Boolean(cfg.moonshotBoost);
  return {
    focusedGroupId,
    focusedTab,
    focusedChatState,
    globalMode,
    mode,
    rawMoonshot,
    moonshotBoost: rawMoonshot && mode !== 'solo',
  };
}

export function countDivergentChatTabs(
  groups: Record<string, { tabs: readonly PaneTabRecord[]; activeTabId: string | null }>,
  globalMode: OrchestrationMode,
  globalMoonshot: boolean
): number {
  let count = 0;
  for (const grp of Object.values(groups)) {
    for (const tab of grp.tabs) {
      if (tab.paneType !== 'chat') continue;
      const st = (tab.state || {}) as ChatOrchStateShape;
      const tabMode = normalizeOrchMode(st.orchestrationMode, globalMode);
      const tabMoonshot = typeof st.moonshotBoost === 'boolean' ? st.moonshotBoost : globalMoonshot;
      if (tabMode !== globalMode || (globalMode !== 'solo' && tabMoonshot !== globalMoonshot)) {
        count += 1;
      }
    }
  }
  return count;
}

export function computeGlobalSyncTabPatch(
  st: ChatOrchStateShape,
  opts: {
    prevGlobalMode: OrchestrationMode;
    prevGlobalMoonshot: boolean;
    nextMode?: OrchestrationMode;
    nextMoonshot?: boolean;
    forceAll?: boolean;
  }
): {
  patch: Partial<ChatOrchStateShape>;
  nextTabMode: OrchestrationMode;
  nextTabMoonshot: boolean;
} {
  const isEmptyFreshChat = !st.externalSessionId && !st.agyConversationId;
  const patch: Partial<ChatOrchStateShape> = {};
  let nextTabMode = normalizeOrchMode(st.orchestrationMode, opts.prevGlobalMode);
  let nextTabMoonshot =
    typeof st.moonshotBoost === 'boolean' ? st.moonshotBoost : opts.prevGlobalMoonshot;

  if (opts.nextMode !== undefined) {
    const followsGlobal =
      opts.forceAll ||
      (st.orchestrationModePinned !== true &&
        (!st.orchestrationMode ||
          st.orchestrationMode === opts.prevGlobalMode ||
          isEmptyFreshChat));
    if (followsGlobal) {
      patch.orchestrationMode = opts.nextMode;
      if (opts.forceAll) {
        patch.orchestrationModePinned = false;
      }
      nextTabMode = opts.nextMode;
    }
  }

  if (typeof opts.nextMoonshot === 'boolean') {
    const followsGlobalMs =
      opts.forceAll ||
      (st.moonshotBoostPinned !== true &&
        (typeof st.moonshotBoost !== 'boolean' ||
          st.moonshotBoost === opts.prevGlobalMoonshot ||
          isEmptyFreshChat));
    if (followsGlobalMs) {
      patch.moonshotBoost = opts.nextMoonshot;
      if (opts.forceAll) {
        patch.moonshotBoostPinned = false;
      }
      nextTabMoonshot = opts.nextMoonshot;
    }
  }

  return { patch, nextTabMode, nextTabMoonshot };
}
