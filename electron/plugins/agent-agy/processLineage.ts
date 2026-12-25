import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';

/**
 * Pure TypeScript process-lineage tracker ported from Paperclip's `antigravity-process-lineage.ts`.
 *
 * Tracks the exact `(pid, startedMs)` subtree and PGID closure spawned by an `agy acp` daemon or
 * `agy -p` one-shot process so reparented helper commands can be terminated safely on exit without
 * ever signalling a recycled PID or touching unrelated `agy` processes belonging to the same user.
 */

export interface LineageEntry {
  pid: number;
  ppid: number;
  pgid: number;
  startedMs: number;
  zombie: boolean;
  sid?: number | null;
}

export interface ProcessTableRead {
  entries: LineageEntry[];
  unreadable: number[];
}

export interface LineageObservation {
  live: LineageEntry[];
  unresolved: number[];
}

export interface TerminateLineageOptions {
  readTable?: () => Promise<ProcessTableRead>;
  readStarts?: (pids: readonly number[]) => Promise<Map<number, number>>;
  killFn?: (pid: number, signal: NodeJS.Signals) => void;
}

/**
 * Parses `/bin/ps -A -o pid=,ppid=,pgid=,stat=,lstart=` output captured with `LANG=C TZ=UTC`.
 */
export function parsePsTable(output: string): { entries: LineageEntry[]; unreadable: number[] } {
  const entries: LineageEntry[] = [];
  const unreadable: number[] = [];

  for (const rawLine of output.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const [pidStr, ppidStr, pgidStr, statStr, ...startTokens] = line.split(/\s+/);
    if (!pidStr || !/^\d+$/.test(pidStr)) {
      throw new Error(`Unexpected process table output: "${line.slice(0, 80)}"`);
    }
    const pid = Number(pidStr);
    const startedMs =
      startTokens.length === 5 ? Date.parse(`${startTokens.join(' ')} UTC`) : Number.NaN;
    if (
      !/^\d+$/.test(ppidStr ?? '') ||
      !/^\d+$/.test(pgidStr ?? '') ||
      !/^[A-Za-z+<>NLsWX-]+$/.test(statStr ?? '') ||
      !Number.isFinite(startedMs)
    ) {
      unreadable.push(pid);
      continue;
    }
    entries.push({
      pid,
      ppid: Number(ppidStr),
      pgid: Number(pgidStr),
      sid: null,
      startedMs,
      zombie: statStr!.startsWith('Z'),
    });
  }

  return { entries, unreadable };
}

/** Parses `/proc/<pid>/stat` on Linux. */
export function parseProcStat(pid: number, stat: string): LineageEntry | null {
  const closeParen = stat.lastIndexOf(')');
  if (closeParen < 0) return null;
  const fields = stat.slice(closeParen + 2).trim().split(' ');
  const state = fields[0];
  const ppid = Number(fields[1]);
  const pgid = Number(fields[2]);
  const sid = Number(fields[3]);
  const startedMs = Number(fields[19]);
  if (!state || ![ppid, pgid, sid, startedMs].every(Number.isSafeInteger)) {
    return null;
  }
  return {
    pid,
    ppid,
    pgid,
    sid,
    startedMs,
    zombie: state === 'Z' || state === 'X',
  };
}

function runPs(args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      '/bin/ps',
      [...args],
      {
        encoding: 'utf8',
        timeout: 2_000,
        maxBuffer: 8 * 1024 * 1024,
        env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', TZ: 'UTC' },
      },
      (err, stdout) => {
        if (err) reject(err);
        else resolve(stdout);
      }
    );
  });
}

async function readLinuxEntry(pid: number): Promise<LineageEntry | 'gone' | 'unreadable'> {
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    return parseProcStat(pid, stat) ?? 'unreadable';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ESRCH' ? 'gone' : 'unreadable';
  }
}

function assertCompleteRead(read: ProcessTableRead): ProcessTableRead {
  if (!read.entries.some((entry) => entry.pid === process.pid)) {
    throw new Error('Process table read is incomplete (current process missing)');
  }
  return read;
}

/**
 * Reads the host process table numerically (never inspects arguments or environment).
 */
export async function readProcessTable(
  platform: NodeJS.Platform = process.platform
): Promise<ProcessTableRead> {
  let read: ProcessTableRead;
  if (platform === 'linux') {
    const names = await readdir('/proc');
    const pids = names.filter((n) => /^\d+$/.test(n)).map(Number);
    const rows = await Promise.all(pids.map(async (pid) => ({ pid, row: await readLinuxEntry(pid) })));
    read = {
      entries: rows.flatMap(({ row }) => (typeof row === 'object' ? [row] : [])),
      unreadable: rows.flatMap(({ pid, row }) => (row === 'unreadable' ? [pid] : [])),
    };
  } else if (platform === 'darwin') {
    const output = await runPs(['-A', '-o', 'pid=,ppid=,pgid=,stat=,lstart=']);
    read = parsePsTable(output);
  } else {
    throw new Error(`Process lineage tracking is not supported on platform "${platform}"`);
  }
  return assertCompleteRead(read);
}

