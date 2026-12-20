import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChatMode } from '../../../src/shared/types';
import {
  DEFAULT_WORKFLOW_BODY,
  ROUTE_SLOT_META,
  formatModelEntryLabel,
  type RouteSlotConfig,
  type RouteSlotId,
  type WorkflowRuleItem,
} from '../../../src/plugins/workflow-hub/workflowTypes';

const VALID_WORKFLOW_MODES: ReadonlySet<string> = new Set(['turbo', 'auto', 'accept-edits', 'plan', 'strict']);

export const SAFE_WORKFLOW_ID_RE = /^[a-z0-9][a-z0-9_-]*$/i;

export function resolveGeminiWorkflowsDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir()
): string {
  const customRoot = env.AGY_GEMINI_DIR?.trim();
  if (customRoot) {
    const direct = path.join(customRoot, 'workflows');
    if (fs.existsSync(direct)) return direct;
    return path.join(customRoot, 'config', 'workflows');
  }
  return path.join(homeDir, '.gemini', 'config', 'workflows');
}

function unquoteYaml(raw: string): string {
  const t = raw.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim();
  }
  return t;
}

function quoteYaml(raw: string): string {
  const cleaned = raw.replace(/\r?\n/g, ' ').trim();
  if (!cleaned) return '""';
  if (/[:#"'[\]{},&*?|>!%@`]|^\s|\s$/.test(cleaned)) {
    return `"${cleaned.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return cleaned;
}

export function slugifyWorkflowId(rawId: string | undefined, name: string): string {
  const candidate = (rawId ?? '').trim();
  if (candidate && SAFE_WORKFLOW_ID_RE.test(candidate)) {
    return candidate.toLowerCase();
  }
  const ascii = name
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  if (ascii && SAFE_WORKFLOW_ID_RE.test(ascii) && ascii !== 'default') {
    return ascii;
  }
  return `wf-${Date.now().toString(36)}`;
}

function parseAddDirs(raw: string): string[] {
  if (raw.startsWith('[')) {
    try {
      const dirs: unknown = JSON.parse(raw);
      if (Array.isArray(dirs) && dirs.every(dir => typeof dir === 'string')) {
        return dirs.map(dir => dir.trim()).filter(Boolean);
      }
    } catch {
      // Never reinterpret a malformed array as a legacy comma-separated list.
    }
    return [];
  }

  const dirs: string[] = [];
  const token = /\s*((?:"(?:[^"\\]|\\.)*"|'[^']*')\s*|[^\s,'"][^,'"]*)(,|$)/y;
  while (token.lastIndex < raw.length) {
    const match = token.exec(raw);
    if (!match) return [];
    const dir = unquoteYaml(match[1]);
    if (!dir || (match[2] && token.lastIndex === raw.length)) return [];
    dirs.push(dir);
  }
  return dirs;
}

export function parseWorkflowMarkdown(
  raw: string,
  fallbackId: string,
  sourcePath?: string
): WorkflowRuleItem | null {
  if (!SAFE_WORKFLOW_ID_RE.test(fallbackId)) return null;
  const id = fallbackId.toLowerCase();

  let body = raw;
  const fm = new Map<string, string>();
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (match) {
    body = raw.slice(match[0].length);
    for (const line of match[1].split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const kv = trimmed.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
      if (!kv) continue;
      const key = kv[1].toLowerCase();
      fm.set(key, key === 'adddirs' || key === 'add_dirs' ? kv[2] : unquoteYaml(kv[2]));
    }
  }

  const name = fm.get('name')?.trim() || (id === 'default' ? 'Default' : id);
  const description = fm.get('description')?.trim() || '';
  const cwd = fm.get('cwd')?.trim() || undefined;
  const rawAddDirs = fm.get('adddirs')?.trim() || fm.get('add_dirs')?.trim() || '';
  const addDirs = parseAddDirs(rawAddDirs);
  const rawMode = fm.get('mode')?.trim().toLowerCase() || '';
  const mode: ChatMode | undefined = VALID_WORKFLOW_MODES.has(rawMode) ? (rawMode as ChatMode) : undefined;

  const routes: Partial<Record<RouteSlotId, RouteSlotConfig>> = {};
  const agents = new Map<string, RouteSlotConfig>();
  for (const [key, value] of fm) {
    if (['name', 'description', 'cwd', 'adddirs', 'add_dirs', 'mode'].includes(key)) continue;
    const disabled = /^(?:off|disabled)(?:\s*:|$)/i;
    const models = value.replace(disabled, '').split(',').flatMap((part, index) => {
      const slash = part.indexOf('/');
      const adapterId = part.slice(0, slash).trim();
      const model = part.slice(slash + 1).trim();
      if (slash < 1 || !adapterId || !model) return [];
      const entry = { id: `m_${key}_${index + 1}`, adapterId, model };
      return [{ ...entry, label: formatModelEntryLabel(entry) }];
    });
    const slot = { enabled: !disabled.test(value), models };
    if (Object.hasOwn(ROUTE_SLOT_META, key)) routes[key as RouteSlotId] = slot;
    else agents.set(key, slot);
  }

  return {
    id,
    name,
    description,
    ...(Object.keys(routes).length ? { routes } : {}),
    ...(agents.size ? { agents: Object.fromEntries(agents) } : {}),
    ...(cwd ? { cwd } : {}),
    ...(addDirs?.length ? { addDirs } : {}),
    ...(mode ? { mode } : {}),
    body: body.replace(/^\r?\n/, ''),
    isDefault: id === 'default',
    ...(sourcePath ? { sourcePath } : {}),
  };
}

type WorkflowFileInput = Pick<WorkflowRuleItem, 'routes' | 'agents' | 'addDirs' | 'mode'> & {
  name: string;
  description?: string;
  cwd?: string;
  body: string;
};

export function serializeWorkflowMarkdown(rule: WorkflowFileInput): string {
  const lines = ['---', `name: ${quoteYaml(rule.name)}`];
  if (rule.description?.trim()) {
    lines.push(`description: ${quoteYaml(rule.description)}`);
  }
  if (rule.cwd?.trim()) {
    lines.push(`cwd: ${quoteYaml(rule.cwd)}`);
  }
  const cleanAddDirs = (rule.addDirs ?? []).map((d) => d.trim()).filter(Boolean);
  if (cleanAddDirs.length > 0) {
    lines.push(`addDirs: ${JSON.stringify(cleanAddDirs)}`);
  }
  if (rule.mode && VALID_WORKFLOW_MODES.has(rule.mode)) {
    lines.push(`mode: ${rule.mode}`);
  }
  for (const group of [rule.routes, rule.agents]) {
    if (!group) continue;
    for (const [key, slot] of Object.entries(group)) {
      if (!slot || (!slot.enabled && !slot.models.length) || !/^[A-Za-z0-9_-]+$/.test(key)) continue;
      const chain = slot.models.map(({ adapterId, model }) => `${adapterId}/${model}`).join(', ');
      lines.push(`${key}: ${slot.enabled ? '' : 'off: '}${chain}`.replace(/[\r\n]/g, ' ').trimEnd());
    }
  }
  lines.push('---', '');
  return `${lines.join('\n')}${rule.body.trimEnd()}\n`;
}

export function ensureDefaultWorkflowFile(dir = resolveGeminiWorkflowsDir()): void {
  fs.mkdirSync(dir, { recursive: true });
  const defaultPath = path.join(dir, 'default.md');
  if (!fs.existsSync(defaultPath)) {
    const content = serializeWorkflowMarkdown({
      name: 'Default',
      description: 'Handle tasks as requested.',
      body: DEFAULT_WORKFLOW_BODY,
    });
    fs.writeFileSync(defaultPath, content, 'utf-8');
  }
}

export function listWorkflowFiles(dir = resolveGeminiWorkflowsDir()): WorkflowRuleItem[] {
  ensureDefaultWorkflowFile(dir);
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(dir).filter((f) => f.endsWith('.md'));
  } catch {
    return [];
  }

  const items: WorkflowRuleItem[] = [];
  for (const file of entries) {
    const id = file.slice(0, -3);
    if (!SAFE_WORKFLOW_ID_RE.test(id)) continue;
    const fullPath = path.join(dir, file);
    try {
      const stat = fs.statSync(fullPath);
      if (!stat.isFile()) continue;
      const raw = fs.readFileSync(fullPath, 'utf-8');
      const parsed = parseWorkflowMarkdown(raw, id, fullPath);
      if (parsed) items.push(parsed);
    } catch {
      // skip unreadable file
    }
  }

  items.sort((a, b) => {
    if (a.id === 'default') return -1;
    if (b.id === 'default') return 1;
    return a.name.localeCompare(b.name, 'ko');
  });
  return items;
}

export function readWorkflowFile(
  id: string,
  dir = resolveGeminiWorkflowsDir()
): WorkflowRuleItem | null {
  const cleanId = id.trim().toLowerCase();
  if (!cleanId || !SAFE_WORKFLOW_ID_RE.test(cleanId)) return null;
  ensureDefaultWorkflowFile(dir);
  const fullPath = path.join(dir, `${cleanId}.md`);
  if (!fs.existsSync(fullPath)) return null;
  try {
    const raw = fs.readFileSync(fullPath, 'utf-8');
    return parseWorkflowMarkdown(raw, cleanId, fullPath);
  } catch {
    return null;
  }
}

export function saveWorkflowFile(
  input: WorkflowFileInput & { id?: string },
  dir = resolveGeminiWorkflowsDir()
): { ok: boolean; rule?: WorkflowRuleItem; error?: string } {
  const name = input.name?.trim();
  const body = input.body ?? '';
  if (!name) return { ok: false, error: '워크플로우 이름을 입력하세요.' };
  if (!body.trim()) return { ok: false, error: 'WORKFLOW.md 본문을 입력하세요.' };

  fs.mkdirSync(dir, { recursive: true });
  const id = slugifyWorkflowId(input.id, name);
  const fullPath = path.join(dir, `${id}.md`);
  const content = serializeWorkflowMarkdown({
    name,
    description: input.description ?? '',
    routes: input.routes,
    agents: input.agents,
    cwd: input.cwd?.trim() || undefined,
    addDirs: input.addDirs,
    mode: input.mode,
    body,
  });

  try {
    fs.writeFileSync(fullPath, content, 'utf-8');
    const saved = parseWorkflowMarkdown(content, id, fullPath);
    return saved ? { ok: true, rule: saved } : { ok: false, error: '워크플로우 파싱 실패' };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

export function deleteWorkflowFile(
  id: string,
  dir = resolveGeminiWorkflowsDir()
): { ok: boolean; error?: string } {
  const cleanId = id.trim().toLowerCase();
  if (!cleanId || !SAFE_WORKFLOW_ID_RE.test(cleanId)) {
    return { ok: false, error: '올바르지 않은 워크플로우 ID입니다.' };
  }
  if (cleanId === 'default') {
    return { ok: false, error: 'Default 워크플로우는 삭제할 수 없습니다.' };
  }
  const fullPath = path.join(dir, `${cleanId}.md`);
  try {
    if (fs.existsSync(fullPath)) {
      fs.unlinkSync(fullPath);
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

export interface WorkflowRunLogEntry {
  readonly ts: number;
  readonly workflowId: string;
  readonly taskId: string;
  readonly parentSessionId: string;
  readonly title: string;
  readonly role: string;
  readonly adapterId: string;
  readonly model: string;
  readonly provenance?: string;
  readonly fallbackUsed: boolean;
  readonly status: string;
  readonly durationMs: number;
  readonly toolCallCount: number;
  readonly planOnlyContinuations: number;
  readonly error?: string | null;
}

export function appendWorkflowRunLog(
  entry: WorkflowRunLogEntry,
  dir = resolveGeminiWorkflowsDir()
): void {
  const wfId = (entry.workflowId || 'default').trim().toLowerCase();
  if (!SAFE_WORKFLOW_ID_RE.test(wfId)) return;
  const runsDir = path.join(dir, '.runs');
  try {
    fs.mkdirSync(runsDir, { recursive: true });
    const filePath = path.join(runsDir, `${wfId}.jsonl`);
    fs.appendFileSync(filePath, `${JSON.stringify(entry)}\n`, 'utf-8');
  } catch {
    // non-fatal telemetry write
  }
}

export function listWorkflowRunLogs(
  workflowId?: string,
  limit = 40,
  dir = resolveGeminiWorkflowsDir(),
  parentSessionId?: string
): WorkflowRunLogEntry[] {
  const runsDir = path.join(dir, '.runs');
  if (!fs.existsSync(runsDir)) return [];

  const files: string[] = [];
  if (workflowId && SAFE_WORKFLOW_ID_RE.test(workflowId.trim())) {
    const target = path.join(runsDir, `${workflowId.trim().toLowerCase()}.jsonl`);
    if (fs.existsSync(target)) files.push(target);
  } else {
    try {
      for (const f of fs.readdirSync(runsDir)) {
        if (f.endsWith('.jsonl')) files.push(path.join(runsDir, f));
      }
    } catch {
      return [];
    }
  }

  const out: WorkflowRunLogEntry[] = [];
  const filterParent = parentSessionId?.trim() || '';
  for (const file of files) {
    try {
      const lines = fs.readFileSync(file, 'utf-8').split(/\r?\n/).filter(Boolean);
      const slice = filterParent ? lines : lines.slice(-limit);
      for (const line of slice) {
        const parsed = JSON.parse(line) as WorkflowRunLogEntry;
        if (!parsed || typeof parsed.taskId !== 'string') continue;
        if (filterParent && parsed.parentSessionId !== filterParent) continue;
        out.push(parsed);
      }
    } catch {
      // skip malformed log
    }
  }
  out.sort((a, b) => (b.ts ?? 0) - (a.ts ?? 0));
  return out.slice(0, limit);
}

export function watchWorkflowsDir(
  onChange: () => void,
  dir = resolveGeminiWorkflowsDir()
): () => void {
  ensureDefaultWorkflowFile(dir);
  let timer: ReturnType<typeof setTimeout> | null = null;
  let watcher: fs.FSWatcher | null = null;
  try {
    watcher = fs.watch(dir, () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        onChange();
      }, 150);
    });
  } catch {
    // ignore fs.watch failure on unsupported environments
  }
  return () => {
    if (timer) clearTimeout(timer);
    watcher?.close();
  };
}
