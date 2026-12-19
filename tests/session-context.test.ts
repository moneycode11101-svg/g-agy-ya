import { localTurnPrompt } from '../src/shared/agentProtocol';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { turnContextEvent } from '../electron/plugins/agent-core/turnContext';
import { useChatSessionStore as chat } from '../src/plugins/pane-chat/chatStore';
import type { ChatMessage } from '../src/shared/types';

test('context projects MCP names and exact local prompt without transport details', () => {
  const servers = [{ name: 'example', http: { headers: { Authorization: 'private' } } }];
  const event = turnContextEvent('a', 'agent-codex', 'custom text', servers);
  assert.equal(event.type, 'turn_context');
  assert.deepEqual(event.context.servers, ['example']);
  assert.equal(event.context.append, 'custom text');
  assert.doesNotMatch(JSON.stringify(event), /private|headers/);
});

test('live context follows one assistant response through transcript sync and stays session-local', () => {
  const messages: ChatMessage[] = [
    { id: 'u', role: 'user', text: 'question', createdAt: 1 },
    { id: 'a', role: 'assistant', text: 'answer', createdAt: 2, streaming: true },
  ];
  chat.setState({ messagesBySession: { first: messages, second: messages } });
  const event = turnContextEvent('first', 'agent-agy', undefined, [{ name: 'demo' }]);
  chat.getState().handleAgentEvent(event);
  const latest = () => chat.getState().messagesBySession.first.at(-1);
  assert.deepEqual(latest()?.turnContext?.servers, ['demo']);
  assert.equal(chat.getState().messagesBySession.second[1].turnContext, undefined);
  chat.getState().handleAgentEvent({ type: 'done', tabSessionId: 'first', exitCode: 0 });
  chat.getState().hydrateSession('first', messages.map(m => ({ ...m, streaming: false, id: m.id + '-disk' })), null,
    { sourceIdentity: 'agent-agy:first' });
  assert.equal(latest()?.id, 'a-disk');
  assert.deepEqual(latest()?.turnContext?.servers, ['demo']);
  chat.getState().hydrateSession('first', messages, null, { sourceIdentity: 'agent-agy:other' });
  assert.equal(latest()?.turnContext, undefined);
});

test('only the added directive appears in the context panel', () => {
  const turn = localTurnPrompt('question', 'mode instruction');
  assert.equal(turn.turnDirective, '<SYSTEM_MESSAGE>\nmode instruction\n</SYSTEM_MESSAGE>');
  assert.equal(turn.prompt, 'question\n\n' + turn.turnDirective);
  assert.equal(localTurnPrompt('/compact', 'mode instruction').turnDirective, '');
});
