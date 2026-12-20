import { createHash } from 'node:crypto';

interface Grant {
  tab: string;
  turn: string;
  request: string;
  expires: number;
  options: Set<string>;
}

function key(tab: string, turn: string, request: string) {
  return createHash('sha256').update(JSON.stringify([tab, turn, request])).digest('hex');
}

export class PiConfirmationRegistry {
  private readonly pending = new Map<string, Grant>();
  private readonly timer: NodeJS.Timeout;

  constructor(private readonly onExpireOrEvict?: (tab: string, turn: string, request: string) => void) {
    this.timer = setInterval(() => this.sweep(Date.now()), 15_000);
    this.timer.unref();
  }

  private expire(id: string, entry: Grant) {
    this.pending.delete(id);
    this.onExpireOrEvict?.(entry.tab, entry.turn, entry.request);
  }

  private sweep(now: number) {
    for (const [id, entry] of this.pending) if (entry.expires <= now) this.expire(id, entry);
  }

  dispose() {
    clearInterval(this.timer);
    this.pending.clear();
  }

  mint(tab: string, turn: string, request: string, allowedOptionIds: Iterable<string>) {
    const now = Date.now();
    this.sweep(now);
    const id = key(tab, turn, request);
    if (this.pending.has(id)) return;
    this.pending.set(id, { tab, turn, request, expires: now + 300_000, options: new Set(allowedOptionIds) });
    if (this.pending.size > 64) this.expire(...this.pending.entries().next().value!);
  }

  consume(tab: string, turn: string, request: string, option: string) {
    const id = key(tab, turn, request);
    const entry = this.pending.get(id);
    if (!entry) return false;
    if (entry.expires <= Date.now()) {
      this.expire(id, entry);
      return false;
    }
    if (!entry.options.has(option)) return false;
    this.pending.delete(id);
    return true;
  }

  revokeTab(tab: string) {
    for (const [id, entry] of this.pending) if (entry.tab === tab) this.pending.delete(id);
  }

  revokeTurn(tab: string, turn: string) {
    for (const [id, entry] of this.pending) {
      if (entry.tab === tab && entry.turn === turn) this.pending.delete(id);
    }
  }
}
