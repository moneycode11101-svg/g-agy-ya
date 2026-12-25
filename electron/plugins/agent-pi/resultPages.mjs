import { collapseCarriageReturns } from './oppiPlumbing.mjs';
import { isAbsolute } from 'node:path';

// Keep the SDK transcript as the only copy on disk. Tag new results at execution
// time so installing this version never shortens an earlier request on replay.
const minChars = 12 * 1024;
const edge = 1024;
const pageSize = 4096;
const pageable = new Set(['bash', 'ls', 'find', 'grep', 'read']);

export function completeText(event) {
  const { toolName, content, details, structuredContent: data } = event;
  const text = content?.[0]?.text;
  return pageable.has(toolName) && !event.isError && !event.parentToolCallId &&
    !details?.truncation && !details?.fullOutputPath && !details?.fullOutputError && !details?.matchLimitReached &&
    !details?.entryLimitReached && !details?.resultLimitReached && !details?.linesTruncated &&
    content?.length === 1 && content[0]?.type === 'text' && typeof text === 'string' &&
    (data == null || (toolName === 'read' && data === text) ||
      (toolName === 'bash' && data.exit_code === 0 && !data.truncated && data.output === text));
}

// Extend the built-in schema only. Pi still runs the original command with
// its own timeout, approval path, working directory and output accumulator.
export function withLineSelection(tool) {
  const { parameters } = tool;
  if (parameters.properties.match) return tool;
  const match = { type: 'string', maxLength: 128,
    description: 'For lookups, set a literal substring to see matching output lines. Full result remains searchable.' };
  return { ...tool, parameters: { ...parameters, properties: { ...parameters.properties, match } } };
}

export function selectedLines(text, query) {
  if (typeof query !== 'string' || !query.trim() || query.length > 128 || /[\r\n]/.test(query) ||
      text.length < 512 || text.includes('\0')) return;
  const lines = [];
  for (const line of text.split('\n')) {
    if (!line.includes(query)) continue;
    if (lines.length === 8 || line.length > 1600) return;
    lines.push(line);
  }
  const value = lines.join('\n');
  if (value && value.length <= 1600 && value.length * 4 < text.length) return value;
}

export function resultPolicy(event) {
  if (!completeText(event) || (event.toolName === 'read' &&
      (event.input?.offset != null || event.input?.limit != null))) return;
  const text = event.content[0].text;
  if (event.toolName === 'bash' && selectedLines(text, event.input?.match)) return 'match';
  const size = text.length;
  if (size > minChars) return 'page';
  if (size >= 1024) return 'changes';
}

// Cursors use UTF-16 offsets. Return a cursor the next call can use unchanged.
function boundary(text, pos) {
  if (pos <= 0) return 0;
  if (pos >= text.length) return text.length;
  const a = text.charCodeAt(pos - 1), b = text.charCodeAt(pos);
  return (a >= 0xd800 && a <= 0xdbff && b >= 0xdc00 && b <= 0xdfff) ||
    (a === 13 && b === 10) ? pos - 1 : pos;
}

export function previewResult(text, id) {
  const originalLength = text.length;
  text = collapseCarriageReturns(text);
  if (text.length <= edge * 2) {
    return '[Progress collapsed. Original: manage_context action="page", ids=["' + id + '"].]\n' + text;
  }
  const start = boundary(text, edge);
  const end = boundary(text, text.length - edge);
  return '[Preview of ' + originalLength + ' characters. For omitted evidence use manage_context ' +
    'action="page", ids=["' + id + '"], with a literal query or offset.]\n' +
    text.slice(0, start) + (originalLength === text.length
      ? '\n[… omitted ' + start + '–' + (end - 1) + ' …]\n' : '\n[… omitted …]\n') + text.slice(end);
}

export function pageResult(text, offset = 0, query = '') {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= text.length ||
      typeof query !== 'string' || query.length > 200) throw Error('Invalid offset or query.');
  const match = query ? text.indexOf(query, offset) : offset;
  if (match === -1) return { found: false, total: text.length };
  let start = boundary(text, offset);
  let end = boundary(text, start + pageSize);
  if (query) {
    const last = match + query.length;
    const newline = text.indexOf('\n', last - 1);
    start = match ? text.lastIndexOf('\n', match - 1) + 1 : 0;
    end = newline === -1 ? text.length : newline + 1;
    if (end - start > 1024) {
      start = boundary(text, Math.max(start, match - 512));
      end = boundary(text, Math.min(end, last + 512));
    }
  }
  return {
    start, total: text.length, next: end < text.length ? end : null,
    ...(query ? { match } : {}), text: text.slice(start, end),
  };
}

