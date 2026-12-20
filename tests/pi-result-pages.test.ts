import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { contextTool, projectRepeatedResults } from '../electron/plugins/agent-pi/runtimeTools.mjs';
import { errorResultPolicy, previewErrorResult, pageResult, resultPolicy, selectedLines, withLineSelection } from '../electron/plugins/agent-pi/resultPages.mjs';

const long = 'a'.repeat(1023) + '💫' + 'b'.repeat(3070) + '🚀' + 'c'.repeat(3000) +
  '티켓=Y47\r\n' + 'd'.repeat(6000) + '\r\n' + 'e'.repeat(1030);
function result(text = long, extra = {}) {
  return { role: 'toolResult', toolName: 'read', toolCallId: 'a', content: [{ type: 'text', text }], ...extra };
}

test('page only new, unbounded, complete text from supported tools', () => {
  for (const toolName of ['read', 'bash', 'find', 'grep', 'ls']) {
    assert.equal(resultPolicy(result(long, { toolName })), 'page');
  }
  assert.equal(resultPolicy(result(long, { structuredContent: long })), 'page');
  assert.equal(resultPolicy(result(long, {
    toolName: 'bash', structuredContent: { output: long, truncated: false, exit_code: 0 },
  })), 'page');
  assert.equal(resultPolicy(result('a'.repeat(12288))), 'changes');
  assert.equal(resultPolicy(result('a'.repeat(1023))), undefined);
  for (const extra of [
    { input: { limit: 20 } }, { input: { offset: 1 } }, { toolName: 'read_resource' },
    { toolName: 'video_view' }, { isError: true }, { parentToolCallId: 'parent' },
    { structuredContent: 'different' }, { toolName: 'bash', structuredContent: { output: long, truncated: true, exit_code: 0 } },
    { content: [{ type: 'text', text: long }, { type: 'image' }] },
    ...['fullOutputPath', 'fullOutputError', 'truncation', 'matchLimitReached', 'resultLimitReached', 'entryLimitReached', 'linesTruncated']
      .map(field => ({ details: { [field]: true } })),
  ]) assert.equal(resultPolicy(result(long, extra)), undefined);
});

test('Pi result pages round-trip UTF-16 and CRLF without accessing disk, other tabs or folded data', async () => {
  const history: any[] = [];
  const memory = contextTool([], (data: any) => history.push({ type: 'custom', customType: 'desk.pi.fold', data }));
  const message = result(long, { details: { deskResult: 'page' } });
  const old = result(long, { toolCallId: 'older' });
  const raw = [old, message], saved = structuredClone(raw);
  const view = memory.project(raw);
  assert.deepEqual(raw, saved);
  assert.equal(view[0], old);
  const preview = view[1].content[0].text;
  assert.ok(preview.length < 2350 && !preview.includes('티켓'));
  assert.doesNotMatch(preview, /[\uD800-\uDFFF]/u);
  const call = async (ctx: typeof memory, args: object) =>
    JSON.parse((await ctx.tool.execute('request', args)).content[0].text);
  const list = await call(memory, { action: 'list' });
  const { id } = list.find((i: any) => i.preview);
  assert.ok(preview.includes(id));
  assert.ok(!JSON.stringify(list).includes('티켓'));
  const page = { action: 'page', ids: [id] };
  const hit = await call(memory, { ...page, query: '티켓' });
  assert.equal(hit.match, long.indexOf('티켓'));
  assert.match(hit.text, /티켓=Y47/);
  assert.ok(hit.text.length < 1050);
  const missing = await call(memory, { ...page, query: '티켓', offset: hit.match + 1 });
  assert.deepEqual(missing, { found: false, total: long.length });
  let cursor: number | null = 0, rebuilt = '';
  while (cursor !== null) {
    const chunk = await call(memory, { ...page, offset: cursor });
    assert.equal(chunk.start, cursor);
    assert.ok(chunk.next == null || chunk.next > cursor);
    assert.doesNotMatch(chunk.text, /[\uD800-\uDFFF]/u);
    cursor = chunk.next;
    rebuilt += chunk.text;
  }
  assert.equal(rebuilt, long);
  const other = contextTool([], () => {});
  other.project([old]);
  await assert.rejects(call(other, page));
  for (const bad of [{ ids: [] }, { ids: [id, id] }, { ids: ['unknown'] },
    { query: 'a'.repeat(201) }, { offset: -1 }, { offset: long.length }, { offset: 0.1 }]) {
    await assert.rejects(call(memory, { ...page, ...bad }));
  }
  await call(memory, { ...page, action: 'fold' });
  await assert.rejects(call(memory, page));
  const resumed = contextTool(history, () => {});
  assert.match(resumed.project(raw)[1].content[0].text, /Folded/);
  await assert.rejects(call(resumed, page));
  await call(resumed, { ...page, action: 'restore' });
  assert.deepEqual(resumed.project(raw), view);
  assert.deepEqual(await call(resumed, { ...page, query: '티켓' }), hit);
  resumed.project([{ role: 'compactionSummary' }]);
  await assert.rejects(call(resumed, page));
  assert.equal(pageResult('abc\r\ndef', 4).text, '\r\ndef');
});

