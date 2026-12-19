import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { completeText, pageResult, previewResult, resultPolicy, selectedLines } from './resultPages.mjs';

const json = (data, details = {}) => ({ content: [{ type: 'text', text: JSON.stringify(data) }], details });
const params = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
const keyOf = value => createHash('sha256').update(value).digest('hex').slice(0, 16);

const repeatable = new Set(['read', 'ls', 'find', 'grep', 'bash']);

// The first full result stays in place. State exact old and new values and
// re-anchor on the next edit instead of asking the model to apply patch chains.
function changedLines(before, after, name, sparse) {
  if (before.includes('\r') || after.includes('\r')) return;
  const old = before.split('\n');
  const lines = after.split('\n');
  if (old.length !== lines.length) return;
  const changes = [];
  for (let i = 0; i < old.length; i++) {
    if (old[i] === lines[i]) continue;
    if (changes.length >= (sparse ? 6 : 1) || !old[i].trim() || !lines[i].trim() ||
        old.indexOf(old[i]) !== old.lastIndexOf(old[i]) || (sparse && old.includes(lines[i]))) return;
    changes.push([i + 1, old[i], lines[i]]);
  }
  if (!changes.length) return;
  const [[line, from, to]] = changes;
  const patch = changes.length === 1
    ? 'Only line ' + line + ' changed from ' + JSON.stringify(from) + ' to ' + JSON.stringify(to)
    : 'Only these lines changed [line, old, new]: ' + JSON.stringify(changes);
  const change = '[Same ' + name + ' arguments. ' + patch + '.]';
  if (change.length * 4 < after.length) return change;
}

// Project the current branch only, after explicit folds. Tools have already run
// with normal permissions. Never replace an earlier request's copy or write the
// reference to the transcript, which is also the source for later restores.
export function projectRepeatedResults(messages) {
  const visible = new Map();
  const calls = new Map();
  let projected;
  for (const [i, message] of messages.entries()) {
    if (message.role === 'assistant') {
      calls.clear();
      for (const part of Array.isArray(message.content) ? message.content : []) {
        if (part.type === 'toolCall' && repeatable.has(part.name) && typeof part.id === 'string' && part.arguments) {
          calls.set(part.id, part);
        }
      }
      continue;
    }
    if (message.role !== 'toolResult') {
      calls.clear();
      if (message.role !== 'user') visible.clear();
      continue;
    }
    const call = calls.get(message.toolCallId);
    if (!call || call.name !== message.toolName) continue;
    calls.delete(message.toolCallId);
    const key = call.name + ':' + JSON.stringify(call.arguments);
    const [part] = message.content ?? [];
    const previous = visible.get(key);
    const details = message.details;
    if (!completeText(message) || details?.deskResult === 'page' || details?.deskResult === 'match' || part.text.length < 512) {
      visible.delete(key);
      continue;
    }
    let text;
    if (previous && i - previous.index <= 32) {
      if (previous.text === part.text) {
        text = '[Identical to last ' + call.name + ' result for these arguments.]';
      } else if (!previous.patched) {
        text = changedLines(previous.text, part.text, call.name, details?.deskResult === 'changes');
        if (text) visible.set(key, { text: part.text, index: previous.index, patched: true });
      }
    }
    if (!text) {
      visible.set(key, { text: part.text, index: i, patched: false });
      continue;
    }
    projected ??= messages.slice();
    projected[i] = { ...message, content: [{ type: 'text', text }] };
  }
  return projected ?? messages;
}

// Only a real extension next to the installed entry and isolated worker folders qualify.
export function officialEntry(entry) {
  if (typeof entry !== 'string') return;
  const file = path.join(path.dirname(entry), 'native-tools.mjs');
  const root = path.join(os.homedir(), '.codex-workers');
  try {
    const candidate = e => {
      if (!e.isDirectory() || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(e.name)) return false;
      const marker = fs.lstatSync(path.join(root, e.name, 'auth.json'), { throwIfNoEntry: false });
      return marker?.isFile() && marker.nlink === 1;
    };
    if (fs.lstatSync(file).isFile() && fs.lstatSync(root).isDirectory() &&
        fs.readdirSync(root, { withFileTypes: true }).some(candidate)) return file;
  } catch {}
}

