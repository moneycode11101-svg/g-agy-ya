import { useLayoutEffect, useRef, useState, type KeyboardEvent, type RefObject } from 'react';

type Edge = 'start' | 'end';

export function placeComposerPopup(
  anchor: Pick<DOMRect, 'top' | 'bottom' | 'left' | 'right'>, viewportWidth: number, viewportHeight: number,
  preferredWidth: number, align: Edge = 'start',
) {
  const pad = 10;
  const gap = 8;
  const width = Math.min(preferredWidth, Math.max(0, viewportWidth - 2 * pad));
  const x = align === 'start' ? anchor.left : anchor.right - width;
  const left = Math.max(pad, Math.min(x, viewportWidth - width - pad));
  const above = anchor.top - gap - pad;
  const below = viewportHeight - anchor.bottom - gap - pad;
  return {
    width, left,
    maxHeight: Math.max(0, Math.min(480, Math.max(above, below))),
    ...(above >= below ? { bottom: viewportHeight - anchor.top + gap } : { top: anchor.bottom + gap }),
  };
}

export function useComposerPopup(
  open: boolean, anchorRef: RefObject<HTMLElement | null>, width: number, align: Edge = 'start',
) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<ReturnType<typeof placeComposerPopup>>();
  useLayoutEffect(() => {
    const anchor = anchorRef.current;
    if (!open || !anchor) {
      setPosition(undefined);
      return;
    }
    const measure = () => setPosition(placeComposerPopup(
      anchor.getBoundingClientRect(), window.innerWidth, window.innerHeight, width, align,
    ));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(anchor);
    const editor = anchor.closest('form');
    if (editor) observer.observe(editor);
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [open, anchorRef, width, align]);
  const ready = open && !!position;
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!ready || !menu || !anchorRef.current?.matches(':focus-visible')) return;
    (menu.querySelector<HTMLButtonElement>('button[aria-pressed="true"]') ??
      menu.querySelector<HTMLButtonElement>('.model-family') ??
      menu.querySelector<HTMLButtonElement>('button:not(:disabled)'))?.focus();
  }, [ready, anchorRef]);
  return { position: open ? position : undefined, menuRef };
}

export function movePopupFocus(e: KeyboardEvent<HTMLElement>) {
  if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
  const items = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
  const index = items.indexOf(e.target as HTMLButtonElement);
  if (!items.length || index < 0) return;
  e.preventDefault();
  e.stopPropagation();
  const offset = e.key === 'ArrowUp' ? -1 : 1;
  items[(index + items.length + offset) % items.length].focus();
}
