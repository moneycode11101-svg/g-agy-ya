import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { decodeGenerationPrompt, readGenerationPrompt } from '../electron/plugins/agent-agy/generationPrompt';

function num(n: number): Buffer {
  return n < 128 ? Buffer.from([n]) : Buffer.concat([Buffer.from([128 | (n & 127)]), num(n >>> 7)]);
}

function field(key: number, ...parts: (Buffer | string)[]) {
  const bytes = Buffer.concat(parts.map(p => Buffer.from(p)));
  return Buffer.concat([num(key * 8 + 2), num(bytes.length), bytes]);
}

const sections = [
  { name: 'identity', text: '<identity>\nExample\n</identity>' },
  { name: 'user_rules', text: '<user_rules>\n한글과 🧭\n</user_rules>' },
  { name: 'acp_system_prompt', text: '  App instructions\r\n' },
];
const prompt = sections.map(s => s.text).join('\n');
function record(text = prompt) {
  return Buffer.concat([
    field(2, num(1161), num(1162)),
    Buffer.from([24, 128, 1, 33, ...Buffer.alloc(8), 45, ...Buffer.alloc(4)]),
    field(1, field(2, 'unrelated message'), field(1, text),
      field(8, field(1, 'search_web'), field(2, 'tool description')),
      ...sections.map(s => field(16, field(1, s.name), field(2, s.text))),
      field(21, 'Example model')),
  ]);
}

test('generation preserves the exact prompt, step and verified sections only', () => {
  assert.deepEqual(decodeGenerationPrompt(record(), 382), {
    generation: 382, step: 1161, prompt, sections, tools: ['search_web'], model: 'Example model',
  });
  const mismatch = decodeGenerationPrompt(record('original'), 1);
  assert.equal(mismatch?.prompt, 'original');
  assert.deepEqual(mismatch?.sections, []);
});

test('compact, truncated and invalid records never produce a partial prompt', () => {
  assert.equal(decodeGenerationPrompt(field(2, num(53)), 0), null);
  assert.throws(() => decodeGenerationPrompt(record().subarray(0, -1), 0));
  assert.throws(() => decodeGenerationPrompt(Buffer.from([128]), 0));
  assert.throws(() => decodeGenerationPrompt(field(1, field(1, Buffer.from([255]))), 0));
});

for (const root of ['antigravity-cli', 'antigravity']) {
  test(root + ' reads only the matching session and latest row', async t => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy generation #'));
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const dir = path.join(home, '.gemini', root, 'conversations');
    fs.mkdirSync(dir, { recursive: true });
    const id = '11111111-2222-3333-4444-555555555555';
    const db = path.join(dir, id + '.db');
    const sql = (query: string) => execFileSync('sqlite3', [db, query]);
    assert.equal(await readGenerationPrompt(id, home), null);
    sql(`CREATE TABLE trajectory_meta (cascade_id TEXT);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      INSERT INTO trajectory_meta VALUES ('other');
      INSERT INTO gen_metadata VALUES (1, x'${record('previous').toString('hex')}'), (2, x'${record().toString('hex')}');`);
    assert.equal(await readGenerationPrompt(id, home), null);
    sql(`UPDATE trajectory_meta SET cascade_id = '${id}'`);
    assert.equal((await readGenerationPrompt(id, home))?.prompt, prompt);
    assert.equal(await readGenerationPrompt('../conversations/' + id, home), null);
    sql(`INSERT INTO gen_metadata VALUES (3, x'${field(2, num(7)).toString('hex')}')`);
    assert.equal(await readGenerationPrompt(id, home), null);
  });
}
