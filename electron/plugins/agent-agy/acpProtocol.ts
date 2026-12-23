/* Adapted from t3code.
MIT License

Copyright (c) 2026 T3 Tools Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/

import { StringDecoder } from 'node:string_decoder';
import type { PermissionOption, QuestionItem } from '../../../src/shared/types';

type Wire = Record<string, unknown>;
export type Answers = Record<string, string | string[]>;
type Value = string | string[] | boolean | number;
const unknownRecord = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value)
  ? value as Wire : undefined;

export function copyBoundedText(s: string, limit = 8000) {
  if (s.length > limit) {
    let end = Math.max(0, limit - 1);
    if (/[\uD800-\uDBFF]/.test(s[end - 1])) end--;
    s = s.slice(0, end) + '…';
  }
  return Buffer.from(s, 'utf16le').toString('utf16le');
}

export function stripAntigravityAuthStdout(line: string) {
  return line.replace(/^Open the following link to authenticate the ACP server:[^\n]*(?:\n|$)/gm, '');
}

type Permission = {toolCall: {toolCallId: string; title?: string}; options: PermissionOption[]};
export function isAntigravityUserInputRequest(request: Permission) {
  return request.toolCall.toolCallId.startsWith('interaction_');
}

export function extractAntigravityUserInputQuestion(request: Permission): QuestionItem | undefined {
  if (!isAntigravityUserInputRequest(request) || !request.options.length) return;
  const options = distinctLabels(request.options.map(o => {
    const label = copyBoundedText(o.name || o.optionId, 512);
    return { value: o.optionId, label, description: label };
  }));
  if (new Set(options.map(o => o.value)).size !== options.length || options.some(o => !o.value.trim())) return;
  return { id: request.toolCall.toolCallId, header: 'Question', multiSelect: false,
    question: copyBoundedText(request.toolCall.title?.trim() || 'Choose an option.'), options };
}

export function makeAntigravityUserInputResponse(request: Permission, answers: Answers) {
  const q = extractAntigravityUserInputQuestion(request);
  if (!q) return;
  const answer = answers[q.id];
  const value = Array.isArray(answer) ? answer.length === 1 ? answer[0] : undefined : answer;
  const index = q.options?.findIndex(o => o.label === value) ?? -1;
  const option = request.options[index] ?? request.options.find(o => o.optionId === value);
  if (option) return { outcome: { outcome: 'selected', optionId: option.optionId } };
}

export function antigravityApprovalOptions(raw: unknown): PermissionOption[] {
  if (!Array.isArray(raw)) raw = unknownRecord(raw)?.options;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap(o => {
    if (typeof o?.optionId !== 'string' || !o.optionId.trim()) return [];
    const w = o._meta?.['agy.security.warning'];
    const warning = text(w?.message) || text(w?.title) || text(w);
    const name = text(o.name) || o.optionId;
    return [{ optionId: o.optionId, kind: text(o.kind), name: warning ? name + ' — ' + copyBoundedText(warning, 512) : name }];
  });
}

type Option = {label: string; value: string; description?: string};
type Field =
  | { readonly kind: "text"; readonly allowsEmpty: boolean }
  | { readonly kind: "number"; readonly integer: boolean }
  | { readonly kind: "boolean" }
  | { readonly kind: "choice"; readonly values: ReadonlySet<string> }
  | {
      readonly kind: "multiChoice";
      readonly values: ReadonlySet<string>;
      readonly minItems: number;
      readonly maxItems: number;
    };
function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/** All of `entries` as options, or undefined when any entry cannot be one. */
function choiceOptions(
  entries: unknown,
  toOption: (entry: unknown) => Option | undefined,
): Option[] | undefined {
  if (!Array.isArray(entries) || entries.length === 0) return undefined;
  const options = entries.map(toOption);
  return options.every((option) => option !== undefined) ? distinctLabels(options) : undefined;
}

function hasDistinctLabels(options: ReadonlyArray<Option>): boolean {
  return new Set(options.map((option) => option.label)).size === options.length;
}

function quotedLabel(option: Option): Option {
  const label = JSON.stringify(option.value);
  const description = option.description === option.label ? label : option.description;
  return { ...option, label, description };
}

