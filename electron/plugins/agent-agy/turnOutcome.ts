// Adapted from t3code (MIT), Copyright (c) 2026 T3 Tools Inc. See acpProtocol.ts for license.
import fs from 'node:fs';
import { conversationFile, readDatabase } from './sessionFiles';
import type { AgentErrorClass } from '../../../src/shared/types';

// The Go harness's rendering of a Google API error, as the agent's api_errors.py reads it.
// Status is a gRPC code, or an HTTP status line such as "502 Bad Gateway". A message
// stops at the next error, so each start scans its own span and the match stays linear.
const API_ERROR =
  /Error (\d{3}), Message: ((?:(?!, Status: |Error \d{3}, Message: ).)+), Status: ([A-Z_]+|\d{3}[^,\n]*)/s;
// Antigravity 1.5 writes "STATUS (code NNN): message". A gateway can use the HTTP code as STATUS.
// The protobuf length byte before a numeric STATUS can itself be an ASCII letter.
const STATUS_ERROR = /((?<![A-Z_])[A-Z_]+|\d{3}) \(code (\d{3})\): (\P{Cc}+)/u;

// Details arrive as a Go map (`reason:QUOTA_EXHAUSTED`) or as the HTTP JSON body (`"reason": "QUOTA_EXHAUSTED"`).
const QUOTA_EXHAUSTED = /\breason"?\s*:\s*"?QUOTA_EXHAUSTED\b/;
// Claude rejects a saved thinking block without a valid signature. It sits in the native
// history, so every later prompt to that session fails the same way.
const INVALID_THINKING_SIGNATURE =
  /\bmessages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/;
