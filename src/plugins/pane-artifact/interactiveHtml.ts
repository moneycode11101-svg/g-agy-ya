export interface InteractiveThemeSnapshot {
  readonly scheme: 'light' | 'dark';
  readonly tokens: Readonly<Record<string, string>>;
  readonly fontFamily: string;
}

export type AgentEmbedSegment =
  | { readonly type: 'markdown'; readonly text: string }
  | { readonly type: 'embed'; readonly filePath: string; readonly rawSrc: string };

export const INTERACTIVE_HTML_EXT_RE = /\.html?$/i;

/**
 * Mirrors stock Antigravity `generative_ui` / `SafeContentFrame` strict CSP:
 * - Blocks all external CDNs except the allowlisted Antigravity Tailwind runtime.
 * - Blocks network egress (`connect-src 'none'`), nested frames, objects, base hijack, and form submissions.
 * - Keeps inline scripts/styles and `data:`/`blob:` media working for self-contained interactive widgets.
 */
export const INTERACTIVE_HTML_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' https://www.gstatic.com/antigravity/web/dev/tailwindcss.min.js",
  "style-src 'unsafe-inline'",
  'img-src data: blob: https:',
  'font-src data:',
  "connect-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

const SAFE_CSS_VAL_RE = /[;{}<>\\]|url\(|expression/i;

function sanitizeCssValue(raw: string | null | undefined, fallback: string): string {
  const v = String(raw || '').trim();
  if (!v || v.length > 200 || SAFE_CSS_VAL_RE.test(v)) return fallback;
  return v;
}

function decodeFileUrlToPath(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'file:') return null;
    let p = decodeURIComponent(parsed.pathname);
    if (/^\/[A-Za-z]:\//.test(p)) p = p.slice(1);
    return p || null;
  } catch {
    return null;
  }
}

function safeDecodePath(rawPath: string): string {
  try {
    return decodeURIComponent(rawPath);
  } catch {
    return rawPath;
  }
}

function joinPosix(base: string, rel: string): string {
  const b = base.replace(/\/+$/, '');
  const parts = `${b}/${rel}`.split('/');
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') stack.pop();
    else stack.push(part);
  }
  return `/${stack.join('/')}`;
}

