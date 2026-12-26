import { createPortal } from 'react-dom';
import React, { useLayoutEffect, useRef } from 'react';
import { Check, ChevronDown, Folder, FolderOpen, FolderX, Lock } from 'lucide-react';

const RECENT_KEY = 'desk.composer.recentFolders.v1';
const LIMIT = 8;

function normalize(path: string) {
  const dir = path.replace(/\\/g, '/').replace(/\/+$/, '');
  if (/^[A-Za-z]:$/.test(dir)) return dir + '/';
  return dir || (path ? '/' : '');
}

const folderKey = (path: string) => normalize(path).toLowerCase();

export function formatShortPath(fullPath: string, homeDir?: string): string {
  const path = normalize(fullPath);
  if (!homeDir) return path;
  const home = normalize(homeDir);
  if (path === home) return '~';
  const prefix = home.endsWith('/') ? home : home + '/';
  return path.startsWith(prefix) ? '~/' + path.slice(prefix.length) : path;
}

export function getFolderBaseName(fullPath: string): string {
  const path = normalize(fullPath);
  return path.split('/').pop() || path;
}

function uniqueFolders(paths: unknown[], scratchDir?: string): string[] {
  const seen = new Set(scratchDir ? [folderKey(scratchDir)] : []);
  const result: string[] = [];
  for (const path of paths) {
    if (typeof path !== 'string' || !path.trim()) continue;
    const key = folderKey(path);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(normalize(path));
  }
  return result;
}

export function loadRecentFolders(storage?: Storage): string[] {
  try {
    const data: unknown = JSON.parse((storage ?? window.localStorage).getItem(RECENT_KEY) ?? '[]');
    return Array.isArray(data) ? uniqueFolders(data).slice(0, LIMIT) : [];
  } catch {
    return [];
  }
}

export function recordRecentFolder(dir: string, storage?: Storage, max = LIMIT): string[] {
  const folders = uniqueFolders([dir, ...loadRecentFolders(storage)]).slice(0, Math.max(0, Math.min(max, LIMIT)));
  try {
    (storage ?? window.localStorage).setItem(RECENT_KEY, JSON.stringify(folders));
  } catch {
    // Storage may be unavailable or full; folder selection still works.
  }
  return folders;
}

export function mergeCandidateFolders(recent: string[], extra: string[], currentCwd: string, scratchDir?: string): string[] {
  return uniqueFolders([currentCwd, ...recent, ...extra], scratchDir);
}

export function shouldAutoRestoreRecentFolder(
  handled: ReadonlySet<string>, sessionId: string, cwd: string, scratchDir: string, untouched: boolean,
): boolean {
  return !handled.has(sessionId) && untouched && !!scratchDir && cwd === scratchDir;
}

interface Props {
  open: boolean;
  locked: boolean;
  cwd: string;
  homeDir?: string;
  scratchDir?: string;
  isScratchCwd: boolean;
  extraFolders: string[];
  onOpenChange: (open: boolean) => void;
  onSelectFolder: (dir: string) => void;
  onPickDirectory: () => void;
  onResetToScratch: () => void;
}

const rowClass = 'flex w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-left cursor-pointer hover:bg-[var(--surface)]';

export function WorkspaceFolderPopover({
  open, locked, cwd, homeDir, scratchDir, isScratchCwd, extraFolders,
  onOpenChange, onSelectFolder, onPickDirectory, onResetToScratch,
}: Props) {
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!open) return;
    if (locked) {
      onOpenChange(false);
      return;
    }
    const position = () => {
      if (!trigger.current || !menu.current) return;
      const rect = trigger.current.getBoundingClientRect();
      const above = rect.top - 14;
      const below = window.innerHeight - rect.bottom - 14;
      const down = above < 320 && below > above;
      Object.assign(menu.current.style, {
        left: Math.max(8, Math.min(rect.left, window.innerWidth - menu.current.offsetWidth - 8)) + 'px',
        top: down ? rect.bottom + 6 + 'px' : 'auto',
        bottom: down ? 'auto' : window.innerHeight - rect.top + 6 + 'px',
        maxHeight: Math.max(120, Math.min(320, down ? below : above)) + 'px',
      });
    };
    position();
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    const outside = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node) && !menu.current?.contains(event.target as Node)) onOpenChange(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      onOpenChange(false);
      trigger.current?.focus();
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('keydown', escape);
    };
  }, [open, locked, onOpenChange]);

  const label = isScratchCwd ? '폴더 선택' : getFolderBaseName(cwd);
  const title = (locked ? '작업 폴더 고정 · ' : '') + formatShortPath(cwd, homeDir);
  const folders = open && !locked
    ? mergeCandidateFolders(loadRecentFolders(), extraFolders, isScratchCwd ? '' : cwd, scratchDir)
    : [];
  const choose = (action: () => void) => {
    onOpenChange(false);
    trigger.current?.focus();
    action();
  };

  return (
    <div ref={root} className="relative flex shrink min-w-7 overflow-hidden">
      <button
        ref={trigger}
        type="button"
        title={title}
        aria-label={`작업 폴더 · ${label} · ${title}`}
        aria-expanded={open && !locked}
        disabled={locked}
        onClick={() => onOpenChange(!open)}
        className="inline-flex items-center h-7 gap-1.5 px-2 rounded-lg text-[12.5px] font-medium shrink min-w-0 overflow-hidden @max-[420px]:[&>:not(:first-child)]:hidden enabled:hover:bg-[var(--surface)] enabled:cursor-pointer transition-colors"
        style={{ color: 'var(--fg-soft)' }}
      >
        <Folder size={13} className="shrink-0" />
        <span className="truncate max-w-[136px] sm:max-w-[164px]">{label}</span>
        {locked ? <Lock size={11} className="shrink-0" /> : <ChevronDown size={12.5} className="shrink-0" />}
      </button>
      {open && !locked && createPortal(
        <div
          ref={menu}
          className="fixed z-50 text-[12.5px] w-72 max-w-[calc(100vw-16px)] overflow-y-auto scroll-thin rounded-2xl border p-1.5"
          style={{
            color: 'var(--fg)',
            background: 'var(--card)', borderColor: 'var(--border)', boxShadow: 'var(--shadow-popover)',
          }}
        >
          <div className="px-2.5 py-1 text-[11px] font-semibold text-[var(--muted)]">최근 폴더</div>
          {!folders.length && <div className="px-2.5 py-2 text-[var(--muted)]">최근 폴더 없음</div>}
          {folders.map(dir => (
            <button key={dir} type="button" className={rowClass} title={dir} onClick={() => choose(() => onSelectFolder(dir))}>
              <Folder size={14} className="shrink-0" />
              <span className="flex-1 min-w-0">
                <span className="block truncate">{getFolderBaseName(dir)}</span>
                <span className="block truncate text-[11px] text-[var(--muted)]">{formatShortPath(dir, homeDir)}</span>
              </span>
              {folderKey(dir) === folderKey(cwd) && <Check size={13} className="shrink-0" />}
            </button>
          ))}
          <div className="my-1 border-t border-[var(--border)]" />
          <button type="button" className={rowClass} onClick={() => choose(onPickDirectory)}>
            <FolderOpen size={14} />다른 폴더 열기…
          </button>
          {scratchDir && (
            <button type="button" className={rowClass} onClick={() => choose(onResetToScratch)}>
              <FolderX size={14} />폴더 없음 (임시 작업공간)
              {isScratchCwd && <Check size={13} className="ml-auto" />}
            </button>
          )}
        </div>, document.body
      )}
    </div>
  );
}
