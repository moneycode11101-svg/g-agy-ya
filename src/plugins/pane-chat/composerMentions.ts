import { preservePromptText } from '../../shared/agentProtocol';

export const SIDEBAR_CONVERSATION_MIME = 'application/x-agy-desk-conversation';

export interface MentionedConversation {
  readonly conversationId: string;
  readonly title: string;
  readonly adapterId?: string;
  readonly projectLabel?: string;
  readonly cwd?: string;
}

export interface AttachedWebLink {
  readonly url: string;
  readonly title: string;
  readonly hostname: string;
  readonly loading?: boolean;
}

export interface DragPayloadSnapshot {
  readonly types?: readonly string[];
  readonly conversationJson?: string;
  readonly mozUrl?: string;
  readonly html?: string;
  readonly uriList?: string;
  readonly plain?: string;
}

export function decodeHtmlEntities(raw: string): string {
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

export function normalizeHttpUrl(raw: string): { url: string; hostname: string } | null {
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (!u.hostname) return null;
    return { url: u.href, hostname: u.hostname.replace(/^www\./i, '') };
  } catch {
    return null;
  }
}

export function fallbackLinkTitle(url: string): string {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./i, '');
    const cleanPath = u.pathname.replace(/\/+$/, '');
    if (cleanPath && cleanPath !== '/') {
      const lastSeg = decodeURIComponent(cleanPath.split('/').filter(Boolean).pop() || '');
      if (lastSeg && lastSeg.length <= 42) {
        return `${host} · ${lastSeg}`;
      }
    }
    return host || url;
  } catch {
    return url;
  }
}

export function extractStandalonePastedUrl(raw: string): { url: string; hostname: string } | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('\n') || trimmed.includes('\r')) return null;
  return normalizeHttpUrl(trimmed);
}

/**
 * Parses a dragged web link from Chromium/Electron/macOS drag payloads (`text/x-moz-url`,
 * `text/html` anchor, `text/uri-list`, or standalone `text/plain` URL), extracting an immediate
 * title whenever the source browser provided one.
 */
export function extractWebLinkFromDragData(
  data: DragPayloadSnapshot
): { url: string; hostname: string; title?: string } | null {
  // 1) `text/x-moz-url`: line 1 = URL, line 2 = Title (provided by Chrome, Arc, Safari, Firefox, Electron)
  if (data.mozUrl) {
    const lines = data.mozUrl
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length > 0) {
      const parsed = normalizeHttpUrl(lines[0]);
      if (parsed) {
        const title = lines[1] ? lines[1].trim() : undefined;
        return {
          ...parsed,
          title: title && title !== parsed.url ? title : undefined,
        };
      }
    }
  }

  // 2) `text/html`: `<a ... href="https://...">Link Title</a>`
  if (data.html) {
    const anchorMatch = data.html.match(/<a\b[^>]*\bhref=["'](https?:\/\/[^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
    if (anchorMatch) {
      const parsed = normalizeHttpUrl(decodeHtmlEntities(anchorMatch[1]));
      if (parsed) {
        const rawInner = anchorMatch[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
        const title = decodeHtmlEntities(rawInner).trim();
        return {
          ...parsed,
          title: title && title !== parsed.url ? title : undefined,
        };
      }
    }
  }

  // 3) `text/uri-list`
  if (data.uriList) {
    for (const line of data.uriList.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const parsed = normalizeHttpUrl(trimmed);
      if (parsed) {
        return parsed;
      }
    }
  }

  // 4) Standalone `text/plain` HTTP(S) URL
  if (data.plain) {
    const parsed = extractStandalonePastedUrl(data.plain);
    if (parsed) {
      return parsed;
    }
  }

  return null;
}

export function parseDraggedConversationJson(raw: string): MentionedConversation | null {
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const conversationId = typeof parsed.conversationId === 'string' ? parsed.conversationId.trim() : '';
    const title = typeof parsed.title === 'string' ? parsed.title.trim() : '';
    if (!conversationId) return null;
    return {
      conversationId,
      title: title || conversationId.slice(0, 8),
      adapterId: typeof parsed.adapterId === 'string' ? parsed.adapterId : undefined,
      projectLabel: typeof parsed.projectLabel === 'string' ? parsed.projectLabel : undefined,
      cwd: typeof parsed.cwd === 'string' ? parsed.cwd : undefined,
    };
  } catch {
    return null;
  }
}

export function hasDraggedConversationPayload(types: readonly string[] | undefined): boolean {
  if (!types) return false;
  return types.includes(SIDEBAR_CONVERSATION_MIME);
}

export function hasWebLinkDragPayload(types: readonly string[] | undefined): boolean {
  if (!types) return false;
  return (
    types.includes('text/x-moz-url') ||
    types.includes('text/uri-list') ||
    types.includes('text/html')
  );
}

/**
 * Formats the outgoing user prompt with attached web links (titled markdown links)
 * and dragged sidebar conversation mentions, while strictly preserving original Unicode text
 * (compound emoji ZWJ, Persian/Urdu ZWNJ, Hindi/Malayalam clusters).
 */
export function formatPromptWithMentions(
  rawText: string,
  links: readonly AttachedWebLink[],
  conversations: readonly MentionedConversation[]
): string {
  const baseText = preservePromptText(rawText);
  const parts: string[] = [];

  if (conversations.length > 0) {
    const convLines = conversations.map((c) => {
      const meta = [c.projectLabel, c.adapterId].filter(Boolean).join(' · ');
      return `@[대화: ${c.title}](conversation://${c.conversationId})${meta ? ` (${meta})` : ''}`;
    });
    parts.push(convLines.join('\n'));
  }

  if (links.length > 0) {
    const linkLines = links
      .filter((l) => !baseText.includes(l.url))
      .map((l) => {
        const cleanTitle = (l.title || l.hostname || l.url).replace(/[\[\]\r\n]/g, ' ').trim();
        return `[${cleanTitle}](${l.url})`;
      });
    if (linkLines.length > 0) {
      parts.push(linkLines.join('\n'));
    }
  }

  if (baseText) {
    parts.push(baseText);
  }

  return parts.join('\n\n');
}
