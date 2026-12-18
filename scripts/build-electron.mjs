import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'dist-electron');
fs.mkdirSync(outDir, { recursive: true });

const common = {
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  external: ['electron', 'esbuild', '@anthropic-ai/claude-agent-sdk'],
  sourcemap: true,
};

await Promise.all([
  esbuild.build({
    ...common,
    entryPoints: [path.join(root, 'electron/main.ts')],
    outfile: path.join(outDir, 'main.cjs'),
  }),
  esbuild.build({
    ...common,
    format: 'esm',
    entryPoints: [path.join(root, 'electron/plugins/agent-pi/worker.mjs')],
    outfile: path.join(outDir, 'pi-worker.mjs'),
  }),
  esbuild.build({
    ...common,
    entryPoints: [path.join(root, 'electron/preload.ts')],
    outfile: path.join(outDir, 'preload.cjs'),
  }),
  esbuild.build({
    ...common,
    entryPoints: [path.join(root, 'electron/plugins/agent-orchestrator/mcpStdioBridge.ts')],
    outfile: path.join(outDir, 'mcp-stdio-bridge.cjs'),
  }),
]);

fs.copyFileSync(path.join(root, 'electron/pty_helper.py'), path.join(outDir, 'pty_helper.py'));

console.log('[build:electron] built dist-electron/main.cjs, preload.cjs, mcp-stdio-bridge.cjs, pi-worker.mjs & pty_helper.py');
