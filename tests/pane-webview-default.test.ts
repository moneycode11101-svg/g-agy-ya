import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { KernelConfigStore } from '../electron/kernel/configStore';
import type { PluginManifest } from '../src/kernel/shared/types';

const google = 'https://www.google.com';
const localhost = 'http://localhost:5173';

test('webview host and client default to Google', async () => {
  const require = createRequire(path.resolve('package.json'));
  const esbuild: typeof import('esbuild') = require('esbuild');
  const { outputFiles } = await esbuild.build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        export { paneWebviewManifest } from './electron/plugins/pane-webview';
        export { paneWebviewClientManifest } from './src/plugins/pane-webview';
      `,
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    plugins: [{
      name: 'stub-electron',
      setup(build) {
        build.onResolve({ filter: /^electron$/ }, () => ({ path: 'electron', namespace: 'stub' }));
        build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'module.exports = {}' }));
      },
    }],
  });
  const manifests: Record<string, PluginManifest> = await import(
    `data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`
  );
  for (const manifest of [manifests.paneWebviewManifest, manifests.paneWebviewClientManifest]) {
    const field = manifest.configSchema?.find(({ key }) => key === 'defaultWebviewUrl');
    assert.equal(field?.defaultValue, google);
    assert.equal(field?.placeholder, google);
  }
});

function pathsFor(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-webview-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return {
    configFilePath: path.join(dir, 'agy-desk-plugins.json'),
    legacySettingsPath: path.join(dir, 'agy-desk-settings.json'),
  };
}

function seedConfig(file: string, defaultWebviewUrl: string) {
  fs.writeFileSync(file, JSON.stringify({
    schemaVersion: 1,
    plugins: { 'pane-webview': { config: { defaultWebviewUrl } } },
  }));
}

for (const legacy of [false, true]) {
  test(`migrates the old ${legacy ? 'flat' : 'plugin'} default only once`, async (t) => {
    const paths = pathsFor(t);
    if (legacy) {
      fs.writeFileSync(paths.legacySettingsPath, JSON.stringify({ defaultWebviewUrl: localhost + '/' }));
    } else {
      seedConfig(paths.configFilePath, localhost);
    }

    const store = new KernelConfigStore(paths);
    assert.equal(store.getPluginConfig('pane-webview').defaultWebviewUrl, google);
    assert.equal(store.getDocument().migratedLegacyWebviewDefaultUrl, true);
    for (let i = 0; i < 200 && store.getLastSavedAt() === null; i++) await delay(10);
    const saved = JSON.parse(fs.readFileSync(paths.configFilePath, 'utf8'));
    assert.equal(saved.plugins['pane-webview'].config.defaultWebviewUrl, google);
    assert.equal(saved.migratedLegacyWebviewDefaultUrl, true);

    await store.updatePluginConfig('pane-webview', { defaultWebviewUrl: localhost });
    const reloaded = new KernelConfigStore(paths);
    assert.equal(reloaded.getPluginConfig('pane-webview').defaultWebviewUrl, localhost);
  });
}

test('preserves a custom URL and subsequent explicit localhost choice', async (t) => {
  const paths = pathsFor(t);
  const custom = 'https://aistudio.google.com';
  seedConfig(paths.configFilePath, custom);
  const store = new KernelConfigStore(paths);
  assert.equal(store.getPluginConfig('pane-webview').defaultWebviewUrl, custom);
  await store.updatePluginConfig('pane-webview', { defaultWebviewUrl: localhost });
  assert.equal(new KernelConfigStore(paths).getPluginConfig('pane-webview').defaultWebviewUrl, localhost);
});
