import type { AgentEvent } from '../../../src/shared/types';

// Only project the app's own generated instructions and MCP names. Transport
// arguments, environment, headers and user input never belong in this event.
export function turnContextEvent(tabSessionId: string, adapterId: string, append: string | undefined,
  servers: readonly { name?: unknown }[] = []): AgentEvent {
  return { type: 'turn_context', tabSessionId, adapterId, context: {
    append: append?.startsWith('[agy-desk Multi-Model Orchestrator (') ? append : append ? '사용자 지정 추가 지침 · 내용 비공개' : '',
    servers: servers.flatMap(server => typeof server.name === 'string' ? [server.name] : []),
  } };
}