/**
 * Re-reads current start times for the specified PIDs immediately before sending a signal.
 */
export async function readCurrentStarts(pids: readonly number[]): Promise<Map<number, number>> {
  const starts = new Map<number, number>();
  if (pids.length === 0) return starts;

  if (process.platform === 'linux') {
    for (const pid of pids) {
      const row = await readLinuxEntry(pid);
      if (typeof row === 'object' && !row.zombie) {
        starts.set(pid, row.startedMs);
      }
    }
    return starts;
  }

  if (process.platform === 'darwin') {
    const output = await runPs(['-o', 'pid=,ppid=,pgid=,stat=,lstart=', '-p', pids.join(',')]).catch(
      () => ''
    );
    if (!output.trim()) return starts;
    try {
      const parsed = parsePsTable(output);
      for (const entry of parsed.entries) {
        if (!entry.zombie) {
          starts.set(entry.pid, entry.startedMs);
        }
      }
    } catch {
      // Do not signal anything if output could not be parsed safely.
    }
  }

  return starts;
}

/**
 * Tracks a single `agy` root PID plus its transitive child / PGID / session closure using
 * `(pid, startedMs)` identity pairs.
 */
export class AgyProcessLineage {
  readonly rootPid: number;
  private readonly members = new Map<number, number>();
  private readonly memberMeta = new Map<number, { pgid: number | null; sid: number | null }>();
  private readonly groups = new Map<number, number>();
  private readonly sessions = new Map<number, number>();
  private rootStartedMs: number | null = null;

  constructor(rootPid: number) {
    this.rootPid = rootPid;
  }

  clear(): void {
    this.members.clear();
    this.memberMeta.clear();
    this.groups.clear();
    this.sessions.clear();
    this.rootStartedMs = null;
  }

  /**
   * Updates tracked membership from a process table snapshot.
   *
   * Rules:
   * - A process belongs if it is `rootPid` (matching initial `startedMs`), OR its `ppid` is a
   *   member that started no later than it, OR its `pgid`/`sid` is led by a member that started
   *   no later than it.
   * - Reused PIDs (same PID, different `startedMs`) are evicted BEFORE closure expansion so an
   *   unrelated process can never pull its children into this lineage.
   * - Never admits PID <= 1 or `process.pid` (the host Electron process).
   */
  observe(input: ProcessTableRead | readonly LineageEntry[]): LineageObservation {
    const read: ProcessTableRead = Array.isArray(input)
      ? { entries: [...input], unreadable: [] }
      : (input as ProcessTableRead);
    const { entries, unreadable } = read;

    const byPid = new Map<number, LineageEntry>(entries.map((entry) => [entry.pid, entry]));
    const unknown = new Set<number>(unreadable);

    const record = (entry: LineageEntry) => {
      this.members.set(entry.pid, entry.startedMs);
      this.memberMeta.set(entry.pid, { pgid: entry.pgid, sid: entry.sid ?? null });
      if (entry.pgid === entry.pid) {
        this.groups.set(entry.pid, entry.startedMs);
      }
      if (entry.sid != null && entry.sid === entry.pid) {
        this.sessions.set(entry.pid, entry.startedMs);
      }
    };

    const root = byPid.get(this.rootPid);
    if (
      root &&
      !root.zombie &&
      root.pid > 1 &&
      root.pid !== process.pid &&
      (this.rootStartedMs === null || this.rootStartedMs === root.startedMs)
    ) {
      this.rootStartedMs = root.startedMs;
      record(root);
    }

    // Evict any PID that now belongs to a different process before expanding children/groups.
    for (const table of [this.members, this.groups, this.sessions]) {
      for (const [id, startedMs] of [...table.entries()]) {
        const current = byPid.get(id);
        if (current && current.startedMs !== startedMs) {
          table.delete(id);
          if (table === this.members) this.memberMeta.delete(id);
        }
      }
    }

    const hasLeader = (table: Map<number, number>, id: number | null | undefined, childStartedMs: number) => {
      if (id == null) return false;
      const leaderStartedMs = table.get(id);
      return leaderStartedMs !== undefined && leaderStartedMs <= childStartedMs;
    };

    // Fixed-point closure across parent, process-group, and session leadership.
    for (let changed = true; changed; ) {
      changed = false;
      for (const entry of entries) {
        if (
          entry.zombie ||
          this.members.has(entry.pid) ||
          entry.pid <= 1 ||
          entry.pid === process.pid
        ) {
          continue;
        }
        if (
          hasLeader(this.members, entry.ppid, entry.startedMs) ||
          hasLeader(this.groups, entry.pgid, entry.startedMs) ||
          hasLeader(this.sessions, entry.sid, entry.startedMs)
        ) {
          record(entry);
          changed = true;
        }
      }
    }

    const live: LineageEntry[] = [];
    const unresolved: number[] = [];
    for (const [pid, startedMs] of [...this.members.entries()]) {
      const entry = byPid.get(pid);
      if (!entry) {
        if (unknown.has(pid)) {
          unresolved.push(pid);
        } else {
          this.members.delete(pid);
          this.memberMeta.delete(pid);
        }
        continue;
      }
      if (entry.startedMs !== startedMs || entry.zombie) {
        this.members.delete(pid);
        this.memberMeta.delete(pid);
        continue;
      }
      record(entry);
      live.push(entry);
    }

    // Reparented children may still share a departed leader's group or session.
    const liveGroups = new Set(live.map(entry => entry.pgid));
    const liveSessions = new Set(live.map(entry => entry.sid));
    for (const pid of unresolved) {
      const meta = this.memberMeta.get(pid);
      if (meta?.pgid != null) liveGroups.add(meta.pgid);
      if (meta?.sid != null) liveSessions.add(meta.sid);
    }
    for (const id of this.groups.keys()) {
      if (!this.members.has(id) && !unknown.has(id) && !liveGroups.has(id)) this.groups.delete(id);
    }
    for (const id of this.sessions.keys()) {
      if (!this.members.has(id) && !unknown.has(id) && !liveSessions.has(id)) this.sessions.delete(id);
    }
    return { live, unresolved };
  }