/** Colliding labels show their quoted values; quote every value if those still collide. */
function distinctLabels(options: Option[]): Option[] {
  if (hasDistinctLabels(options)) return options;
  const counts = new Map<string, number>();
  for (const { label } of options) counts.set(label, (counts.get(label) ?? 0) + 1);
  const relabeled = options.map((option) =>
    counts.get(option.label) === 1 ? option : quotedLabel(option),
  );
  return hasDistinctLabels(relabeled) ? relabeled : options.map(quotedLabel);
}

function enumOptions(entries: unknown): Option[] | undefined {
  if (
    !Array.isArray(entries) ||
    entries.length === 0 ||
    !entries.every((value): value is string => typeof value === "string")
  )
    return undefined;
  const counts = new Map<string, number>();
  for (const value of entries) counts.set(value.trim(), (counts.get(value.trim()) ?? 0) + 1);
  const options = entries.map((value) => {
    const plain = value.trim();
    const label = plain !== "" && counts.get(plain) === 1 ? plain : JSON.stringify(value);
    return { label, description: label, value };
  });
  // A quoted fallback can collide with a literal label; quote every value in that case.
  return new Set(options.map((option) => option.label)).size === options.length
    ? options
    : options.map((option) => {
        const label = JSON.stringify(option.value);
        return { ...option, label, description: label };
      });
}

/** Titled entries (`oneOf` on strings, `anyOf` on array items) carry a title for their `const`. */
function titledOption(entry: unknown): Option | undefined {
  const option = unknownRecord(entry);
  if (typeof option?.const !== "string") return undefined;
  const label = text(option.title) ?? text(option.const) ?? JSON.stringify(option.const);
  return { label, description: text(option.description) ?? label, value: option.const };
}

function parseField(
  property: Readonly<Record<string, unknown>>,
): { readonly field: Field; readonly options: Option[] } | undefined {
  switch (property.type) {
    case "string": {
      // ACP treats a null `enum` or `oneOf` like an omitted one.
      if ((property.enum ?? property.oneOf ?? undefined) === undefined) {
        const allowsEmpty = !(typeof property.minLength === "number" && property.minLength > 0);
        return { field: { kind: "text", allowsEmpty }, options: [] };
      }
      const options = Array.isArray(property.oneOf)
        ? choiceOptions(property.oneOf, titledOption)
        : enumOptions(property.enum);
      return options === undefined
        ? undefined
        : {
            field: { kind: "choice", values: new Set(options.map(optionValue)) },
            options,
          };
    }
    case "array": {
      // String items list plain values in `enum`; titled items list `{ const, title }` in `anyOf`.
      const items = unknownRecord(property.items);
      const options = Array.isArray(items?.anyOf ?? items?.oneOf)
        ? choiceOptions(items?.anyOf ?? items?.oneOf, titledOption) : enumOptions(items?.enum);
      if (options === undefined) return undefined;
      // The schema decode already limits counts to non-negative integers.
      const values = new Set(options.map(optionValue));
      const minItems = typeof property.minItems === "number" ? property.minItems : 0;
      const maxItems = typeof property.maxItems === "number" ? property.maxItems : Infinity;
      // Empty-only questions carry no choice worth asking.
      if (maxItems === 0 || minItems > maxItems || minItems > values.size) return undefined;
      return { field: { kind: "multiChoice", values, minItems, maxItems }, options };
    }
    case "boolean":
      return {
        field: { kind: "boolean" },
        options: [
          { label: "true", description: "Yes", value: "true" },
          { label: "false", description: "No", value: "false" },
        ],
      };
    case "number":
    case "integer":
      return { field: { kind: "number", integer: property.type === "integer" }, options: [] };
    default:
      return undefined;
  }
}

function optionValue(option: Option): string {
  return option.value ?? option.label;
}

const ZERO = 48;

/**
 * The exact value of a literal `Number()` accepted as finite, in a form equal values share: sign,
 * digits without outer zeros, and the power of ten of the last digit. Each digit is read once, so
 * a long run of zeros costs no more than its length.
 */
function exactDecimal(literal: string): string | undefined {
  const decimal = /^0[xob]/i.test(literal) ? BigInt(literal).toString() : literal;
  const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(decimal);
  if (match === null) return undefined;
  const [, sign, whole = "", fraction = "", exponent = "0"] = match;
  const digits = whole + fraction;
  let start = 0;
  while (start < digits.length && digits.charCodeAt(start) === ZERO) start += 1;
  if (start === digits.length) return "0";
  let end = digits.length;
  while (digits.charCodeAt(end - 1) === ZERO) end -= 1;
  const scale = Number(exponent) - fraction.length + (digits.length - end);
  return `${sign === "-" ? "-" : ""}${digits.slice(start, end)}e${scale}`;
}

