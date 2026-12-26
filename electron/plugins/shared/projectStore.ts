import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type {
  CreateWorkspaceProjectInput,
  UpdateWorkspaceProjectInput,
  WorkspaceProjectRecord,
} from '../../../src/plugins/sidebar-workspace/types';
import { getJagyaPaths } from './jagyaPaths.mjs';

export function getDefaultProjectsDir(): string {
  return getJagyaPaths().projectsDir;
}

export const DEFAULT_PROJECTS_DIR = getDefaultProjectsDir();

const RESERVED_PROJECT_IDS = new Set(['default-cli-project', 'outside-of-project']);
const SAFE_PROJECT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

interface RawProjectResource {
  folderUri?: unknown;
  [key: string]: unknown;
}

interface RawAntigravityProjectFile {
  id?: unknown;
  name?: unknown;
  projectResources?: {
    resources?: RawProjectResource[];
    [key: string]: unknown;
  };
  permissionGrants?: Record<string, unknown>;
  settings?: Record<string, unknown>;
  isWorkspaceOnly?: unknown;
  isArchived?: unknown;
  archived?: unknown;
  sidecar?: unknown;
  [key: string]: unknown;
}

export function normalizeFsPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  let expanded = trimmed;
  if (expanded === '~') {
    expanded = os.homedir();
  } else if (expanded.startsWith('~/') || expanded.startsWith('~\\')) {
    expanded = path.join(os.homedir(), expanded.slice(2));
  }
  const resolved = path.resolve(expanded);
  const cleaned = resolved.length > 1 ? resolved.replace(/[\\/]+$/, '') : resolved;
  if (process.platform === 'darwin') {
    const nfc = cleaned.normalize('NFC');
    if (nfc === cleaned || fs.existsSync(nfc) || !fs.existsSync(cleaned)) {
      return nfc;
    }
  }
  return cleaned;
}

export function normalizePathComparisonKey(rawPath: string): string {
  const normalized = normalizeFsPath(rawPath).normalize('NFC');
  return process.platform === 'darwin' || process.platform === 'win32'
    ? normalized.toLowerCase()
    : normalized;
}

export function decodeProjectFolderUri(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let fsPath = '';
  if (/^file:/i.test(trimmed)) {
    try {
      fsPath = fileURLToPath(trimmed);
    } catch {
      try {
        fsPath = decodeURIComponent(new URL(trimmed).pathname);
      } catch {
        return null;
      }
    }
  } else if (path.isAbsolute(trimmed)) {
    fsPath = trimmed;
  } else {
    return null;
  }
  const cleaned = fsPath.length > 1 ? fsPath.replace(/[\\/]+$/, '') : fsPath;
  if (!cleaned || cleaned === '/' || /^[A-Za-z]:[\\/]?$/.test(cleaned)) return null;
  if (process.platform === 'darwin') {
    const nfc = cleaned.normalize('NFC');
    if (nfc === cleaned || fs.existsSync(nfc) || !fs.existsSync(cleaned)) {
      return nfc;
    }
  }
  return cleaned;
}

export function encodeProjectFolderUri(dirPath: string): string {
  let target = dirPath;
  try {
    if (fs.existsSync(dirPath)) {
      target = fs.realpathSync(dirPath);
    }
  } catch {
    // keep normalized path
  }
  return pathToFileURL(target).href;
}

function dedupeFolders(folders: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of folders) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const normalized = normalizeFsPath(raw);
    if (!normalized) continue;
    const key = normalizePathComparisonKey(normalized);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(normalized);
  }
  return out;
}

function parseProjectFile(filePath: string): WorkspaceProjectRecord | null {
  try {
    const rawText = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(rawText) as RawAntigravityProjectFile;
    if (!parsed || typeof parsed !== 'object') return null;

    const id =
      typeof parsed.id === 'string' && parsed.id.trim()
        ? parsed.id.trim()
        : path.basename(filePath, '.json');
    if (!id || RESERVED_PROJECT_IDS.has(id)) return null;
    if (parsed.sidecar && typeof parsed.sidecar === 'object') return null;
    if (parsed.isArchived === true || parsed.archived === true) return null;

    const rawResources = Array.isArray(parsed.projectResources?.resources)
      ? parsed.projectResources.resources
      : [];
    const decodedFolders: string[] = [];
    for (const res of rawResources) {
      if (!res || typeof res !== 'object' || typeof res.folderUri !== 'string') continue;
      const decoded = decodeProjectFolderUri(res.folderUri);
      if (decoded) decodedFolders.push(decoded);
    }
    const folders = dedupeFolders(decodedFolders);

    const rawName = typeof parsed.name === 'string' ? parsed.name.trim().normalize('NFC') : '';
    const fallbackName =
      folders.length > 0 ? path.basename(folders[0]).trim().normalize('NFC') : '';
    const name = rawName || fallbackName;
    if (!name) return null;

    let updatedAt = 0;
    try {
      updatedAt = Math.round(fs.statSync(filePath).mtimeMs);
    } catch {
      updatedAt = Date.now();
    }

    return {
      id,
      name,
      folders,
      updatedAt,
      isWorkspaceOnly: parsed.isWorkspaceOnly === true,
    };
  } catch {
    return null;
  }
}

