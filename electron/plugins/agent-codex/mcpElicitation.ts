// Adapted from t3code CodexMcpElicitation (MIT, © 2026 T3 Tools Inc.; see steerReceipts.ts).
import type { QuestionItem } from '../../../src/shared/types';

type Payload = Record<string, unknown>;
type Answers = Record<string, string | string[]>;
function record(value: unknown): value is Payload {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function fields(payload: Payload) {
  const schema = payload.requestedSchema;
  if (payload.mode !== 'form' || !record(schema) || !record(schema.properties)) return;
  const required = schema.required ?? [];
  if (!Array.isArray(required)) return;
  const result = new Map<string, { question: QuestionItem; type: string; choices: Map<string, string> }>();
  for (const [id, field] of Object.entries(schema.properties)) {
    if (!record(field) || !id || id in Object.prototype) continue;
    const type = String(field.type ?? 'string');
    if (!['string', 'integer', 'number', 'boolean', 'array'].includes(type)) continue;
    const options = type === 'array' ? field.items : field;
    if (!record(options) || (type === 'array' && options.type && options.type !== 'string')) continue;
    const choices = new Map<string, string>();
    const values = options.oneOf ?? options.enum ?? (type === 'boolean' ? ['true', 'false'] : []);
    if (!Array.isArray(values)) continue;
    for (const [i, entry] of values.entries()) {
      const value = record(entry) ? entry.const : entry;
      const label = record(entry) ? entry.title : Array.isArray(options.enumNames) ? options.enumNames[i] : undefined;
      if (typeof value === 'string') choices.set(String(label ?? value), value);
    }
    if (values.length !== choices.size || (type === 'array' && !choices.size)) continue;
    const question: QuestionItem = {
      id, header: String(field.title || id),
      question: [payload.message, field.description || field.title || id].filter(Boolean).join('\n'),
      multiSelect: type === 'array',
      options: [...choices.keys()].map(label => ({ label })),
    };
    result.set(id, { question, type, choices });
  }
  if (required.some(id => !result.has(id))) return;
  return { result, required, confirmation: Object.keys(schema.properties).length === 0 };
}

export function describeMcpElicitation(payload: Payload): QuestionItem[] {
  const form = fields(payload);
  if (form?.confirmation) {
    return [{ id: 'confirm', header: String(payload.serverName || 'MCP'), question: String(payload.message || '승인하시겠습니까?'),
      options: [{ label: '승인' }, { label: '취소' }] }];
  }
  return [...(form?.result.values() ?? [])].map(f => f.question);
}

export function toMcpElicitationResponse(payload: Payload, answers: Answers | null) {
  // A decline is saved as a site denial for the entire thread by the browser plugin.
  const cancel = { action: 'cancel' };
  const form = fields(payload);
  if (!answers || !form || (form.confirmation ? answers.confirm !== '승인' : !form.result.size)) return cancel;
  const content: Payload = {};
  for (const [id, { type, choices }] of form.result) {
    const raw = answers[id];
    if (!raw?.length) {
      if (form.required.includes(id)) return cancel;
      continue;
    }
    const values = (Array.isArray(raw) ? raw : [raw]).map(v => choices.size ? choices.get(v) : v);
    if (values.some(v => typeof v !== 'string') || (type !== 'array' && values.length !== 1)) return cancel;
    const value = values[0];
    if (type === 'array') content[id] = values;
    else if (type === 'boolean') {
      if (value !== 'true' && value !== 'false') return cancel;
      content[id] = value === 'true';
    } else if (type === 'number' || type === 'integer') {
      const n = Number(value);
      if (!value?.trim() || !Number.isFinite(n) || (type === 'integer' && !Number.isSafeInteger(n))) return cancel;
      content[id] = n;
    } else content[id] = value;
  }
  const persist = record(payload._meta) ? payload._meta.persist : undefined;
  return { action: 'accept', content, ...(persist != null ? { _meta: { persist } } : {}) };
}
