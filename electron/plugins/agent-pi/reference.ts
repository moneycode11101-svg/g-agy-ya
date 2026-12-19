import fs from 'node:fs';
import path from 'node:path';

export const referenceFormats = ['txt', 'md', 'csv', 'tsv'];
const maxBytes = 32 * 1024;

// Only accept the local picker's result. The renderer cannot supply a path.
// The user can review the entire snapshot in the composer before sending it.
export async function referenceDraft(file: string): Promise<string> {
  const name = path.basename(file);
  if (!path.isAbsolute(file) || name.startsWith('.') || /[\r\n]/.test(name) ||
      !referenceFormats.includes(path.extname(name).slice(1).toLowerCase())) throw Error('format');
  const real = await fs.promises.realpath(file);
  if (/(?:^|\/)\.(?:codex[^/]*|ssh|aws|gnupg|pi\/agent|gemini\/antigravity\/plugin-data\/agent-pi)(?:\/|$)/i.test(real)) {
    throw Error('private');
  }
  const selected = await fs.promises.lstat(file);
  if (!selected.isFile() || selected.nlink !== 1 || selected.size > maxBytes) throw Error('file');
  const handle = await fs.promises.open(real, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.dev !== selected.dev || stat.ino !== selected.ino ||
        stat.nlink !== 1 || stat.size !== selected.size) throw Error('changed');
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(bytes);
    if (bytesRead !== stat.size) throw Error('changed');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead));
    if (!text.trim() || text.includes('\0')) throw Error('text');
    const fence = '`'.repeat(Math.max(3, ...Array.from(text.matchAll(/`+/g), x => x[0].length + 1)));
    return '[참고자료] ' + name + '\n' + fence + '\n' + text + (text.endsWith('\n') ? '' : '\n') + fence;
  } finally {
    await handle.close();
  }
}