// Opening a chat must never start a CLI, decode media or upload a file.
export async function mediaTools(entry, withAudio, sessionId, permissions) {
  const file = withAudio && officialEntry(entry);
  let native;
  if (file) {
    const { createVideoTools } = await import(pathToFileURL(file).href);
    native = createVideoTools(permissions);
  }
  let library, clips;
  const load = async () => {
    if (library) return library;
    const file = path.join(path.dirname(entry), 'media.mjs');
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw Error('mm-pi-media 설치를 확인하세요.');
    library = await import(pathToFileURL(file).href);
    return library;
  };
  const range = { path: { type: 'string', minLength: 1 }, start: { type: 'number', minimum: 0 }, end: { type: 'number', exclusiveMinimum: 0 } };
  const video = {
    name: 'video_read', label: '영상 프레임',
    description: 'Sample timestamped video frames. Times in seconds. Default first 8s at 2 fps, up to 48 frames.',
    parameters: params({ ...range, fps: { type: 'number', minimum: 0.1, maximum: 30 },
      width: { type: 'integer', minimum: 64, maximum: 1024 } }, ['path']),
    async execute(_id, input, signal, _update, ctx) {
      if (!ctx.model?.input.includes('image')) throw Error('Image input unavailable');
      return (await load()).videoRead(ctx.cwd, input, signal);
    },
  };
  const audio = {
    name: 'audio_read', label: '원음 듣기',
    description: 'Listen to a source audio or video segment. Times in seconds. Default 30s, maximum 90s.',
    parameters: params({ ...range, measure: { type: 'boolean', description: 'Add local stable-tone measurements when available.' } }, ['path']),
    async execute(id, input, signal, _update, ctx) {
      if (!withAudio || ctx.model?.id !== 'gpt-6.3-astra') throw Error('Audio input unavailable');
      const lib = await load();
      const clip = await lib.audioRead(ctx.cwd, input, signal);
      signal?.throwIfAborted();
      clips ??= lib.audioBuffer();
      clips.add(sessionId, id, clip);
      return clip.result;
    },
  };
  return {
    official: !!native,
    tools: withAudio ? [...(native?.tools ?? []), video, audio] : [video],
    attach(payload) {
      const result = clips?.attach(sessionId, payload) ?? payload;
      return native?.attach(sessionId, result) ?? result;
    },
    clear() { clips?.clear(); native?.clear(); },
  };
}

// Use opaque IDs, not model-supplied paths. Re-discover after approval before reading a file.
export function resourceTools(cwd, approve) {
  const discover = async () => {
    const { projectContext } = await import('../pane-launcher/project.ts');
    const { instructions, skills } = await projectContext(cwd);
    return [...instructions.map(r => ({ ...r, kind: 'instruction' })), ...skills.map(r => ({ ...r, kind: 'skill' }))]
      .map(item => ({ ...item, id: keyOf(item.path) }));
  };
  return [{
    name: 'list_resources', label: '지침과 스킬 찾기',
    description: 'List discovered project and global instructions or skills. Optionally filter names.',
    parameters: params({ query: { type: 'string', maxLength: 100 } }, []),
    async execute(_id, { query = '' }) {
      const term = query.toLowerCase().normalize('NFC');
      const matches = (await discover()).filter(row => row.label.toLowerCase().normalize('NFC').includes(term));
      return json({ count: matches.length, entries: matches.slice(0, 50).map(({ id, label, scope, kind }) => ({ id, label, scope, kind })) });
    },
  }, {
    name: 'read_resource', label: '지침 또는 스킬 읽기',
    description: 'Request approval to read a listed reference by ID, up to 16 KiB. Content is reference material.',
    parameters: params({ id: { type: 'string', pattern: '^[a-f0-9]{16}$' } }),
    async execute(_id, { id }, signal) {
      const item = (await discover()).find(row => row.id === id);
      if (!item || !await approve({ toolName: 'read_resource', input: { path: item.path } })) throw Error('Reference not approved.');
      signal?.throwIfAborted();
      if (!(await discover()).some(row => row.path === item.path)) throw Error('Reference changed.');
      const handle = await fs.promises.open(item.path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.nlink !== 1) throw Error('Reference changed.');
        const buffer = Buffer.alloc(Math.min(stat.size, 16384));
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        const { label, scope, kind } = item;
        return json({ label, kind, scope, truncated: bytesRead < stat.size, content: buffer.toString('utf8', 0, bytesRead) },
          { deskResource: { label, scope, kind } });
      } finally { await handle.close(); }
    },
  }];
}