  getTrackedMembers(): ReadonlyMap<number, number> {
    return new Map(this.members);
  }

  getTrackedPids(): number[] {
    return [...this.members.keys()];
  }

  matchesIdentity(pid: number, startedMs: number): boolean {
    const recorded = this.members.get(pid);
    return recorded !== undefined && recorded === startedMs;
  }
}

/**
 * Re-queries `/bin/ps` immediately before signalling and only signals living members whose
 * `(pid, startedMs)` pair matches the tracked lineage exactly.
 *
 * Returns the list of PIDs that were actually signalled.
 */
export async function terminateLineage(
  lineage: AgyProcessLineage,
  signal: 'SIGTERM' | 'SIGKILL' = 'SIGTERM',
  opts?: TerminateLineageOptions
): Promise<number[]> {
  if (process.platform === 'win32' && !opts?.readTable && !opts?.readStarts) {
    return [];
  }

  const killFn = opts?.killFn ?? ((pid: number, sig: NodeJS.Signals) => process.kill(pid, sig));

  let candidates: Array<{ pid: number; startedMs: number }> = [];

  if (opts?.readTable) {
    try {
      const table = await opts.readTable();
      const observed = lineage.observe(table);
      candidates = observed.live.map((e) => ({ pid: e.pid, startedMs: e.startedMs }));
    } catch {
      candidates = [...lineage.getTrackedMembers().entries()].map(([pid, startedMs]) => ({
        pid,
        startedMs,
      }));
    }
  } else if (opts?.readStarts) {
    candidates = [...lineage.getTrackedMembers().entries()].map(([pid, startedMs]) => ({
      pid,
      startedMs,
    }));
  } else {
    try {
      const table = await readProcessTable();
      const observed = lineage.observe(table);
      candidates = observed.live.map((e) => ({ pid: e.pid, startedMs: e.startedMs }));
    } catch {
      candidates = [...lineage.getTrackedMembers().entries()].map(([pid, startedMs]) => ({
        pid,
        startedMs,
      }));
    }
  }

  const filtered = candidates.filter((c) => c.pid > 1 && c.pid !== process.pid);
  if (filtered.length === 0) return [];

  let currentStarts: Map<number, number>;
  if (opts?.readStarts) {
    currentStarts = await opts.readStarts(filtered.map((c) => c.pid));
  } else if (opts?.readTable) {
    // Re-read immediately before signalling so a recycled PID is never signalled.
    currentStarts = new Map<number, number>();
    try {
      const freshTable = await opts.readTable();
      for (const entry of freshTable.entries) {
        if (!entry.zombie) {
          currentStarts.set(entry.pid, entry.startedMs);
        }
      }
    } catch {
      return [];
    }
  } else {
    currentStarts = await readCurrentStarts(filtered.map((c) => c.pid));
  }

  const signalled: number[] = [];
  for (const target of filtered) {
    if (currentStarts.get(target.pid) !== target.startedMs) {
      // PID already exited or was recycled by an unrelated process — skip!
      continue;
    }
    try {
      killFn(target.pid, signal);
      signalled.push(target.pid);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'ESRCH') {
        // Ignore permission errors or race exits; never crash caller teardown.
      }
    }
  }

  return signalled;
}
