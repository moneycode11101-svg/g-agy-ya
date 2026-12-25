import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { AgentEvent, SessionMetrics } from '../../../src/shared/types';
import type { Disposer, EventEnvelope } from '../../../src/kernel/shared/types';
import { AGENT_BUS } from '../../../src/shared/agentProtocol';
import { TrajectoryStore, classifyFailure, sanitizeTrajectoryText as snippet, type Turn } from './trajectoryStore';

interface Bus {
  subscribe<T>(topic: string, callback: (event: EventEnvelope<T>) => void): Disposer;
}

// Also accept lifecycle aliases from standalone adapters without a kernel envelope.
interface Lifecycle {
  type: string; tabSessionId?: string; adapterId?: string; adapter?: string;
  model?: string; effort?: string; cwd?: string; turnId?: string; phase?: string;
  toolId?: string; toolCallId?: string; toolName?: string;
  tool?: { id: string; name: string; argsSummary: string; startedAt?: number };
  input?: { path?: string; file_path?: string }; output?: string; isError?: boolean;
  error?: string; errorClass?: string; message?: string; gateBlocked?: boolean;
  metrics?: Partial<SessionMetrics>; exitCode?: number; cancelled?: boolean; status?: string;
  level?: string; text?: string;
}
type Call = { name: string; start: number; file?: string; reread: boolean };
type State = { turn: Turn; calls: Map<string, Call>; edits: Map<string, number>; cwd?: string; sourceId?: string };

function fileOf(e: Lifecycle, cwd?: string) {
  let file = e.input?.path ?? e.input?.file_path ?? e.tool?.argsSummary;
  if (file?.startsWith('{')) {
    try {
      const args = JSON.parse(file);
      file = args.path ?? args.file_path ?? args.filePath;
    } catch { return; }
  }
  if (typeof file === 'string' && file) return cwd ? path.resolve(cwd, file) : path.normalize(file);
}

function trimSessions(entries: Map<string, string> | Set<string>) {
  if (entries.size > 500) entries.delete(entries.keys().next().value!);
}

