import { createHash, randomUUID } from 'node:crypto';
import type { TrailingEnvelopeMessage } from './inbox';
import { redact } from './sessionDirectory';

type Delivery = 'delivered' | 'unconfirmed' | 'undelivered';
export interface PeerMessageReceipt {
  readonly messageId: string;
  readonly fromSessionId: string;
  readonly targetSessionId: string;
  readonly createdAt: number;
  status: 'sending' | 'queued' | Delivery;
  hold?: 'held' | 'released' | 'dropped';
  readAt?: number;
  repliedAt?: number;
  errorCode?: string;
}

export interface PeerSendInput {
  fromSessionId: string;
  targetSessionId: string;
  message: string;
  taskId?: string;
  hold?: boolean;
  clientRequestId?: string;
}

interface PeerOptions {
  enqueue: (targetSessionId: string, message: TrailingEnvelopeMessage) => void;
  canSend: (fromSessionId: string, targetSessionId: string) => boolean;
  now?: () => number;
  onChange?: () => void;
}

interface PeerResult {
  ok: boolean;
  queued?: boolean;
  messageId?: string;
  receipt?: PeerMessageReceipt;
  targetSessionId?: string;
  error?: string;
  errorCode?: string;
  duplicate?: boolean;
}

interface Entry {
  receipt: PeerMessageReceipt;
  fingerprint: string;
  requestKey?: string;
  envelope?: TrailingEnvelopeMessage;
}

const pair = (a: string, b: string) => JSON.stringify([a, b].sort());
const fail = (error: string): PeerResult => ({ ok: false, error, errorCode: error });

export class PeerMessaging {
  private readonly entries = new Map<string, Entry>();
  private readonly loops = new Map<string, number>();
  private readonly now: () => number;

  constructor(private readonly opts: PeerOptions) {
    this.now = opts.now ?? Date.now;
  }

  snapshot(sessionId?: string) {
    const entries = [...this.entries.values()].reverse().filter(({ receipt: r }) =>
      sessionId === undefined || this.opts.canSend(r.fromSessionId, r.targetSessionId));
    const peerReceipts = entries.filter(({receipt}) => sessionId === undefined ||
      receipt.fromSessionId === sessionId || receipt.targetSessionId === sessionId)
      .slice(0, 20).map(({ receipt }) => ({ ...receipt }));
    const peerHolds = entries.flatMap(({receipt: r, envelope}) =>
      r.hold === 'held' && envelope && (sessionId === undefined || r.targetSessionId === sessionId)
        ? [{ messageId: r.messageId, fromSessionId: r.fromSessionId, targetSessionId: r.targetSessionId,
          createdAt: r.createdAt, message: envelope.text, origin: 'peer' as const, hold: 'held' as const }]
        : []);
    return { peerReceipts, peerHolds };
  }

  private result(entry: Entry, duplicate = false): PeerResult {
    const r = entry.receipt;
    return {
      ok: r.status !== 'undelivered' && r.status !== 'unconfirmed',
      messageId: r.messageId, receipt: { ...r }, targetSessionId: r.targetSessionId,
      queued: r.status === 'queued' && r.hold !== 'held',
      ...(duplicate ? { duplicate } : {}),
      ...(r.errorCode ? { error: r.errorCode, errorCode: r.errorCode } : {}),
    };
  }

  private changed(): void {
    this.opts.onChange?.();
  }

  send(input: PeerSendInput): PeerResult {
    const {fromSessionId: from, targetSessionId: to, message} = input;
    if (typeof from !== 'string' || typeof to !== 'string' || !from || !to || from === to ||
      typeof message !== 'string' || !message.trim() || message.length > 64_000 ||
      (input.clientRequestId !== undefined && (typeof input.clientRequestId !== 'string' ||
        !input.clientRequestId.trim() || input.clientRequestId.length > 256))) return fail('invalid_arguments');
    if (!this.opts.canSend(from, to)) return fail('not-authorized');
    const fingerprint = createHash('sha256').update(JSON.stringify([from, to, message])).digest('hex');
    const requestKey = input.clientRequestId ? JSON.stringify([from, to, input.clientRequestId]) : undefined;
    for (const entry of this.entries.values()) {
      if (requestKey && entry.requestKey === requestKey) {
        return entry.fingerprint === fingerprint ? this.result(entry, true) : fail('request-id-conflict');
      }
      // Replayed calls (including an MCP reconnect without a request ID)
      // cannot bypass a pending hold or retry an ambiguous delivery.
      if (entry.fingerprint === fingerprint &&
          (entry.receipt.status === 'unconfirmed' || entry.receipt.status === 'sending' ||
           entry.receipt.status === 'queued')) return this.result(entry, true);
    }

    const key = pair(from, to);
    const count = this.loops.get(key) ?? 0;
    const receipt: PeerMessageReceipt = {
      messageId: 'peer-' + randomUUID(), fromSessionId: from, targetSessionId: to,
      createdAt: this.now(), status: 'sending',
    };
    const entry: Entry = { receipt, fingerprint, requestKey };
    if (this.entries.size >= 512) {
      const finished = [...this.entries.values()].find(e =>
        e.receipt.status === 'delivered' || e.receipt.status === 'undelivered');
      if (!finished) return fail('peer-queue-full');
      this.entries.delete(finished.receipt.messageId);
    }
    this.entries.set(receipt.messageId, entry);
    if (count >= 20) {
      receipt.status = 'undelivered';
      receipt.errorCode = 'loop-paused';
      this.changed();
      return this.result(entry);
    }
    this.loops.set(key, count + 1);
    entry.envelope = {
      messageId: receipt.messageId, from, origin: 'peer', kind: 'agent-message', text: redact(message),
      ...(input.taskId ? { taskId: input.taskId } : {}),
    };
    this.changed();
    if (receipt.status !== 'sending') return this.result(entry);
    if (input.hold) {
      receipt.hold = 'held';
      receipt.status = 'queued';
      this.changed();
    } else {
      this.dispatch(entry);
    }
    return this.result(entry);
  }

