export interface ChatProfile {
  id: string;
  label: string;
  homePath: string;
  email: string | null;
  planTier: string | null;
  managed?: boolean;
}

export function supportsProfiles(adapter: string) {
  return adapter === 'agent-codex' || adapter === 'agent-pi';
}

export function sessionProfile(adapter: string, external?: string | null) {
  if (!external || !supportsProfiles(adapter)) return undefined;
  if (adapter === 'agent-codex' && !external.startsWith('cx1:')) return undefined;
  const prefix = adapter === 'agent-pi' ? 'pi1:' : 'cx1:';
  return external.startsWith(prefix) ? external.split(':', 2)[1] || 'invalid' : 'invalid';
}

export function validProfileName(name: string) {
  return /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/.test(name);
}
