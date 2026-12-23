// Adapted from t3code ProviderSessionManager (MIT, © 2026 T3 Tools Inc.; see agent-codex/steerReceipts.ts).
import os from 'node:os';

export function networkFingerprint(interfaces = os.networkInterfaces()): string {
  return Object.entries(interfaces).flatMap(([name, addresses]) =>
    (addresses ?? []).filter(a => !a.internal && (a.family === 'IPv4' || a.family === 'IPv6'))
      .map(a => JSON.stringify([name, a.family, a.address]))
  ).sort().join('\n');
}

export class NetworkWatch {
  private last?: string;
  private listeners = new Set<() => void>();
  private timer?: ReturnType<typeof setInterval>;
  private monitor?: Electron.PowerMonitor;

  constructor(private snapshot: () => string = networkFingerprint) {}

  check = () => {
    let next: string;
    try { next = this.snapshot(); } catch { return; }
    const previous = this.last;
    this.last = next;
    if (previous === undefined || previous === next) return;
    for (const callback of [...this.listeners]) {
      try { callback(); } catch (err) { console.warn('Idle network release failed', err); }
    }
  };

  subscribe(callback: () => void) {
    if (!this.listeners.size) {
      this.check();
      this.timer = setInterval(this.check, 30_000);
      this.timer.unref();
      if (process.versions.electron && process.type === 'browser') {
        this.monitor = require('electron').powerMonitor;
        this.monitor?.on('resume', this.check);
      }
    }
    this.listeners.add(callback);
    return () => {
      this.listeners.delete(callback);
      if (!this.listeners.size) {
        clearInterval(this.timer);
        this.monitor?.off('resume', this.check);
        this.last = undefined;
      }
    };
  }
}

export const networkWatch = new NetworkWatch();
