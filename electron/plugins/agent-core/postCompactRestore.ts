export interface PostCompactState {
  recentFiles: { path: string; timestamp: number }[];
  goal?: string;
  plan?: string;
  lastDecision?: string;
  unfinished?: string[];
}

type Intent = Omit<PostCompactState, 'recentFiles'>;
const FILE_TOOLS = new Set([
  'read', 'edit', 'write', 'multiedit', 'readfile', 'editfile', 'writefile', 'viewfile',
  'writetofile', 'replacefilecontent', 'multireplacefilecontent', 'notebookedit',
]);

// These hints may be reintroduced into the same session, not logs or persisted history.
function hint(value: unknown, max = 512): string {
  return typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max)
    : '';
}

function recent(files: PostCompactState['recentFiles']): PostCompactState['recentFiles'] {
  const seen = new Set<string>();
  const result: PostCompactState['recentFiles'] = [];
  for (const { path, timestamp } of [...files].sort((a, b) => b.timestamp - a.timestamp)) {
    if (!path || seen.has(path) || !Number.isFinite(timestamp)) continue;
    seen.add(path);
    result.push({ path, timestamp });
    if (result.length === 5) break;
  }
  return result;
}

/** In memory, one instance per session; never reads files or records tool bodies. */
export class PostCompactRestoreTracker {
  private files: PostCompactState['recentFiles'] = [];
  private intent: Intent = {};

  recordFile(path: string, timestamp = Date.now()): void {
    if (typeof path !== 'string' || !path.trim() || path.length > 4096 || /[\u0000-\u001f]/.test(path)) return;
    this.files = recent([{ path, timestamp }, ...this.files]);
  }

  recordTool(name: string, input: unknown, timestamp = Date.now()): void {
    if (!input || typeof input !== 'object') return;
    const fields = input as Record<string, unknown>;
    const tool = name.toLowerCase().replace(/[_-]/g, '');
    if (FILE_TOOLS.has(tool)) {
      const path = fields.file_path ?? fields.filePath ?? fields.path ?? fields.AbsolutePath ??
        fields.TargetFile ?? fields.target_file ?? fields.notebook_path;
      if (typeof path === 'string') this.recordFile(path, timestamp);
    } else if (tool === 'todowrite' || tool === 'updateplan') {
      const items = fields.todos ?? fields.plan;
      if (!Array.isArray(items)) return;
      const unfinished: string[] = [];
      for (const item of items) {
        if (!item || item.status === 'completed' || item.status === 'cancelled') continue;
        const text = hint(item.content ?? item.step, 200);
        if (text) unfinished.push(text);
        if (unfinished.length === 8) break;
      }
      this.update({ unfinished });
    }
  }

  update(changes: Intent): void {
    for (const key of ['goal', 'plan', 'lastDecision'] as const) {
      if (!(key in changes)) continue;
      const value = hint(changes[key]);
      if (key === 'goal' && /^(?:ㅇ+|응|네|예|알겠어|했다|했어|완료|ok(?:ay)?|yes|done)[.!?… ]*$/iu.test(value)) continue;
      this.intent[key] = value || undefined;
    }
    if ('unfinished' in changes) {
      this.intent.unfinished = changes.unfinished?.slice(0, 8).map(s => hint(s, 200)).filter(Boolean);
    }
  }

  snapshot(): PostCompactState {
    const snapshot: PostCompactState = { ...this.intent, recentFiles: this.files.map(file => ({ ...file })) };
    if (this.intent.unfinished) snapshot.unfinished = [...this.intent.unfinished];
    return snapshot;
  }

  clear(): void {
    this.files = [];
    this.intent = {};
  }
}

export function buildPostCompactContext(state: PostCompactState): string {
  const files = recent(state.recentFiles).map(file => hint(file.path, 512)).filter(Boolean);
  const unfinished = state.unfinished?.slice(0, 8).map(item => hint(item, 200)).filter(Boolean);
  const hints = {
    goal: hint(state.goal) || undefined,
    plan: hint(state.plan) || undefined,
    lastDecision: hint(state.lastDecision) || undefined,
    unfinished: unfinished?.length ? unfinished : undefined,
    recentFiles: files.length ? files : undefined,
  };
  if (!Object.values(hints).some(Boolean)) return '';
  return JSON.stringify(hints);
}

export function buildStructuredCompactPrompt(state: PostCompactState): string {
  const instructions = 'Preserve the active goal and plan, constraints, last decision, unfinished steps, ' +
    'verification results and recent file paths. Omit secrets and raw tool output.';
  return [instructions, buildPostCompactContext(state)].filter(Boolean).join(' ');
}
