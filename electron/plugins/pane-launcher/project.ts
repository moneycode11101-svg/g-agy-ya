import { constants, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DirectoryPage, ProjectContext, ProjectReference } from '../../../src/plugins/pane-launcher/types';

const hidden = /^(?:\.|node_modules$|__pycache__$|auth\.json$|credentials(?:\.json)?$)|\.(?:pem|p12|key|vault)$/i;
const pageSize = 120;
const badPart = (name: string) => !name || /[\\/\u0000-\u001f]/.test(name) || hidden.test(name);
const order = new Intl.Collator('ko', { numeric: true });

async function rootOf(cwd: string) {
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || cwd.includes('\0')) throw Error('프로젝트 폴더를 선택하세요.');
  const root = await fs.realpath(cwd);
  if (root === path.parse(root).root || !(await fs.stat(root)).isDirectory() ||
    root.split(path.sep).some(name => /^\.(codex(?:-.*)?|pi|ssh|gnupg|aws|git|claude)$/i.test(name))) {
    throw Error('프로젝트 폴더를 선택하세요.');
  }
  return root;
}

// No full-tree indexing. Never follow links in the tree or when discovering reference files.
async function inside(root: string, parts: string[], dir: boolean): Promise<string | null> {
  let target = root;
  for (const [index, part] of parts.entries()) {
    if (part === '.' || part === '..' || !part || /[\\/\u0000-\u001f]/.test(part)) return null;
    target = path.join(target, part);
    const stat = await fs.lstat(target).catch(() => null);
    if (!stat || (dir || index + 1 < parts.length ? !stat.isDirectory() : !stat.isFile())) return null;
  }
  const real = await fs.realpath(target).catch(() => null);
  return real && real.normalize('NFC') === target.normalize('NFC') ? real : null;
}

export async function listProjectFiles({ cwd, parts = [], offset = 0 }: {
  cwd: string; parts?: string[]; offset?: number;
}): Promise<DirectoryPage> {
  if (!Array.isArray(parts) || parts.length > 40 || parts.some(p => typeof p !== 'string' || badPart(p))
    || !Number.isSafeInteger(offset) || offset < 0) throw Error('올바르지 않은 경로입니다.');
  const root = await rootOf(cwd);
  const dir = await inside(root, parts, true);
  if (!dir) throw Error('폴더를 열 수 없습니다.');
  const items = (await fs.readdir(dir, { withFileTypes: true }))
    .filter(entry => (entry.isFile() || entry.isDirectory()) && !badPart(entry.name))
    .map(entry => ({ name: entry.name, folder: entry.isDirectory() }))
    .sort((a, b) => Number(b.folder) - Number(a.folder) || order.compare(a.name, b.name));
  return { entries: items.slice(offset, offset + pageSize), more: items.length > offset + pageSize };
}

async function readText(file: string) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 512 * 1024) throw Error('크기 제한');
    const buffer = Buffer.alloc(stat.size);
    await handle.read(buffer, 0, buffer.length, 0);
    return buffer.toString('utf8');
  } finally {
    await handle.close();
  }
}

function parsePackages(name: string, text: string, result: ProjectContext) {
  const add = (pkg: string, spec: unknown, group: string) => {
    if (typeof spec !== 'string' || !/^(?:@[\w.-]+\/)?[\w.-]{1,160}$/.test(pkg)) return;
    // URLs and local dependency sources can contain private data.
    const version = /^[\d^~<>=!,*|. +x-]{1,60}(?:[a-z]+\.\d+)?$/i.test(spec) ? spec : '';
    if (result.dependencies.length < 400) result.dependencies.push({ name: pkg, version, group });
    else if (!result.notes.includes('의존성은 400개까지 표시합니다.')) result.notes.push('의존성은 400개까지 표시합니다.');
  };
  if (name === 'package.json') {
    const parsed = JSON.parse(text);
    for (const [key, group] of Object.entries({ dependencies: 'npm', devDependencies: '개발', peerDependencies: '피어', optionalDependencies: '선택' })) {
      for (const [pkg, spec] of Object.entries(parsed?.[key] ?? {})) add(pkg, spec, group);
    }
  } else if (name === 'requirements.txt') {
    for (const line of text.split('\n')) {
      const m = line.trim().match(/^([\w.-]+)(?:\[[\w,-]+\])?\s*([~=!<>\d.,* ]*)\s*(?:#.*|;.*)?$/);
      if (m) add(m[1], m[2], 'Python');
    }
  }
}

export async function projectContext(cwd: string, home = os.homedir()): Promise<ProjectContext> {
  const result: ProjectContext = { instructions: [], skills: [], dependencies: [], manifests: [], notes: [] };
  const root = await rootOf(cwd);
  const globalRoot = await fs.realpath(home);
  const refs = async (scope: ProjectReference['scope'], base: string, docs: string[], skills: string[]) => {
    for (const doc of docs) {
      const file = await inside(base, doc.split('/'), false);
      if (file) result.instructions.push({ scope, label: (scope === 'global' ? '~/' : '') + doc, path: file });
    }
    for (const kind of skills) {
      const parts = kind.split('/');
      const dir = await inside(base, parts, true);
      if (!dir) continue;
      const entries = (await fs.readdir(dir, { withFileTypes: true }).catch(() => []))
        .filter(d => d.isDirectory() && !badPart(d.name)).sort((a, b) => order.compare(a.name, b.name));
      if (entries.length > 120) result.notes.push(kind + '의 첫 120개 폴더만 확인했습니다.');
      for (let i = 0; i < Math.min(entries.length, 120); i += 12) {
        const files = await Promise.all(entries.slice(i, i + 12).map(async d => {
          const file = await inside(base, [...parts, d.name, 'SKILL.md'], false);
          return file ? { scope, label: d.name, path: file } : null;
        }));
        for (const file of files) if (file) result.skills.push(file);
      }
    }
  };
  if (root !== globalRoot) {
    await refs('project', root, ['AGENTS.override.md', 'AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.pi/SYSTEM.md', '.pi/APPEND_SYSTEM.md'],
      ['.pi/skills', '.agents/skills', '.claude/skills', '.codex/skills']);
    for (const file of ['package.json', 'requirements.txt', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'Gemfile', 'Package.swift']) {
      const target = await inside(root, [file], false);
      if (!target) continue;
      result.manifests.push(file);
      if (file !== 'package.json' && file !== 'requirements.txt') continue;
      try { parsePackages(file, await readText(target), result); }
      catch { result.notes.push(file + '을 읽을 수 없습니다. 파일 형식과 크기를 확인하세요.'); }
    }
  }
  await refs('global', globalRoot, ['.pi/agent/AGENTS.md', '.pi/agent/SYSTEM.md', '.pi/agent/APPEND_SYSTEM.md',
    '.codex/AGENTS.override.md', '.codex/AGENTS.md', '.claude/CLAUDE.md', '.gemini/GEMINI.md', 'AGENTS.md'],
    ['.pi/agent/skills', '.agents/skills', '.codex/skills', '.claude/skills']);
  return result;
}

// Fetch only a discovered instruction or SKILL.md when its row is expanded.
export async function projectReference(cwd: string, file: string, home = os.homedir()) {
  const { instructions, skills } = await projectContext(cwd, home);
  if (![...instructions, ...skills].some(ref => ref.path === file)) throw Error('참조 파일을 찾을 수 없습니다.');
  return readText(file);
}