export function listAntigravityProjects(projectsDir: string = getDefaultProjectsDir()): WorkspaceProjectRecord[] {
  if (!fs.existsSync(projectsDir)) return [];
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(projectsDir);
  } catch {
    return [];
  }

  const out: WorkspaceProjectRecord[] = [];
  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    const fullPath = path.join(projectsDir, entry);
    const parsed = parseProjectFile(fullPath);
    if (parsed) out.push(parsed);
  }

  out.sort((a, b) => {
    if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
    return a.name.localeCompare(b.name, 'ko');
  });
  return out;
}

export function resolveDefaultProjectsParent(): string {
  const docs = path.join(os.homedir(), 'Documents');
  try {
    if (fs.existsSync(docs) && fs.statSync(docs).isDirectory()) return docs;
  } catch {
    // fallback to homeDir
  }
  return os.homedir();
}

function validateAndCreateNewFolder(spec: { parentDir: string; folderName: string }): string {
  const parent = normalizeFsPath(spec.parentDir || '');
  if (!parent || !path.isAbsolute(parent)) {
    throw new Error('상위 폴더 경로가 올바르지 않습니다.');
  }
  const folderName = (spec.folderName || '').trim().normalize('NFC');
  if (!folderName) {
    throw new Error('새 폴더 이름을 입력하세요.');
  }
  if (
    folderName === '.' ||
    folderName === '..' ||
    folderName.includes('/') ||
    folderName.includes('\\') ||
    folderName.includes('\0')
  ) {
    throw new Error('폴더 이름에 경로 구분자(/, \\)나 잘못된 문자를 사용할 수 없습니다.');
  }

  const targetDir = path.join(parent, folderName);
  if (fs.existsSync(targetDir)) {
    const st = fs.statSync(targetDir);
    if (!st.isDirectory()) {
      throw new Error(`같은 이름의 파일이 이미 존재합니다: ${folderName}`);
    }
    return normalizeFsPath(targetDir);
  }

  try {
    fs.mkdirSync(targetDir, { recursive: true });
  } catch (err) {
    throw new Error(
      `폴더를 만들지 못했습니다: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  return normalizeFsPath(targetDir);
}

function validateExistingFolders(folders: readonly string[]): string[] {
  const deduped = dedupeFolders(folders);
  for (const dir of deduped) {
    if (!fs.existsSync(dir)) {
      throw new Error(`폴더가 존재하지 않습니다: ${dir}`);
    }
    if (!fs.statSync(dir).isDirectory()) {
      throw new Error(`폴더 경로가 아닙니다: ${dir}`);
    }
  }
  return deduped;
}

function writeJsonAtomic(filePath: string, payload: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now().toString(36)}`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function normalizeProjectNameKey(name: string): string {
  return name.trim().normalize('NFC').toLowerCase();
}

export function createAntigravityProject(
  input: CreateWorkspaceProjectInput,
  projectsDir: string = getDefaultProjectsDir()
): WorkspaceProjectRecord {
  const initialFolders: string[] = [];
  if (input.createNewFolder) {
    const createdDir = validateAndCreateNewFolder(input.createNewFolder);
    initialFolders.push(createdDir);
  }
  if (Array.isArray(input.folders)) {
    initialFolders.push(...input.folders);
  }

  const resolvedFolders = validateExistingFolders(initialFolders);
  if (resolvedFolders.length === 0) {
    throw new Error('최소 하나 이상의 프로젝트 폴더를 선택하거나 생성하세요.');
  }

  const rawName = typeof input.name === 'string' ? input.name.trim().normalize('NFC') : '';
  const name = rawName || path.basename(resolvedFolders[0]).trim().normalize('NFC');
  if (!name) {
    throw new Error('프로젝트 이름을 입력하세요.');
  }

  const existing = listAntigravityProjects(projectsDir);
  const nameKey = normalizeProjectNameKey(name);
  if (existing.some((p) => normalizeProjectNameKey(p.name) === nameKey)) {
    throw new Error('이 이름의 프로젝트가 이미 존재합니다.');
  }

  const id = crypto.randomUUID();
  const payload: RawAntigravityProjectFile = {
    id,
    name,
    projectResources: {
      resources: resolvedFolders.map((dir) => ({
        folderUri: encodeProjectFolderUri(dir),
      })),
    },
    permissionGrants: {
      v2Migrated: true,
    },
    settings: {},
    isWorkspaceOnly: false,
  };

  const filePath = path.join(projectsDir, `${id}.json`);
  writeJsonAtomic(filePath, payload);

  const created = parseProjectFile(filePath);
  if (created) return created;
  return {
    id,
    name,
    folders: resolvedFolders,
    updatedAt: Date.now(),
    isWorkspaceOnly: false,
  };
}

export function updateAntigravityProject(
  input: UpdateWorkspaceProjectInput,
  projectsDir: string = getDefaultProjectsDir()
): WorkspaceProjectRecord {
  const id = (input.id || '').trim();
  if (!id || RESERVED_PROJECT_IDS.has(id) || !SAFE_PROJECT_ID_RE.test(id)) {
    throw new Error('올바르지 않은 프로젝트 ID입니다.');
  }

  const filePath = path.join(projectsDir, `${id}.json`);
  if (!fs.existsSync(filePath)) {
    throw new Error('프로젝트를 찾을 수 없습니다.');
  }

  let existingRaw: RawAntigravityProjectFile;
  try {
    existingRaw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as RawAntigravityProjectFile;
  } catch {
    throw new Error('프로젝트 설정 파일을 읽을 수 없습니다.');
  }

  const nextFoldersInput: string[] = [];
  if (input.createNewFolder) {
    nextFoldersInput.push(validateAndCreateNewFolder(input.createNewFolder));
  }
  if (Array.isArray(input.folders)) {
    nextFoldersInput.push(...input.folders);
  } else if (!input.createNewFolder) {
    const existingRes = Array.isArray(existingRaw.projectResources?.resources)
      ? existingRaw.projectResources.resources
      : [];
    for (const r of existingRes) {
      if (r && typeof r === 'object' && typeof r.folderUri === 'string') {
        const decoded = decodeProjectFolderUri(r.folderUri);
        if (decoded) nextFoldersInput.push(decoded);
      }
    }
  }

  const resolvedFolders = validateExistingFolders(nextFoldersInput);
  if (resolvedFolders.length === 0) {
    throw new Error('최소 하나 이상의 프로젝트 폴더가 필요합니다.');
  }

  const nextName =
    typeof input.name === 'string' && input.name.trim()
      ? input.name.trim().normalize('NFC')
      : typeof existingRaw.name === 'string' && existingRaw.name.trim()
        ? existingRaw.name.trim().normalize('NFC')
        : path.basename(resolvedFolders[0]).trim().normalize('NFC');

  const allProjects = listAntigravityProjects(projectsDir);
  const nameKey = normalizeProjectNameKey(nextName);
  if (allProjects.some((p) => p.id !== id && normalizeProjectNameKey(p.name) === nameKey)) {
    throw new Error('이 이름의 프로젝트가 이미 존재합니다.');
  }

  const existingResources = Array.isArray(existingRaw.projectResources?.resources)
    ? existingRaw.projectResources.resources
    : [];
  const preservedNonFolderResources = existingResources.filter(
    (r) => r && typeof r === 'object' && typeof r.folderUri !== 'string'
  );

  const nextPayload: RawAntigravityProjectFile = {
    ...existingRaw,
    id,
    name: nextName,
    projectResources: {
      ...(existingRaw.projectResources && typeof existingRaw.projectResources === 'object'
        ? existingRaw.projectResources
        : {}),
      resources: [
        ...resolvedFolders.map((dir) => ({ folderUri: encodeProjectFolderUri(dir) })),
        ...preservedNonFolderResources,
      ],
    },
  };

  writeJsonAtomic(filePath, nextPayload);
  const updated = parseProjectFile(filePath);
  if (updated) return updated;
  return {
    id,
    name: nextName,
    folders: resolvedFolders,
    updatedAt: Date.now(),
    isWorkspaceOnly: nextPayload.isWorkspaceOnly === true,
  };
}

export function deleteAntigravityProject(
  id: string,
  projectsDir: string = getDefaultProjectsDir()
): boolean {
  const cleanId = (id || '').trim();
  if (!cleanId || RESERVED_PROJECT_IDS.has(cleanId) || !SAFE_PROJECT_ID_RE.test(cleanId)) {
    throw new Error('삭제할 수 없는 프로젝트 ID입니다.');
  }
  const filePath = path.join(projectsDir, `${cleanId}.json`);
  if (!fs.existsSync(filePath)) return false;
  fs.unlinkSync(filePath);
  return true;
}

export function watchAntigravityProjects(
  onChange: (projects: WorkspaceProjectRecord[]) => void,
  projectsDir: string = getDefaultProjectsDir()
): () => void {
  let watcher: fs.FSWatcher | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const emitDebounced = () => {
    if (disposed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      if (disposed) return;
      try {
        onChange(listAntigravityProjects(projectsDir));
      } catch {
        // ignore transient read errors
      }
    }, 150);
  };

  try {
    fs.mkdirSync(projectsDir, { recursive: true });
    watcher = fs.watch(projectsDir, (_event, filename) => {
      if (!filename || filename.endsWith('.json')) {
        emitDebounced();
      }
    });
  } catch {
    watcher = null;
  }

  return () => {
    disposed = true;
    if (timer) clearTimeout(timer);
    try {
      watcher?.close();
    } catch {
      // ignore
    }
  };
}
