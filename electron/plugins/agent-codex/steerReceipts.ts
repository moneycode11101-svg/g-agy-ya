/* t3code — license for the ports in this adapter and agent-core/networkWatch.ts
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
import { randomUUID } from 'node:crypto';

// CodexSteerReceipts: a successful RPC is not a delivery receipt.
export class CodexSteerReceipts {
  private pending = new Map<string, Set<string>>();

  begin(threadId: string): string {
    const id = randomUUID();
    const ids = this.pending.get(threadId) ?? new Set<string>();
    this.pending.set(threadId, ids.add(id));
    return id;
  }

  remove(threadId: string, id: string): boolean {
    const ids = this.pending.get(threadId);
    if (!ids?.delete(id)) return false;
    if (!ids.size) this.pending.delete(threadId);
    return true;
  }

  record(threadId: string, method: string, item: Record<string, unknown>): boolean {
    return (method === 'item/started' || method === 'item/completed') &&
      item.type === 'userMessage' && typeof item.clientId === 'string' && this.remove(threadId, item.clientId);
  }

  drain(threadId: string): string[] {
    const ids = this.pending.get(threadId);
    this.pending.delete(threadId);
    return [...(ids ?? [])];
  }
}

// The limit is in UTF-16 units. Never split a surrogate pair in a Codex prompt.
export function truncateOnCodePoints(text: string, maxChars: number): string {
  return text.slice(0, Math.max(0, maxChars)).replace(/[\uD800-\uDBFF]$/, '');
}

export const SCRIPT_PUNCTUATION = /(?=[　-〿＀-￯،؛؟۔])[\p{P}\p{S}]/u;
export const SKILL_TRAILING_PUNCTUATION = `*~.,;:!?…)]}"'’”»`;
const SKILL_TRAILING_END = String.raw`\s|$|${SCRIPT_PUNCTUATION.source}`;
export const SKILL_TRAILING_BOUNDARY = String.raw`(?=${SKILL_TRAILING_END}|[${SKILL_TRAILING_PUNCTUATION.replace("]", "\\]")}]+(?=${SKILL_TRAILING_END}))`;
const AMOUNT = String.raw`[0-9][0-9_]*(?:[kK]|[mMbBtT]n?|[eE][0-9]+)?`;
const SKILL_MENTION_SOURCE = String.raw`((?:^|\s|${SCRIPT_PUNCTUATION.source})[*~]*)\p{Sc}(?!${AMOUNT}(?:-${AMOUNT})?(?![a-zA-Z0-9_-]|:[a-zA-Z0-9_-]))(?=[a-zA-Z0-9:_-]*[a-zA-Z])([a-zA-Z0-9][a-zA-Z0-9_-]*(?::[a-zA-Z0-9_-]+)*)`;
export const SKILL_MENTION_PATTERN = new RegExp(
  `${SKILL_MENTION_SOURCE}${SKILL_TRAILING_BOUNDARY}`,
  "gu",
);
export function codexSkillMentionText(text: string): string {
  return text.replace(SKILL_MENTION_PATTERN, "$1$$$2");
}

export function mentionsCodexSkill(text: string, skillNames: ReadonlySet<string>): boolean {
  return [...text.matchAll(SKILL_MENTION_PATTERN)].some((match) => skillNames.has(match[2] ?? ""));
}