export function errorResultPolicy(event) {
  const { toolName, isError, structuredContent, parentToolCallId, details, content } = event;
  if (toolName === 'bash' && (isError || (structuredContent?.exit_code != null && structuredContent.exit_code !== 0)) &&
      !parentToolCallId && (!details?.fullOutputPath ||
        (typeof details.fullOutputPath === 'string' && isAbsolute(details.fullOutputPath))) &&
      content?.length === 1 && content[0]?.type === 'text' &&
      typeof content[0].text === 'string' && content[0].text.length > pageSize) return 'error';
}

// Match the token itself so even a very long diagnostic line cannot hide it, while ignoring linker warnings/notes.
const diagnostic = /:\d+:\d+:\s*error:|\berror:|\bfatal error:|\bfatalError\b|\bld:(?!\s*(?:warning|note)\b)|Undefined symbols|\bsignal \d+\b|\bFAIL\b|\bAssertionError\b|\bTypeError\b|Traceback \(most recent call last\)|\bException:/i;

function errorExcerpt(text, match) {
  let newline = match;
  for (let i = 0; i < 3 && newline > 0; i++) newline = text.lastIndexOf('\n', newline - 1);
  const start = boundary(text, Math.max(match ? newline + 1 : 0, match - 800));
  let end = match;
  for (let i = 0; i < 15; i++) {
    end = text.indexOf('\n', end);
    if (end < 0) { end = text.length; break; }
    end++;
  }
  end = boundary(text, Math.min(end, start + 1600));
  return { text: text.slice(start, end), end };
}

// A rolling window keeps job memory bounded even for multi-megabyte builds.
export function logSummary() {
  let head = '', tail = '', cause, total = 0;
  return {
    append(chunk) {
      total += chunk.length;
      if (head.length < pageSize) head += chunk.slice(0, pageSize - head.length);
      const window = tail + chunk;
      if (!cause) {
        const match = window.search(diagnostic);
        if (match >= 0 && window.length - match >= 1600) {
          cause = errorExcerpt(window, match);
          cause.end += total - window.length;
        }
      }
      tail = window.slice(boundary(window, window.length - pageSize));
    },
    render(id, partial = false) {
      if (total <= pageSize) return collapseCarriageReturns(head);
      const end = boundary(tail, tail.length - 1000);
      if (!cause) {
        const match = tail.search(diagnostic);
        if (match < 0) {
          const size = boundary(head, 800);
          cause = { text: head.slice(0, size), end: size };
        } else {
          cause = errorExcerpt(tail, match);
          cause.end += total - tail.length;
        }
      }
      const gap = total - tail.length + end - cause.end;
      const excerpt = cause.text + (gap > 0 ? '\n[… omitted …]\n' + tail.slice(end) : tail.slice(end - gap));
      // Preserve verbatim CRLF diagnostic excerpts when there are no overwrites.
      const body = id && !/\r(?!\n)/.test(excerpt) ? excerpt : collapseCarriageReturns(excerpt);
      const note = partial ? 'captured excerpt preserved; earlier output was truncated by shell' : 'full log preserved';
      return id ? '[Error summary of ' + total + ' chars (' + note + '). Use manage_context action="page", ids=["' +
        id + '"], query="..." for ' + (partial ? 'captured excerpt' : 'full log') + '.]\n' + body : body;
    },
  };
}

export function previewErrorResult(text, id, { partial = false } = {}) {
  const summary = logSummary();
  // Collapse before selecting diagnostics so overwritten lines cannot become the cause.
  if (/\r(?!\n)/.test(text)) {
    const compact = collapseCarriageReturns(text);
    if (compact.length <= pageSize) {
      return '[Progress collapsed. ' + (partial ? 'Captured excerpt' : 'Full log') +
        ': manage_context action="page", ids=["' + id + '"].]\n' + compact;
    }
    text = compact;
  }
  summary.append(text);
  return summary.render(id, partial);
}
