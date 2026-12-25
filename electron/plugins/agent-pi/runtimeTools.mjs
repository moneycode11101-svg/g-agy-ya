import { collapseCarriageReturns } from './oppiPlumbing.mjs';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { completeText, logSummary, errorResultPolicy, previewErrorResult, pageResult, previewResult, resultPolicy, selectedLines } from './resultPages.mjs';

const json = (data, details = {}) => ({ content: [{ type: 'text', text: JSON.stringify(data) }], details });
const params = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });
const keyOf = value => createHash('sha256').update(value).digest('hex').slice(0, 16);

const repeatable = new Set(['read', 'ls', 'find', 'grep', 'bash']);

// The first full result stays in place. State exact old and new values and
// re-anchor on the next edit instead of asking the model to apply patch chains.
export function changedLines(before, after, name, sparse) {
  if (name === 'bash') {
    before = collapseCarriageReturns(before);
    after = collapseCarriageReturns(after);
  } else if (before.includes('\r') || after.includes('\r')) return;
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

// Only SDK metadata can name a log, never the path printed in shell output.
function readErrorLog(file) {
  if (typeof file !== 'string' || !file) return;
  let fd;
  try {
    const tmpDir = fs.realpathSync(os.tmpdir());
    const dir = fs.realpathSync(path.dirname(file));
    const base = path.basename(file);
    if (dir !== tmpDir || !/^pi-(?:bash|output|shell)-[a-zA-Z0-9._-]+\.log$/.test(base)) return;
    fd = fs.openSync(path.join(tmpDir, base), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > 2 * 1024 * 1024) return;
    const bytes = Buffer.alloc(stat.size);
    for (let pos = 0; pos < bytes.length;) {
      const n = fs.readSync(fd, bytes, pos, bytes.length - pos, pos);
      if (!n) return;
      pos += n;
    }
    if (fs.fstatSync(fd).size === bytes.length) return bytes.toString('utf8');
  } catch {
    // SDK temporary files may already have been removed.
  } finally {
    if (fd != null) fs.closeSync(fd);
  }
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
          if (!['page', 'match', 'error'].includes(kind)) return message;
          let text = message.content[0]?.text;
          let view;
          if (kind === 'error') {
            if (errorResultPolicy(message) !== 'error') return message;
            const details = message.details;
            const full = readErrorLog(details.fullOutputPath);
            const partial = full == null && Boolean(details.fullOutputPath || details.fullOutputError ||
              details.truncation || details.linesTruncated || details.deskPartial || message.structuredContent?.truncated ||
              /\[Showing last |\bFull output:/i.test(text));
            text = full ?? text;
            eligible.get(id).chars = text.length;
            view = previewErrorResult(text, id, { partial });
          } else if (kind === 'match') {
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

const logLimit = 8 * 1024 * 1024;
const truncationNotice = Buffer.from('\n[Log truncated at 8 MiB]\n');

function groupAlive(pgid) {
  if (!pgid) return false;
  try { process.kill(-pgid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

function signalGroup(pgid, signal) {
  try { process.kill(-pgid, signal); } catch {}
}

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

export function jobTools(cwd, env = process.env) {
  const jobs = new Map();
  const completed = [];
  const escalations = new Map();
  const timeout = { type: 'number', exclusiveMinimum: 0, maximum: 86400 };
  let disposed = false;

  function remove(job) {
    fs.rmSync(path.dirname(job.logPath), { recursive: true, force: true });
    jobs.delete(job.jobId);
  }
  const run = {
    name: 'run_job', label: 'Background command',
    description: 'Start an independent shell command (up to four concurrent). Use wait_jobs instead of polling.',
    parameters: params({ command: { type: 'string', minLength: 1 }, label: { type: 'string' }, timeoutSec: { ...timeout, maximum: 1800, default: 600 } }, ['command']),
    async execute(_, { command, label, timeoutSec }) {
      if (disposed || [...jobs.values()].filter(j => j.status === 'running').length >= 4) throw Error('No available job slot.');
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pi-job-'));
      const jobId = path.basename(dir);
      const logPath = path.join(dir, 'output.log');
      let fd, child;
      try {
        fd = fs.openSync(logPath, 'wx+', 0o600);
        const shell = process.platform === 'win32' ? 'bash' : fs.existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
        child = spawn(shell, ['-c', command], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch (error) {
        if (fd != null) fs.closeSync(fd);
        fs.rmSync(dir, { recursive: true, force: true });
        throw error;
      }
      const started = Date.now();
      const pgid = child.pid;
      let stopped, failure, written = 0, fdClosed = false;
      const closeFd = () => {
        if (fdClosed) return;
        fdClosed = true;
        try { fs.closeSync(fd); } catch {}
      };
      const job = {
        jobId, pgid, label, logPath, started, status: 'running', exitCode: null, summary: '', logTruncated: false,
        closeFd,
        destroyStreams: () => { child.stdout?.destroy(); child.stderr?.destroy(); },
      };
      jobs.set(jobId, job);
      job.stop = reason => {
        if (job.status === 'running') stopped ??= reason;
        clearTimeout(timer);
        if (!groupAlive(job.pgid) || escalations.has(pgid)) return;
        signalGroup(pgid, 'SIGTERM');
        escalations.set(pgid, setTimeout(() => {
          escalations.delete(pgid);
          if (groupAlive(pgid)) signalGroup(pgid, 'SIGKILL');
          job.pgid = undefined;
        }, 1000).unref());
      };
      const seconds = Number.isFinite(timeoutSec) && timeoutSec > 0 ? Math.min(timeoutSec, 1800) : 600;
      const timer = setTimeout(() => job.stop('timed_out'), seconds * 1000);
      const write = chunk => {
        for (let offset = 0; offset < chunk.length;) {
          const count = fs.writeSync(fd, chunk, offset, chunk.length - offset, written);
          offset += count;
          written += count;
        }
      };
      // Compact in bytes before enforcing the disk limit. A CR at a pipe
      // boundary may still be the first half of CRLF in the next chunk.
      let lineStart = 0, pendingCR = false;
      const compact = chunk => {
        if (!pendingCR && !chunk.includes(13)) {
          const newline = chunk.lastIndexOf(10);
          if (newline >= 0) lineStart = written + newline + 1;
          return chunk;
        }
        let size = 0;
        for (const byte of chunk) {
          if (pendingCR && byte !== 10) {
            if (lineStart < written) written = lineStart;
            size = lineStart - written;
          }
          pendingCR = byte === 13;
          if (!pendingCR) chunk[size++] = byte;
          if (byte === 10) lineStart = written + size;
        }
        return chunk.subarray(0, size);
      };
      const capture = chunk => {
        if (job.logTruncated || failure) return;
        try {
          chunk = compact(chunk);
          const remaining = logLimit - written;
          if (chunk.length <= remaining) return write(chunk);
          write(chunk.subarray(0, remaining));
          job.logTruncated = true;
          fs.writeSync(fd, truncationNotice, 0, truncationNotice.length, logLimit - truncationNotice.length);
        } catch (error) { failure = error; }
      };
      for (const pipe of [child.stdout, child.stderr]) {
        pipe.on('data', capture);
        pipe.on('error', error => { failure ??= error; });
      }
      job.done = new Promise(resolve => {
        child.once('error', error => {
          failure = error;
          if (!pgid) remove(job);
        });
        // close, unlike exit, waits for both output pipes to drain.
        child.once('close', code => {
          // A background descendant may have redirected both pipes and outlived bash.
          if (groupAlive(pgid)) {
            timer.unref();
          } else {
            job.pgid = undefined;
            clearTimeout(timer);
            clearTimeout(escalations.get(pgid));
            escalations.delete(pgid);
          }
          job.elapsedMs = Date.now() - started;
          job.exitCode = code;
          try {
            if (pendingCR && !job.logTruncated) written = lineStart;
            fs.ftruncateSync(fd, written);
            const output = logSummary();
            const buffer = Buffer.alloc(65536);
            const decoder = new TextDecoder();
            for (let pos = 0; pos < written;) {
              const n = fs.readSync(fd, buffer, 0, buffer.length, pos);
              if (!n) break;
              output.append(decoder.decode(buffer.subarray(0, n), { stream: true }));
              pos += n;
            }
            output.append(decoder.decode());
            job.summary = failure?.message ?? output.render();
          } catch (err) {
            failure = err;
            job.summary = err.message;
          } finally {
            closeFd();
            job.status = stopped ?? (!failure && code === 0 ? 'succeeded' : 'failed');
            if (pgid && !disposed) {
              completed.push(job);
              if (completed.length > 32) {
                const oldest = completed.shift();
                oldest.stop('cancelled');
                remove(oldest);
              }
            }
            resolve();
          }
        });
      });
      if (!pgid) {
        await job.done;
        throw failure ?? Error('Failed to spawn job.');
      }
      return json({ jobId, pid: child.pid, status: job.status, logPath });
    },
  };
  const wait = {
    name: 'wait_jobs', label: 'Wait for jobs',
    description: 'Wait for all or any listed jobs. A wait timeout returns current states without stopping jobs. Captured output is at logPath (8 MiB limit; last 32 completed jobs).',
    parameters: params({ ids: { type: 'array', minItems: 1, items: { type: 'string' } },
      mode: { type: 'string', enum: ['all', 'any'] }, timeoutSec: timeout }, ['ids']),
    async execute(_, { ids, mode = 'all', timeoutSec }, signal) {
      const selected = ids.map(id => jobs.get(id));
      if (!selected.length || selected.some(j => !j)) throw Error('Unknown job ID.');
      const pending = selected.map(j => j.done);
      const ready = mode === 'any' ? Promise.race(pending) : Promise.all(pending);
      let timer, abort, timedOut = false;
      try {
        await Promise.race([ready, new Promise((resolve, reject) => {
          if (timeoutSec) timer = setTimeout(() => { timedOut = true; resolve(); }, timeoutSec * 1000);
          abort = () => reject(Error('Wait cancelled.'));
          if (signal?.aborted) abort();
          else signal?.addEventListener('abort', abort, { once: true });
        })]);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
      }
      return json(selected.filter(j => timedOut || j.status !== 'running').map(({ done, stop, started, pgid, closeFd: _c, destroyStreams: _d, ...result }) =>
        ({ ...result, elapsedMs: result.elapsedMs ?? Date.now() - started })));
    },
  };
  return {
    tools: [run, wait],
    async dispose() {
      disposed = true;
      const all = [...jobs.values()];
      for (const job of all) job.stop('cancelled');
      // Include any evicted jobs still in their TERM grace period.
      const groups = [...escalations.keys()];
      const alive = () => groups.some(groupAlive);
      if (alive()) await delay(100);
      for (const pgid of groups) {
        clearTimeout(escalations.get(pgid));
        escalations.delete(pgid);
        if (groupAlive(pgid)) signalGroup(pgid, 'SIGKILL');
      }
      await Promise.race([Promise.all(all.map(job => job.done)), delay(1500)]);
      for (const job of all) job.destroyStreams?.();
      await Promise.race([Promise.all(all.map(job => job.done)), delay(200)]);
      for (const job of all) job.closeFd?.();
      for (let i = 0; i < 50 && alive(); i++) await delay(10);
      for (const job of all) remove(job);
      completed.length = 0;
    },
  };
}
