import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let cachedToolchainPaths: readonly string[] | null = null;

function compareSemverDirDesc(a: string, b: string): number {
  const pa = a.replace(/^v/i, '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.replace(/^v/i, '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return b.localeCompare(a);
}

/**
 * Resolves the user's preferred nvm node `bin/` directory without spawning a login shell.
 * Honors `~/.nvm/alias/default` when resolvable, otherwise picks the highest installed semver.
 */
function resolveNvmBinDir(home: string): string | null {
  const nvmDir = process.env.NVM_DIR?.trim() || path.join(home, '.nvm');
  const versionsDir = path.join(nvmDir, 'versions', 'node');
  try {
    if (!fs.existsSync(versionsDir)) return null;
    const entries = fs
      .readdirSync(versionsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^v?\d+/i.test(d.name))
      .map((d) => d.name)
      .sort(compareSemverDirDesc);
    if (entries.length === 0) return null;

    // Follow simple nvm default alias (e.g. "24", "v24.19.0", "lts/*")
    const defaultAliasPath = path.join(nvmDir, 'alias', 'default');
    if (fs.existsSync(defaultAliasPath)) {
      const alias = fs.readFileSync(defaultAliasPath, 'utf8').trim();
      if (alias) {
        const cleanAlias = alias.replace(/^v/i, '');
        const matched = entries.find((e) => {
          const clean = e.replace(/^v/i, '');
          return clean === cleanAlias || clean.startsWith(`${cleanAlias}.`);
        });
        if (matched) {
          const candidate = path.join(versionsDir, matched, 'bin');
          if (fs.existsSync(candidate)) return candidate;
        }
      }
    }

    const latest = path.join(versionsDir, entries[0]!, 'bin');
    return fs.existsSync(latest) ? latest : null;
  } catch {
    return null;
  }
}

/**
 * Discovers common macOS/Linux user toolchain bin directories (nvm, fnm, volta, bun, cargo,
 * homebrew, ~/.local/bin) via fast pure-fs checks so GUI-launched Electron child CLIs never
 * fail with `command not found: npm / node / cargo`.
 */
export function discoverUserToolchainPaths(home: string = os.homedir()): readonly string[] {
  const candidates: Array<string | null> = [
    path.join(home, '.local', 'bin'),
    resolveNvmBinDir(home),
    path.join(home, '.volta', 'bin'),
    path.join(home, '.fnm', 'current', 'bin'),
    path.join(home, '.asdf', 'shims'),
    path.join(home, '.mise', 'shims'),
    path.join(home, '.bun', 'bin'),
    path.join(home, '.cargo', 'bin'),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ];

  const existing: string[] = [];
  const seen = new Set<string>();
  for (const dir of candidates) {
    if (!dir || seen.has(dir)) continue;
    try {
      if (fs.existsSync(dir)) {
        seen.add(dir);
        existing.push(dir);
      }
    } catch {
      // ignore unreadable dirs
    }
  }
  return existing;
}

/**
 * Builds a deduplicated PATH string combining discovered user toolchain directories
 * with `existingPath` (defaulting to `process.env.PATH`).
 */
export function buildAugmentedPath(existingPath: string = process.env.PATH || ''): string {
  if (!cachedToolchainPaths) {
    cachedToolchainPaths = discoverUserToolchainPaths();
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of [...cachedToolchainPaths, ...existingPath.split(':')]) {
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out.join(':');
}

export function resetCachedToolchainPathsForTest(): void {
  cachedToolchainPaths = null;
}
