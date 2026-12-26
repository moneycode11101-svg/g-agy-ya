import { ensureJagyaDirs, getJagyaPaths } from './shared/jagyaMigration';
import { BrowserWindow, dialog, nativeImage } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BuiltinPluginPackage, DeskHostContext, HostPluginModule } from '../../src/kernel/shared/types';
import { AGENT_AGY_MANIFEST } from '../../src/plugins/agent-agy/manifest';
import { AGENT_CLAUDE_MANIFEST } from '../../src/plugins/agent-claude/manifest';
import { AGENT_CODEX_MANIFEST } from '../../src/plugins/agent-codex/manifest';
import { AGENT_ORCHESTRATOR_MANIFEST } from '../../src/plugins/agent-orchestrator/manifest';
import { HUD_TOKEN_BAR_MANIFEST } from '../../src/plugins/hud-token-bar/manifest';
import { PANE_CHAT_MANIFEST } from '../../src/plugins/pane-chat/manifest';
import { RUNTIME_CONTEXT_INSPECTOR_MANIFEST } from '../../src/plugins/runtime-context-inspector/manifest';
import { SIDEBAR_WORKSPACE_MANIFEST } from '../../src/plugins/sidebar-workspace/manifest';
import {
  SIDEBAR_WORKSPACE_BUS,
  SIDEBAR_WORKSPACE_RPC,
  type CreateWorkspaceProjectInput,
  type UpdateWorkspaceProjectInput,
  type WorkspaceProjectMutationResult,
  type WorkspaceProjectRecord,
} from '../../src/plugins/sidebar-workspace/types';
import type { AdminPolicySnapshot } from '../../src/shared/adminPolicy';
import { loadAdminPolicy } from './shared/adminPolicy';
import {
  createAntigravityProject,
  deleteAntigravityProject,
  listAntigravityProjects,
  resolveDefaultProjectsParent,
  updateAntigravityProject,
  watchAntigravityProjects,
} from './shared/projectStore';
import { agentAgyHostPlugin } from './agent-agy/host';
import { agentClaudeHostPlugin } from './agent-claude/host';
import { agentCodexHostPlugin } from './agent-codex/host';
import { agentPiHostPlugin } from './agent-pi/host';
import { AGENT_PI_MANIFEST } from '../../src/plugins/agent-pi/manifest';
import { agentOrchestratorHostPlugin } from './agent-orchestrator/host';

const MENTION_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'dist-electron',
  '.next',
  'target',
  '__pycache__',
  '.cache',
  '.Trash',
  'Library',
  'Applications',
  '.venv',
  'venv',
]);

interface MentionFileEntry {
  name: string;
  relPath: string;
  fullPath: string;
  isDir: boolean;
}

