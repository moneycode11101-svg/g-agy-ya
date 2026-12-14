import { inspectAt } from './inspectAt';
import { webContents } from 'electron';
import { allowedOrigin, safeExcerpt, type ElementSummary } from '../../../src/plugins/pane-webview/review';

export type PickRequest = { guestId: number; x: number; y: number };

export async function inspectGuest({ guestId, x, y }: PickRequest, callerId: number, origins?: unknown): Promise<ElementSummary | null> {
  if (!Number.isSafeInteger(guestId) || !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= 1 || y >= 1) return null;
  const guest = webContents.fromId(guestId);
  if (!guest || guest.isDestroyed() || guest.getType() !== 'webview' || guest.hostWebContents?.id !== callerId) return null;
  const url = guest.getURL();
  if (guest.isLoadingMainFrame() || !allowedOrigin(url, origins)) return null;
  // Both arguments above are finite numbers. No page text or caller code is interpolated.
  const code = '(' + inspectAt.toString() + ')(' + x + ',' + y + ')';
  const data = await guest.executeJavaScriptInIsolatedWorld(1247, [{ code }]) as ElementSummary | null;
  if (!data || guest.isDestroyed() || guest.hostWebContents?.id !== callerId || guest.getURL() !== url || guest.isLoadingMainFrame()) return null;
  return { ...data, text: safeExcerpt(data.text) || '(직접 텍스트 없음 또는 비공개)' };
}
