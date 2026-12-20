import type { AgentEvent } from '../../../src/shared/types';

type Delta = Extract<AgentEvent, { type: 'text_delta' | 'thinking_delta' }>;
const limit = 32 * 1024;

export class PiEventCoalescer {
  private readonly pending = new Map<string, { event: Delta; bytes: number; timer: NodeJS.Timeout }>();

  constructor(
    private readonly publish: (event: AgentEvent) => void,
    private readonly foreground: (sid: string) => boolean = () => true,
  ) {}

  push(event: AgentEvent) {
    const sid = 'tabSessionId' in event ? event.tabSessionId : undefined;
    if (event.type !== 'text_delta' && event.type !== 'thinking_delta') {
      if (sid) this.flush(sid);
      this.publish(event);
      return;
    }
    const previous = this.pending.get(event.tabSessionId);
    const bytes = Buffer.byteLength(event.delta);
    if (previous?.event.type === event.type && previous.bytes + bytes <= limit) {
      previous.event.delta += event.delta;
      previous.bytes += bytes;
      return;
    }
    this.flush(event.tabSessionId);
    let delta = event.delta;
    if (bytes > limit) {
      const data = Buffer.from(delta);
      let start = 0;
      while (data.length - start > limit) {
        let end = start + limit;
        while ((data[end] & 0xc0) === 0x80) end--;
        this.publish({ ...event, delta: data.toString('utf8', start, end) });
        start = end;
      }
      delta = data.toString('utf8', start);
    }
    const timer = setTimeout(() => this.flush(event.tabSessionId), this.foreground(event.tabSessionId) ? 16 : 250);
    timer.unref();
    this.pending.set(event.tabSessionId, { event: { ...event, delta }, bytes: Buffer.byteLength(delta), timer });
  }

  flush(sid: string) {
    const item = this.pending.get(sid);
    if (!item) return;
    clearTimeout(item.timer);
    this.pending.delete(sid);
    this.publish(item.event);
  }

  dispose() {
    for (const sid of this.pending.keys()) this.flush(sid);
  }
}
