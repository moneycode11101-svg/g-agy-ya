import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveJagyaHome } from '../shared/jagyaPaths.mjs';
import { buildAugmentedPath } from '../shared/shellPath';

function executable(search: string[], name: string) {
  for (const dir of search) {
    if (!path.isAbsolute(dir)) continue;
    try {
      const file = path.join(dir, name);
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return fs.realpathSync(file);
    } catch {}
  }
}

function mediaEntry(home: string) {
  const base = path.join(home, '.pi', 'agent');
  try {
    const { packages } = JSON.parse(fs.readFileSync(path.join(base, 'settings.json'), 'utf8'));
    for (const source of Array.isArray(packages) ? packages : []) {
      if (typeof source !== 'string' || !/^(?:\/|\.\.?\/|~\/)/.test(source)) continue;
      try {
        const root = fs.realpathSync(path.resolve(base, source.replace(/^~\//, home + '/')));
        const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
        const file = path.join(root, 'index.ts');
        if (pkg.name === 'mm-pi-media' && fs.lstatSync(file).isFile()) return file;
      } catch {}
    }
  } catch {}
}

export function discoverPi(searchPath = buildAugmentedPath(), home = os.homedir()) {
  const search = searchPath.split(path.delimiter).filter(dir => path.isAbsolute(dir));
  const ffmpeg = Boolean(executable(search, 'ffmpeg') && executable(search, 'ffprobe'));
  for (const dir of search) {
    const cli = executable([dir], 'pi');
    if (!cli) continue;
    try {
      const root = path.dirname(path.dirname(path.dirname(cli)));
      const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
      const sdk = path.join(root, 'dist', 'index.js');
      const node = executable([dir, ...search], 'node');
      if (pkg.name !== '@earendil-works/pi-coding-agent' || !node ||
          typeof pkg.version !== 'string' || !fs.statSync(sdk).isFile()) continue;
      return { node, sdk, version: pkg.version as string, media: mediaEntry(home), ffmpeg, searchPath };
    } catch {}
  }
  return { version: null, ffmpeg, searchPath };
}

export function workerEnv(searchPath: string, agentDir: string) {
  const env: NodeJS.ProcessEnv = {
    PATH: searchPath.split(path.delimiter).filter(dir => path.isAbsolute(dir)).join(path.delimiter),
    HOME: os.homedir(),
    JAGYA_HOME: resolveJagyaHome(),
    PI_CODING_AGENT_DIR: agentDir,
    PI_SKIP_VERSION_CHECK: '1',
  };
  for (const key of ['LANG', 'LC_ALL', 'USER', 'SHELL', 'TZ', 'LOGNAME']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const tmp = process.env.TMPDIR || os.tmpdir();
  try { env.TMPDIR = fs.realpathSync(tmp); } catch { env.TMPDIR = tmp; }
  env.CLANG_MODULE_CACHE_PATH = process.env.CLANG_MODULE_CACHE_PATH || path.join(env.TMPDIR, 'agy-pi-clang-cache');
  return env;
}