export function attachTrajectoryObserver(bus: Bus, store?: TrajectoryStore): Disposer {
  let db: TrajectoryStore;
  try { db = store ?? new TrajectoryStore(); } catch { return () => {}; }
  const active = new Map<string, State>();
  const models = new Map<string, string>();
  const seen = new WeakSet<object>();
  const ended = new Set<string>();

  function observe(e: Lifecycle, topic?: string) {
    if (!e.tabSessionId || seen.has(e)) return;
    seen.add(e);
    const adapter = e.adapterId ?? e.adapter ?? topic?.match(/^agent-(.+):event$/)?.[1] ?? 'unknown';
    const key = adapter + ':' + e.tabSessionId;
    const now = Date.now();
    const model = e.metrics?.model || e.model;
    if (model) {
      models.set(key, model);
      trimSessions(models);
    }
    let state = active.get(key);
    const start = e.type === 'turn_start' || (e.type === 'turn_state' && e.phase === 'started');
    if (start && state && e.turnId && state.sourceId !== e.turnId) {
      Object.assign(state.turn, { status: 'interrupted', ended_at: now, duration_ms: now - state.turn.started_at });
      db.saveTurn(state.turn);
      state = undefined;
    }
    if (!state) {
      if (!start && !['tool_start', 'tool_use', 'error', 'done', 'turn_end'].includes(e.type)) return;
      // Some standalone adapters emit both turn_end and done for the same turn.
      if (ended.has(key) && (e.type === 'done' || e.type === 'turn_end')) return;
      ended.delete(key);
      const turn: Turn = {
        id: randomUUID(), adapter, model: models.get(key) ?? null, effort: e.effort ?? null,
        tab_session_id: e.tabSessionId, cwd_hash: e.cwd ? createHash('sha256').update(e.cwd).digest('hex') : null,
        started_at: now, ended_at: null, duration_ms: null, status: 'running',
        input_tokens: 0, cache_read_tokens: 0, output_tokens: 0, tool_calls: 0, tool_errors: 0,
        gate_blocks: 0, edit_failures: 0, post_edit_rereads: 0, cancelled: 0, error_kind: null, error_summary: null,
      };
      state = { turn, calls: new Map(), edits: new Map(), cwd: e.cwd, sourceId: e.turnId };
      active.set(key, state);
      db.saveTurn(turn);
    }
    const { turn, calls, edits } = state;
    if (model) turn.model = model;
    const id = e.tool?.id ?? e.toolId ?? e.toolCallId ?? '';
    if (e.type === 'tool_use' || e.type === 'tool_start') {
      if (calls.has(id)) return;
      const name = (e.tool?.name ?? e.toolName ?? 'unknown').toLowerCase();
      const file = fileOf(e, state.cwd);
      turn.tool_calls++;
      for (const [key, step] of edits) if (turn.tool_calls - step > 2) edits.delete(key);
      const reread = /^(read|read_file|view_file)$/.test(name) && !!file && edits.has(file);
      calls.set(id, { name, file, start: e.tool?.startedAt ?? now, reread });
    } else if (e.type === 'tool_result' || e.type === 'tool_end') {
      let call = calls.get(id);
      if (!call) {
        // A pre-execution rejection can arrive before a tool start.
        if (!e.gateBlocked && !(e.isError && /blocked by/i.test(e.output ?? ''))) return;
        turn.tool_calls++;
        call = { name: e.toolName ?? 'unknown', start: now, reread: false };
      }
      calls.delete(id);
      const { name, file, reread } = call;
      const editing = /^(edit|write|multiedit|edit_file|write_file|write_to_file|replace_file_content|multi_replace_file_content|apply_patch)$/.test(name);
      const text = e.error || e.output || '';
      const failed = e.isError || e.error || e.gateBlocked || e.status === 'error';
      const gate = !!failed && (e.gateBlocked || /blocked by|\bdlp\b|workspace permission|outside allowed scope/i.test(text));
      if (failed) {
        turn.tool_errors++;
        if (gate) turn.gate_blocks++;
        if (editing) turn.edit_failures++;
      } else if (editing && file) edits.set(file, turn.tool_calls);
      else if (reread) turn.post_edit_rereads++;
      const cause = failed ? text : reread ? 'post_edit_reread' : null;
      db.recordEvent(turn, name, failed ? 'error' : 'success', cause === null ? null :
        classifyFailure({ toolName: name, errorText: cause, gateBlocked: gate }), Math.max(0, now-call.start),
        cause);
    } else if (e.type === 'metrics' && e.metrics) {
      const m = e.metrics;
      const rows = m.recentTurns?.slice(0, m.lastTurnCalls ?? 1);
      turn.input_tokens = rows?.length && rows.every(r => r.inputTokens != null)
        ? rows.reduce((n, r) => n + (r.inputTokens ?? 0) + (r.cacheWriteTokens ?? 0), 0) : m.lastInputTokens ?? 0;
      turn.cache_read_tokens = rows?.length && rows.every(r => r.cacheReadTokens != null)
        ? rows.reduce((n, r) => n + (r.cacheReadTokens ?? 0), 0) : m.lastCacheRead ?? 0;
      turn.output_tokens = m.lastTurnOutput ?? 0;
    } else if (e.type === 'error' || (e.type === 'notice' && e.level === 'error')) {
      turn.error_summary = snippet(e.message || e.error || e.text || 'error');
      turn.error_kind = e.errorClass || classifyFailure({ errorText: turn.error_summary });
      db.recordEvent(turn, 'turn', 'error', classifyFailure({ errorText: turn.error_summary }), null, turn.error_summary);
    } else if (e.type === 'done' || e.type === 'turn_end') {
      active.delete(key);
      ended.add(key);
      trimSessions(ended);
      turn.ended_at = now;
      turn.duration_ms = now - turn.started_at;
      turn.cancelled = Number(!!e.cancelled || e.exitCode === 130 || /cancelled|canceled/i.test([e.status, e.error, turn.error_summary].join(' ')));
      const error = turn.cancelled ? 'cancelled' : e.error || turn.error_summary ||
        (e.exitCode || e.status === 'error' || e.status === 'failed' ? e.errorClass || 'turn failed' : '');
      turn.status = turn.cancelled ? 'cancelled' : error ? 'error' : 'success';
      if (error) {
        const failure = classifyFailure({ errorText: error + ' ' + (e.errorClass ?? '') });
        if (turn.error_summary !== snippet(error)) db.recordEvent(turn, 'turn', turn.status, failure, turn.duration_ms, snippet(error));
        turn.error_kind = e.errorClass || failure;
        turn.error_summary = snippet(error);
      }
    } else return;
    db.saveTurn(turn);
  }

  function receive(env: EventEnvelope<AgentEvent> | Lifecycle) {
    try {
      if ('payload' in env) observe(env.payload, env.topic);
      else observe(env);
    } catch { /* Telemetry must never interrupt the event bus. */ }
  }
  const topics = [AGENT_BUS.EVENT, 'agent-agy:event', 'agent-codex:event', 'agent-claude:event', 'agent-pi:event'];
  const disposers = topics.map(topic => bus.subscribe<AgentEvent>(topic, receive));
  return () => {
    for (const dispose of disposers) void dispose();
    try { if (!store) db.close(); } catch { /* best effort */ }
  };
}
