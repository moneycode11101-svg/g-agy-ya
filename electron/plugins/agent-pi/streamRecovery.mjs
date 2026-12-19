// Only Pi's own idle/EOF errors can open the one-shot retry gate. In
// particular, a provider refusal, limit, auth or tool error must pass through.
const disconnected = /^(?:WebSocket idle timeout after \d+ms|Codex SSE response headers timed out after \d+ms|OpenAI Responses stream ended before a terminal response event|Codex stream ended without a stop reason|WebSocket closed (?:1000|1001|1006|1011|1012))$/;
const setup = new Set(['response.created', 'response.in_progress', 'response.queued']);

// One instance per live chat. This observes only a single provider call at a
// time. Tool execution, approval, sleep and the time between turns are excluded.
export function streamRecovery(now = () => performance.now()) {
  let request;
  let spent = false;
  let stopped = false;
  return {
    begin() {
      request = undefined;
      spent = false;
      stopped = false;
    },
    stop() { stopped = true; },
    start() {
      const time = now();
      request = { lastEvent: time, lastProgress: time, output: false };
    },
    receive(type) {
      if (!request) return;
      request.lastEvent = now();
      // Unknown events also close the gate. Never retain the event or payload.
      if (!setup.has(type)) request.output = true;
    },
    progress(part) {
      if (!request || !part || part.type === 'start' || part.type === 'error' || part.type === 'done') return;
      request.output = true;
      if (part.delta || part.type?.endsWith('_end')) request.lastProgress = now();
    },
    finish(message) {
      const seen = request;
      request = undefined;
      if (!seen || message.stopReason !== 'error' || !disconnected.test(message.errorMessage)) return;
      const at = now();
      const empty = Array.isArray(message.content) && !message.content.length;
      const usage = message.usage;
      const unmetered = !usage || [usage.input, usage.cacheRead, usage.cacheWrite, usage.output, usage.totalTokens]
        .every(n => n === undefined || n === 0);
      const retry = !spent && !stopped && !seen.output && empty && unmetered;
      if (retry) spent = true;
      return { retry, idleMs: Math.max(0, Math.round(at - seen.lastEvent)),
        quietMs: Math.max(0, Math.round(at - seen.lastProgress)) };
    },
  };
}
