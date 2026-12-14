import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildAugmentedPath } from '../shared/shellPath';

/**
 * Host Claude session environment variables stripped so child sessions never attach
 * to an outer Claude Code session (ported from t3code `ClaudeHome.ts` / `ClaudeAdapterV2.ts`).
 */
const STRIPPED_HOST_CLAUDE_ENV = [
  'CLAUDECODE',
  'CLAUDE_CODE_SESSION_ID',
  'CLAUDE_CODE_HOST_SESSION_ID',
  'CLAUDE_CODE_CHILD_SESSION',
  'CLAUDE_CODE_SESSION_ATTENDED',
  'CLAUDE_CODE_MESSAGING_SOCKET',
  'CLAUDE_CODE_MESSAGING_TOKEN',
  'CLAUDE_CODE_EXECPATH',
  'CLAUDE_CODE_DESKTOP_APP_VERSION',
  'CLAUDE_EFFORT',
  'CLAUDE_PID',
  'CLAUDE_AGENT_SDK_VERSION',
  // Crucial inside Electron: prevent child Node/Electron processes from misbehaving
  'ELECTRON_RUN_AS_NODE',
] as const;

let warningPatched = false;

/**
 * Suppresses noisy `CLAUDE_SDK_CAN_USE_TOOL_SHADOWED` warning emitted by the SDK
 * whenever `canUseTool` is installed alongside `bypassPermissions` or `allowedTools`.
 */
export function suppressClaudeShadowedWarning(): void {
  if (warningPatched) return;
  warningPatched = true;
  const origEmitWarning = process.emitWarning.bind(process);
  (process as { emitWarning: typeof process.emitWarning }).emitWarning = ((
    warning: string | Error,
    ...rest: unknown[]
  ) => {
    const second = rest[0];
    const code =
      typeof rest[1] === 'string'
        ? rest[1]
        : second && typeof second === 'object' && 'code' in (second as Record<string, unknown>)
          ? String((second as Record<string, unknown>).code)
          : '';
    if (code === 'CLAUDE_SDK_CAN_USE_TOOL_SHADOWED') return;
    return (origEmitWarning as (...a: unknown[]) => void)(warning, ...rest);
  }) as typeof process.emitWarning;
}

export function expandTilde(p: string): string {
  const trimmed = p.trim();
  if (!trimmed) return '';
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

/**
 * Resolves the effective Claude config directory without calling `realpathSync`
 * (macOS Keychain entries are keyed by the literal path).
 */
export function resolveClaudeConfigDir(configured?: string): string {
  const custom = configured ? expandTilde(configured) : '';
  if (custom) return path.resolve(custom);
  const envDir = process.env.CLAUDE_CONFIG_DIR?.trim();
  if (envDir) return path.resolve(envDir);
  return path.join(os.homedir(), '.claude');
}

export const CLAUDE_INITIALIZE_MCP_MIN_VERSION = [2, 1, 325] as const;
export const DEFAULT_CLAUDE_MCP_TOOL_TIMEOUT_MS = '660000';

const CLAUDE_SDK_PKG = '@anthropic-ai/claude-agent-sdk';
const initializeDeliverySupportCache = new Map<string, boolean>();

function isMuslLinux(): boolean {
  if (process.platform !== 'linux') return false;
  try {
    const report =
      typeof process.report?.getReport === 'function'
        ? (process.report.getReport() as { header?: { glibcVersionRuntime?: string } } | null)
        : null;
    return report != null && report.header?.glibcVersionRuntime === undefined;
  } catch {
    return false;
  }
}

function getBundledBinarySubpaths(platform: NodeJS.Platform, arch: string): string[] {
  const ext = platform === 'win32' ? '.exe' : '';
  const pkgNames =
    platform === 'android'
      ? [`${CLAUDE_SDK_PKG}-linux-${arch}-android`]
      : platform === 'linux'
        ? isMuslLinux()
          ? [`${CLAUDE_SDK_PKG}-linux-${arch}-musl`, `${CLAUDE_SDK_PKG}-linux-${arch}`]
          : [`${CLAUDE_SDK_PKG}-linux-${arch}`, `${CLAUDE_SDK_PKG}-linux-${arch}-musl`]
        : [`${CLAUDE_SDK_PKG}-${platform}-${arch}`];
  return pkgNames.map((pkg) => `${pkg}/claude${ext}`);
}

/**
 * Locates the Claude Code binary bundled with `@anthropic-ai/claude-agent-sdk`
 * (platform native binary `@anthropic-ai/claude-agent-sdk-<platform>-<arch>/claude`,
 * with fallback to `cli.js` inside the SDK package).
 */
export function resolveBundledClaudeBinary(opts?: {
  platform?: NodeJS.Platform;
  arch?: string;
  exists?: (p: string) => boolean;
}): string | null {
  const platform = opts?.platform ?? process.platform;
  const arch = opts?.arch ?? process.arch;
  const exists = opts?.exists ?? fs.existsSync;

  const resolvers: NodeRequire[] = [];
  if (typeof require === 'function' && typeof require.resolve === 'function') {
    resolvers.push(require);
  }
  try {
    resolvers.push(createRequire(path.join(process.cwd(), 'package.json')));
  } catch {
    // ignore
  }

  let sdkEntry: string | null = null;
  for (const req of resolvers) {
    try {
      const resolved = req.resolve(CLAUDE_SDK_PKG);
      if (resolved) {
        sdkEntry = resolved;
        break;
      }
    } catch {
      // try next resolver
    }
  }
  if (sdkEntry) {
    try {
      resolvers.unshift(createRequire(sdkEntry));
    } catch {
      // ignore
    }
  }

  const checkExisting = (candidate: string): string | null => {
    try {
      if (candidate.includes('app.asar' + path.sep)) {
        const unpacked = candidate.replace('app.asar' + path.sep, 'app.asar.unpacked' + path.sep);
        if (exists(unpacked)) return unpacked;
      }
      if (exists(candidate)) return candidate;
    } catch {
      // ignore
    }
    return null;
  };

  // Only pair the native optional dependency with its own SDK build. A hoisted
  // older package (or a second package on cwd's search path) must not win just
  // because its binary is present. In an ASAR, read metadata before unpacking.
  function packageVersion(entry: string): string | undefined {
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(path.dirname(entry), 'package.json'), 'utf8'));
      return typeof manifest.version === 'string' ? manifest.version : undefined;
    } catch {
      return undefined;
    }
  }
  const expected = sdkEntry && packageVersion(sdkEntry);
  const subpaths = getBundledBinarySubpaths(platform, arch);
  for (const subpath of subpaths) {
    for (const req of resolvers) {
      try {
        const resolved = req.resolve(subpath);
        if (expected && packageVersion(resolved) !== expected) continue;
        const found = checkExisting(resolved);
        if (found) return found;
      } catch {
        // continue
      }
    }
  }

  if (sdkEntry) {
    const cliJs = path.join(path.dirname(sdkEntry), 'cli.js');
    const found = checkExisting(cliJs);
    if (found) return found;
  }

  return null;
}

