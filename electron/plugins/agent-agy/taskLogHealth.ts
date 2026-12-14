import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const MIB = 1024 * 1024;
const WINDOW_MS = 30_000;
const COOLDOWN_MS = 300_000;

export interface TaskLogSample {
  ino: number;
  size: number;
  mtimeMs: number;
}

export interface TaskLogState extends TaskLogSample {
  updates: number[];
  dropAt?: number;
}

export interface TaskLogAlert {
  id: string;
  level: 'critical' | 'warn';
  filePath: string;
  fileName: string;
  sizeBytes: number;
  reason: 'truncate_rewrite' | 'rapid_growth';
  updatesInWindow: number;
  detectedAtMs: number;
  message: string;
}

export function evaluateTaskLogSample(
  previous: TaskLogState | undefined,
  sample: TaskLogSample,
  now: number
): { state: TaskLogState; reason?: TaskLogAlert['reason']; level?: TaskLogAlert['level'] } {
  const state: TaskLogState = { ino: sample.ino, size: sample.size, mtimeMs: sample.mtimeMs, updates: [] };
  if (!previous || previous.ino !== sample.ino) return { state };

  state.updates = previous.updates.filter((at) => now - at <= WINDOW_MS);
  const changed = previous.mtimeMs !== sample.mtimeMs;
  if (changed) state.updates.push(now);
  if (previous.size >= MIB / 2 && sample.size <= previous.size / 2) {
    state.dropAt = now;
    if (!sample.size) return { state, reason: 'truncate_rewrite', level: 'critical' };
  } else if (previous.dropAt !== undefined && now - previous.dropAt <= WINDOW_MS) {
    state.dropAt = previous.dropAt;
    if (changed && sample.size >= previous.size && state.updates.length >= 2) {
      return { state, reason: 'truncate_rewrite', level: sample.size >= 10 * MIB ? 'critical' : 'warn' };
    }
  }
  if (changed && sample.size >= 5 * MIB && state.updates.length >= 3) {
    return { state, reason: 'rapid_growth', level: sample.size >= 10 * MIB ? 'critical' : 'warn' };
  }
  return { state };
}

function taskDirs(id: string): string[] {
  return ['antigravity-cli', 'antigravity'].map((app) =>
    path.join(os.homedir(), '.gemini', app, 'brain', id, '.system_generated', 'tasks')
  );
}

export function createTaskLogMonitor(
  onAlert: (alert: TaskLogAlert) => void,
  directories: (conversationId: string) => readonly string[] = taskDirs
) {
  const active = new Map<string, Map<string, TaskLogState>>();
  const cooldowns = new Map<string, { lastAlertAt: number; level: TaskLogAlert['level'] }>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let scanning = false;
  let disposed = false;

  async function scan() {
    if (scanning || disposed) return;
    scanning = true;
    try {
      const now = Date.now();
      for (const [file, { lastAlertAt }] of cooldowns) {
        if (now - lastAlertAt >= COOLDOWN_MS) cooldowns.delete(file);
      }
      for (const [id, states] of active) {
        const seen = new Set<string>();
        for (const dir of directories(id)) {
          if (active.get(id) !== states) break;
          const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
          for (const entry of entries) {
            if (active.get(id) !== states) break;
            if (!entry.isFile() || !/^task-.*\.log$/.test(entry.name)) continue;
            const filePath = path.join(dir, entry.name);
            const stat = await fs.stat(filePath).catch(() => null);
            if (!stat?.isFile() || active.get(id) !== states) continue;
            seen.add(filePath);
            const { state, reason, level } = evaluateTaskLogSample(states.get(filePath), stat, now);
            states.set(filePath, state);
            if (!reason || !level) continue;
            const last = cooldowns.get(filePath);
            if (last && !(last.level === 'warn' && level === 'critical')) continue;
            cooldowns.set(filePath, { lastAlertAt: now, level });
            onAlert({
              id: `${filePath}:${now}`, level, filePath, fileName: entry.name, sizeBytes: stat.size,
              reason, updatesInWindow: state.updates.length, detectedAtMs: now,
              message: reason === 'truncate_rewrite'
                ? `${entry.name} 크기가 급감해 전체 재기록이 의심됩니다. 백그라운드 작업을 확인하세요.`
                : `${entry.name} 대용량 로그가 반복 갱신되고 있습니다. 백그라운드 작업을 확인하세요.`,
            });
          }
        }
        for (const file of states.keys()) if (!seen.has(file)) states.delete(file);
      }
    } finally {
      scanning = false;
    }
  }

  function setSessions(ids: Iterable<string>) {
    if (disposed) return;
    const next = new Set(ids);
    for (const id of active.keys()) if (!next.has(id)) active.delete(id);
    for (const id of next) {
      if (!active.has(id) && /^[\w-]+$/.test(id)) active.set(id, new Map());
    }
    if (active.size && !timer) {
      timer = setInterval(() => void scan(), 8_000);
      timer.unref();
    } else if (!active.size && timer) {
      clearInterval(timer);
      timer = undefined;
    }
  }

  return {
    setSessions,
    scan,
    dispose() {
      disposed = true;
      clearInterval(timer);
      active.clear();
      cooldowns.clear();
    },
  };
}