export function isHtmlArtifactPath(filePath: string): boolean {
  const clean = String(filePath || '').trim().split(/[?#]/)[0];
  return INTERACTIVE_HTML_EXT_RE.test(clean);
}

/**
 * Resolves a local `.html`/`.htm` path from `<agent-embed src="...">`.
 * Strictly rejects non-local protocols (`http:`, `https:`, `javascript:`, `data:`),
 * null bytes, and non-HTML targets.
 */
export function resolveAgentEmbedLocalPath(rawSrc: string, baseCwd?: string): string | null {
  const trimmed = String(rawSrc || '').trim();
  if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed) || trimmed.startsWith('//')) return null;

  let resolved: string | null = null;
  if (/^file:/i.test(trimmed)) {
    resolved = decodeFileUrlToPath(trimmed);
  } else if (trimmed.startsWith('/') || trimmed.startsWith('~/') || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    resolved = safeDecodePath(trimmed.split(/[?#]/)[0]);
  } else if (baseCwd && !/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    const cleanRel = safeDecodePath(trimmed.split(/[?#]/)[0]);
    if (cleanRel) resolved = joinPosix(baseCwd, cleanRel);
  }

  if (!resolved || !isHtmlArtifactPath(resolved)) return null;
  return resolved;
}

const AGENT_EMBED_TAG_RE =
  /<agent-embed\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>(?:\s*<\/agent-embed>)?|<agent-embed\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*\/\s*>/gi;

/**
 * Finds fenced code blocks and inline code spans so `<agent-embed>` examples inside
 * documentation/code snippets are never mounted as live iframes.
 */
function findCodeMaskRanges(text: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  const fenceRe = /(^|\n)([ \t]*)(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\3[ \t]*(?=\n|$)|$)/g;
  let m: RegExpExecArray | null;
  while ((m = fenceRe.exec(text)) !== null) {
    const start = m.index + (m[1] ? m[1].length : 0);
    ranges.push([start, m.index + m[0].length]);
  }
  const inlineRe = /(`+)([^`\n]+?)\1/g;
  while ((m = inlineRe.exec(text)) !== null) {
    const s = m.index;
    const e = m.index + m[0].length;
    if (!ranges.some(([rs, re]) => s >= rs && e <= re)) {
      ranges.push([s, e]);
    }
  }
  return ranges;
}

function isInsideRanges(pos: number, ranges: ReadonlyArray<[number, number]>): boolean {
  for (const [s, e] of ranges) {
    if (pos >= s && pos < e) return true;
  }
  return false;
}

/**
 * Splits markdown into interleaved markdown prose and validated `<agent-embed>` interactive HTML blocks.
 */
export function parseAgentEmbedSegments(markdown: string, baseCwd?: string): AgentEmbedSegment[] {
  if (!markdown || !markdown.toLowerCase().includes('<agent-embed')) {
    return markdown ? [{ type: 'markdown', text: markdown }] : [];
  }

  const maskRanges = findCodeMaskRanges(markdown);
  const segments: AgentEmbedSegment[] = [];
  let cursor = 0;
  AGENT_EMBED_TAG_RE.lastIndex = 0;

  let m: RegExpExecArray | null;
  while ((m = AGENT_EMBED_TAG_RE.exec(markdown)) !== null) {
    if (isInsideRanges(m.index, maskRanges)) continue;
    const rawSrc = m[1] || m[2] || m[3] || m[4] || '';
    const filePath = resolveAgentEmbedLocalPath(rawSrc, baseCwd);
    if (!filePath) continue;

    if (m.index > cursor) {
      const chunk = markdown.slice(cursor, m.index);
      if (chunk.trim()) {
        segments.push({ type: 'markdown', text: chunk });
      }
    }
    segments.push({ type: 'embed', filePath, rawSrc });
    cursor = m.index + m[0].length;
  }

  if (cursor === 0) {
    return [{ type: 'markdown', text: markdown }];
  }
  if (cursor < markdown.length) {
    const tail = markdown.slice(cursor);
    if (tail.trim()) {
      segments.push({ type: 'markdown', text: tail });
    }
  }
  return segments;
}

/**
 * Reads live theme tokens from `제제이야` (`document.documentElement`) and maps them onto
 * stock Antigravity's complete `generative_ui` semantic token contract plus host tokens.
 */
export function readHostThemeSnapshot(): InteractiveThemeSnapshot {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return buildDefaultThemeSnapshot('light');
  }

  const root = document.documentElement;
  const dsTheme = root.dataset.theme;
  const prefersDark = Boolean(window.matchMedia?.('(prefers-color-scheme: dark)').matches);
  const scheme: 'light' | 'dark' =
    dsTheme === 'dark' ? 'dark' : dsTheme === 'light' ? 'light' : prefersDark ? 'dark' : 'light';

  const cs = window.getComputedStyle(root);
  const g = (prop: string, fb: string) => sanitizeCssValue(cs.getPropertyValue(prop), fb);
  const isDark = scheme === 'dark';

  const bg = g('--bg', isDark ? '#111317' : '#ffffff');
  const sidebar = g('--sidebar', isDark ? '#16181d' : '#f7f8fa');
  const surface = g('--surface', isDark ? '#1d2027' : '#f3f4f6');
  const surfaceActive = g('--surface-active', isDark ? '#252932' : '#eaedf2');
  const card = g('--card', isDark ? '#181b21' : '#ffffff');
  const border = g('--border', isDark ? '#252932' : '#eceef2');
  const borderStrong = g('--border-strong', isDark ? '#323846' : '#dde1e8');
  const fg = g('--fg', isDark ? '#eef1f6' : '#181a1f');
  const fgSoft = g('--fg-soft', isDark ? '#cbd5e1' : '#374151');
  const muted = g('--muted', isDark ? '#848d9d' : '#848c99');
  const placeholder = g('--placeholder', isDark ? '#5f6878' : '#9ca3af');
  const accent = g('--accent', isDark ? '#4c8dff' : '#3b82f6');
  const ok = g('--ok', isDark ? '#22c55e' : '#16a34a');
  const warn = g('--warn', isDark ? '#f59e0b' : '#b45309');
  const danger = g('--danger', isDark ? '#f87171' : '#b91c1c');
  const fontFamily = sanitizeCssValue(
    window.getComputedStyle(document.body).fontFamily,
    '-apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", "Pretendard", "Inter", sans-serif'
  );

  return {
    scheme,
    fontFamily,
    tokens: {
      // Stock Antigravity `generative_ui` semantic tokens
      '--background': bg,
      '--content': bg,
      '--card': card,
      '--card-foreground': fg,
      '--sidebar': sidebar,
      '--card-border': border,
      '--border': border,
      '--foreground': fg,
      '--muted': surface,
      '--muted-foreground': muted,
      '--placeholder': placeholder,
      '--code-foreground': fg,
      '--primary': accent,
      '--primary-foreground': '#ffffff',
      '--secondary': surface,
      '--secondary-foreground': fgSoft,
      '--accent': accent,
      '--accent-foreground': '#ffffff',
      '--link': accent,
      '--ring': accent,
      '--success': ok,
      '--warning': warn,
      '--error': danger,
      '--chart-1': '#3b82f6',
      '--chart-2': '#10b981',
      '--chart-3': '#d97706',
      '--chart-4': '#8b5cf6',
      '--chart-5': '#ec4899',
      '--chart-6': '#06b6d4',
      // Host `제제이야` alias tokens (so native mockups using `--bg`/`--fg` also sync live)
      '--bg': bg,
      '--fg': fg,
      '--fg-soft': fgSoft,
      '--surface': surface,
      '--surface-active': surfaceActive,
      '--border-strong': borderStrong,
      '--ok': ok,
      '--warn': warn,
      '--danger': danger,
      '--font-family': fontFamily,
      '--editor-font-family': 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    },
  };
}

export function buildDefaultThemeSnapshot(scheme: 'light' | 'dark'): InteractiveThemeSnapshot {
  const isDark = scheme === 'dark';
  const bg = isDark ? '#111317' : '#ffffff';
  const card = isDark ? '#181b21' : '#ffffff';
  const sidebar = isDark ? '#16181d' : '#f7f8fa';
  const surface = isDark ? '#1d2027' : '#f3f4f6';
  const border = isDark ? '#252932' : '#eceef2';
  const fg = isDark ? '#eef1f6' : '#181a1f';
  const fgSoft = isDark ? '#cbd5e1' : '#374151';
  const muted = isDark ? '#848d9d' : '#848c99';
  const accent = isDark ? '#4c8dff' : '#3b82f6';
  const fontFamily = '-apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", "Pretendard", "Inter", sans-serif';
  return {
    scheme,
    fontFamily,
    tokens: {
      '--background': bg,
      '--content': bg,
      '--card': card,
      '--card-foreground': fg,
      '--sidebar': sidebar,
      '--card-border': border,
      '--border': border,
      '--foreground': fg,
      '--muted': surface,
      '--muted-foreground': muted,
      '--placeholder': isDark ? '#5f6878' : '#9ca3af',
      '--code-foreground': fg,
      '--primary': accent,
      '--primary-foreground': '#ffffff',
      '--secondary': surface,
      '--secondary-foreground': fgSoft,
      '--accent': accent,
      '--accent-foreground': '#ffffff',
      '--link': accent,
      '--ring': accent,
      '--success': isDark ? '#22c55e' : '#16a34a',
      '--warning': isDark ? '#f59e0b' : '#b45309',
      '--error': isDark ? '#f87171' : '#b91c1c',
      '--chart-1': '#3b82f6',
      '--chart-2': '#10b981',
      '--chart-3': '#d97706',
      '--chart-4': '#8b5cf6',
      '--chart-5': '#ec4899',
      '--chart-6': '#06b6d4',
      '--bg': bg,
      '--fg': fg,
      '--fg-soft': fgSoft,
      '--surface': surface,
      '--surface-active': isDark ? '#252932' : '#eaedf2',
      '--border-strong': isDark ? '#323846' : '#dde1e8',
      '--ok': isDark ? '#22c55e' : '#16a34a',
      '--warn': isDark ? '#f59e0b' : '#b45309',
      '--danger': isDark ? '#f87171' : '#b91c1c',
      '--font-family': fontFamily,
      '--editor-font-family': 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    },
  };
}

function serializeForInlineScript(val: unknown): string {
  return JSON.stringify(val)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function buildBridgeScript(token: string, mode: 'inline' | 'standalone', initialScheme: 'light' | 'dark'): string {
  const safeToken = serializeForInlineScript(token);
  const safeMode = serializeForInlineScript(mode);
  const safeScheme = serializeForInlineScript(initialScheme);

  return `(function(){
  'use strict';
  var TOKEN = ${safeToken};
  var MODE = ${safeMode};
  var scheme = ${safeScheme};
  var root = document.documentElement;
  root.classList.remove('light', 'dark');
  root.classList.add(scheme);
  if (!root.hasAttribute('data-theme')) {
    root.setAttribute('data-theme', scheme);
  }
  function post(msg) {
    try { window.parent.postMessage(Object.assign({ token: TOKEN }, msg), '*'); } catch (e) {}
  }
  var lastHeight = 0;
  var rafId = 0;
  function measureAndPost() {
    rafId = 0;
    if (MODE !== 'inline') return;
    var body = document.body;
    if (!body) return;
    var h = Math.max(
      body.scrollHeight || 0,
      body.offsetHeight || 0,
      root.scrollHeight || 0
    );
    h = Math.min(20000, Math.max(60, Math.ceil(h)));
    if (Math.abs(h - lastHeight) >= 2) {
      lastHeight = h;
      post({ type: 'AGY_EMBED_RESIZE', height: h });
    }
  }
  function scheduleMeasure() {
    if (MODE !== 'inline' || rafId) return;
    rafId = requestAnimationFrame(measureAndPost);
  }
  function onReady() {
    post({ type: 'AGY_EMBED_READY' });
    measureAndPost();
    if (MODE === 'inline' && typeof ResizeObserver !== 'undefined' && document.body) {
      try {
        var ro = new ResizeObserver(scheduleMeasure);
        ro.observe(document.body);
        ro.observe(root);
      } catch (e) {}
    }
    if (MODE === 'inline' && typeof MutationObserver !== 'undefined' && document.body) {
      try {
        var mo = new MutationObserver(scheduleMeasure);
        mo.observe(document.body, { childList: true, subtree: true, attributes: true });
      } catch (e) {}
    }
    setTimeout(scheduleMeasure, 120);
    setTimeout(scheduleMeasure, 420);
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', onReady, { once: true });
  } else {
    onReady();
  }
  window.addEventListener('load', scheduleMeasure);
  window.addEventListener('message', function(ev) {
    var d = ev && ev.data;
    if (!d || typeof d !== 'object' || d.token !== TOKEN) return;
    if (d.type === 'AGY_EMBED_THEME') {
      if (d.tokens && typeof d.tokens === 'object') {
        var keys = Object.keys(d.tokens);
        for (var i = 0; i < keys.length; i++) {
          var k = keys[i];
          var v = d.tokens[k];
          if (typeof k === 'string' && k.indexOf('--') === 0 && typeof v === 'string') {
            root.style.setProperty(k, v);
          }
        }
      }
      if (d.scheme === 'light' || d.scheme === 'dark') {
        root.classList.remove('light', 'dark');
        root.classList.add(d.scheme);
        root.setAttribute('data-theme', d.scheme);
        root.style.colorScheme = d.scheme;
        try {
          window.dispatchEvent(new CustomEvent('themechange', { detail: { theme: d.scheme } }));
        } catch (e) {}
      }
      scheduleMeasure();
    }
  });
  window.addEventListener('error', function(ev) {
    var msg = (ev && ev.message) ? String(ev.message) : '스크립트 실행 오류';
    post({ type: 'AGY_EMBED_ERROR', message: msg.slice(0, 240) });
  });
  window.addEventListener('unhandledrejection', function(ev) {
    var reason = ev && ev.reason;
    var msg = (reason && reason.message) ? String(reason.message) : String(reason || '비동기 실행 오류');
    post({ type: 'AGY_EMBED_ERROR', message: msg.slice(0, 240) });
  });
})();`;
}

/**
 * Builds the sandboxed iframe `srcdoc` document with:
 * 1. Stock Antigravity strict CSP `<meta>` placed first so it governs all subsequent content.
 * 2. Injected host theme CSS variables (`--background`, `--card`, `--foreground`, `--primary`, etc.)
 *    placed BEFORE author `<style>` tags so author overrides still work cleanly.
 * 3. Lightweight ResizeObserver + live `themechange` + runtime error bridge script.
 */
export function buildInteractiveHtmlSrcdoc(
  rawHtml: string,
  opts: {
    readonly token: string;
    readonly mode: 'inline' | 'standalone';
    readonly theme: InteractiveThemeSnapshot;
  }
): string {
  const { token, mode, theme } = opts;
  const cssVarsDecl = Object.entries(theme.tokens)
    .map(([k, v]) => `${k}:${v}`)
    .join(';');

  const bodyBg = mode === 'inline' ? 'transparent' : 'var(--background)';
  const baseStyle =
    `:root{${cssVarsDecl};color-scheme:${theme.scheme};}` +
    `html,body{margin:0;padding:0;background:${bodyBg};color:var(--foreground);` +
    `font-family:${theme.fontFamily};font-size:14px;-webkit-font-smoothing:antialiased;}`;

  const prelude =
    `<meta charset="utf-8">` +
    `<meta http-equiv="Content-Security-Policy" content="${INTERACTIVE_HTML_CSP}">` +
    `<meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<style data-agy-host-theme="true">${baseStyle}</style>` +
    `<script data-agy-host-bridge="true">${buildBridgeScript(token, mode, theme.scheme)}</script>`;

  const trimmed = String(rawHtml || '').trim();
  const headOpenMatch = /<head\b[^>]*>/i.exec(trimmed);
  if (headOpenMatch) {
    const insertAt = headOpenMatch.index + headOpenMatch[0].length;
    return `${trimmed.slice(0, insertAt)}\n${prelude}\n${trimmed.slice(insertAt)}`;
  }

  const htmlOpenMatch = /<html\b[^>]*>/i.exec(trimmed);
  if (htmlOpenMatch) {
    const insertAt = htmlOpenMatch.index + htmlOpenMatch[0].length;
    return `${trimmed.slice(0, insertAt)}\n<head>${prelude}</head>\n${trimmed.slice(insertAt)}`;
  }

  return (
    `<!doctype html><html class="${theme.scheme}" data-theme="${theme.scheme}">` +
    `<head>${prelude}</head>` +
    `<body>${trimmed}</body></html>`
  );
}