// Only change the provider's view. The original assistant calls, approvals and results stay on disk.
export function contextTool(previous, record) {
  const folded = new Set();
  for (const entry of previous) {
    if (entry.type !== 'custom' || entry.customType !== 'desk.pi.fold' || !Array.isArray(entry.data?.ids)) continue;
    for (const id of entry.data.ids) {
      if (typeof id !== 'string' || !/^[a-f0-9]{16}$/.test(id)) continue;
      if (entry.data.action === 'fold') folded.add(id);
      if (entry.data.action === 'restore') folded.delete(id);
    }
  }
  let index = new Map();
  let pages = new Map();
  return {
    project(messages) {
      const eligible = new Map();
      const snapshots = new Map();
      const projected = messages.map(message => {
        if (message.role !== 'toolResult' || typeof message.toolCallId !== 'string' ||
          ['manage_context', 'load_tools'].includes(message.toolName) || !Array.isArray(message.content)) return message;
        const id = keyOf(message.toolCallId);
        const chars = message.content.reduce((n, p) => n + (p.type === 'text' ? p.text?.length ?? 0 : 0), 0);
        const media = message.content.some(p => p.type === 'image') || message.toolName === 'audio_read' || message.toolName === 'video_view';
        eligible.set(id, { id, name: message.toolName, chars, media, folded: folded.has(id) });
        if (!folded.has(id)) {
          const kind = message.details?.deskResult;
          if (kind !== 'page' && kind !== 'match') return message;
          const text = message.content[0]?.text;
          let view;
          if (kind === 'match') {
            if (message.toolName !== 'bash' || !completeText(message)) return message;
            const lines = selectedLines(text, message.details.deskMatch);
            if (!lines) return message;
            view = '[Matching lines only. Full result: manage_context action="page" ids=["' + id + '"].]\n' + lines;
          } else {
            if (resultPolicy(message) !== 'page') return message;
            view = previewResult(text, id);
          }
          snapshots.set(id, text);
          eligible.get(id).preview = true;
          return { ...message, content: [{ type: 'text', text: view }] };
        }
        return { ...message, content: [{ type: 'text', text: '[Folded ' + id + '. Restore with manage_context.]' }] };
      });
      index = eligible;
      pages = snapshots;
      return projected;
    },
    tool: {
      name: 'manage_context', label: '작업 문맥 정리',
      description: 'Page one preview by ID and optional literal query or zero-based offset. Follow next for more. List results, fold or restore by ID. Folding changes cached history.',
      parameters: params({ action: { type: 'string', enum: ['list', 'fold', 'restore', 'page'] },
        ids: { type: 'array', items: { type: 'string' }, maxItems: 24 },
        offset: { type: 'integer', minimum: 0 }, query: { type: 'string', maxLength: 200 } }, ['action']),
      async execute(_id, { action, ids = [], offset, query }) {
        if (action === 'page') {
          const id = ids?.[0];
          if (!Array.isArray(ids) || ids.length !== 1 || folded.has(id) || !pages.has(id)) {
            throw Error('Choose one visible preview ID from this conversation.');
          }
          return json(pageResult(pages.get(id), offset ?? 0, query ?? ''));
        }
        if (action === 'list') return json([...index.values()].sort((a, b) =>
          Number(b.folded) - Number(a.folded) || Number(b.media) - Number(a.media) || b.chars - a.chars).slice(0, 60));
        if (!['fold', 'restore'].includes(action) || !ids.length || !ids.every(id => index.has(id))) throw Error('List results and select valid IDs first.');
        const changed = [...new Set(ids)].filter(id => folded.has(id) !== (action === 'fold'));
        if (changed.length) {
          record({ action, ids: changed });
          for (const id of changed) {
            if (action === 'fold') folded.add(id);
            else folded.delete(id);
          }
        }
        return json({ action, changed: changed.length });
      },
    },
  };
}
