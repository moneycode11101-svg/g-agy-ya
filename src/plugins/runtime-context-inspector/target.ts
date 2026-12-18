import { sessionProfile } from '../../shared/chatProfiles';

export type InspectorTarget = { cwd?: string; adapterId?: string; profileId?: string };

export function inspectorTarget(state?: Record<string, unknown>): InspectorTarget | null {
  const cwd = typeof state?.cwd === 'string' ? state.cwd : undefined;
  const adapterId = typeof state?.adapterId === 'string' ? state.adapterId : undefined;
  if (adapterId === 'agent-pi') return null;
  if (adapterId !== 'agent-codex') return { cwd, adapterId };
  const external = state?.externalSessionId || state?.agyConversationId;
  const profileId = typeof external === 'string' && external
    ? sessionProfile(adapterId, external)
    : typeof state?.profileId === 'string' ? state.profileId : undefined;
  return profileId || external ? { cwd, adapterId, profileId } : null;
}
