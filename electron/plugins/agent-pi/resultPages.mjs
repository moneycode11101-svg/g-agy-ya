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
    !details?.truncation && !details?.fullOutputPath && !details?.matchLimitReached &&
    !details?.entryLimitReached && !details?.resultLimitReached && !details?.linesTruncated &&
    content?.length === 1 && content[0]?.type === 'text' && typeof text === 'string' &&
    (data == null || (toolName === 'read' && data === text) ||
      (toolName === 'bash' && data.exit_code === 0 && !data.truncated && data.output === text));
}

export function resultPolicy(event) {
  if (!completeText(event) || (event.toolName === 'read' &&
      (event.input?.offset != null || event.input?.limit != null))) return;
  const size = event.content[0].text.length;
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
  const start = boundary(text, edge);
  const end = boundary(text, text.length - edge);
  return '[Preview of ' + text.length + ' characters. For omitted evidence use manage_context ' +
    'action="page", ids=["' + id + '"], with a literal query or offset.]\n' +
    text.slice(0, start) + '\n[… omitted ' + start + '–' + (end - 1) + ' …]\n' + text.slice(end);
}

export function pageResult(text, offset = 0, query = '') {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= text.length ||
      typeof query !== 'string' || query.length > 200) throw Error('Invalid offset or query.');
  const match = query ? text.indexOf(query, offset) : offset;
  if (match === -1) return { found: false, total: text.length };
  const start = boundary(text, query ? Math.max(0, match - 512) : offset);
  const end = boundary(text, query ? match + query.length + 512 : start + pageSize);
  return {
    start, total: text.length, next: end < text.length ? end : null,
    ...(query ? { match } : {}), text: text.slice(start, end),
  };
}
