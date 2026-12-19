import fs from 'node:fs';
import path from 'node:path';

// thread/read is authoritative for the path. Require both profile and thread
// identity before using the first session_meta row. Never load the full log.
export async function threadPrompt(home: string, id: string, file?: string | null) {
  if (!file || !path.isAbsolute(file) || !file.endsWith('.jsonl')) return;
  try {
    const root = await fs.promises.realpath(home);
    const target = await fs.promises.realpath(file);
    if (!['sessions', 'archived_sessions'].some(dir => target.startsWith(path.join(root, dir) + path.sep))) return;
    const handle = await fs.promises.open(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) return;
      const chunks: Buffer[] = [];
      for (let offset = 0; offset < Math.min(stat.size, 1024 * 1024);) {
        const buffer = Buffer.alloc(32 * 1024);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
        if (!bytesRead) break;
        const end = buffer.indexOf(10);
        chunks.push(buffer.subarray(0, end < 0 ? bytesRead : end));
        if (end >= 0) break;
        offset += bytesRead;
      }
      const row = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (row.type !== 'session_meta' || row.payload?.id !== id) return;
      const instructions = row.payload.base_instructions;
      const text = typeof instructions === 'string' ? instructions : instructions?.text;
      return typeof text === 'string' ? text : undefined;
    } finally { await handle.close(); }
  } catch { return; }
}