test('literal output selection is opt-in, complete and reversible without rerunning the command', async () => {
  const shell = { name: 'bash', parameters: { properties: { command: { type: 'string' } }, required: ['command'] },
    execute: () => 'untouched' };
  const wrapped = withLineSelection(shell);
  assert.equal(shell.execute, wrapped.execute);
  assert.equal(wrapped.parameters.properties.match.type, 'string');
  assert.equal(Object.hasOwn(shell.parameters.properties, 'match'), false);
  assert.equal(wrapped.parameters.required, shell.parameters.required);
  assert.equal(withLineSelection(wrapped), wrapped);

  const line = '찾기 [x].* = 173';
  const text = 'item\n'.repeat(200) + line + '\r\n' + 'omit\n'.repeat(12) + line + '\n';
  const input = { command: 'cat report', match: '[x].*' };
  const raw = result(text, { toolName: 'bash', input });
  assert.equal(resultPolicy(raw), 'match');
  assert.equal(resultPolicy({ ...raw, input: { command: input.command } }), 'changes');
  assert.equal(resultPolicy({ ...raw, toolName: 'read' }), 'changes');
  assert.equal(resultPolicy({ ...raw, isError: true }), undefined);
  assert.equal(resultPolicy({ ...raw, details: { truncation: {} } }), undefined);
  assert.equal(selectedLines(text, input.match), line + '\r\n' + line);
  for (const miss of ['item', 'omit', 'missing', 'x'.repeat(129), '\n', ' ', null, 7]) {
    assert.equal(selectedLines(text, miss), undefined);
  }
  assert.equal(selectedLines(line, input.match), undefined);
  const message = result(text, { toolName: 'bash', details: { deskResult: 'match', deskMatch: input.match } });
  const memory = contextTool([], () => {});
  const view = memory.project([message])[0].content[0].text;
  assert.match(view, /^\[Matching lines only/);
  assert.equal(view.split(line).length, 3);
  assert.ok(!view.includes('omit'));
  assert.equal(message.content[0].text, text);
  const id = view.match(/[a-f0-9]{16}/)[0];
  const read = async (args: object) => JSON.parse((await memory.tool.execute('p', {
    action: 'page', ids: [id], ...args,
  })).content[0].text);
  assert.equal((await read({})).text, text);
  const hit = await read({ query: '찾기' });
  assert.equal(hit.text, line + '\r\n');
  const later = await read({ query: '찾기', offset: hit.next });
  assert.equal(later.text, line + '\n');
  assert.equal(later.next, null);
  assert.equal(pageResult('start\nabc\ndef', 0, 'start').text, 'start\n');
  assert.equal(pageResult('start\nabc\ndef', 0, 'bc\nd').text, 'abc\ndef');
  assert.equal(memory.project([raw])[0], raw);
  await assert.rejects(read({}));
});

test('sparse updates are reversible, bounded and never modify a previous request', () => {
  const rows = Array.from({ length: 160 }, (_, i) => 'record-' + i + '=initial');
  const source = rows.join('\n');
  const batch = (id: string, text: string, details: object = { deskResult: 'changes' }) => [
    { role: 'assistant', content: [{ type: 'toolCall', id, name: 'bash', arguments: { command: 'report' } }] },
    result(text, { toolName: 'bash', toolCallId: id, details }),
  ];
  for (let count = 2; count <= 6; count++) {
    const lines = [...rows];
    for (let i = 0; i < count; i++) lines[i * 19] += ' "값" \\ ' + i;
    const text = lines.join('\n');
    const messages = [...batch('a', source), ...batch('b', text), ...batch('c', text), ...batch('d', source)];
    const view = projectRepeatedResults(messages);
    const update = view[3].content[0].text;
    const changes = JSON.parse(update.split('[line, old, new]: ')[1].slice(0, -2));
    const restored = source.split('\n');
    for (const [line, old, next] of changes) {
      assert.equal(restored[line - 1], old);
      restored[line - 1] = next;
    }
    assert.equal(restored.join('\n'), text);
    assert.equal(changes.length, count);
    assert.match(view[5].content[0].text, /Identical/);
    assert.equal(view[7], messages[7]);
    for (let i = 1; i <= messages.length; i++) {
      assert.deepEqual(projectRepeatedResults(messages.slice(0, i)), view.slice(0, i));
    }
    for (const details of [{}, { deskResult: 'page' }, { deskResult: 'changes', matchLimitReached: 100 }]) {
      const keep = [...batch('a', source), ...batch('b', text, details)];
      assert.equal(projectRepeatedResults(keep), keep);
    }
  }
  for (const next of [[rows[1], rows[0], ...rows.slice(2)], rows.slice(1),
    [...rows, 'extra'], rows.map((x, i) => i < 7 ? x + '2' : x)]) {
    const keep = [...batch('a', source), ...batch('b', next.join('\n'))];
    assert.equal(projectRepeatedResults(keep), keep);
  }
});

test('failed bash preserves the first diagnostic, final summary and every original log page', async () => {
  const lines = Array.from({ length: 1600 }, (_, n) => 'compile 💫 unit ' + (n + 1));
  lines[199] = 'link:12:4: error: undefined symbol';
  lines.push('final linker failure, exit code 1');
  const text = lines.join('\r\n');
  const message = result(text, { toolName: 'bash', isError: true, details: { deskResult: 'error' } });
  assert.equal(resultPolicy(message), undefined);
  assert.equal(errorResultPolicy(message), 'error');
  assert.equal(errorResultPolicy({ ...message, isError: false, structuredContent: { exit_code: 1 } }), 'error');
  for (const extra of [{ toolName: 'read' }, { parentToolCallId: 'parent' }, { details: { fullOutputPath: 'file' } },
    { content: [{ type: 'text', text: text.slice(0, 4096) }] }]) {
    assert.equal(errorResultPolicy({ ...message, ...extra }), undefined);
  }
  const memory = contextTool([], () => {});
  const preview = memory.project([message])[0].content[0].text;
  const id = preview.match(/ids=\["([^"]+)"\]/)![1];
  assert.equal(preview, previewErrorResult(text, id));
  assert.ok(preview.length < 3400 && preview.includes(lines.slice(197, 214).join('\r\n')));
  assert.ok(preview.endsWith(lines.at(-1)!));
  assert.equal(message.content[0].text, text);
  const page = async (args: object) => JSON.parse((await memory.tool.execute('p', { action: 'page', ids: [id], ...args })).content[0].text);
  assert.equal((await page({ query: lines[999] })).text, lines[999] + '\r\n');
  let full = '', offset = 0;
  do {
    const part = await page({ offset });
    full += part.text;
    offset = part.next;
  } while (offset != null);
  assert.equal(full, text);
  const overlap = previewErrorResult('x\n'.repeat(3000) + 'TypeError: once\nend', id);
  assert.equal(overlap.split('TypeError').length, 2);
});

test('SDK truncated failures page the original log and mark timeout excerpts honestly', async t => {
  const fullOutputPath = path.join(os.tmpdir(), `pi-bash-test-${process.pid}-${Date.now()}.log`);
  const untrustedPath = path.join(os.tmpdir(), `not-pi-secret-${process.pid}-${Date.now()}.txt`);
  t.after(() => {
    fs.rmSync(fullOutputPath, { force: true });
    fs.rmSync(untrustedPath, { force: true });
  });
  const lines = Array.from({ length: 1576 }, (_, i) => i < 19 ? 'ld: warning: linking object file unit ' + i : 'compiling long source unit ' + i);
  lines[19] = 'error: undefined symbol';
  lines.push('final linker failure');
  const full = lines.join('\n');
  fs.writeFileSync(fullOutputPath, full);
  fs.writeFileSync(untrustedPath, 'SECRET_SHOULD_NOT_BE_READ\n'.repeat(200));
  const excerpt = lines.slice(-200).join('\n');
  const message = result(excerpt, { toolName: 'bash', isError: true,
    details: { deskResult: 'error', truncation: { truncated: true }, fullOutputPath } });
  assert.equal(errorResultPolicy(message), 'error');
  const memory = contextTool([], () => {});
  const preview = memory.project([message])[0].content[0].text;
  assert.match(preview, /error: undefined symbol[\s\S]*final linker failure$/);
  const id = preview.match(/ids=\["([^"]+)"\]/)![1];
  let restored = '', offset = 0;
  do {
    const page = JSON.parse((await memory.tool.execute('page', { action: 'page', ids: [id], offset })).content[0].text);
    restored += page.text;
    offset = page.next;
  } while (offset != null);
  assert.equal(restored, full);
  // Untrusted non-SDK path in persisted metadata must never be read.
  const untrustedMsg = result(excerpt, { toolName: 'bash', isError: true,
    details: { deskResult: 'error', truncation: { truncated: true }, fullOutputPath: untrustedPath } });
  const untrustedPreview = memory.project([untrustedMsg])[0].content[0].text;
  assert.doesNotMatch(untrustedPreview, /SECRET_SHOULD_NOT_BE_READ/);
  assert.match(untrustedPreview, /captured excerpt preserved/);
  for (const structured of [true, false]) {
    const timeout = result(excerpt + (structured ? '' : '\n[Showing last 200 lines]') + '\nCommand timed out', {
      toolName: 'bash', isError: true, details: { deskResult: 'error' },
      structuredContent: structured ? { truncated: true } : undefined,
    });
    const partial = memory.project([timeout])[0].content[0].text;
    assert.match(partial, /captured excerpt preserved/);
    assert.doesNotMatch(partial, /full log preserved/);
  }
});
