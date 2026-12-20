import fs from 'node:fs';
import path from 'node:path';

function stat(file: string) {
  try {
    return fs.statSync(file, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
}

export function canonicalizeExistingDir(dir: string): string {
  if (!path.isAbsolute(dir) || !stat(dir)?.isDirectory()) return dir;
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir;
  }
}

export function discoverProjectEntrypoints(cwd: string): string | null {
  if (!stat(cwd)?.isDirectory()) return null;
  const isFile = (name: string) => stat(path.join(cwd, name))?.isFile();
  const read = (name: string) => {
    const file = path.join(cwd, name);
    const info = stat(file);
    if (!info?.isFile() || info.size > 1024 * 1024) return '';
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return '';
    }
  };

  const lines: string[] = [];
  const scripts = ['test.sh', 'build-app.sh', 'build.sh', 'replay-steering.sh', 'd4ctl.py']
    .map(name => './scripts/' + name).filter(isFile);
  if (scripts.length) lines.push(scripts.join(', '));

  const commands: string[] = [];
  const manifest = read('package.json');
  if (manifest) {
    try {
      const scripts = JSON.parse(manifest)?.scripts;
      for (const key of ['test', 'build', 'typecheck']) {
        if (typeof scripts?.[key] === 'string') commands.push(key === 'test' ? 'npm test' : 'npm run ' + key);
      }
    } catch {
      // Invalid metadata should not hide other entrypoints.
    }
  }
  const makefile = read('Makefile');
  if (/^ *test[ \t]*:/m.test(makefile)) commands.push('make test');
  if (/^ *build[ \t]*:/m.test(makefile)) commands.push('make build');
  if (commands.length) lines.push(commands.join(', '));
  if (isFile('Package.swift')) {
    lines.push('SwiftPM (Package.swift)' + (scripts.includes('./scripts/test.sh') ? ': prefer ./scripts/test.sh over swift test' : ''));
  }
  return lines.length ? ['[Project Entrypoints]', ...lines].join('\n').slice(0, 360) : null;
}
