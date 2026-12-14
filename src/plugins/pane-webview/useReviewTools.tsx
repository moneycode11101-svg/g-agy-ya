import React, { useEffect, useRef, useState } from 'react';
import { MousePointer2, ScrollText } from 'lucide-react';
import { useLayoutStore, type DeskClientContext } from '../../kernel/client';
import { attachReview, reviewTarget } from '../pane-git-diff/comments';
import { allowedOrigin, ConsoleReview, formatElement, type ElementSummary } from './review';

interface Guest extends HTMLElement {
  getURL(): string;
  getWebContentsId(): number;
}

function originOf(guest: Guest | null, origins: unknown) {
  try {
    return guest && allowedOrigin(guest.getURL(), origins);
  } catch {
    return null;
  }
}

export function useReviewTools(ctx: DeskClientContext, ref: React.RefObject<Guest | null>, active: boolean,
                               tabId: string, cwd: string | undefined, origins: unknown) {
  const entries = useRef(new ConsoleReview());
  const revision = useRef(0);
  const consent = useRef<string | null>(null);
  const [listening, setListening] = useState(false);
  const [count, setCount] = useState(0);
  const [picking, setPicking] = useState(false);
  const [sending, setSending] = useState(false);
  const [preview, setPreview] = useState<{ text: string; through?: number } | null>(null);

  const stop = () => {
    consent.current = null;
    entries.current.clear();
    setCount(0);
    setListening(false);
    setPreview(null);
  };

  useEffect(() => {
    const guest = ref.current;
    stop();
    setPicking(false);
    if (!guest || !active || !cwd) return;
    const reset = () => {
      revision.current++;
      stop();
      setPicking(false);
    };
    const log = (event: Event) => {
      if (!consent.current || originOf(guest, origins) !== consent.current) return;
      const { level, message, sourceId } = event as Event & { level: number; message: string; sourceId?: string };
      if (!sourceId || allowedOrigin(sourceId, origins) !== consent.current) return;
      entries.current.push(level, message);
      setCount(entries.current.count);
    };
    guest.addEventListener('did-start-navigation', reset);
    guest.addEventListener('did-navigate', reset);
    guest.addEventListener('did-navigate-in-page', reset);
    guest.addEventListener('console-message', log);
    return () => {
      revision.current++;
      consent.current = null;
      entries.current.clear();
      guest.removeEventListener('did-start-navigation', reset);
      guest.removeEventListener('did-navigate', reset);
      guest.removeEventListener('did-navigate-in-page', reset);
      guest.removeEventListener('console-message', log);
    };
  }, [active, ref, tabId, cwd, origins]);

  const allow = () => {
    if (!cwd) {
      ctx.ui.toast('프로젝트 채팅 옆에 웹뷰를 새로 열어 주세요.', 'warn');
      return null;
    }
    const origin = active && originOf(ref.current, origins);
    if (!origin) ctx.ui.toast('허용 사이트의 공개 화면만 첨부할 수 있습니다. 웹뷰 설정을 확인하세요.', 'warn');
    return origin;
  };

  const pick = async (event: React.MouseEvent<HTMLDivElement>) => {
    const guest = ref.current;
    if (!picking || !event.nativeEvent.isTrusted || !guest || !allow()) return;
    setPicking(false);
    const boundary = event.currentTarget.getBoundingClientRect();
    const page = revision.current;
    try {
      const element = await ctx.rpc.invoke<ElementSummary | null>('pane-webview:inspect-pick', {
        guestId: guest.getWebContentsId(),
        x: (event.clientX - boundary.left) / boundary.width,
        y: (event.clientY - boundary.top) / boundary.height,
      });
      if (revision.current !== page) return;
      if (element) setPreview({ text: formatElement(element) });
      else ctx.ui.toast('입력란·보호된 영역 등은 첨부할 수 없습니다.', 'warn');
    } catch {
      ctx.ui.toast('요소를 확인하지 못했습니다. 페이지 로딩 후 다시 시도해 주세요.', 'warn');
    }
  };

  const submit = async () => {
    if (!preview || sending || !allow()) return;
    const page = revision.current;
    setSending(true);
    try {
      const target = reviewTarget(useLayoutStore.getState().groups, 'webview', tabId, cwd);
      if (await attachReview(ctx, 'webview', preview.text, target) && page === revision.current) {
        if (preview.through !== undefined) entries.current.acknowledge(preview.through);
        setCount(entries.current.count);
        setPreview(null);
      }
    } finally {
      setSending(false);
    }
  };

  const consoleButton = listening ? '새 콘솔 경고·오류 첨부 (최근 20건)' : '이 사이트에서 새 콘솔 경고·오류 수집 시작';
  const pickButton = picking ? '요소 찍기 취소' : '요소 찍기';
  const tools = (
    <>
      <button type="button" title={pickButton} aria-label={pickButton} aria-pressed={picking} disabled={sending}
        className="p-1 rounded hover:opacity-80 cursor-pointer" style={{ color: picking ? 'var(--accent)' : 'var(--muted)' }}
        onClick={e => { if (e.nativeEvent.isTrusted && allow()) { setPreview(null); setPicking(!picking); } }}>
        <MousePointer2 size={14} />
      </button>
      <button type="button" title={consoleButton} aria-label={consoleButton} disabled={sending}
        className="p-1 rounded flex items-center gap-1 hover:opacity-80 cursor-pointer"
        style={{ color: listening ? 'var(--accent)' : 'var(--muted)' }}
        onClick={e => {
          if (!e.nativeEvent.isTrusted) return;
          const origin = allow();
          if (!origin) return;
          setPicking(false);
          if (!listening) {
            consent.current = origin;
            setListening(true);
            ctx.ui.toast('이 탭의 새 경고·오류를 최대 20개 보관합니다. 다시 누르면 첨부할 수 있습니다.', 'info');
            return;
          }
          const current = entries.current.peek();
          if (current) setPreview(current);
          else ctx.ui.toast('첨부할 새 경고·오류가 없습니다.', 'info');
        }}>
        <ScrollText size={14} />{listening && count}
      </button>
      {listening && <button type="button" disabled={sending} onClick={stop} title="콘솔 수집 중단 및 버퍼 지우기" className="text-[11px] shrink-0">중지</button>}
    </>
  );

  const overlay = picking ? (
    <div className="absolute inset-0 z-10 cursor-crosshair" onClick={e => void pick(e)}
      onContextMenu={e => { e.preventDefault(); e.stopPropagation(); setPicking(false); }}>
      <span className="absolute top-2 left-2 rounded shadow px-3 py-1 text-xs pointer-events-none"
        style={{ color: 'var(--fg)', background: 'var(--card)' }}>대상을 클릭하세요 · 우클릭 취소</span>
    </div>
  ) : preview ? (
    <div className="absolute bottom-2 inset-x-2 z-10 border rounded-lg p-3 shadow-lg text-xs"
      style={{ background: 'var(--card)', borderColor: 'var(--border)' }}>
      <strong>채팅에 첨부할 내용 확인</strong>
      <pre className="my-2 whitespace-pre-wrap break-all max-h-44 overflow-auto select-text">{preview.text}</pre>
      <div className="flex items-center gap-3 justify-end">
        <span className="mr-auto" style={{ color: 'var(--muted)' }}>민감한 내용이 있으면 취소하세요.</span>
        <button type="button" disabled={sending} onClick={() => setPreview(null)}>취소</button>
        <button type="button" disabled={sending} onClick={e => { if (e.nativeEvent.isTrusted) void submit(); }} style={{ color: 'var(--accent)' }}>입력창에 첨부</button>
      </div>
    </div>
  ) : null;
  return { tools, overlay };
}
