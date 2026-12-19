import type { OrchestrationMode } from './types';
import { piHarnessMode, type PiHarnessMode } from './piHarness';

const STORAGE_KEY = 'agy-desk:session-orch-prefs:v1';
const MAX_ENTRIES = 200;

export interface SavedSessionOrchestrationPref {
  orchestrationMode?: OrchestrationMode;
  moonshotBoost?: boolean;
  piHarness?: PiHarnessMode;
  updatedAt: number;
}

type SessionPref = Omit<SavedSessionOrchestrationPref, 'updatedAt'>;

// Match the account-scoped IDs issued by Pi's history adapter. Never key by a bare UUID.
function isPiSessionKey(key: string | null | undefined): key is string {
  return !!key && /^pi1:[a-f0-9]{24}:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(key);
}

export function restoredPiHarness(conversationId: string | null, tabMode: unknown, saved?: SessionPref | null,
  restoredTabId?: unknown): PiHarnessMode {
  // A saved draft has no conversation key yet. Only restore its own tab value.
  if (conversationId === null && typeof restoredTabId === 'string' && restoredTabId.trim()) return piHarnessMode(tabMode);
  return isPiSessionKey(conversationId) ? piHarnessMode(tabMode ?? saved?.piHarness) : 'efficiency';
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
): SessionPref | null {
  const key = (conversationId || '').trim();
  if (!key) return null;
  const entry = readAll()[key];
  if (!entry || typeof entry !== 'object') return null;
  const out: SessionPref = {};
  if (isValidMode(entry.orchestrationMode)) {
    out.orchestrationMode = entry.orchestrationMode;
  }
  if (typeof entry.moonshotBoost === 'boolean') {
    out.moonshotBoost = entry.moonshotBoost;
  }
  if (isPiSessionKey(conversationId) && entry.piHarness !== undefined) {
    out.piHarness = piHarnessMode(entry.piHarness);
  }
  return Object.keys(out).length ? out : null;
}

export function saveSessionOrchestrationPref(
  conversationId: string | null | undefined,
  pref: SessionPref
): void {
  const key = (conversationId || '').trim();
  if (!key) return;
  const all = readAll();
  const prev = all[key];
  const requested = isPiSessionKey(conversationId) ? pref.piHarness : undefined;
  const piHarness = piHarnessMode(requested ?? prev?.piHarness);
  const next: SessionPref = {
    piHarness: piHarness === 'efficiency' ? undefined : piHarness,
    orchestrationMode: isValidMode(pref.orchestrationMode)
      ? pref.orchestrationMode
      : prev?.orchestrationMode,
    moonshotBoost:
      typeof pref.moonshotBoost === 'boolean' ? pref.moonshotBoost : prev?.moonshotBoost,
  };
  if (pref.orchestrationMode === undefined && pref.moonshotBoost === undefined &&
      (!requested || next.piHarness === prev?.piHarness)) return;
  if (!next.piHarness && !next.orchestrationMode && next.moonshotBoost === undefined) delete all[key];
  else all[key] = { ...next, updatedAt: Date.now() };
  writeAll(all);
}