function typedAnswer(
  field: Field,
  answer: unknown,
): Value | undefined {
  switch (field.kind) {
    case "text":
      // The client answers a skipped optional text question with "".
      return typeof answer === "string" && (answer !== "" || field.allowsEmpty)
        ? answer
        : undefined;
    case "boolean":
      if (typeof answer === "boolean") return answer;
      return answer === "true" ? true : answer === "false" ? false : undefined;
    case "number": {
      const literal = typeof answer === "string" ? answer.trim() : undefined;
      const parsed =
        typeof answer === "number"
          ? answer
          : literal !== undefined && literal.length > 0
            ? Number(literal)
            : Number.NaN;
      if (!Number.isFinite(parsed)) return undefined;
      if (!field.integer) return parsed;
      if (!Number.isInteger(parsed)) return undefined;
      // A double rounds integers past 2^53: send one only when the agent reads the typed value
      // back from the JSON number.
      return literal === undefined || exactDecimal(literal) === exactDecimal(JSON.stringify(parsed))
        ? parsed
        : undefined;
    }
    case "choice":
      return typeof answer === "string" && field.values.has(answer) ? answer : undefined;
    case "multiChoice": {
      if (!Array.isArray(answer)) return undefined;
      const selected = [
        ...new Set(
          answer.filter(
            (entry): entry is string => typeof entry === "string" && field.values.has(entry),
          ),
        ),
      ];
      // `[]` is an explicit empty selection, but a selection of only unknown
      // options is not one.
      if (selected.length === 0 && answer.length > 0) return undefined;
      return selected.length >= field.minItems && selected.length <= field.maxItems
        ? selected
        : undefined;
    }
  }
}

function requiredIds(schema: Readonly<Record<string, unknown>> | undefined): ReadonlySet<string> {
  return new Set(
    Array.isArray(schema?.required)
      ? schema.required.filter((key): key is string => typeof key === "string")
      : [],
  );
}

