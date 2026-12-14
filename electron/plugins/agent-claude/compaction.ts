import type { Query, Settings } from '@anthropic-ai/claude-agent-sdk';
import type { ClaudePluginConfig } from '../../../src/plugins/agent-claude/types';
import type { SessionMetrics } from '../../../src/shared/types';

type Flags = Pick<Settings, 'autoCompactEnabled' | 'precomputeCompactionEnabled' |
  'idleCompaction' | 'autoCompactWindow' | 'autoContinueAtUsageLimit'>;

export function claudeCompactSettings(cfg: Readonly<ClaudePluginConfig>): Flags {
  const raw = cfg.autoCompactWindow;
  const value = typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw) : raw;
  // Only per-model Settings accepts the literal 'auto'. At the top level omit
  // the key on start, then use null on a live update to clear an old override.
  const valid = typeof value === 'number' && Number.isInteger(value) && value >= 100_000 && value <= 1_000_000;
  return {
    autoCompactEnabled: cfg.autoCompactEnabled !== false,
    precomputeCompactionEnabled: cfg.autoCompactEnabled !== false && cfg.precomputeCompactionEnabled !== false,
    idleCompaction: cfg.idleCompaction !== false,
    ...(valid ? { autoCompactWindow: value } : {}),
    autoContinueAtUsageLimit: false, // The host owns the single cancellable 5h timer.
  };
}

type Summary = Pick<SessionMetrics, 'autoCompactThreshold' | 'isAutoCompactEnabled'>;

/** One live SDK query per session. No full context dumps or token-count requests. */
export class ClaudeCompactSettings {
  private version = 0;
  private summaryRequest = 0;
  private pending = Promise.resolve();
  private flags: Flags;
  private summary: Summary = {};
  private applied = false;

  constructor(cfg: Readonly<ClaudePluginConfig>, private readonly changed: () => void) {
    this.flags = claudeCompactSettings(cfg);
  }

  get metrics() {
    return {
      ...this.summary,
      isAutoCompactEnabled: this.flags.autoCompactEnabled && this.summary.isAutoCompactEnabled !== false,
      precomputeCompactionEnabled: this.flags.precomputeCompactionEnabled && this.summary.isAutoCompactEnabled !== false,
      idleCompactionEnabled: this.flags.idleCompaction,
    };
  }

  async apply(query: Query, cfg: Readonly<ClaudePluginConfig>): Promise<void> {
    const flags = claudeCompactSettings(cfg);
    if (this.applied && JSON.stringify(this.flags) === JSON.stringify(flags)) return;
    this.applied = false;
    this.summary = {};
    const version = ++this.version;
    // Serialize writes, coalescing rapid edits. Never let an out-of-order
    // response from an older flag layer replace the latest SDK summary.
    this.pending = this.pending.then(async () => {
      if (version !== this.version) return;
      try {
        if (typeof query.applyFlagSettings !== 'function') return;
        await query.applyFlagSettings({ ...flags, autoCompactWindow: flags.autoCompactWindow ?? null });
        this.flags = flags;
        this.applied = version === this.version;
      } catch {
        // The SDK retains its previous layer on rejection; allow a later retry.
      }
    });
    await this.pending;
    if (version === this.version) {
      this.changed();
      await this.refresh(query);
    }
  }

  async refresh(query: Query): Promise<void> {
    if (typeof query.getContextUsage !== 'function') return;
    const version = this.version;
    const request = ++this.summaryRequest;
    await this.pending;
    if (version !== this.version || request !== this.summaryRequest) return;
    try {
      const response = await query.getContextUsage({ detail: 'summary' });
      if (version !== this.version || request !== this.summaryRequest || !response) return;
      const { autoCompactThreshold, isAutoCompactEnabled } = response;
      this.summary = {
        ...(typeof autoCompactThreshold === 'number' && Number.isFinite(autoCompactThreshold) && autoCompactThreshold > 0
          ? { autoCompactThreshold } : {}),
        ...(typeof isAutoCompactEnabled === 'boolean' ? { isAutoCompactEnabled } : {}),
      };
      this.changed();
    } catch {
      // Old SDK/CLI: keep metrics derived from streamed usage and configured flags.
    }
  }
}
