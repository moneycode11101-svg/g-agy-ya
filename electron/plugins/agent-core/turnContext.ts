import type { AgentEvent } from '../../../src/shared/types';

// Project local prompt text and MCP names. Transport
// arguments, environment, headers and user input never belong in this event.
export function turnContextEvent(tabSessionId: string, adapterId: string, append: string | undefined,
  servers: readonly { name?: unknown }[] = [], directive?: string): AgentEvent {
  return { type: 'turn_context', tabSessionId, adapterId, context: {
    append: append ?? '', ...(directive && { directive }),
    servers: servers.flatMap(server => typeof server.name === 'string' ? [server.name] : []),
  } };
}
