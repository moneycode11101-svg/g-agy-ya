import { getJagyaPaths } from '../shared/jagyaMigration';
import { readDatabase, profileRoot } from './sessionFiles';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { recordedDirective, safeTruncateUtf16 } from '../../../src/shared/agentProtocol';
import { listAntigravityProjects, normalizePathComparisonKey } from '../shared/projectStore';
import type {
  AccountQuotaSnapshot,
  ChatBlock,
  ChatMessage,
  ChatStepItem,
  SessionMetrics,
  SessionSummary,
  ToolCallItem,
  ToolDeltaSummary,
  TurnHistoryItem,
} from '../../../src/shared/types';

const HOME = os.homedir();
const APP_DATA_DIR = path.join(HOME, '.gemini', 'antigravity');
function sessionsForRead(sessionsPath: string, appDir: string): string {
  return fs.existsSync(sessionsPath) ? sessionsPath : path.join(appDir, 'agy-desk-sessions.json');
}

const BRAIN_ROOTS: Array<{ source: 'app' | 'cli'; root: string }> = [
  { source: 'app', root: path.join(APP_DATA_DIR, 'brain') },
  { source: 'cli', root: path.join(HOME, '.gemini', 'antigravity-cli', 'brain') },
];
const STEP_TIMINGS_PATH = path.join(APP_DATA_DIR, 'token-band', 'step-timings.json');

interface RawStep {
  step_index?: number;
  status?: string;
  error?: string;
  tool_call_id?: string;
  exit_code?: number;
  type?: string;
  source?: string;
  content?: string;
  thinking?: string;
  model?: string;
  created_at?: string;
  input_tokens?: number;
  cache_read_tokens?: number;
  output_tokens?: number;
  tool_calls?: Array<{ id?: string; name?: string; args?: Record<string, unknown> }>;
  media?: Array<{ mime_type?: string; uri?: string }>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function decodeWorkspaceUri(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let fsPath = '';
  if (/^file:/i.test(trimmed)) {
    try {
      fsPath = fileURLToPath(trimmed);
    } catch {
      try {
        fsPath = decodeURIComponent(new URL(trimmed).pathname);
      } catch {
        return null;
      }
    }
  } else if (path.isAbsolute(trimmed)) {
    fsPath = trimmed;
  } else {
    return null;
  }
  const cleaned = fsPath.length > 1 ? fsPath.replace(/[\\/]+$/, '') : fsPath;
  if (!cleaned) return null;
  if (process.platform === 'darwin') {
    const nfc = cleaned.normalize('NFC');
    if (nfc === cleaned || fs.existsSync(nfc) || !fs.existsSync(cleaned)) {
      return nfc;
    }
  }
  return cleaned;
}

export function extractPrimaryWorkspacePath(workspaceUrisRaw?: string | null): string | undefined {
  const raw = (workspaceUrisRaw || '').trim();
  if (!raw) return undefined;
  let candidates: string[] = [];
  if (raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        candidates = parsed.filter((v): v is string => typeof v === 'string');
      }
    } catch {
      return undefined;
    }
  } else {
    candidates = [raw];
  }
  for (const uri of candidates) {
    const p = decodeWorkspaceUri(uri);
    if (!p) continue;
    if (p === '/' || /^[A-Za-z]:[\\/]?$/.test(p)) continue;
    return p;
  }
  return undefined;
}

export function formatProjectLabel(
  projectId: string,
  opts?: { cwd?: string; projectName?: string }
): string {
  if (!projectId || projectId === 'outside-of-project') return '';
  if (projectId === 'default-cli-project') return 'CLI Project';

  const named = (opts?.projectName || '').trim().normalize('NFC');
  if (named && !UUID_RE.test(named)) return named;

  const cwd = (opts?.cwd || '').trim();
  if (cwd) {
    const base = path.basename(cwd).trim().normalize('NFC');
    if (base && base !== '/' && base !== '.' && !UUID_RE.test(base)) {
      return base;
    }
  }

  const normalizedId = projectId.trim().normalize('NFC');
  if (UUID_RE.test(normalizedId)) return '';
  return normalizedId;
}

function loadFtsProjectNames(file: string): Map<string, string> {
  const map = new Map<string, string>();
  try {
    const sql = `
      SELECT cs.project_id, f.project
      FROM conversations_fts f
      JOIN conversation_summaries cs ON cs.conversation_id = f.conversation_id
      WHERE f.project != ''
        AND cs.project_id != ''
        AND cs.project_id != 'outside-of-project'
        AND cs.project_id != 'default-cli-project'
      GROUP BY cs.project_id;
    `;
    const rows = (readDatabase(file, db => db.prepare(sql).all()) ?? []) as Array<{ project_id?: string; project?: string }>;
    for (const r of rows) {
      const pid = (r.project_id || '').trim();
      const name = (r.project || '').trim().normalize('NFC');
      if (pid && name && !UUID_RE.test(name)) {
        map.set(pid, name);
      }
    }
  } catch {
    // conversations_fts may be absent or busy; fall back to workspace_uris basename
  }
  return map;
}

