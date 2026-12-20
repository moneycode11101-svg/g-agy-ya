import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export function dedupeContainedContextFiles(nearestFirst, seen = new Set()) {
  return nearestFirst.filter(({ content }) => {
    const paragraphs = content.split(/\r?\n\s*\n/).map(p => p.trim().replace(/\s+/g, ' ')).filter(Boolean);
    const keep = paragraphs.some(p => !seen.has(p));
    paragraphs.forEach(p => seen.add(p));
    return keep;
  });
}

function prefix(file, limit) {
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(limit);
    const count = fs.readSync(fd, buffer);
    return new TextDecoder().decode(buffer.subarray(0, count), { stream: true });
  } finally { fs.closeSync(fd); }
}

export function discoverProjectContextFiles(cwd, { maxBytes = 4096 } = {}) {
  const dirs = [];
  for (let dir = fs.realpathSync(cwd); ; dir = path.dirname(dir)) {
    dirs.push(dir);
    if (fs.existsSync(path.join(dir, '.git'))) break;
    if (path.dirname(dir) === dir) { dirs.length = 1; break; }
  }
  const root = dirs.at(-1);
  const files = [];
  const paragraphs = new Set();
  const seen = new Set();
  let remaining = maxBytes;
  for (const dir of dirs) {
    if (remaining <= 0) break;
    if (dir === os.homedir() || path.basename(dir).startsWith('.')) continue;
    for (const name of ['.claude/CLAUDE.md', 'AGENTS.override.md', 'AGENTS.md', 'CLAUDE.md']) {
      try {
        const file = fs.realpathSync(path.join(dir, name));
        const rel = path.relative(root, file);
        if (rel.startsWith('..') || rel.split(path.sep).some(part => part.startsWith('.') && part !== '.claude')) continue;
        if (path.dirname(file) === os.homedir() || !fs.statSync(file).isFile()) continue;
        const key = file.toLowerCase();
        if (seen.has(key)) break;
        const content = prefix(file, maxBytes);
        if (!content.trim()) continue;
        seen.add(key);
        const item = { path: file, content };
        if (dedupeContainedContextFiles([item], paragraphs).length) {
          const clipped = new TextDecoder().decode(Buffer.from(content).subarray(0, remaining), { stream: true });
          if (clipped.trim()) files.push({ path: file, content: clipped });
          remaining -= Math.min(remaining, Buffer.byteLength(content));
        }
        break;
      } catch { /* absent or unreadable */ }
    }
  }
  return files.reverse();
}