export async function listWorkspaceFilesForMention(
  cwd: string, query = '', limit = 30, addDirs: string[] = []
): Promise<MentionFileEntry[]> {
  const roots = [...new Set([cwd || ensureJagyaDirs().scratchDir, ...addDirs].filter(dir => typeof dir === 'string' && dir)
    .map(dir => path.resolve(dir)))].slice(0, 16);
  const maxScan = 500;
  const q = query.trim().toLowerCase();

  const collected: MentionFileEntry[] = [];
  const perRoot = Math.ceil(maxScan / roots.length);
  // Breadth-first, one outstanding read per request; never follow directory symlinks.
  const queue = roots.map(dir => ({
    dir, rel: '', depth: 0, budget: { remaining: perRoot }, maxDepth: dir === os.homedir() ? 2 : 4,
  }));
  const dotfiles = new Set(['.env', '.gitignore', '.github', '.claude', '.codex']);

  while (queue.length > 0 && collected.length < maxScan) {
    const cur = queue.shift()!;
    if (!cur.budget.remaining) continue;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(cur.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!cur.budget.remaining || collected.length >= maxScan) break;
      const name = ent.name;
      if (name.startsWith('.') && !dotfiles.has(name)) continue;
      if (ent.isDirectory() && MENTION_SKIP_DIRS.has(name)) continue;

      const relPath = cur.rel ? `${cur.rel}/${name}` : name;
      const fullPath = path.join(cur.dir, name);
      const isDir = ent.isDirectory();

      cur.budget.remaining--;
      collected.push({ name, relPath, fullPath, isDir });
      if (isDir && cur.depth + 1 < cur.maxDepth) {
        queue.push({ ...cur, dir: fullPath, rel: relPath, depth: cur.depth + 1 });
      }
    }
  }

  const filtered = q
    ? collected.filter(
        (item) => item.name.toLowerCase().includes(q) || item.relPath.toLowerCase().includes(q)
      )
    : collected;

  filtered.sort((a, b) => {
    if (q) {
      const aStart = a.name.toLowerCase().startsWith(q) ? 0 : 1;
      const bStart = b.name.toLowerCase().startsWith(q) ? 0 : 1;
      if (aStart !== bStart) return aStart - bStart;
    }
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.relPath.length - b.relPath.length || a.relPath.localeCompare(b.relPath);
  });

  return filtered.slice(0, limit);
}

const linkTitleCache = new Map<string, string>();
const MAX_LINK_TITLE_CACHE = 128;
const MAX_LINK_HTML_BYTES = 128 * 1024;
const LINK_TITLE_TIMEOUT_MS = 3_500;

function decodeBasicHtmlEntities(raw: string): string {
  return raw
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : '';
    })
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, ' ');
}