// The harness refuses a history whose inline media outgrew its request budget, before any model
// call. The media sits in the native history, so every later prompt fails the same way.
const INLINE_MEDIA_BUDGET_EXCEEDED = /\bmediaresolve: request inline media budget exceeded\b/;
const RESET_TIMESTAMP = /\bquotaResetTimeStamp"?\s*:\s*"?([^\s\]",}]+)/;
const RESET_DELAY =
  /\bquotaResetDelay"?\s*:\s*"?((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=$|[\s\]",}])/;
// google.rpc.RetryInfo, which plain rate limits carry instead of a quota reset.
const RETRY_DELAY =
  /\bretryDelay"?\s*:\s*"?((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?=$|[\s\]",}])/;
// Antigravity 1.5 may state the reset only in the message: "... Resets in 4m42s.".
const RESETS_IN = /\bResets in ((?:\d+(?:\.\d+)?(?:ns|us|µs|μs|ms|h|m|s))+)(?!\w|\.\d)/;
const GO_DURATION_PART = /(\d+(?:\.\d+)?)(ns|us|µs|μs|ms|h|m|s)/g;
const GO_DURATION_UNIT_MS: Record<string, number> = {
  ns: 1e-6,
  us: 1e-3,
  µs: 1e-3,
  μs: 1e-3,
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
};
// Go's HTTP client and Antigravity's stream reader write transport drops without an HTTP status.
// Protobuf field tags (such as `0x32` = '2') can follow strings directly, so avoid `\b` at the end.
const STREAM_IDLE_TIMEOUT = /\brequest failed: stream idle timeout\b/;
const NETWORK_ISSUE_BANNER =
  /There was a network issue connecting to the server, please try again\./;
const TRANSPORT_ERROR_LINE =
  /\b(?:stream reading error|request failed: (?:Post|Get) "https?:\/\/[^"\n]{1,512}"): [^\n]{0,256}(?:unexpected EOF|(?<![A-Za-z0-9_])EOF|connection reset by peer|broken pipe|network is unreachable|no such host|TLS handshake timeout|i\/o timeout|context deadline exceeded|connection refused|use of closed network connection)(?![A-Za-z_])/;
function resetAtFrom(text: string, now: number): string | undefined {
  // An invalid absolute timestamp should not mask a valid Go duration.
  const timestamp = RESET_TIMESTAMP.exec(text)?.[1];
  if (timestamp !== undefined && Number.isFinite(Date.parse(timestamp))) return timestamp;
  const delay =
    RESET_DELAY.exec(text)?.[1] ?? RETRY_DELAY.exec(text)?.[1] ?? RESETS_IN.exec(text)?.[1];
  if (delay === undefined || now === undefined) return undefined;
  let delayMs = 0;
  for (const [, amount, unit] of delay.matchAll(GO_DURATION_PART)) {
    delayMs += Number(amount) * (GO_DURATION_UNIT_MS[unit!] ?? 0);
  }
  return delayMs > 0 && now + delayMs < 8.64e15 ? new Date(now + delayMs).toISOString() : undefined;
}


export interface TurnFailure {
  error: string;
  errorClass: AgentErrorClass;
  resetAt?: string;
  validationUrl?: string;
  broken?: boolean;
}

export function classifyAntigravityFailure(text: string, now = Date.now()): TurnFailure | undefined {
  const api = API_ERROR.exec(text);
  const status = STATUS_ERROR.exec(text);
  const code = api?.[1] ?? status?.[2];
  if (QUOTA_EXHAUSTED.test(text) || text.startsWith('QUOTA_EXHAUSTED') || code === '429') {
    return { error: 'QUOTA_EXHAUSTED', errorClass: 'usage_limit', resetAt: resetAtFrom(text, now) };
  }
  if (text.includes('VALIDATION_REQUIRED')) {
    const validationUrl = /validation_url"?\s*:\s*"?(https:\/\/[^\s"\]}]+)/.exec(text)?.[1];
    return { error: 'VALIDATION_REQUIRED', errorClass: 'auth_required', validationUrl };
  }
  const invalidMedia = /INVALID_ARGUMENT \(code 400\): Unable to process input: the file or media data is empty, corrupted, or malformed\./.test(text) ||
    /\bDetails: \[map\[[^\n]*\breason:INVALID_MEDIA\b/.test(text) ||
    /"reason"\s*:\s*"INVALID_MEDIA"/.test(text) || text.trim() === 'INVALID_MEDIA';
  const reason = invalidMedia ? 'INVALID_MEDIA' : INVALID_THINKING_SIGNATURE.test(text) ? 'INVALID_THINKING_SIGNATURE'
    : INLINE_MEDIA_BUDGET_EXCEEDED.test(text) ? 'INLINE_MEDIA_BUDGET_EXCEEDED'
    : /\b(INVALID_THINKING_SIGNATURE|INLINE_MEDIA_BUDGET_EXCEEDED)\b/.exec(text)?.[1];
  if (reason) return { error: reason, errorClass: 'session_invalidated', broken: true };
  if (STREAM_IDLE_TIMEOUT.test(text) || text.includes('STREAM_IDLE_TIMEOUT'))
    return { error: 'STREAM_IDLE_TIMEOUT', errorClass: 'watchdog_stalled' };
  if (TRANSPORT_ERROR_LINE.test(text) || NETWORK_ISSUE_BANNER.test(text) || /\bEOF\b/.test(text))
    return { error: 'Antigravity transport disconnected', errorClass: 'provider_error' };
  const message = api?.[2] ?? status?.[3];
  if (message) return { error: message.trim(), errorClass: 'provider_error' };
}

function fileIdentity(file: string) {
  try {
    const stat = fs.statSync(file);
    return [stat.dev, stat.ino].join(':');
  } catch { return undefined; }
}

export function watchAntigravityPromptOutcome(sessionId: string, root?: string) {
  const file = () => conversationFile(sessionId, root);
  const before = file();
  const identity = before && fileIdentity(before);
  const baseline = before ? readDatabase(before, db => {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='steps'").get()) return -1;
    return Number(db.prepare('SELECT coalesce(max(idx), -1) AS idx FROM steps').get()?.idx);
  }) : -1;
  return (): TurnFailure | undefined => {
    if (baseline === undefined) return;
    const after = file();
    if (identity && after && fileIdentity(after) !== identity) return;
    return readDatabase(after, db => {
      const row = db.prepare('SELECT step_type, substr(step_payload,1,16384) AS payload FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1').get(baseline);
      if (row?.step_type !== 17) return;
      const text = row.payload instanceof Uint8Array ? new TextDecoder().decode(row.payload) : String(row.payload);
      return classifyAntigravityFailure(text) ?? { error: 'Antigravity ERROR_MESSAGE', errorClass: 'provider_error' };
    });
  };
}

export function diskFullBeforeExit(code: number | null, logFile: string) {
  if (code !== 2) return false;
  try {
    const fd = fs.openSync(logFile, 'r');
    try {
      const buf = Buffer.alloc(256 * 1024);
      const size = fs.readSync(fd, buf, 0, buf.length, Math.max(0, fs.fstatSync(fd).size - buf.length));
      const log = buf.toString('utf8', 0, size).split('SIGABRT: abort')[0];
      return /no space left on device|database or disk is full/i.test(log.slice(-8192));
    } finally { fs.closeSync(fd); }
  } catch { return false; }
}
