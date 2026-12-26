import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { getJagyaPaths } from '../shared/jagyaPaths.mjs';

export function getDefaultDbPath(): string {
  return getJagyaPaths().trajectoriesDbPath;
}

// Compatibility snapshot; resolve the current profile through getDefaultDbPath().
export const defaultDbPath = getDefaultDbPath();
export type FailureClass = 'plumbing' | 'behavior' | 'unknown';

export function classifyFailure({ toolName = '', errorText = '', gateBlocked }: {
  toolName?: string; errorText?: string; gateBlocked?: boolean;
}): FailureClass {
  if (gateBlocked || /blocked by|permission[_ ]denied|workspace permission|scope denied|outside allowed scope|\bdlp\b|cancelled|canceled|post_edit_reread/i.test(errorText)) return 'behavior';
  if ((/bash|command|run_job/i.test(toolName) && /timeout/i.test(errorText)) ||
      (/edit/i.test(toolName) && /could not find|old\s*text|match|overlap|occurrences/i.test(errorText)) ||
      /timed out|sigterm|\bstream\b|websocket|1006|idle timeout|watchdog_stalled|invalid arguments|required property|schema validation|truncat|output (?:too (large|long)|exceed|oversiz)|output limit|context_overflow/i.test(errorText)) return 'plumbing';
  return 'unknown';
}

export interface Turn {
  id: string; adapter: string; model: string | null; effort: string | null;
  tab_session_id: string; cwd_hash: string | null; started_at: number;
  ended_at: number | null; status: string; duration_ms: number | null;
  input_tokens: number; cache_read_tokens: number; output_tokens: number;
  tool_calls: number; tool_errors: number; gate_blocks: number; edit_failures: number;
  post_edit_rereads: number; cancelled: number; error_kind: string | null; error_summary: string | null;
}