function extractTitleFromHtml(html: string): string | null {
  const ogMatch =
    html.match(/<meta\b[^>]*property=["']og:title["'][^>]*content=["']([^"']+)["']/i) ||
    html.match(/<meta\b[^>]*content=["']([^"']+)["'][^>]*property=["']og:title["']/i);
  const titleMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const raw = titleMatch?.[1] || ogMatch?.[1] || '';
  const cleaned = decodeBasicHtmlEntities(raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim());
  return cleaned ? cleaned.slice(0, 140) : null;
}

async function resolveRemoteLinkTitle(rawUrl: string): Promise<{ url: string; title: string | null }> {
  const trimmed = String(rawUrl || '').trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { url: trimmed, title: null };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { url: trimmed, title: null };
  }
  const normalized = parsed.href;
  if (linkTitleCache.has(normalized)) {
    return { url: normalized, title: linkTitleCache.get(normalized) ?? null };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LINK_TITLE_TIMEOUT_MS);
  try {
    const res = await fetch(normalized, {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X) AntigravityDesk/1.0',
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1',
      },
    });
    if (!res.ok) return { url: normalized, title: null };
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct && !ct.includes('text/html') && !ct.includes('application/xhtml+xml')) {
      return { url: normalized, title: null };
    }
    const reader = res.body?.getReader();
    let html = '';
    if (reader) {
      const decoder = new TextDecoder('utf-8');
      let total = 0;
      while (total < MAX_LINK_HTML_BYTES) {
        const { done, value } = await reader.read();
        if (done || !value) break;
        total += value.byteLength;
        html += decoder.decode(value, { stream: true });
        if (/<\/head>/i.test(html) || /<\/title>/i.test(html)) {
          break;
        }
      }
      try {
        await reader.cancel();
      } catch {
        // ignore cancel error
      }
    } else {
      html = (await res.text()).slice(0, MAX_LINK_HTML_BYTES);
    }

    const title = extractTitleFromHtml(html);
    if (title) {
      if (linkTitleCache.size >= MAX_LINK_TITLE_CACHE) {
        const oldest = linkTitleCache.keys().next().value;
        if (oldest !== undefined) linkTitleCache.delete(oldest);
      }
      linkTitleCache.set(normalized, title);
    }
    return { url: normalized, title };
  } catch {
    return { url: normalized, title: null };
  } finally {
    clearTimeout(timer);
  }
}

/** Minimal host half for `pane-chat` (directory/file picker, @ mention file search, clipboard image paste, link title, policy & external links) */
const paneChatHostPlugin: HostPluginModule = {
  activate(ctx: DeskHostContext) {
    ctx.rpc.handle<void, string | null>('pane-chat:pickDirectory', () => ctx.host.pickDirectory());
    ctx.rpc.handle<{ cwd?: string; query?: string; limit?: number; addDirs?: string[] } | undefined, MentionFileEntry[]>(
      'pane-chat:listFiles',
      (payload) =>
        listWorkspaceFilesForMention(
          payload?.cwd || ensureJagyaDirs().scratchDir,
          payload?.query || '',
          payload?.limit ?? 24,
          Array.isArray(payload?.addDirs) ? payload.addDirs : []
        )
    );
    ctx.rpc.handle<void, string[]>('pane-chat:pickFiles', async () => {
      const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0] || null;
      const res = win
        ? await dialog.showOpenDialog(win, {
            title: '첨부할 파일 또는 이미지 선택',
            properties: ['openFile', 'multiSelections'],
          })
        : await dialog.showOpenDialog({ properties: ['openFile', 'multiSelections'] });
      return res.canceled ? [] : res.filePaths;
    });
    ctx.rpc.handle<{ dataUrl: string; ext?: string }, string | null>(
      'pane-chat:saveClipboardImage',
      async ({ dataUrl, ext }) => {
        if (!dataUrl || !dataUrl.startsWith('data:image/')) return null;
        const comma = dataUrl.indexOf(',');
        if (comma === -1) return null;
        const buf = Buffer.from(dataUrl.slice(comma + 1), 'base64');
        const dir = getJagyaPaths().pasteCacheDir;
        fs.mkdirSync(dir, { recursive: true });
        const safeExt = (ext || 'png').replace(/[^a-z0-9]/gi, '').toLowerCase() || 'png';
        const suffix = Math.random().toString(36).slice(2, 6);
        const outPath = path.join(dir, `paste-${Date.now().toString(36)}-${suffix}.${safeExt}`);
        fs.writeFileSync(outPath, buf);
        return outPath;
      }
    );
    ctx.rpc.handle<
      { paths?: string[] } | undefined,
      Array<{ path: string; exists: boolean; isDir: boolean; isImage: boolean; name: string }>
    >('pane-chat:inspectPaths', (payload) => {
      const IMAGE_EXTS = new Set([
        '.png',
        '.jpg',
        '.jpeg',
        '.webp',
        '.gif',
        '.bmp',
        '.svg',
        '.avif',
        '.heic',
        '.heif',
        '.tif',
        '.tiff',
        '.ico',
      ]);
      const raw = Array.isArray(payload?.paths) ? payload!.paths : [];
      const results: Array<{ path: string; exists: boolean; isDir: boolean; isImage: boolean; name: string }> = [];
      for (const p of raw) {
        if (typeof p !== 'string' || !p.trim()) continue;
        try {
          const st = fs.statSync(p);
          const ext = path.extname(p).toLowerCase();
          results.push({
            path: p,
            exists: true,
            isDir: st.isDirectory(),
            isImage: st.isFile() && IMAGE_EXTS.has(ext),
            name: path.basename(p) || p,
          });
        } catch {
          results.push({
            path: p,
            exists: false,
            isDir: false,
            isImage: false,
            name: path.basename(p) || p,
          });
        }
      }
      return results;
    });
    ctx.rpc.handle<{ filePath?: string; maxSize?: number } | undefined, string | null>(
      'pane-chat:getImageThumbnail',
      (payload) => {
        const filePath = payload?.filePath;
        if (typeof filePath !== 'string' || !filePath.trim()) return null;
        const MIME_MAP: Record<string, string> = {
          '.png': 'image/png',
          '.jpg': 'image/jpeg',
          '.jpeg': 'image/jpeg',
          '.webp': 'image/webp',
          '.gif': 'image/gif',
          '.bmp': 'image/bmp',
          '.svg': 'image/svg+xml',
          '.avif': 'image/avif',
          '.ico': 'image/x-icon',
          '.heic': 'image/heic',
          '.heif': 'image/heif',
          '.tif': 'image/tiff',
          '.tiff': 'image/tiff',
        };
        const ext = path.extname(filePath).toLowerCase();
        const mime = MIME_MAP[ext];
        if (!mime) return null;
        try {
          const st = fs.statSync(filePath);
          if (!st.isFile() || st.size === 0) return null;
          const maxSize = Math.max(48, Math.min(1600, payload?.maxSize ?? 200));

          // SVG / GIF / WebP / AVIF: try nativeImage first for fast thumbnailing (except SVG/GIF)
          if (ext !== '.svg' && ext !== '.gif') {
            const img = nativeImage.createFromPath(filePath);
            if (!img.isEmpty()) {
              const size = img.getSize();
              const longest = Math.max(size.width, size.height);
              const target =
                longest > maxSize
                  ? size.width >= size.height
                    ? img.resize({ width: maxSize, quality: 'good' })
                    : img.resize({ height: maxSize, quality: 'good' })
                  : img;
              return target.toDataURL();
            }
          }

          // Fallback for SVG, animated GIF, or formats nativeImage doesn't decode directly
          if (st.size <= 8 * 1024 * 1024) {
            const b64 = fs.readFileSync(filePath).toString('base64');
            return `data:${mime};base64,${b64}`;
          }
          return null;
        } catch {
          return null;
        }
      }
    );
    ctx.rpc.handle<{ url?: string }, void>('pane-chat:openExternal', async (payload) => {
      if (payload?.url) {
        await ctx.host.openExternal(payload.url);
      }
    });
    ctx.rpc.handle<{ url?: string }, { url: string; title: string | null }>(
      'pane-chat:resolveLinkTitle',
      async (payload) => {
        if (!payload?.url) return { url: '', title: null };
        return await resolveRemoteLinkTitle(payload.url);
      }
    );
    ctx.rpc.handle<void, AdminPolicySnapshot>('pane-chat:getAdminPolicy', () => loadAdminPolicy());
  },
};

