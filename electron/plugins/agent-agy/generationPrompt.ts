import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import type { AgyGenerationPrompt } from '../../../src/plugins/agent-agy/types';
import { resolveTranscriptPath } from './transcript';

const execute = promisify(execFile);
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const maxRecord = 32 * 1024 * 1024;

// Antigravity 1.5 stores the last model request in gen_metadata.data (protobuf).
// Walk length-delimited fields only. Never decode or return chat messages or tool arguments.
function varint(data: Buffer, offset: number) {
  let value = 0;
  for (let shift = 0; shift < 70 && offset < data.length; shift += 7) {
    const byte = data[offset++];
    value += (byte & 127) * 2 ** shift;
    if (byte < 128) return { value, offset };
  }
  throw new Error('Invalid generation varint');
}

function* fields(data: Buffer): Generator<[number, Buffer]> {
  for (let pos = 0; pos < data.length;) {
    const tag = varint(data, pos);
    if (tag.value < 8 || tag.value > 0xffffffff) throw new Error('Invalid field');
    pos = tag.offset;
    switch (tag.value & 7) {
      case 0: pos = varint(data, pos).offset; break;
      case 1: pos += 8; break;
      case 2: {
        const size = varint(data, pos);
        pos = size.offset + size.value;
        if (pos > data.length) throw new Error('Truncated field');
        yield [tag.value >>> 3, data.subarray(size.offset, pos)];
        break;
      }
      case 5: pos += 4; break;
      default: throw new Error('Unsupported field');
    }
    if (pos > data.length) throw new Error('Truncated field');
  }
}

function pair(data: Buffer) {
  let name = '', text = '';
  for (const [key, bytes] of fields(data)) {
    if (key === 1) name = utf8.decode(bytes);
    if (key === 2) text = utf8.decode(bytes);
  }
  return { name, text };
}

export function decodeGenerationPrompt(data: Buffer, generation: number): AgyGenerationPrompt | null {
  let request: Buffer | undefined;
  let step: number | undefined;
  for (const [key, bytes] of fields(data)) {
    if (key === 1) request = bytes;
    if (key === 2 && bytes.length) step = varint(bytes, 0).value;
  }
  if (!request) return null; // Older compact rows retain metrics only.
  const sections: AgyGenerationPrompt['sections'] = [];
  const tools: string[] = [];
  let prompt = '', model: string | undefined;
  for (const [key, bytes] of fields(request)) {
    if (key === 1) prompt = utf8.decode(bytes);
    if (key === 8) {
      for (const [id, field] of fields(bytes)) {
        if (id === 1) { tools.push(utf8.decode(field)); break; }
      }
    }
    if (key === 16) sections.push(pair(bytes));
    if (key === 21) model = utf8.decode(bytes);
  }
  if (!prompt) return null;
  // Field 1 is authoritative. Offer navigation only for a lossless section index.
  const matches = sections.every(s => s.name) && sections.map(s => s.text).join('\n') === prompt;
  return { generation, step, model, prompt, sections: matches ? sections : [], tools };
}

export async function readGenerationPrompt(conversationId: string, home = os.homedir()): Promise<AgyGenerationPrompt | null> {
  if (typeof conversationId !== 'string' || !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(conversationId)) return null;
  const files = ['antigravity-cli', 'antigravity']
    .map(root => path.join(home, '.gemini', root, 'conversations', conversationId + '.db'))
    .filter(file => fs.lstatSync(file, { throwIfNoEntry: false })?.isFile());
  if (!files.length) return null;
  const transcript = files.length > 1 ? resolveTranscriptPath(conversationId) : null;
  const file = files.find(f => transcript?.startsWith(path.join(path.dirname(f), '..', 'brain') + path.sep)) ?? files[0];
  const url = pathToFileURL(file);
  // An active session can have newer commits in its WAL. Avoid creating sidecars for archived DBs.
  if (!fs.existsSync(file + '-wal')) url.searchParams.set('immutable', '1');
  const query = `SELECT idx, CASE WHEN length(data) <= ${maxRecord} THEN hex(data) ELSE 'oversize' END
    FROM gen_metadata WHERE EXISTS (SELECT 1 FROM trajectory_meta WHERE cascade_id='${conversationId}')
    ORDER BY idx DESC LIMIT 1`;
  const { stdout } = await execute(process.platform === 'darwin' ? '/usr/bin/sqlite3' : 'sqlite3',
    ['-batch', '-init', '/dev/null', '-readonly', '-noheader', url.href, query],
    { timeout: 5000, maxBuffer: maxRecord * 2 + 128, encoding: 'utf8' });
  if (!stdout) return null;
  const [index, hex] = stdout.trim().split('|');
  if (hex === 'oversize') throw new Error('Generation record exceeds size limit');
  return decodeGenerationPrompt(Buffer.from(hex, 'hex'), Number(index));
}