export function sanitizeTrajectoryText(text: string): string {
  return text
    .replace(/Bearer\s+["']?[^\s"',;]+/gi, '[redacted]')
    .replace(/(?:password|passwd|secret|token|api_?key)["']?\s*[:=]\s*(?:"[^"]*"?|'[^']*'?|[^\s,;]+)/gi, '[redacted]')
    .replace(/(?:sk-|gh[pousr]_|AIza|xox[baprs]-)[\w-]+/gi, '[redacted]')
    .replace(/(?<![\w.%+-])[\w.%+-]+@[\w.-]+\.[a-z]{2,}/gi, '[redacted]')
    .replace(/\/(?:Users|home)\/[^/\s]+|[a-z]:\\Users\\[^\\\s]+/gi, '<home>')
    .replace(/\s+/g, ' ').trim().slice(0, 160);
}

export class TrajectoryStore {
  private db: DatabaseSync;

  constructor(dbPath: string | {dbPath?: string} = getDefaultDbPath()) {
    const file = typeof dbPath === 'string' ? dbPath : dbPath.dbPath ?? getDefaultDbPath();
    if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    try {
      this.db.exec(`
        PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS turns (
          id TEXT PRIMARY KEY, adapter TEXT NOT NULL, model TEXT, effort TEXT, tab_session_id TEXT, cwd_hash TEXT,
          started_at INTEGER NOT NULL, ended_at INTEGER, status TEXT NOT NULL, duration_ms INTEGER,
          input_tokens INTEGER, cache_read_tokens INTEGER, output_tokens INTEGER, tool_calls INTEGER DEFAULT 0,
          tool_errors INTEGER DEFAULT 0, gate_blocks INTEGER DEFAULT 0, edit_failures INTEGER DEFAULT 0,
          post_edit_rereads INTEGER DEFAULT 0, cancelled INTEGER DEFAULT 0, error_kind TEXT, error_summary TEXT
        );
        CREATE TABLE IF NOT EXISTS tool_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT, turn_id TEXT NOT NULL, adapter TEXT NOT NULL, model TEXT,
          tool_name TEXT NOT NULL, status TEXT NOT NULL, failure_class TEXT, duration_ms INTEGER,
          error_snippet TEXT, created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS turns_time ON turns(started_at);
        CREATE INDEX IF NOT EXISTS events_turn ON tool_events(turn_id);
        CREATE INDEX IF NOT EXISTS events_created_id ON tool_events(created_at DESC, id DESC);
      `);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  saveTurn(t: Turn) {
    this.db.prepare(`INSERT OR REPLACE INTO turns
      (id,adapter,model,effort,tab_session_id,cwd_hash,started_at,ended_at,status,duration_ms,input_tokens,
       cache_read_tokens,output_tokens,tool_calls,tool_errors,gate_blocks,edit_failures,post_edit_rereads,
       cancelled,error_kind,error_summary) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(t.id,t.adapter,t.model,t.effort,t.tab_session_id,t.cwd_hash,t.started_at,t.ended_at,t.status,t.duration_ms,
        t.input_tokens,t.cache_read_tokens,t.output_tokens,t.tool_calls,t.tool_errors,t.gate_blocks,t.edit_failures,
        t.post_edit_rereads,t.cancelled,t.error_kind,t.error_summary == null ? null : sanitizeTrajectoryText(t.error_summary));
  }

  recordEvent(turn: Turn, name: string, status: string, failure: FailureClass | null,
              duration: number | null, snippet: string | null) {
    this.db.prepare(`INSERT INTO tool_events
      (turn_id,adapter,model,tool_name,status,failure_class,duration_ms,error_snippet,created_at)
      VALUES (?,?,?,?,?,?,?,?,?)`).run(turn.id, turn.adapter, turn.model, name, status, failure, duration,
        snippet == null ? null : sanitizeTrajectoryText(snippet), Date.now());
  }

  getSummary({ sinceMs = 0, adapter, limit = 5 }: { sinceMs?: number; adapter?: string; limit?: number } = {}) {
    const where = 't.started_at >= ? AND (? IS NULL OR t.adapter = ?)';
    const params = [sinceMs, adapter ?? null, adapter ?? null];
    const groups = this.db.prepare(`SELECT adapter, model, COUNT(*) AS turns,
      AVG(status='success') AS success_rate, SUM(tool_calls) AS tool_calls, SUM(tool_errors) AS tool_errors,
      COALESCE(1.0*SUM(tool_errors)/SUM(tool_calls),0) AS tool_error_rate,
      SUM(edit_failures) AS edit_failures, SUM(post_edit_rereads) AS post_edit_rereads,
      SUM(gate_blocks) AS gate_blocks, SUM(cancelled) AS cancelled,
      COALESCE(1.0*SUM(cache_read_tokens)/SUM(input_tokens+cache_read_tokens),0) AS cache_hit_rate
      FROM turns t WHERE ${where} GROUP BY adapter, model ORDER BY adapter, model`).all(...params);
    const failures = this.db.prepare(`WITH counts AS (
        SELECT failure_class, tool_name, error_snippet AS cause, COUNT(*) AS count
        FROM tool_events e JOIN turns t ON t.id=e.turn_id
        WHERE ${where} AND failure_class IS NOT NULL GROUP BY failure_class, tool_name, error_snippet
      ), ranked AS (
        SELECT *, ROW_NUMBER() OVER (PARTITION BY failure_class ORDER BY count DESC, tool_name, cause) AS rank FROM counts
      ) SELECT failure_class, tool_name, cause, count FROM ranked WHERE rank<=? ORDER BY failure_class, rank`)
      .all(...params, limit);
    return { groups, failures };
  }

  getRecentEvents(limit = 20) {
    return readRecentEvents(this.db, limit);
  }

  close() { this.db.close(); }
}

export function readRecentEvents(db: DatabaseSync, limit = 20) {
  return db.prepare(`SELECT id, adapter, model, tool_name AS toolName, status,
    failure_class AS failureClass, duration_ms AS durationMs, error_snippet AS errorSnippet,
    created_at AS createdAt FROM tool_events ORDER BY created_at DESC, id DESC LIMIT ?`)
    .all(Number.isSafeInteger(limit) && limit >= 0 ? limit : 20) as {
      id: number; adapter: string; model: string | null; toolName: string; status: string;
      failureClass: FailureClass | null; durationMs: number | null; errorSnippet: string | null; createdAt: number;
    }[];
}