/** Host half for `sidebar-workspace` (shared Antigravity project store, folder pickers & Finder reveal) */
const sidebarWorkspaceHostPlugin: HostPluginModule = {
  activate(ctx: DeskHostContext) {
    ctx.rpc.handle<void, string | null>(SIDEBAR_WORKSPACE_RPC.PICK_DIRECTORY, () => ctx.host.pickDirectory());
    ctx.rpc.handle<{ multi?: boolean; title?: string } | undefined, string[]>(
      SIDEBAR_WORKSPACE_RPC.PICK_DIRECTORIES,
      async (payload) => {
        const win = BrowserWindow.getFocusedWindow() || BrowserWindow.getAllWindows()[0] || null;
        const props: Array<'openDirectory' | 'createDirectory' | 'multiSelections'> = [
          'openDirectory',
          'createDirectory',
        ];
        if (payload?.multi !== false) props.push('multiSelections');
        const opts = {
          title: payload?.title || '프로젝트 폴더 선택',
          properties: props,
        };
        const res = win
          ? await dialog.showOpenDialog(win, opts)
          : await dialog.showOpenDialog(opts);
        return res.canceled ? [] : res.filePaths;
      }
    );
    ctx.rpc.handle<{ targetPath?: string }, void>(SIDEBAR_WORKSPACE_RPC.SHOW_IN_FOLDER, (payload) => {
      if (payload?.targetPath) {
        ctx.host.showInFolder(payload.targetPath);
      }
    });
    ctx.rpc.handle<void, string>(SIDEBAR_WORKSPACE_RPC.GET_DEFAULT_PARENT, () =>
      resolveDefaultProjectsParent()
    );
    ctx.rpc.handle<void, WorkspaceProjectRecord[]>(SIDEBAR_WORKSPACE_RPC.LIST_PROJECTS, () =>
      listAntigravityProjects()
    );
    ctx.rpc.handle<CreateWorkspaceProjectInput, WorkspaceProjectMutationResult>(
      SIDEBAR_WORKSPACE_RPC.CREATE_PROJECT,
      (payload) => {
        try {
          const project = createAntigravityProject(payload || {});
          ctx.bus.publish(SIDEBAR_WORKSPACE_BUS.PROJECTS_UPDATED, listAntigravityProjects());
          return { ok: true, project };
        } catch (err) {
          return {
            ok: false,
            error: err instanceof Error ? err.message : '프로젝트를 만들지 못했습니다.',
          };
        }
      }
    );
    ctx.rpc.handle<UpdateWorkspaceProjectInput, WorkspaceProjectMutationResult>(
      SIDEBAR_WORKSPACE_RPC.UPDATE_PROJECT,
      (payload) => {
        try {
          const project = updateAntigravityProject(payload);
          ctx.bus.publish(SIDEBAR_WORKSPACE_BUS.PROJECTS_UPDATED, listAntigravityProjects());
          return { ok: true, project };
        } catch (err) {
          return {
            ok: false,
            error: err instanceof Error ? err.message : '프로젝트를 수정하지 못했습니다.',
          };
        }
      }
    );
    ctx.rpc.handle<{ id?: string }, { ok: boolean; error?: string }>(
      SIDEBAR_WORKSPACE_RPC.DELETE_PROJECT,
      (payload) => {
        try {
          if (!payload?.id) return { ok: false, error: '프로젝트 ID가 필요합니다.' };
          deleteAntigravityProject(payload.id);
          ctx.bus.publish(SIDEBAR_WORKSPACE_BUS.PROJECTS_UPDATED, listAntigravityProjects());
          return { ok: true };
        } catch (err) {
          return {
            ok: false,
            error: err instanceof Error ? err.message : '프로젝트를 삭제하지 못했습니다.',
          };
        }
      }
    );

    ctx.scope.onDispose(
      watchAntigravityProjects((projects) => {
        ctx.bus.publish(SIDEBAR_WORKSPACE_BUS.PROJECTS_UPDATED, projects);
      }),
      'sidebar-workspace:watch-projects'
    );
  },
};

