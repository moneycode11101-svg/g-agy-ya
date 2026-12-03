import type { OrchestrationMode } from './types';

const STORAGE_KEY = 'agy-desk:session-orch-prefs:v1';
const MAX_ENTRIES = 200;

export interface SavedSessionOrchestrationPref {
  orchestrationMode?: OrchestrationMode;
  moonshotBoost?: boolean;
  updatedAt: number;
}

function isValidMode(v: unknown): v is OrchestrationMode {
  return v === 'solo' || v === 'efficiency' || v === 'performance';
}

function readAll(): Record<string, SavedSessionOrchestrationPref> {
  if (typeof localStorage === 'undefined') return {};
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, SavedSessionOrchestrationPref>;
  } catch {
    return {};
  }
}

function writeAll(map: Record<string, SavedSessionOrchestrationPref>): void {
  if (typeof localStorage === 'undefined') return;
  try {
    const entries = Object.entries(map);
    if (entries.length > MAX_ENTRIES) {
      entries.sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0));
      const trimmed: Record<string, SavedSessionOrchestrationPref> = {};
      for (const [k, v] of entries.slice(0, MAX_ENTRIES)) {
        trimmed[k] = v;
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(trimmed));
      return;
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota errors
  }
}

export function loadSessionOrchestrationPref(
  conversationId: string | null | undefined
): { orchestrationMode?: OrchestrationMode; moonshotBoost?: boolean } | null {
  const key = (conversationId || '').trim();
  if (!key) return null;
  const entry = readAll()[key];
  if (!entry || typeof entry !== 'object') return null;
  const out: { orchestrationMode?: OrchestrationMode; moonshotBoost?: boolean } = {};
  if (isValidMode(entry.orchestrationMode)) {
    out.orchestrationMode = entry.orchestrationMode;
  }
  if (typeof entry.moonshotBoost === 'boolean') {
    out.moonshotBoost = entry.moonshotBoost;
  }
  return out.orchestrationMode !== undefined || out.moonshotBoost !== undefined ? out : null;
}

export function saveSessionOrchestrationPref(
  conversationId: string | null | undefined,
  pref: { orchestrationMode?: OrchestrationMode; moonshotBoost?: boolean }
): void {
  const key = (conversationId || '').trim();
  if (!key) return;
  const all = readAll();
  const prev = all[key];
  all[key] = {
    orchestrationMode: isValidMode(pref.orchestrationMode)
      ? pref.orchestrationMode
      : prev?.orchestrationMode,
    moonshotBoost:
      typeof pref.moonshotBoost === 'boolean' ? pref.moonshotBoost : prev?.moonshotBoost,
    updatedAt: Date.now(),
  };
  writeAll(all);
}
