/** Self-contained isolated-world reader. Never access attributes, form values or nested text. */
export function inspectAt(x: number, y: number) {
  const el = document.elementFromPoint(x * innerWidth, y * innerHeight);
  if (!(el instanceof HTMLElement) || el.isContentEditable || el.closest(
    'input,textarea,form,select,option,iframe,object,embed,[contenteditable],[role=textbox],[role=searchbox],[role=combobox],[role=spinbutton],[autocomplete],[inert],[data-secret],[data-token],[data-password],[data-auth],[data-credit-card],[data-email],[data-pii],[data-private],[data-sensitive],[aria-hidden=true],[hidden]'
  )) return null;
  // Only structural/presentation elements; never form controls, embeds, custom UI or page-wide roots.
  if (!/^(?:div|span|p|h[1-6]|a|button|label|strong|b|em|small|li|ul|ol|section|article|nav|header|footer|main|aside|table|th|td|tr|figure|figcaption|img)$/.test(el.localName)) return null;
  const rect = el.getBoundingClientRect();
  if (!Number.isFinite(rect.width) || !Number.isFinite(rect.height)) return null;
  if (rect.width < 1 || rect.height < 1 || getComputedStyle(el).visibility !== 'visible') return null;
  const parts: string[] = [];
  for (let node: Element | null = el; node && parts.length < 24; node = node.parentElement) {
    if (!/^[a-z][a-z0-9]{0,31}$/.test(node.localName)) return null;
    if (getComputedStyle(node).opacity === '0') return null;
    let index = 1;
    for (let prev = node.previousElementSibling; prev; prev = prev.previousElementSibling) {
      if (++index > 10000) return null;
    }
    parts.unshift(node.localName + ':nth-child(' + index + ')');
  }
  const selector = parts.join(' > ');
  if (document.querySelector(selector) !== el) return null;
  let text = '';
  let visited = 0;
  for (const child of el.childNodes) {
    if (++visited > 128) break;
    if (child.nodeType === Node.TEXT_NODE) text += ' ' + (child.nodeValue || '').slice(0, 512);
    if (text.length >= 512) break;
  }
  return { selector, tag: el.localName, text, width: Math.round(rect.width), height: Math.round(rect.height) };
}