/**
 * Wave 2 Agent & Data Host plugin packages (5 bundled plugins).
 * Registered into Electron Main via `createHostKernel().boot([...AGENT_HOST_PLUGINS, ...])`.
 */
export const AGENT_HOST_PLUGINS: BuiltinPluginPackage[] = [
  {
    manifest: AGENT_AGY_MANIFEST,
    host: agentAgyHostPlugin as HostPluginModule,
  },
  {
    manifest: AGENT_CLAUDE_MANIFEST,
    host: agentClaudeHostPlugin as HostPluginModule,
  },
  {
    manifest: AGENT_CODEX_MANIFEST,
    host: agentCodexHostPlugin as HostPluginModule,
  },
  {
    manifest: AGENT_PI_MANIFEST,
    host: agentPiHostPlugin,
  },
  {
    manifest: AGENT_ORCHESTRATOR_MANIFEST,
    host: agentOrchestratorHostPlugin as HostPluginModule,
  },
  {
    manifest: PANE_CHAT_MANIFEST,
    host: paneChatHostPlugin,
  },
  {
    manifest: HUD_TOKEN_BAR_MANIFEST,
  },
  {
    manifest: SIDEBAR_WORKSPACE_MANIFEST,
    host: sidebarWorkspaceHostPlugin,
  },
  {
    manifest: RUNTIME_CONTEXT_INSPECTOR_MANIFEST,
  },
];