const ATTACHMENT_REFERENCE_LINE =
  /^Attached (?:file|image) "(?:\\.|[^"\\])*": "(?:\\.|[^"\\])*"(?: \(text extracted to: "(?:\\.|[^"\\])*"\))?$/;

function isAttachmentReferenceBlock(value: string): boolean {
  return (
    value.length > 0 && value.split("\n").every((line) => ATTACHMENT_REFERENCE_LINE.test(line))
  );
}

function splitSingleSelectAttachmentAnswer(
  answer: string,
  labelToConst: ReadonlyMap<string, string>,
): { readonly constValue: string; readonly attachments: string } | undefined {
  let best:
    | { readonly length: number; readonly constValue: string; readonly attachments: string }
    | undefined;
  for (const [label, constValue] of labelToConst) {
    if (best !== undefined && label.length <= best.length) continue;
    const prefix = `${label}\n\n`;
    if (!answer.startsWith(prefix)) continue;
    const attachments = answer.slice(prefix.length);
    if (isAttachmentReferenceBlock(attachments)) {
      best = { length: label.length, constValue, attachments };
    }
  }
  return best === undefined
    ? undefined
    : { constValue: best.constValue, attachments: best.attachments };
}

export function parseElicitationForm(requestedSchema: unknown, message = '') {
  const schema = unknownRecord(requestedSchema);
  const properties = unknownRecord(schema?.properties);
  if (!properties) return;
  const required = requiredIds(schema);
  const fields = new Map<string, {field: Field; options: Option[]}>();
  for (const [id, raw] of Object.entries(properties)) {
    const prop = unknownRecord(raw);
    const parsed = prop && parseField(prop);
    if (!parsed || text(id) !== id) return;
    fields.set(id, parsed);
  }
  const companions = new Map<string, string>();
  for (const [id, {field}] of fields) {
    if (field.kind !== 'choice' && field.kind !== 'multiChoice') continue;
    const other = [id + '_other', id + '__other'].find(k => fields.get(k)?.field.kind === 'text');
    if (other) companions.set(id, other);
  }
  const folded = new Set(companions.values());
  const ids = [...fields.keys()].filter(id => !folded.has(id));
  if (!ids.length) return;
  if (ids.every(id => /^q\d+$/.test(id))) ids.sort((a,b) => Number(a.slice(1)) - Number(b.slice(1)));
  const questions = ids.map((id, i) => {
    const prop = unknownRecord(properties[id])!;
    const {field, options} = fields.get(id)!;
    const header = 'Question ' + (i + 1);
    return { id, header: text(prop.description) && text(prop.title) || header,
      question: copyBoundedText(text(prop.description) || text(prop.title) || message || header),
      options, multiSelect: field.kind === 'multiChoice' };
  });
  function content(answers: Answers) {
    const result = new Map<string, Value>();
    for (const {id, options, multiSelect} of questions) {
      const answer = Object.hasOwn(answers, id) ? answers[id] : undefined;
      if (answer === undefined) continue;
      const selected: string[] = [], extra: string[] = [];
      for (const item of Array.isArray(answer) ? answer : [answer]) {
        if (typeof item !== 'string') return;
        const choice = options.find(o => o.label === item);
        if (choice) selected.push(choice.value);
        else if (!multiSelect && options.length && companions.has(id) && item.includes('\n\n')) {
          const split = splitSingleSelectAttachmentAnswer(item, new Map(options.map(o => [o.label, o.value])));
          if (split) {
            selected.push(split.constValue);
            extra.push(split.attachments);
          } else extra.push(item);
        }
        else if (!options.length) selected.push(item);
        else if (item.trim()) extra.push(item);
      }
      if (!multiSelect && selected.length > 1) return;
      const other = companions.get(id);
      if (other && extra.length) result.set(other, extra.join('\n'));
      if (!selected.length && extra.length) continue;
      const value = typedAnswer(fields.get(id)!.field, multiSelect ? selected : selected[0]);
      if (value !== undefined) result.set(id, value);
    }
    for (const id of required) if (!result.has(id) && !result.has(companions.get(id) ?? '')) return;
    return Object.fromEntries(result);
  }
  return { questions, content, respond(answers: Answers) {
    const values = content(answers);
    return values ? { action: 'accept', content: values } : { action: 'cancel' };
  }};
}

export function extractAntigravityElicitationForm(request: Wire) {
  if (request.mode && request.mode !== 'form') return;
  return parseElicitationForm(request.requestedSchema, text(request.message));
}

type Notification = {sessionId: string; update: Wire};
const isAntigravityConversationId = (id: string) => /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id);
/**
 * `agy acp` forwards concurrent child subagent tool calls onto the root session with
 * `toolCallId = "<childConversationId>:<toolCallId>"`. Returns the child conversation ID when
 * the prefix is a conversation UUID distinct from `sessionId` and followed by a non-empty call ID.
 */
export function antigravityChildToolSessionId(
  toolCallId: string,
  sessionId: string,
): string | undefined {
  const separator = toolCallId.indexOf(":");
  if (separator <= 0) return undefined;
  const suffix = toolCallId.slice(separator + 1);
  if (suffix.trim().length === 0) return undefined;
  const prefix = toolCallId.slice(0, separator);
  if (!isAntigravityConversationId(prefix)) return undefined;
  if (prefix.toLowerCase() === sessionId.trim().toLowerCase()) return undefined;
  return prefix;
}

/**
 * True when an ACP session update carries a forwarded child-conversation tool call
 * (`tool_call`, `tool_call_update`, or `tool_call_content_chunk`). The child's own transcript
 * projects its work into the subagent thread, so parent-stream delivery should ignore these.
 */
export function isAntigravityForwardedChildToolUpdate(
  notification: Notification,
): boolean {
  const update = notification.update;
  if (
    update.sessionUpdate !== "tool_call" &&
    update.sessionUpdate !== "tool_call_update" &&
    update.sessionUpdate !== "terminal_output_chunk" &&
    update.sessionUpdate !== "tool_call_content_chunk"
  ) {
    return false;
  }
  return antigravityChildToolSessionId(String(update.toolCallId), notification.sessionId) !== undefined;
}

/**
 * agy reports its update_steps checklist only as tool calls, never as ACP `plan` updates. Each
 * call carrying steps becomes a plan update; its other updates name it by id only and are dropped.
 */
export function makeAntigravityUpdateStepsPlans() {
  const calls = new Set<string>();
  return (
    notification: Notification,
  ): Notification | undefined => {
    const update = notification.update;
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
      return notification;
    }
    if (isAntigravityForwardedChildToolUpdate(notification)) {
      return notification;
    }
    const key = `${notification.sessionId}\u0000${update.toolCallId}`;
    if (
      (update.title === "Run update_steps" || update.name === "update_steps") &&
      (update.kind === undefined || update.kind === null || update.kind === "other")
    ) {
      calls.add(key);
    }
    if (!calls.has(key)) return notification;
    if (update.status === "completed" || update.status === "failed") calls.delete(key);
    const entries = antigravityUpdateSteps(update.rawInput ?? update.args);
    return entries === undefined
      ? undefined
      : { ...notification, update: { sessionUpdate: "plan", entries } };
  };
}


