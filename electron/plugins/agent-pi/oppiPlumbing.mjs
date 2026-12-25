import fs from 'node:fs/promises';
import path from 'node:path';

export function collapseCarriageReturns(text) {
  if (!text.includes('\r')) return text;
  return text.replaceAll('\r\n', '\n').split('\n')
    .map(line => line.slice(line.lastIndexOf('\r') + 1)).join('\n');
}

// Pi prefixes additions with new line numbers, but context with old numbers.
// Anchor adjacent context to the added line instead of copying its old number.
export function formatCompactEditDiff(diffText, maxChars = 800) {
  const lines = [];
  let next = 1;
  for (const line of diffText.split('\n')) {
    const hunk = /^@@ .*?\+(\d+)/.exec(line);
    if (hunk) { next = Number(hunk[1]); lines.push(null); continue; }
    if (line.startsWith('-') || line.startsWith('+++ ')) continue;
    const match = /^([+ ])\s*(\d+) (.*)$/.exec(line);
    if (/^ +\.\.\.$/.test(line)) { lines.push(null); continue; }
    if (!/^[+ ]/.test(line)) continue;
    const added = line.startsWith('+');
    if (added && match) next = Number(match[2]);
    lines.push({ added, number: next++, text: match?.[3] ?? line.slice(1) });
  }
  const out = [];
  for (const [i, line] of lines.entries()) {
    if (!line) continue;
    if (line.added) out.push('+' + line.number + ' ' + line.text);
    else if (lines[i-1]?.added) out.push(' ' + (lines[i-1].number + 1) + ' ' + line.text);
    else if (lines[i+1]?.added) out.push(' ' + (lines[i+1].number - 1) + ' ' + line.text);
  }
  return out.join('\n').slice(0, maxChars);
}

const normalize = line => line.trim().replace(/\s+/g, ' ');
// Character pairs also distinguish one-token typos and non-ASCII identifiers.
function pairs(text) {
  const result = new Set();
  for (let i = 1; i < Math.min(text.length, 256); i++) result.add(text.slice(i - 1, i + 1));
  return result;
}

function similarity(a, b, words, other) {
  if (a === b) return 1;
  if (!a || !b) return 0;
  let shared = 0;
  for (const word of words) if (other.has(word)) shared++;
  return 2 * shared / (words.size + other.size || 1);
}

export function formatEditClosestMatchError({ filePath, edits, fileContent, originalError }) {
  const lines = fileContent.split(/\r?\n/, 2000);
  const content = lines.join('\n');
  const normalized = lines.map(normalize);
  const linePairs = normalized.map(pairs);
  let failures = 0;
  const output = [String(originalError?.message ?? originalError)];
  for (const [index, edit] of edits.entries()) {
    const old = edit.oldText.replaceAll('\r\n', '\n');
    if (!old || (content.includes(old) && content.indexOf(old) === content.lastIndexOf(old))) continue;
    const wanted = old.split('\n', 12).map(normalize);
    const features = wanted.map(pairs);
    let best = -1, start = 0;
    for (let i = 0; i < lines.length; i++) {
      let score = 0;
      for (const [j, line] of wanted.entries()) score += similarity(line, normalized[i+j], features[j], linePairs[i+j]);
      if (score > best) { best = score; start = i; }
      if (score === wanted.length) break;
    }
    output.push('edits[' + index + '] closest match in ' + filePath + ':');
    lines.slice(start, start + wanted.length).forEach((line, j) =>
      output.push((start + j + 1) + '| ' + line.slice(0, 240).replaceAll('\t', '→')));
    if (++failures === 5) break;
  }
  const suffix = '\nFile was NOT modified.';
  const body = output.join('\n');
  const limit = 2400 - suffix.length;
  return (body.length > limit ? body.slice(0, limit - 1) + '…' : body) + suffix;
}

export function withBashDefaultTimeout(tool, defaultTimeoutSec = 300) {
  return { ...tool, async execute(id, input, ...rest) {
    try {
      return await tool.execute(id, { ...input, timeout: input.timeout ?? defaultTimeoutSec }, ...rest);
    } catch (error) {
      if (/timed out|^timeout\b/i.test(error.message)) {
        throw new Error(error.message + '\nUse run_job for long builds, tests or servers.', { cause: error });
      }
      throw error;
    }
  } };
}

export function withFileFeedback(tool, cwd) {
  return { ...tool, async execute(id, input, ...rest) {
    let result;
    try {
      result = await tool.execute(id, input, ...rest);
    } catch (error) {
      if (tool.name !== 'edit' || !/Could not find|oldText/i.test(error.message)) throw error;
      const file = path.resolve(cwd, input.path);
      let hint;
      try {
        const stat = await fs.stat(file);
        if (!stat.isFile() || stat.size > 2 ** 20) throw error;
        hint = formatEditClosestMatchError({ filePath: input.path, edits: input.edits ?? [input],
          fileContent: await fs.readFile(file, 'utf8'), originalError: error });
      } catch { throw error; }
      throw new Error(hint, { cause: error });
    }
    const first = result.content[0];
    if (first?.type !== 'text' || result.isError) return result;
    let text = first.text;
    if (tool.name === 'read') {
      text = text.replace(/^Read image file (?=\[image\/)/, () => 'Read image file ' + input.path + ' ');
    } else if (tool.name === 'write') {
      const lines = input.content.split('\n').length - Number(input.content.endsWith('\n') || !input.content);
      text += ' (' + lines + ' lines, ' + Buffer.byteLength(input.content) + ' bytes)';
    } else if (tool.name === 'edit' && result.details?.diff) {
      const compact = formatCompactEditDiff(result.details.diff);
      if (compact) text += '\n' + compact;
    }
    return { ...result, content: [{ ...first, text }, ...result.content.slice(1)] };
  } };
}