export function registerOwnSession(entry: {
  conversationId: string;
  title?: string;
  explicitTitle?: boolean;
  cwd?: string;
}): void {
  try {
    let list: Array<{ conversationId: string; title: string; cwd?: string; updatedAt: number }> = [];
    const { sessionsPath } = getJagyaPaths();
    const ownFile = sessionsForRead(sessionsPath, APP_DATA_DIR);
    if (fs.existsSync(ownFile)) {
      const parsed = JSON.parse(fs.readFileSync(ownFile, 'utf8'));
      if (Array.isArray(parsed)) list = parsed;
    }
    const idx = list.findIndex((x) => x.conversationId === entry.conversationId);
    const now = Date.now();
    const fallback = entry.conversationId.slice(0, 8);
    const title = entry.title?.trim();
    if (idx >= 0) {
      const prev = list[idx];
      const isValid = (value?: string): value is string => !!value && value !== fallback && value !== '새 채팅';
      // Resume prompts are provisional, not rename requests.
      const rename = isValid(title) && (entry.explicitTitle === true || !isValid(prev.title?.trim()));
      const updated = {
        ...prev,
        title: rename ? title : prev.title || fallback,
        cwd: entry.cwd || prev.cwd,
        updatedAt: now,
      };
      if (idx === 0 && updated.title === prev.title && updated.cwd === prev.cwd && now - prev.updatedAt < 30_000) return;
      list.splice(idx, 1);
      list.unshift(updated);
    } else {
      list.unshift({
        conversationId: entry.conversationId,
        title: title || fallback,
        cwd: entry.cwd,
        updatedAt: now,
      });
    }
    fs.mkdirSync(path.dirname(sessionsPath), { recursive: true });
    const tmp = `${sessionsPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(list.slice(0, 100), null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, sessionsPath);
  } catch {
    // non-fatal
  }
}

export function inferContextWindow(modelName: string): number {
  const m = String(modelName || '').toLowerCase();
  if (m.includes('gemini')) return 1_048_576;
  if (m.includes('claude')) return m.includes('1m') ? 1_000_000 : 200_000;
  if (m.includes('gpt-5') || m.includes('gpt-4.1')) return 1_000_000;
  if (m.includes('gpt') || m.includes('o1') || m.includes('o3') || m.includes('o4')) return 200_000;
  return 1_048_576;
}

export interface TranscriptCheckpointInfo {
  readonly checkpointCount: number;
  readonly plannerCount: number;
  readonly compactedAfterLastPlanner: boolean;
  readonly lastCheckpointOutputTokens: number;
  readonly estimatedPostCheckpointContext: number;
  readonly lastPlannerContext: number;
  readonly firstPlannerContext: number;
  readonly lastModel: string;
}

/**
 * Estimates effective context tokens immediately after an Antigravity `CHECKPOINT` step
 * (before the next `PLANNER_RESPONSE` is logged). Empirically calibrated from real Gemini
 * checkpoint logs: next turn prompt ≈ session base system/tool prompt (~16-20K) + summary output.
 */
export function estimatePostCheckpointContext(
  firstPlannerCtx: number,
  checkpointOutputTokens: number,
  preCheckpointCtx = 0
): number {
  const baseSystemOverhead =
    firstPlannerCtx > 0 ? Math.min(Math.max(Math.round(firstPlannerCtx), 8_000), 25_000) : 18_000;
  const summaryTokens = Math.max(0, Math.round(checkpointOutputTokens));
  const estimated = baseSystemOverhead + summaryTokens;
  if (preCheckpointCtx > 0) {
    return Math.min(Math.round(preCheckpointCtx), estimated);
  }
  return estimated;
}

export function inspectTranscriptStepsCompactionState(steps: readonly RawStep[]): TranscriptCheckpointInfo {
  let checkpointCount = 0;
  let plannerCount = 0;
  let lastCheckpointIdx = -1;
  let lastCheckpointOut = 0;
  let lastPlannerIdx = -1;
  let firstPlannerCtx = 0;
  let lastPlannerCtx = 0;
  let lastModel = '';

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (s.type === 'PLANNER_RESPONSE') {
      plannerCount += 1;
      const ctx = Number(s.input_tokens || 0) + Number(s.cache_read_tokens || 0);
      if (firstPlannerCtx === 0 && ctx > 0) firstPlannerCtx = ctx;
      lastPlannerIdx = i;
      lastPlannerCtx = ctx;
      if (s.model) lastModel = s.model;
    } else if (s.type === 'CHECKPOINT') {
      checkpointCount += 1;
      lastCheckpointIdx = i;
      lastCheckpointOut = Number(s.output_tokens || 0);
    }
  }

  const compactedAfterLastPlanner = lastCheckpointIdx > lastPlannerIdx && lastCheckpointIdx >= 0;
  const estimatedPostCheckpointContext = compactedAfterLastPlanner
    ? estimatePostCheckpointContext(firstPlannerCtx, lastCheckpointOut, lastPlannerCtx)
    : lastPlannerCtx;

  return {
    checkpointCount,
    plannerCount,
    compactedAfterLastPlanner,
    lastCheckpointOutputTokens: lastCheckpointOut,
    estimatedPostCheckpointContext,
    lastPlannerContext: lastPlannerCtx,
    firstPlannerContext: firstPlannerCtx,
    lastModel,
  };
}

export function inspectTranscriptCompactionState(conversationId: string): TranscriptCheckpointInfo | null {
  const transcriptPath = resolveTranscriptPath(conversationId);
  if (!transcriptPath) return null;
  const steps = safeReadSteps(transcriptPath);
  if (steps.length === 0) return null;
  return inspectTranscriptStepsCompactionState(steps);
}

function transcriptDirs(conversationId: string): string[] {
  if (!conversationId || /[\\/]/.test(conversationId) || conversationId === '.' || conversationId === '..') return [];
  return BRAIN_ROOTS.map(({ root }) => path.join(root, conversationId, '.system_generated', 'logs'));
}

function parseStep(line: string): RawStep | undefined {
  if (!line.trim()) return;
  try {
    const step = JSON.parse(line);
    if (step && typeof step === 'object' && !Array.isArray(step)) return step;
  } catch {
    // A writer may still be appending the final JSONL record.
  }
}

function lastCompleteStep(filePath: string, size: number): RawStep | undefined {
  const fd = fs.openSync(filePath, 'r');
  try {
    // Extend only for a tool result or partial record larger than the initial tail.
    for (let length = 32 * 1024; ; length *= 2) {
      const tail = Buffer.alloc(Math.min(size, length));
      const offset = size - tail.length;
      const n = fs.readSync(fd, tail, 0, tail.length, offset);
      const lines = tail.toString('utf8', 0, n).split('\n');
      for (let i = lines.length - 1; i >= (offset ? 1 : 0); i--) {
        const step = parseStep(lines[i]);
        if (step) return step;
      }
      if (!offset) return;
    }
  } finally {
    fs.closeSync(fd);
  }
}

interface TranscriptCandidate {
  filePath: string;
  full: boolean;
  size: number;
  mtimeMs: number;
  timestamp: number;
  step: number;
  revision: string;
}

function resolveTranscript(conversationId: string): TranscriptCandidate | undefined {
  const candidates: TranscriptCandidate[] = [];
  for (const dir of transcriptDirs(conversationId)) {
    for (const full of [true, false]) {
      const filePath = path.join(dir, full ? 'transcript_full.jsonl' : 'transcript.jsonl');
      try {
        const stat = fs.statSync(filePath, { throwIfNoEntry: false });
        if (!stat?.isFile() || !stat.size) continue;
        const { size, mtimeMs } = stat;
        const last = lastCompleteStep(filePath, size);
        if (!last) continue;
        candidates.push({
          filePath, full, size, mtimeMs,
          timestamp: Date.parse(last.created_at || ''),
          step: Number(last.step_index),
          revision: `${filePath}:${Math.floor(mtimeMs)}:${size}`,
        });
      } catch {
        // A missing or rotating file must not hide the other root.
      }
    }
  }
  // Compare record metadata only when available across the competing files.
  let pool = candidates;
  for (const key of ['timestamp', 'step', 'mtimeMs'] as const) {
    if (pool.length < 2 || !pool.every((c) => Number.isFinite(c[key]))) continue;
    const max = Math.max(...pool.map((c) => c[key]));
    pool = pool.filter((c) => c[key] === max);
  }
  return pool.sort((a, b) => Number(b.full) - Number(a.full) || b.mtimeMs - a.mtimeMs || b.size - a.size)[0];
}

export function resolveTranscriptPath(conversationId: string): string | null {
  return resolveTranscript(conversationId)?.filePath ?? null;
}

function safeReadSteps(filePath: string): RawStep[] {
  let raw = '';
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return [];
  }
  const out: RawStep[] = [];
  for (const line of raw.split('\n')) {
    const step = parseStep(line);
    if (step) out.push(step);
  }
  return out;
}

function loadTimings(conversationId: string): Record<string, number> {
  try {
    const raw = fs.readFileSync(STEP_TIMINGS_PATH, 'utf8');
    const all = JSON.parse(raw) as Record<string, Record<string, number>>;
    return all?.[conversationId] || {};
  } catch {
    return {};
  }
}

function summarizeArgs(args?: Record<string, unknown>): string {
  if (!args || typeof args !== 'object') return '';
  const cand =
    args.toolSummary ??
    args.Path ??
    args.path ??
    args.CommandLine ??
    args.command ??
    args.query ??
    args.url ??
    '';
  const s = String(cand).replace(/\s+/g, ' ').trim();
  if (!s) return '';
  if (s.includes('/') && !s.includes(' ')) return path.basename(s);
  return safeTruncateUtf16(s, 56);
}

function parseStepsFromArgs(args?: Record<string, unknown>): ChatStepItem[] | null {
  if (!args || !Array.isArray(args.steps)) return null;
  const out: ChatStepItem[] = [];
  for (const item of args.steps) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const title = typeof rec.title === 'string' ? rec.title.trim() : '';
    const statusRaw = typeof rec.status === 'string' ? rec.status : 'pending';
    if (!title) continue;
    const status: ChatStepItem['status'] =
      statusRaw === 'in_progress' ||
      statusRaw === 'done' ||
      statusRaw === 'skipped' ||
      statusRaw === 'failed'
        ? statusRaw
        : 'pending';
    out.push({ title, status });
  }
  return out.length > 0 ? out : null;
}

interface CachedSessionMetrics {
  readonly transcriptPath: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly timingsMtimeMs: number;
  readonly metrics: SessionMetrics;
}

const MAX_METRICS_CACHE_ENTRIES = 64;
const sessionMetricsCache = new Map<string, CachedSessionMetrics>();

export function clearTranscriptMetricsCache(): void {
  sessionMetricsCache.clear();
}

export function analyzeSingleSession(
  conversationId: string,
  quotaSnapshot?: AccountQuotaSnapshot
): SessionMetrics | null {
  const candidate = resolveTranscript(conversationId);
  return candidate ? analyzeResolvedSession(conversationId, candidate, quotaSnapshot) : null;
}

function analyzeResolvedSession(
  conversationId: string,
  candidate: TranscriptCandidate,
  quotaSnapshot?: AccountQuotaSnapshot,
  loadedSteps?: RawStep[]
): SessionMetrics {
  const { filePath: transcriptPath, mtimeMs: fileMtimeMs, size: fileSize } = candidate;
  const quota = quotaSnapshot || { buckets: [], updatedAt: null };

  let timingsMtimeMs = 0;
  try {
    timingsMtimeMs = fs.statSync(STEP_TIMINGS_PATH).mtimeMs;
  } catch {
    timingsMtimeMs = 0;
  }

  const cached = sessionMetricsCache.get(conversationId);
  if (
    cached &&
    cached.transcriptPath === transcriptPath &&
    cached.size === fileSize &&
    cached.mtimeMs === fileMtimeMs &&
    cached.timingsMtimeMs === timingsMtimeMs
  ) {
    return {
      ...cached.metrics,
      quotaBuckets: quota.buckets,
      quotaUpdatedAt: quota.updatedAt,
    };
  }

  const steps = loadedSteps ?? safeReadSteps(transcriptPath);
  const timings = loadTimings(conversationId);

  const plannerIndices: number[] = [];
  const checkpointIndices: number[] = [];
  for (let i = 0; i < steps.length; i++) {
    if (steps[i].type === 'PLANNER_RESPONSE') plannerIndices.push(i);
    else if (steps[i].type === 'CHECKPOINT') checkpointIndices.push(i);
  }

  if (plannerIndices.length === 0) {
    const emptyMetrics: SessionMetrics = {
      conversationId,
      model: 'unknown',
      invocations: 0,
      currentContext: 0,
      contextWindow: 1_048_576,
      usedPct: 0,
      lastCacheRead: 0,
      lastInputTokens: 0,
      lastCacheHitPct: 0,
      lastCallAt: null,
      lastTurnTokens: 0,
      lastTurnCalls: 0,
      lastTurnOutput: 0,
      tokPerSec: null,
      sessionCumulative: 0,
      overallCacheHitPct: 0,
      toolDeltas: [],
      recentTurns: [],
      quotaBuckets: quota.buckets,
      quotaUpdatedAt: quota.updatedAt,
    };
    sessionMetricsCache.set(conversationId, {
      transcriptPath,
      size: fileSize,
      mtimeMs: fileMtimeMs,
      timingsMtimeMs,
      metrics: emptyMetrics,
    });
    return emptyMetrics;
  }

  let totalInput = 0;
  let totalCacheRead = 0;
  let totalOutput = 0;
  let latestModel = '';
  let latestCtx = 0;
  let latestInput = 0;
  let latestCacheRead = 0;
  let latestCallAt: number | null = null;
  let prevCtx = 0;

  const byTool = new Map<string, { name: string; count: number; deltaTokens: number }>();
  let totalToolDelta = 0;
  const turns: TurnHistoryItem[] = [];

  let lastUserStepIdx = -1;
  for (let i = steps.length - 1; i >= 0; i--) {
    if (steps[i].type === 'USER_INPUT') {
      lastUserStepIdx = Number(steps[i].step_index ?? i);
      break;
    }
  }

  let lastTurnInput = 0;
  let lastTurnOutput = 0;
  let lastTurnCalls = 0;
  let lastTurnTimedOut = 0;
  let lastTurnTimedSec = 0;
  let latestTps: number | null = null;

  let firstPlannerCtx = 0;
  for (let p = 0; p < plannerIndices.length; p++) {
    const idx = plannerIndices[p];
    const s = steps[idx];
    const inp = Number(s.input_tokens || 0);
    const cr = Number(s.cache_read_tokens || 0);
    const out = Number(s.output_tokens || 0);
    const ctx = inp + cr;
    if (firstPlannerCtx === 0 && ctx > 0) firstPlannerCtx = ctx;
    const hitPct = ctx > 0 ? Number(((cr / ctx) * 100).toFixed(1)) : 0;
    const hadCheckpointBetween =
      p > 0 && checkpointIndices.some((ci) => ci > plannerIndices[p - 1] && ci < idx);
    const compacted = hadCheckpointBetween || (p > 0 && prevCtx > 5000 && ctx < prevCtx * 0.72);
    const cacheMiss = !compacted && p > 0 && ctx > 5000 && hitPct < 20;

    if (s.model) latestModel = s.model;
    totalInput += inp;
    totalCacheRead += cr;
    totalOutput += out;
    latestCtx = ctx;
    latestInput = inp;
    latestCacheRead = cr;

    const startMs = s.created_at ? Date.parse(s.created_at) : NaN;
    if (!Number.isNaN(startMs)) latestCallAt = startMs;

    const savedEnd = Number(timings[String(s.step_index)] || 0);
    const immediateNext = steps[idx + 1];
    const nextMs =
      immediateNext && immediateNext.type !== 'USER_INPUT' && immediateNext.created_at
        ? Date.parse(immediateNext.created_at)
        : NaN;
    let endMs = NaN;
    if (!Number.isNaN(startMs)) {
      if (savedEnd > startMs) endMs = savedEnd;
      else if (!Number.isNaN(nextMs) && nextMs > startMs) endMs = nextMs;
      else if (p === plannerIndices.length - 1 && fileMtimeMs > startMs && fileMtimeMs - startMs <= 600_000) {
        endMs = fileMtimeMs;
      }
    }
    const durSec =
      !Number.isNaN(startMs) && !Number.isNaN(endMs) && endMs - startMs >= 150 && endMs - startMs <= 600_000
        ? (endMs - startMs) / 1000
        : null;
    const tps = durSec && out > 0 ? Number((out / durSec).toFixed(1)) : null;
    if (tps != null) latestTps = tps;

    const stepIdxNum = Number(s.step_index ?? idx);
    if (stepIdxNum > lastUserStepIdx) {
      lastTurnInput += inp;
      lastTurnOutput += out;
      lastTurnCalls += 1;
      if (durSec && out > 0) {
        lastTurnTimedOut += out;
        lastTurnTimedSec += durSec;
      }
    }

    const toolCalls = Array.isArray(s.tool_calls) ? s.tool_calls : [];
    if (toolCalls.length > 0 && p + 1 < plannerIndices.length) {
      const nextStep = steps[plannerIndices[p + 1]];
      const nextCtx = Number(nextStep.input_tokens || 0) + Number(nextStep.cache_read_tokens || 0);
      const rawDelta = Math.max(0, nextCtx - ctx);
      const between = steps.slice(idx + 1, plannerIndices[p + 1]);
      const results = between.filter((b) => b.type !== 'USER_INPUT' && b.type !== 'SYSTEM_MESSAGE' && b.source !== 'SYSTEM');
      const weights = toolCalls.map((tc, j) => {
        const resLen = results[j] ? String(results[j].content || '').length : 0;
        const argLen = JSON.stringify(tc.args || {}).length;
        return Math.max(40, resLen + argLen);
      });
      const weightSum = weights.reduce((a, b) => a + b, 0);
      let assigned = 0;
      for (let j = 0; j < toolCalls.length; j++) {
        const name = toolCalls[j].name || 'tool';
        const isLast = j === toolCalls.length - 1;
        const delta =
          toolCalls.length === 1
            ? rawDelta
            : isLast
              ? Math.max(0, rawDelta - assigned)
              : Math.round((rawDelta * weights[j]) / Math.max(1, weightSum));
        assigned += delta;
        totalToolDelta += delta;
        const prev = byTool.get(name) || { name, count: 0, deltaTokens: 0 };
        prev.count += 1;
        prev.deltaTokens += delta;
        byTool.set(name, prev);
      }
    }

    turns.push({
      invocation: p + 1,
      contextAtCall: ctx,
      cacheHitPct: hitPct,
      outputTokens: out,
      tokPerSec: tps,
      compacted,
      cacheMiss,
    });
    prevCtx = ctx;
  }

  // If a CHECKPOINT occurred after the latest PLANNER_RESPONSE (e.g. right after `/compact`),
  // reflect the freshly compacted context size immediately instead of showing stale pre-compact tokens.
  const lastPlannerIdx = plannerIndices[plannerIndices.length - 1] ?? -1;
  const lastCheckpointIdx = checkpointIndices[checkpointIndices.length - 1] ?? -1;
  if (lastCheckpointIdx > lastPlannerIdx) {
    const ckpt = steps[lastCheckpointIdx];
    const ckptOut = Number(ckpt.output_tokens || 0);
    const ckptTs = ckpt.created_at ? Date.parse(ckpt.created_at) : NaN;
    if (!Number.isNaN(ckptTs)) latestCallAt = ckptTs;
    const postCtx = estimatePostCheckpointContext(firstPlannerCtx, ckptOut, latestCtx);
    latestCtx = postCtx;
    latestInput = postCtx;
    latestCacheRead = 0;
    turns.push({
      invocation: plannerIndices.length + 1,
      contextAtCall: postCtx,
      cacheHitPct: 0,
      outputTokens: ckptOut,
      tokPerSec: null,
      compacted: true,
      cacheMiss: false,
    });
  }

  const contextWindow = inferContextWindow(latestModel);
  const usedPct = contextWindow > 0 ? Number(((latestCtx / contextWindow) * 100).toFixed(1)) : 0;
  const totalBilledInput = totalInput + totalCacheRead;
  const overallCacheHitPct = totalBilledInput > 0 ? Number(((totalCacheRead / totalBilledInput) * 100).toFixed(1)) : 0;
  const lastCacheHitPct = latestCtx > 0 ? Number(((latestCacheRead / latestCtx) * 100).toFixed(1)) : 0;
  const turnTps =
    lastTurnTimedSec > 0 && lastTurnTimedOut > 0
      ? Number((lastTurnTimedOut / lastTurnTimedSec).toFixed(1))
      : latestTps;

  const toolDeltas: ToolDeltaSummary[] = Array.from(byTool.values())
    .map((t) => ({
      ...t,
      sharePct: totalToolDelta > 0 ? Math.round((t.deltaTokens / totalToolDelta) * 100) : 0,
    }))
    .sort((a, b) => b.deltaTokens - a.deltaTokens);

  const result: SessionMetrics = {
    conversationId,
    model: latestModel || 'unknown',
    invocations: plannerIndices.length,
    currentContext: latestCtx,
    contextWindow,
    usedPct,
    lastCacheRead: latestCacheRead,
    lastInputTokens: latestInput,
    lastCacheHitPct,
    lastCallAt: latestCallAt,
    lastTurnTokens: lastTurnInput + lastTurnOutput,
    lastTurnCalls: Math.max(1, lastTurnCalls),
    lastTurnOutput,
    tokPerSec: turnTps,
    sessionCumulative: totalInput + totalOutput,
    overallCacheHitPct,
    toolDeltas,
    recentTurns: turns.slice(-20).reverse(),
    quotaBuckets: quota.buckets,
    quotaUpdatedAt: quota.updatedAt,
  };
  if (sessionMetricsCache.size >= MAX_METRICS_CACHE_ENTRIES) {
    const oldestKey = sessionMetricsCache.keys().next().value;
    if (oldestKey !== undefined) sessionMetricsCache.delete(oldestKey);
  }
  sessionMetricsCache.set(conversationId, {
    transcriptPath,
    size: fileSize,
    mtimeMs: fileMtimeMs,
    timingsMtimeMs,
    metrics: result,
  });
  return result;
}

export function loadTranscriptMessages(conversationId: string): ChatMessage[] {
  const filePath = resolveTranscriptPath(conversationId);
  return filePath ? messagesFromSteps(safeReadSteps(filePath)) : [];
}

export function loadTranscriptMessagesWithMeta(conversationId: string, quota?: AccountQuotaSnapshot) {
  const candidate = resolveTranscript(conversationId);
  if (!candidate) return { messages: [], metrics: null, revision: '' };
  const steps = safeReadSteps(candidate.filePath);
  return {
    messages: messagesFromSteps(steps),
    metrics: analyzeResolvedSession(conversationId, candidate, quota, steps),
    revision: candidate.revision,
  };
}

export function messagesFromSteps(steps: RawStep[]): ChatMessage[] {
  let metadata = '';
  let directive: string | undefined;
  let notices: string[] = [];
  let beforeReply = 0;
  const messages: ChatMessage[] = [];

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    const ts = s.created_at ? Date.parse(s.created_at) : Date.now();
    if (s.type === 'SYSTEM_MESSAGE' && s.content) notices.push(s.content);
    if (s.type === 'USER_INPUT' && (s.content || (Array.isArray(s.media) && s.media.length > 0))) {
      const text = (s.content || '')
        .replace(/<USER_REQUEST>\s*/gi, '')
        .replace(/\s*<\/USER_REQUEST>/gi, '')
        .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
        .replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/gi, '')
        .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '')
        .trim();
      const images: string[] = [];
      if (Array.isArray(s.media)) {
        for (const m of s.media) {
          const rawUri = typeof m?.uri === 'string' ? m.uri.trim() : '';
          if (!rawUri) continue;
          if (/^file:/i.test(rawUri)) {
            try {
              const p = decodeURIComponent(new URL(rawUri).pathname);
              if (p) images.push(p);
            } catch {
              // skip malformed URI
            }
          } else if (path.isAbsolute(rawUri)) {
            images.push(rawUri);
          }
        }
      }
      if (!text && images.length === 0) continue;
      if (images.length === 0 && /^\/compact(?:\s|$)/i.test(text)) {
        // Hide silent `/compact` invocations that led directly into a `CHECKPOINT` boundary
        let nextNonSystemType: string | null = null;
        for (let k = i + 1; k < steps.length; k++) {
          const nt = steps[k].type;
          if (nt === 'SYSTEM_MESSAGE') continue;
          nextNonSystemType = nt || null;
          break;
        }
        if (nextNonSystemType === 'CHECKPOINT') continue;
      }
      notices = [];
      beforeReply = 0;
      directive = recordedDirective(s.content || '');
      metadata = ((s.content || '').match(/<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>[\s\S]*?<\/\1>/gi) || []).join('\n\n');
      messages.push({
        id: `u-${s.step_index ?? i}`,
        role: 'user',
        text,
        images: images.length > 0 ? images : undefined,
        createdAt: Number.isNaN(ts) ? Date.now() : ts,
      });
    } else if (s.type === 'PLANNER_RESPONSE') {
      const stepBlocks: ChatBlock[] = [];
      const thinkingText = (s.thinking || '').trim();
      const stepTs = Number.isNaN(ts) ? Date.now() : ts;

      if (thinkingText) {
        stepBlocks.push({
          id: `th-${s.step_index ?? i}`,
          type: 'thinking',
          text: thinkingText,
          startedAt: stepTs,
          endedAt: stepTs,
        });
      }

      // Native results follow the planner in call order; prefer an explicit id for parallel calls.
      const results: RawStep[] = [];
      for (let k = i + 1; k < steps.length && results.length < (s.tool_calls?.length ?? 0); k++) {
        const result = steps[k];
        if (['USER_INPUT', 'PLANNER_RESPONSE', 'SYSTEM_MESSAGE', 'ERROR_MESSAGE'].includes(result.type || '')) break;
        if (result.type !== 'CHECKPOINT') results.push(result);
      }
      const tools: ToolCallItem[] = [];
      let latestSteps: ChatStepItem[] | null = null;
      for (let j = 0; j < (s.tool_calls || []).length; j++) {
        const tc = s.tool_calls![j];
        let index = tc.id ? results.findIndex(r => r.tool_call_id === tc.id) : -1;
        if (index < 0) index = results.findIndex(r => !r.tool_call_id && r.type?.toLowerCase() === tc.name?.toLowerCase());
        if (index < 0 && !['update_focus', 'update_steps'].includes(tc.name || '')) index = results.findIndex(r => !r.tool_call_id);
        const result = index < 0 ? undefined : results.splice(index, 1)[0];
        const name = tc.name || 'tool';
        if (name === 'update_focus') continue;
        if (name === 'update_steps') {
          const parsed = parseStepsFromArgs(tc.args);
          if (parsed) latestSteps = parsed;
          continue;
        }
        const toolItem: ToolCallItem = {
          id: tc.id || `tc-${s.step_index ?? i}-${j}`,
          name,
          title: typeof tc.args?.toolSummary === 'string' ? tc.args.toolSummary : undefined,
          argsSummary: summarizeArgs(tc.args),
          status: result?.error || result?.exit_code || /^(ERROR|FAILED|CANCELLED|CANCELED)$/i.test(result?.status || '') ? 'error' : 'done',
          outputPreview: result?.error || result?.content?.replace(/^(?:(?:Created At|Completed At):[^\n]*\n)+/, '').trim(),
        };
        tools.push(toolItem);
        stepBlocks.push({ id: `tb-${toolItem.id}`, type: 'tool', tool: toolItem });
      }

      if (latestSteps) {
        stepBlocks.push({
          id: `st-${s.step_index ?? i}`,
          type: 'steps',
          items: latestSteps,
        });
      }

      const text = (s.content || '').trim();
      if (text) {
        stepBlocks.push({
          id: `tx-${s.step_index ?? i}`,
          type: 'text',
          text,
        });
      }

      if (stepBlocks.length === 0) continue;
      beforeReply = notices.length;

      const prev = messages[messages.length - 1];
      if (prev && prev.role === 'assistant') {
        if (tools.length > 0) prev.tools = [...(prev.tools || []), ...tools];
        if (text) prev.text = prev.text ? `${prev.text}\n\n${text}` : text;
        if (thinkingText) prev.thinking = prev.thinking ? `${prev.thinking}\n\n${thinkingText}` : thinkingText;
        prev.blocks = [...(prev.blocks || []), ...stepBlocks];
        prev.endedAt = stepTs;
      } else {
        messages.push({
          id: `a-${s.step_index ?? i}`,
          role: 'assistant',
          text,
          thinking: thinkingText || undefined,
          tools: tools.length > 0 ? tools : undefined,
          blocks: stepBlocks,
          createdAt: stepTs,
          endedAt: stepTs,
        });
      }
    }
  }
  const last = messages.at(-1);
  if (last?.role === 'assistant' && (metadata || directive || beforeReply)) {
    last.turnContext = {
      fromTranscript: true, append: '', servers: [], directive, requestMetadata: metadata,
      recordedMessages: notices.slice(0, beforeReply).join('\n\n'),
    };
  }
  return messages.slice(-80);
}

function readTailMetrics(transcriptPath: string): { currentContext: number; model: string } {
  try {
    const fd = fs.openSync(transcriptPath, 'r');
    const st = fs.fstatSync(fd);
    const tailLen = Math.min(st.size, 131072);
    const tailBuf = Buffer.alloc(tailLen);
    fs.readSync(fd, tailBuf, 0, tailLen, Math.max(0, st.size - tailLen));
    fs.closeSync(fd);
    let trailingCheckpointOut: number | null = null;
    for (const line of tailBuf.toString('utf8').split('\n').reverse()) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line) as RawStep;
        if (obj.type === 'CHECKPOINT' && trailingCheckpointOut === null) {
          trailingCheckpointOut = Number(obj.output_tokens || 0);
          continue;
        }
        if (obj.type === 'PLANNER_RESPONSE') {
          const plannerCtx = Number(obj.input_tokens || 0) + Number(obj.cache_read_tokens || 0);
          return {
            currentContext:
              trailingCheckpointOut !== null
                ? estimatePostCheckpointContext(0, trailingCheckpointOut, plannerCtx)
                : plannerCtx,
            model: obj.model || '',
          };
        }
      } catch {
        // ignore partial line
      }
    }
    if (trailingCheckpointOut !== null) {
      return {
        currentContext: estimatePostCheckpointContext(0, trailingCheckpointOut, 0),
        model: '',
      };
    }
  } catch {
    // ignore
  }
  return { currentContext: 0, model: '' };
}

export function listRecentSessions(limit = 40, explicitGeminiDir?: string): SessionSummary[] {
  const geminiDir = explicitGeminiDir ?? path.dirname(profileRoot());
  const byId = new Map<string, SessionSummary>();
  const sharedProjects = listAntigravityProjects();
  const projectById = new Map(sharedProjects.map((p) => [p.id, p]));
  const projectByFolder = new Map<string, (typeof sharedProjects)[number]>();
  for (const p of sharedProjects) {
    for (const folder of p.folders) {
      const key = normalizePathComparisonKey(folder);
      if (key && !projectByFolder.has(key)) {
        projectByFolder.set(key, p);
      }
    }
  }

  for (const source of ['app', 'cli'] as const) {
    const file = path.join(geminiDir, source === 'cli' ? 'antigravity-cli' : 'antigravity', 'conversation_summaries.db');
    if (!fs.existsSync(file)) continue;
    try {
      const rows = (readDatabase(file, db => {
        const fields = new Set(db.prepare('PRAGMA table_info(conversation_summaries)').all().map(row => row.name));
        const filters = ["title != ''"];
        if (fields.has('parent_conversation_id')) filters.push("coalesce(parent_conversation_id, '') = ''");
        if (fields.has('nesting_depth')) filters.push('nesting_depth = 0');
        if (fields.has('killed')) filters.push('killed = 0');
        if (source === 'app' && fields.has('source')) filters.push("source != 'CORTEX_TRAJECTORY_SOURCE_CLI'");
        return db.prepare(`SELECT conversation_id, title, last_modified_time,
          ${fields.has('project_id') ? 'project_id' : 'NULL AS project_id'},
          ${fields.has('workspace_uris') ? 'workspace_uris' : 'NULL AS workspace_uris'}
          FROM conversation_summaries WHERE ${filters.join(' AND ')}
          ORDER BY last_modified_time DESC LIMIT ?`).all(Math.max(1, Math.min(100, limit)));
      }) ?? []) as Array<{
            conversation_id: string;
            title: string;
            project_id: string;
            workspace_uris?: string;
            last_modified_time: string;
          }>;

      const hasUnresolvedCustomProject = rows.some((r) => {
        const pid = (r.project_id || '').trim();
        return (
          pid !== '' &&
          pid !== 'outside-of-project' &&
          pid !== 'default-cli-project' &&
          !projectById.has(pid)
        );
      });
      const ftsProjectNames = hasUnresolvedCustomProject
        ? loadFtsProjectNames(file)
        : new Map<string, string>();
      const cwdByProjectId = new Map<string, string>();
      for (const r of rows) {
        const pid = (r.project_id || '').trim();
        if (!pid || pid === 'outside-of-project' || pid === 'default-cli-project' || cwdByProjectId.has(pid)) {
          continue;
        }
        const extracted = extractPrimaryWorkspacePath(r.workspace_uris);
        if (extracted) cwdByProjectId.set(pid, extracted);
      }

      for (const r of rows) {
        const ts = Date.parse(r.last_modified_time.replace(' ', 'T'));
        const tPath = resolveTranscriptPath(r.conversation_id);
        const tail = tPath ? readTailMetrics(tPath) : { currentContext: 0, model: '' };
        const pid = (r.project_id || '').trim();
        const sharedProj = pid ? projectById.get(pid) : undefined;
        const extractedCwd =
          pid && pid !== 'default-cli-project' && pid !== 'outside-of-project'
            ? extractPrimaryWorkspacePath(r.workspace_uris) ||
              sharedProj?.folders[0] ||
              cwdByProjectId.get(pid)
            : extractPrimaryWorkspacePath(r.workspace_uris);
        const projectLabel = formatProjectLabel(pid, {
          cwd: extractedCwd,
          projectName: sharedProj?.name || ftsProjectNames.get(pid),
        });
        byId.set(r.conversation_id, {
          conversationId: r.conversation_id,
          source,
          title: r.title.normalize('NFC'),
          projectId: pid || 'outside-of-project',
          projectLabel,
          cwd: source === 'app' && pid === 'default-cli-project' ? undefined : extractedCwd,
          updatedAt: Number.isNaN(ts) ? Date.now() : ts,
          currentContext: tail.currentContext,
          model: tail.model,
        });
      }
    } catch {
      // Ignore an incompatible summary database.
    }
  }

  const homeDir = explicitGeminiDir ? path.dirname(explicitGeminiDir) : undefined;
  const ownFile = sessionsForRead(getJagyaPaths({ homeDir }).sessionsPath, path.join(geminiDir, 'antigravity'));
  if (fs.existsSync(ownFile)) {
    try {
      const own = JSON.parse(fs.readFileSync(ownFile, 'utf8')) as Array<{
        conversationId: string;
        title: string;
        cwd?: string;
        updatedAt: number;
      }>;
      if (Array.isArray(own)) {
        for (const o of own) {
          if (!o.conversationId || byId.has(o.conversationId)) continue;
          const tPath = resolveTranscriptPath(o.conversationId);
          const tail = tPath ? readTailMetrics(tPath) : { currentContext: 0, model: '' };
          let fileMtime = 0;
          if (tPath) {
            try {
              fileMtime = fs.statSync(tPath).mtimeMs;
            } catch {
              fileMtime = 0;
            }
          }
          const matchedProj = o.cwd ? projectByFolder.get(normalizePathComparisonKey(o.cwd)) : undefined;
          const isHomeDir = Boolean(
            o.cwd && normalizePathComparisonKey(o.cwd) === normalizePathComparisonKey(HOME)
          );
          const projectLabel = matchedProj
            ? matchedProj.name
            : isHomeDir
              ? 'CLI Project'
              : o.cwd
                ? path.basename(o.cwd).normalize('NFC')
                : '제제이야';
          byId.set(o.conversationId, {
            conversationId: o.conversationId,
            source: 'cli',
            title: (o.title || o.conversationId.slice(0, 8)).normalize('NFC'),
            projectId: matchedProj?.id || (isHomeDir ? 'default-cli-project' : o.cwd || 'agy-desk'),
            projectLabel,
            cwd: o.cwd || undefined,
            updatedAt: Math.max(o.updatedAt || 0, fileMtime) || Date.now(),
            currentContext: tail.currentContext,
            model: tail.model,
          });
        }
      }
    } catch {
      // ignore
    }
  }

  return Array.from(byId.values())
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, limit);
}

type RevisionListener = (revision: string) => void;
const watches = new Map<string, { listeners: Set<RevisionListener>; stop: () => void }>();

// Share directory handles between the bridge's metrics and the host's revision events.
export function watchTranscriptRevision(conversationId: string, listener: RevisionListener): () => void {
  let watch = watches.get(conversationId);
  if (!watch) {
    const listeners = new Set<RevisionListener>();
    const dirs = transcriptDirs(conversationId);
    const handles: fs.FSWatcher[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let closed = false;
    let revision = resolveTranscript(conversationId)?.revision;
    const trigger = () => {
      if (closed) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        const next = resolveTranscript(conversationId)?.revision;
        if (next && next !== revision) {
          revision = next;
          for (const cb of listeners) cb(next);
        }
      }, 350);
    };

    function retryBind() {
      if (closed || retry) return;
      retry = setTimeout(() => {
        retry = undefined;
        bind();
        trigger();
      }, 2_000);
    }

    function bind() {
      if (closed) return;
      for (const handle of handles.splice(0)) handle.close();
      for (const dir of dirs) {
        // Watch the nearest existing ancestor until this session creates logs/.
        let target = dir;
        while (!fs.existsSync(target) && path.dirname(target) !== target) target = path.dirname(target);
        const child = path.relative(target, dir).split(path.sep)[0];
        try {
          const handle = fs.watch(target, (event, name) => {
            if (closed) return;
            if (name && (child ? name !== child : !name.includes('transcript')) && fs.existsSync(target)) return;
            if (child || (event === 'rename' && !fs.existsSync(target))) bind();
            trigger();
          });
          handle.on('error', retryBind);
          handles.push(handle);
        } catch {
          retryBind();
        }
      }
    }
    bind();
    trigger();
    watch = {
      listeners,
      stop: () => {
        closed = true;
        clearTimeout(retry);
        clearTimeout(timer);
        for (const handle of handles) handle.close();
      },
    };
    watches.set(conversationId, watch);
  }
  watch.listeners.add(listener);
  return () => {
    if (watch.listeners.delete(listener) && !watch.listeners.size) {
      watch.stop();
      watches.delete(conversationId);
    }
  };
}

export function watchSingleSession(
  conversationId: string,
  getQuotaSnapshot: () => AccountQuotaSnapshot,
  onChange: (metrics: SessionMetrics, revision: string) => void
): () => void {
  return watchTranscriptRevision(conversationId, (revision) => {
    const metrics = analyzeSingleSession(conversationId, getQuotaSnapshot());
    if (metrics) onChange(metrics, revision);
  });
}