function antigravityUpdateSteps(input: unknown) {
  const steps = unknownRecord(input)?.steps;
  if (!Array.isArray(steps)) return;
  return steps.filter(s => typeof s?.title === 'string').map(s => ({
    content: s.title, priority: 'medium', status: s.status === 'done' ? 'completed' : s.status ?? 'pending',
  }));
}

export function normalizeAntigravityToolCall(update: Wire): Wire {
  const data = unknownRecord(update.data) ?? update;
  const input = unknownRecord(data.rawInput ?? data.args);
  const output = unknownRecord(data.rawOutput);
  const command = input?.CommandLine ?? input?.command_line ?? input?.commandLine ?? input?.command ?? output?.commandLine ?? output?.command_line;
  const code = output?.exitCode ?? output?.exit_code ?? update.exitCode;
  const combined = output?.combinedOutput ?? output?.combined_output;
  const name = update.name ?? text(update.title)?.replace(/^Run(?:ning)? /, '');
  const kind = update.kind ?? (command || name === 'run_command' ? 'execute' : undefined);
  return { ...update, name, kind, command,
    status: typeof code === 'number' && code !== 0 ? 'failed' : update.status,
    aggregatedOutput: typeof combined === 'string' ? copyBoundedText(combined, 320 * 1024) : undefined };
}

export function antigravityToolOutlivesPrompt(call: Wire) {
  const data = unknownRecord(call.data) ?? call;
  return call.title === 'Run schedule' || call.title === 'Running schedule' || call.name === 'schedule' ||
    (call.kind === 'execute' && unknownRecord(data.rawInput ?? data.args)?.IsDaemon !== true);
}

// Each terminal can split UTF-8 characters across independently base64-encoded frames.
export class ToolStream {
  private terminals = new Map<string, string>();
  private decoders = new Map<string, StringDecoder>();
  private outputs = new Map<string, string>();

  bind(id: string, content: unknown) {
    for (const entry of Array.isArray(content) ? content : [content]) {
      if (entry?.type === 'terminal' && typeof entry.terminalId === 'string') this.terminals.set(entry.terminalId, id);
    }
  }

  append(update: Wire) {
    const terminal = text(update.terminalId);
    const id = text(update.toolCallId) ?? (terminal && this.terminals.get(terminal)) ?? terminal;
    if (!id) return;
    const content = unknownRecord(update.content);
    this.bind(id, content);
    let delta = unknownRecord(content?.content)?.text ?? content?.text ?? content?.newText ?? update.delta;
    if (update.sessionUpdate === 'terminal_output_chunk') {
      const data = update.data;
      if (typeof data !== 'string' || data.length > 24 * 1024 * 1024 || data.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return;
      const key = terminal ?? id;
      const decoder = this.decoders.get(key) ?? new StringDecoder('utf8');
      this.decoders.set(key, decoder);
      delta = decoder.write(Buffer.from(data, 'base64'));
    }
    if (typeof delta !== 'string' || !delta) return;
    const output = (this.outputs.get(id) ?? '') + delta;
    const limit = 320 * 1024;
    this.outputs.set(id, output.length <= limit ? output :
      copyBoundedText(output.slice(-limit).replace(/^[\uDC00-\uDFFF]/, ''), limit));
    return {toolId: id, delta};
  }

  finish(id: string) {
    const output = this.outputs.get(id);
    this.outputs.delete(id);
    this.decoders.delete(id);
    for (const [key, owner] of this.terminals) if (owner === id) {
      this.terminals.delete(key);
      this.decoders.delete(key);
    }
    return output;
  }
}

// A steer cannot overtake the initial prompt. Release waiting callers on activity or settlement.
export function createAntigravityPromptSteerBoundary() {
  let resolve!: (active: boolean) => void;
  const ready = new Promise<boolean>(r => { resolve = r; });
  return { ready, activity: () => resolve(true), settle: () => resolve(false) };
}