  private dispatch(entry: Entry): void {
    const {receipt: r, envelope} = entry;
    if (!envelope) return;
    delete entry.envelope;
    if (!this.opts.canSend(r.fromSessionId, r.targetSessionId)) {
      r.status = 'undelivered';
      r.errorCode = 'not-authorized';
      if (r.hold) r.hold = 'dropped';
      this.changed();
      return;
    }
    r.status = 'queued';
    try {
      this.opts.enqueue(r.targetSessionId, envelope);
      for (const previous of [...this.entries.values()].reverse()) {
        const reverse = previous.receipt;
        if (reverse.fromSessionId === r.targetSessionId && reverse.targetSessionId === r.fromSessionId &&
            reverse.status === 'delivered' && reverse.repliedAt === undefined) {
          reverse.repliedAt = this.now();
          break;
        }
      }
    } catch {
      r.status = 'unconfirmed';
      r.errorCode = 'unconfirmed';
    }
    this.changed();
  }

  decideHold(sessionId: string, messageId: string, decision: 'release' | 'drop' | 'released' | 'dropped'): PeerResult {
    const entry = this.entries.get(messageId);
    if (!entry || entry.receipt.targetSessionId !== sessionId || entry.receipt.hold !== 'held') return fail('hold-not-found');
    if (decision === 'drop' || decision === 'dropped') {
      delete entry.envelope;
      entry.receipt.hold = 'dropped';
      entry.receipt.status = 'undelivered';
      entry.receipt.errorCode = 'dropped';
      this.changed();
      return { ...this.result(entry), ok: true, error: undefined, errorCode: undefined };
    }
    if (decision !== 'release' && decision !== 'released') return fail('invalid_arguments');
    entry.receipt.hold = 'released';
    this.dispatch(entry);
    return this.result(entry);
  }

  isQueued(messageId: string, from?: string, to?: string): boolean {
    const r = this.entries.get(messageId)?.receipt;
    return r?.status === 'queued' && r.hold !== 'held' &&
      (from === undefined || r.fromSessionId === from) && (to === undefined || r.targetSessionId === to) &&
      this.opts.canSend(r.fromSessionId, r.targetSessionId);
  }

  /** Closing a tab ends its identity. A later tab must not inherit old receipts. */
  forget(sessionId: string): void {
    let changed = false;
    for (const [id, entry] of this.entries) {
      const r = entry.receipt;
      if (r.fromSessionId !== sessionId && r.targetSessionId !== sessionId) continue;
      delete entry.envelope;
      r.status = 'undelivered';
      r.errorCode = 'session-closed';
      this.entries.delete(id);
      changed = true;
    }
    this.noteHumanInput(sessionId);
    if (changed) this.changed();
  }

  revoke(sessionId: string, targetSessionId?: string): void {
    let changed = false;
    for (const entry of this.entries.values()) {
      const r = entry.receipt;
      const counterpart = r.fromSessionId === sessionId ? r.targetSessionId :
        r.targetSessionId === sessionId ? r.fromSessionId : undefined;
      if (!counterpart || (targetSessionId && counterpart !== targetSessionId)) continue;
      if (r.status !== 'queued' && r.status !== 'sending') continue;
      delete entry.envelope;
      if (r.hold === 'held') r.hold = 'dropped';
      r.status = 'undelivered';
      r.errorCode = 'authorization-revoked';
      changed = true;
    }
    if (changed) this.changed();
  }

  markDelivery(messageId: string, status: Delivery): boolean {
    const r = this.entries.get(messageId)?.receipt;
    if (!r || r.hold === 'held' || r.status !== 'queued' ||
        (status === 'delivered' && !this.opts.canSend(r.fromSessionId, r.targetSessionId))) return false;
    r.status = status;
    if (status !== 'delivered') r.errorCode = status;
    this.changed();
    return true;
  }

  markRead(sessionId: string, messageId: string): PeerResult {
    const entry = this.entries.get(messageId);
    if (!entry || entry.receipt.targetSessionId !== sessionId || entry.receipt.status !== 'delivered' ||
        !this.opts.canSend(entry.receipt.fromSessionId, sessionId)) return fail('message-not-found');
    if (entry.receipt.readAt === undefined) {
      entry.receipt.readAt = this.now();
      this.changed();
    }
    return this.result(entry);
  }

  noteHumanInput(sessionId: string): void {
    for (const key of this.loops.keys()) {
      if ((JSON.parse(key) as string[]).includes(sessionId)) this.loops.delete(key);
    }
  }
}