export function resolveClaudeBinary(
  configured?: string,
  opts?: { bundledBinary?: string | null }
): string {
  const custom = configured ? expandTilde(configured) : '';
  if (custom && fs.existsSync(custom)) return custom;

  const bundled = opts && 'bundledBinary' in opts ? opts.bundledBinary : resolveBundledClaudeBinary();
  if (bundled) return bundled;

  const home = os.homedir();
  const candidates = [
    path.join(home, '.local', 'bin', 'claude'),
    '/opt/homebrew/bin/claude',
    '/usr/local/bin/claude',
    path.join(home, '.npm-global', 'bin', 'claude'),
  ];
  for (const cand of candidates) {
    try {
      if (fs.existsSync(cand)) return cand;
    } catch {
      // continue
    }
  }
  return 'claude';
}

export function parseClaudeSemver(raw: string | null | undefined): readonly [number, number, number] | null {
  if (!raw) return null;
  const match = /(?:^|[^\d])v?(\d+)\.(\d+)\.(\d+)/i.exec(raw.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function isClaudeSemverAtLeast(
  raw: string | null | undefined,
  min: readonly [number, number, number] = CLAUDE_INITIALIZE_MCP_MIN_VERSION
): boolean {
  const parsed = parseClaudeSemver(raw);
  if (!parsed) return false;
  for (let i = 0; i < 3; i += 1) {
    if (parsed[i] !== min[i]) {
      return parsed[i] > min[i];
    }
  }
  return true;
}

function readExactBinaryVersion(binPath: string): string {
  try {
    const out = execFileSync(binPath, ['--version'], {
      encoding: 'utf8',
      timeout: 2500,
      env: buildClaudeSpawnEnv({}),
    }).trim();
    return out || '미설치';
  } catch {
    return '미설치';
  }
}

/**
 * Checks whether the target Claude CLI supports `mcpServersDelivery: 'initialize'`
 * (SDK bundled binary or explicit CLI `>= 2.1.325`). Falls back safely to `'argv'`
 * for older user-configured binaries (e.g. global `2.1.321`) so startup never crashes.
 */
export function supportsInitializeMcpDelivery(
  cliPath?: string,
  opts?: {
    detectVersion?: (bin: string) => string;
    bundledBinary?: string | null;
  }
): boolean {
  const target = cliPath ? expandTilde(cliPath) : resolveClaudeBinary();
  const bundled = opts && 'bundledBinary' in opts ? opts.bundledBinary : resolveBundledClaudeBinary();
  if (bundled && target && path.resolve(target) === path.resolve(bundled)) {
    return true;
  }
  const cacheKey = target || 'claude';
  if (!opts?.detectVersion && initializeDeliverySupportCache.has(cacheKey)) {
    return initializeDeliverySupportCache.get(cacheKey)!;
  }
  const versionStr = opts?.detectVersion
    ? opts.detectVersion(cacheKey)
    : readExactBinaryVersion(cacheKey);
  const supported = isClaudeSemverAtLeast(versionStr, CLAUDE_INITIALIZE_MCP_MIN_VERSION);
  if (!opts?.detectVersion) {
    initializeDeliverySupportCache.set(cacheKey, supported);
  }
  return supported;
}

export function detectClaudeCliVersion(cliPath?: string): string {
  return readExactBinaryVersion(resolveClaudeBinary(cliPath));
}

export function hasManagedMcpJson(): boolean {
  const managedPath =
    process.platform === 'darwin'
      ? '/Library/Application Support/ClaudeCode/managed-mcp.json'
      : process.platform === 'win32'
        ? 'C:\\Program Files\\ClaudeCode\\managed-mcp.json'
        : '/etc/claude-code/managed-mcp.json';
  try {
    return fs.existsSync(managedPath);
  } catch {
    return false;
  }
}

function readSettingsEntrypoint(configDir: string): string | undefined {
  try {
    const raw = fs.readFileSync(path.join(configDir, 'settings.json'), 'utf8');
    const parsed = JSON.parse(raw) as { env?: Record<string, unknown> };
    const ep = parsed?.env?.CLAUDE_CODE_ENTRYPOINT;
    return typeof ep === 'string' && ep.trim() ? ep.trim() : undefined;
  } catch {
    return undefined;
  }
}

export function buildClaudeSpawnEnv(opts: {
  configDir?: string;
  isResume?: boolean;
  isProbe?: boolean;
}): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const key of STRIPPED_HOST_CLAUDE_ENV) {
    delete env[key];
  }

  env.PATH = buildAugmentedPath(env.PATH || '');

  // Preserve macOS Keychain visibility by NEVER mutating HOME; only set CLAUDE_CONFIG_DIR when custom.
  const customDir = opts.configDir ? path.resolve(expandTilde(opts.configDir)) : '';
  if (customDir) {
    env.CLAUDE_CONFIG_DIR = customDir;
  }

  const effectiveDir = resolveClaudeConfigDir(opts.configDir);
  const settingsEntrypoint = readSettingsEntrypoint(effectiveDir);
  if (settingsEntrypoint) {
    env.CLAUDE_CODE_ENTRYPOINT = settingsEntrypoint;
  } else {
    env.CLAUDE_CODE_ENTRYPOINT = 'agy-desk';
  }

  if (!env.MCP_TOOL_TIMEOUT || !env.MCP_TOOL_TIMEOUT.trim()) {
    env.MCP_TOOL_TIMEOUT = DEFAULT_CLAUDE_MCP_TOOL_TIMEOUT_MS;
  }

  if (opts.isResume) {
    env.MCP_CONNECTION_NONBLOCKING = '0';
  }

  if (opts.isProbe) {
    env.ENABLE_CLAUDEAI_MCP_SERVERS = 'false';
    delete env.FORCE_CODE_TERMINAL;
    env.CLAUDE_CODE_AUTO_CONNECT_IDE = '0';
    env.CLAUDE_CODE_IDE_SKIP_AUTO_INSTALL = '1';
  }

  return env;
}

/**
 * Dynamic ESM loader that survives esbuild CJS bundling without turning `import()` into `require()`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let cachedSdkPromise: Promise<any> | null = null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function loadClaudeAgentSdk(): Promise<any> {
  if (!cachedSdkPromise) {
    const dynamicImport = new Function('spec', 'return import(spec)') as (spec: string) => Promise<unknown>;
    let specifier = '@anthropic-ai/claude-agent-sdk';
    try {
      const req =
        typeof require === 'function' && typeof require.resolve === 'function'
          ? require
          : createRequire(path.join(process.cwd(), 'package.json'));
      const resolved = req.resolve('@anthropic-ai/claude-agent-sdk');
      if (resolved) {
        specifier = pathToFileURL(resolved).href;
      }
    } catch {
      // Fallback to bare ESM specifier
    }
    cachedSdkPromise = dynamicImport(specifier).catch((err) => {
      cachedSdkPromise = null;
      throw err;
    });
  }
  return cachedSdkPromise;
}
