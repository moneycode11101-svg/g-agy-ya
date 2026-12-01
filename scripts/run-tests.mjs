import * as esbuild from 'esbuild';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const testsDir = path.join(root, 'tests');
const bridgeOutPath = path.join(root, 'dist-electron', 'mcp-stdio-bridge.cjs');

// Ensure the standalone stdio MCP bridge bundle exists before running integration tests.
if (!fs.existsSync(bridgeOutPath)) {
  const buildRes = spawnSync(process.execPath, [path.join(root, 'scripts', 'build-electron.mjs')], {
    cwd: root,
    stdio: 'inherit',
  });
  if (buildRes.status !== 0) {
    process.exit(buildRes.status ?? 1);
  }
}

const requested = process.argv.slice(2).filter((arg) => !arg.startsWith('-'));
const testFiles =
  requested.length > 0
    ? requested.map((f) => path.resolve(root, f))
    : fs
        .readdirSync(testsDir)
        .filter((f) => f.endsWith('.test.ts'))
        .sort()
        .map((f) => path.join(testsDir, f));

if (testFiles.length === 0) {
  console.error('[test] No *.test.ts files found in tests/');
  process.exit(1);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-desk-tests-'));
const bundledPaths = [];

try {
  for (const filePath of testFiles) {
    const base = path.basename(filePath, '.ts');
    const outFile = path.join(tmpDir, `${base}.mjs`);
    await esbuild.build({
      entryPoints: [filePath],
      bundle: true,
      platform: 'node',
      target: 'node22',
      format: 'esm',
      external: ['electron', '@anthropic-ai/claude-agent-sdk'],
      outfile: outFile,
    });
    bundledPaths.push(outFile);
  }

  const res = spawnSync(process.execPath, ['--test', ...bundledPaths], {
    cwd: root,
    stdio: 'inherit',
  });
  process.exitCode = res.status ?? 1;
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
