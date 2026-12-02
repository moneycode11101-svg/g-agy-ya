import React, { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Code2,
  ExternalLink,
  Maximize2,
  Minimize2,
  PanelRightOpen,
  RotateCw,
  Sparkles,
} from 'lucide-react';
import { getDeskKernelBridge } from '../../kernel/client';
import {
  buildInteractiveHtmlSrcdoc,
  readHostThemeSnapshot,
  type InteractiveThemeSnapshot,
} from './interactiveHtml';
import { openLocalArtifactInPane } from './openArtifact';

export interface InteractiveHtmlFrameProps {
  readonly html: string;
  readonly mode: 'inline' | 'standalone';
  readonly title?: string;
  readonly reloadKey?: number;
  readonly expanded?: boolean;
  readonly onNaturalHeight?: (height: number) => void;
  readonly className?: string;
}

function makeFrameToken(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `agy-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Sandboxed live HTML renderer mirroring stock Antigravity's `SafeContentFrame` / `NarratorFrameHost`:
 * - `sandbox="allow-scripts allow-forms"` (opaque origin: no parent DOM, no Electron IPC, no cookies/storage, no popups, no top nav)
 * - Strict CSP `<meta>` injected first (blocks fetch/XHR/WS/nested frames/arbitrary CDNs; allowlists Antigravity Tailwind)
 * - Live host light/dark theme sync via `postMessage` + `themechange` CustomEvent (zero iframe reload)
 * - Second-load navigation guard
 * - ResizeObserver auto-height for inline chat embeds
 */
export const InteractiveHtmlFrame: React.FC<InteractiveHtmlFrameProps> = ({
  html,
  mode,
  title = '인터랙티브 HTML 미리보기',
  reloadKey = 0,
  expanded = false,
  onNaturalHeight,
  className = '',
}) => {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const loadCountRef = useRef(0);
  const readyRef = useRef(false);

  const [frameResetCount, setFrameResetCount] = useState(0);
  const [measuredHeight, setMeasuredHeight] = useState<number>(360);
  const [containerWidth, setContainerWidth] = useState<number>(800);
  const [navBlocked, setNavBlocked] = useState(false);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);

  const effectiveReloadKey = reloadKey * 1000 + frameResetCount;

  // Fresh per-mount token whenever the document actually rebuilds
  const frameToken = useMemo(() => makeFrameToken(), [html, mode, effectiveReloadKey]);

  // Capture initial theme snapshot only when rebuilding the iframe; subsequent theme switches sync via postMessage
  const initialThemeRef = useRef<InteractiveThemeSnapshot>(readHostThemeSnapshot());
  const srcdoc = useMemo(() => {
    initialThemeRef.current = readHostThemeSnapshot();
    return buildInteractiveHtmlSrcdoc(html, {
      token: frameToken,
      mode,
      theme: initialThemeRef.current,
    });
  }, [html, mode, frameToken]);

  useEffect(() => {
    loadCountRef.current = 0;
    readyRef.current = false;
    setNavBlocked(false);
    setRuntimeError(null);
  }, [srcdoc]);

  // Observe container width for responsive inline height cap (450px narrow / 800px wide, matching Antigravity)
  useEffect(() => {
    if (mode !== 'inline' || !containerRef.current || typeof ResizeObserver === 'undefined') return;
    const el = containerRef.current;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect?.width;
      if (typeof w === 'number' && w > 0) setContainerWidth(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [mode]);

  const postThemeToFrame = useCallback(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    const snap = readHostThemeSnapshot();
    try {
      win.postMessage(
        {
          type: 'AGY_EMBED_THEME',
          token: frameToken,
          scheme: snap.scheme,
          tokens: snap.tokens,
        },
        '*'
      );
    } catch {
      // frame torn down
    }
  }, [frameToken]);

  // Listen for iframe READY / RESIZE / ERROR messages strictly bound to this iframe & token
  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      if (!iframeRef.current || ev.source !== iframeRef.current.contentWindow) return;
      const d = ev.data as Record<string, unknown> | null;
      if (!d || typeof d !== 'object' || d.token !== frameToken) return;

      if (d.type === 'AGY_EMBED_READY') {
        readyRef.current = true;
        postThemeToFrame();
      } else if (d.type === 'AGY_EMBED_RESIZE' && typeof d.height === 'number' && Number.isFinite(d.height)) {
        const clamped = Math.min(20_000, Math.max(80, Math.ceil(d.height)));
        setMeasuredHeight(clamped);
        onNaturalHeight?.(clamped);
      } else if (d.type === 'AGY_EMBED_ERROR' && typeof d.message === 'string') {
        setRuntimeError(d.message.slice(0, 240));
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [frameToken, onNaturalHeight, postThemeToFrame]);

  // Live theme sync without reloading the iframe (watches `제제이야` root `data-theme` / CSS vars)
  useEffect(() => {
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return;
    const mo = new MutationObserver(() => {
      if (readyRef.current) postThemeToFrame();
    });
    mo.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-contrast', 'style', 'class'],
    });
    const mql = window.matchMedia?.('(prefers-color-scheme: dark)');
    const onMedia = () => {
      if (readyRef.current) postThemeToFrame();
    };
    mql?.addEventListener?.('change', onMedia);
    return () => {
      mo.disconnect();
      mql?.removeEventListener?.('change', onMedia);
    };
  }, [postThemeToFrame]);

  const handleLoad = () => {
    loadCountRef.current += 1;
    if (loadCountRef.current > 1) {
      setNavBlocked(true);
      return;
    }
    postThemeToFrame();
  };

  const inlineCap = containerWidth < 640 ? 450 : 800;
  const inlineHeight = expanded
    ? Math.min(2400, Math.max(240, measuredHeight))
    : Math.min(inlineCap, Math.max(120, measuredHeight));

  if (navBlocked) {
    return (
      <div
        className={`flex flex-col items-center justify-center gap-2.5 p-6 text-xs text-center ${className}`}
        style={{ background: 'var(--sidebar)', color: 'var(--muted)', minHeight: mode === 'inline' ? 160 : undefined }}
      >
        <AlertTriangle size={18} style={{ color: 'var(--warn)' }} />
        <div style={{ color: 'var(--fg)' }}>보안 정책에 따라 프레임 내부 이동이 차단되었습니다.</div>
        <button
          type="button"
          onClick={() => setFrameResetCount((n) => n + 1)}
          className="px-3 py-1.5 rounded-lg border cursor-pointer inline-flex items-center gap-1.5"
          style={{ borderColor: 'var(--border)', background: 'var(--card)', color: 'var(--fg)' }}
        >
          <RotateCw size={12} />
          <span>다시 불러오기</span>
        </button>
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className={`relative flex flex-col min-w-0 ${mode === 'standalone' ? 'flex-1 min-h-0 h-full' : ''} ${className}`}
    >
      <iframe
        key={`${frameToken}`}
        ref={iframeRef}
        title={title}
        srcDoc={srcdoc}
        sandbox="allow-scripts allow-forms"
        referrerPolicy="no-referrer"
        onLoad={handleLoad}
        className="w-full border-0 block bg-transparent"
        style={
          mode === 'standalone'
            ? { flex: '1 1 auto', height: '100%', minHeight: 0 }
            : { height: `${inlineHeight}px`, transition: 'height 140ms ease' }
        }
      />

      {runtimeError && (
        <div
          className="px-3 py-1.5 border-t flex items-center justify-between gap-2 text-[11px]"
          style={{
            background: 'color-mix(in srgb, var(--warn) 10%, var(--card))',
            borderColor: 'color-mix(in srgb, var(--warn) 35%, var(--border))',
            color: 'var(--fg-soft)',
          }}
        >
          <span className="inline-flex items-center gap-1.5 min-w-0 truncate">
            <AlertTriangle size={12} className="shrink-0" style={{ color: 'var(--warn)' }} />
            <span className="truncate">스크립트 경고: {runtimeError}</span>
          </span>
          <button
            type="button"
            onClick={() => setRuntimeError(null)}
            className="px-1.5 py-0.5 rounded cursor-pointer hover:bg-[var(--surface)] shrink-0"
            style={{ color: 'var(--muted)' }}
          >
            닫기
          </button>
        </div>
      )}
    </div>
  );
};

interface InlineArtifactSnapshot {
  ok: boolean;
  filePath: string;
  fileName: string;
  content?: string;
  error?: string;
}

export interface InlineHtmlEmbedProps {
  readonly filePath: string;
  readonly groupId?: string;
}

/**
 * Renders `<agent-embed src="file:///.../widget.html"></agent-embed>` live inline inside a chat bubble,
 * with live disk hot-reload and one-click expansion into the full right-side Artifact Pane.
 */
export const InlineHtmlEmbed: React.FC<InlineHtmlEmbedProps> = ({ filePath, groupId }) => {
  const reactId = useId();
  const [snap, setSnap] = useState<InlineArtifactSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [reloadKey, setReloadKey] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const [naturalHeight, setNaturalHeight] = useState<number>(0);

  const loadFile = useCallback(async () => {
    const bridge = getDeskKernelBridge();
    if (!bridge) {
      setSnap({ ok: false, filePath, fileName: filePath.split('/').pop() || filePath, error: '브리지 미연결' });
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const res = await bridge.rpc.invoke<InlineArtifactSnapshot>('pane-artifact:read-file', { filePath });
      setSnap(res);
    } catch (err) {
      setSnap({
        ok: false,
        filePath,
        fileName: filePath.split('/').pop() || filePath,
        error: err instanceof Error ? err.message : 'HTML 아티팩트를 불러오지 못했습니다.',
      });
    } finally {
      setLoading(false);
    }
  }, [filePath]);

  useEffect(() => {
    void loadFile();
  }, [loadFile]);

  // Live auto-reload when agent edits the embedded HTML file on disk
  useEffect(() => {
    const bridge = getDeskKernelBridge();
    if (!bridge || !filePath) return;
    const watchId = `inline-embed-${reactId}`;
    void bridge.rpc.invoke('pane-artifact:watch', { watchId, filePath }).catch(() => {});
    const unsub = bridge.bus.subscribe('pane-artifact:changed', (env) => {
      const payload = env.payload as { watchId?: string; filePath?: string } | undefined;
      if (payload?.watchId === watchId) {
        void loadFile();
      }
    });
    return () => {
      unsub();
      void bridge.rpc.invoke('pane-artifact:unwatch', { watchId }).catch(() => {});
    };
  }, [filePath, loadFile, reactId]);

  const fileName = snap?.fileName || filePath.split('/').pop() || 'widget.html';

  const handleOpenSidePane = () => {
    const opened = openLocalArtifactInPane({
      filePath,
      sourceGroupId: groupId,
    });
    if (!opened) {
      void getDeskKernelBridge()?.rpc.invoke('kernel:shell:open-path', { targetPath: filePath });
    }
  };

  const handleOpenExternal = () => {
    void getDeskKernelBridge()?.rpc.invoke('kernel:shell:open-path', { targetPath: filePath });
  };

  const isClipped = naturalHeight > 804;

  return (
    <div
      className="my-2.5 rounded-xl border overflow-hidden"
      style={{
        background: 'var(--card)',
        borderColor: 'var(--border)',
        boxShadow: 'var(--shadow-sm)',
      }}
    >
      {/* Whisper-clean interactive artifact header */}
      <div
        className="px-3 py-1.5 border-b flex items-center justify-between gap-2 text-[11.5px] select-none"
        style={{ background: 'var(--sidebar)', borderColor: 'var(--border)' }}
      >
        <div className="flex items-center gap-1.5 min-w-0">
          <Sparkles size={12} className="shrink-0" style={{ color: 'var(--accent)' }} />
          <span className="font-semibold truncate" style={{ color: 'var(--fg)' }} title={filePath}>
            {fileName}
          </span>
          <span
            className="px-1.5 py-0.2 rounded-full text-[10px] font-semibold shrink-0"
            style={{
              background: 'color-mix(in srgb, var(--accent) 13%, transparent)',
              color: 'var(--accent)',
            }}
          >
            인터랙티브 UI
          </span>
        </div>

        <div className="flex items-center gap-1 shrink-0">
          {isClipped && (
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="px-1.5 py-0.5 rounded cursor-pointer hover:bg-[var(--surface-active)] inline-flex items-center gap-1 text-[11px]"
              style={{ color: 'var(--muted)' }}
              title={expanded ? '기본 높이로 접기' : '인라인 전체 펼치기'}
            >
              {expanded ? <Minimize2 size={11} /> : <Maximize2 size={11} />}
              <span>{expanded ? '접기' : '펼치기'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={handleOpenSidePane}
            className="px-2 py-0.5 rounded-md cursor-pointer inline-flex items-center gap-1 text-[11px] font-medium transition-colors"
            style={{
              background: 'color-mix(in srgb, var(--accent) 12%, transparent)',
              color: 'var(--accent)',
            }}
            title="우측 아티팩트 패인에서 전체 크기로 조작"
          >
            <PanelRightOpen size={11} />
            <span>우측 패인으로 크게</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setReloadKey((k) => k + 1);
              void loadFile();
            }}
            className="p-1 rounded cursor-pointer hover:bg-[var(--surface-active)]"
            style={{ color: 'var(--muted)' }}
            title="다시 불러오기"
          >
            <RotateCw size={11} className={loading ? 'animate-spin' : ''} />
          </button>
          <button
            type="button"
            onClick={handleOpenExternal}
            className="p-1 rounded cursor-pointer hover:bg-[var(--surface-active)]"
            style={{ color: 'var(--muted)' }}
            title="외부 브라우저로 열기"
          >
            <ExternalLink size={11} />
          </button>
        </div>
      </div>

      {/* Body */}
      {loading && !snap ? (
        <div className="px-4 py-8 text-center text-xs" style={{ color: 'var(--muted)' }}>
          인터랙티브 UI 불러오는 중…
        </div>
      ) : snap && snap.ok && typeof snap.content === 'string' ? (
        <InteractiveHtmlFrame
          html={snap.content}
          mode="inline"
          title={fileName}
          reloadKey={reloadKey}
          expanded={expanded}
          onNaturalHeight={setNaturalHeight}
        />
      ) : (
        <div className="px-4 py-4 flex items-center justify-between gap-3 text-xs" style={{ color: 'var(--muted)' }}>
          <div className="min-w-0">
            <div style={{ color: 'var(--fg)' }}>{snap?.error || 'HTML 아티팩트를 열 수 없습니다.'}</div>
            <div className="font-mono text-[10.5px] truncate mt-0.5 opacity-75">{filePath}</div>
          </div>
          <button
            type="button"
            onClick={handleOpenSidePane}
            className="px-2.5 py-1 rounded-lg border cursor-pointer shrink-0 inline-flex items-center gap-1"
            style={{ borderColor: 'var(--border)', background: 'var(--bg)', color: 'var(--fg)' }}
          >
            <Code2 size={11} />
            <span>파일 열기</span>
          </button>
        </div>
      )}
    </div>
  );
};
