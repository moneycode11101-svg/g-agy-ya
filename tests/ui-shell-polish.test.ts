import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import type { PluginManifest } from '../src/kernel/shared/types';
import { AGENT_ORCHESTRATOR_MANIFEST } from '../src/plugins/agent-orchestrator/manifest';
import { paneLauncherManifest } from '../src/plugins/pane-launcher/manifest';
import { buildThemeTokens } from '../src/plugins/theme-appearance';
import { themeAppearanceManifest } from '../src/plugins/theme-appearance/manifest';

// Load the actual manifest exports without starting Electron or loading xterm's browser-only CSS.
async function loadPaneManifests(): Promise<Record<string, PluginManifest>> {
  const require = createRequire(resolve('package.json'));
  const esbuild: typeof import('esbuild') = require('esbuild');
  const { outputFiles } = await esbuild.build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        export { paneTerminalManifest } from './electron/plugins/pane-terminal';
        export { paneTerminalClientManifest } from './src/plugins/pane-terminal';
        export { paneWebviewManifest } from './electron/plugins/pane-webview';
        export { paneWebviewClientManifest } from './src/plugins/pane-webview';
        export { paneGitDiffManifest } from './electron/plugins/pane-git-diff';
        export { paneGitDiffClientManifest } from './src/plugins/pane-git-diff';
      `,
    },
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    plugins: [{
      name: 'renderer-dependencies',
      setup(build) {
        build.onResolve({ filter: /^(electron$|@xterm\/)/ }, ({ path }) => ({
          path, namespace: 'stub',
        }));
        build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'module.exports = {}' }));
      },
    }],
  });
  return import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`);
}

const panes = await loadPaneManifests();
for (const name of ['paneTerminal', 'paneWebview', 'paneGitDiff']) {
  test(`${name} host and client agree on titlebar contributions without a sidebar`, () => {
    const host = panes[`${name}Manifest`];
    const client = panes[`${name}ClientManifest`];
    // Only the host resolves the webview's default download folder.
    const expected = structuredClone(client);
    if (name === 'paneWebview') {
      const dir = expected.configSchema?.find((field) => field.key === 'downloadDir');
      assert.ok(dir);
      assert.equal(dir.defaultValue, '');
      Object.assign(dir, { defaultValue: resolve(homedir(), 'Downloads') });
    }
    assert.deepEqual(host, expected);
    assert.deepEqual(host.contributes?.slots, ['pane.type', 'titlebar.actions', 'settings.section']);
  });
}

test('launcher only provides a pane; orchestrator retains sidebar and titlebar actions', () => {
  assert.deepEqual(paneLauncherManifest.contributes?.slots, ['pane.type']);
  const slots = AGENT_ORCHESTRATOR_MANIFEST.contributes?.slots;
  assert.ok(slots?.includes('sidebar.section'));
  assert.ok(slots?.includes('titlebar.actions'));
});

test('theme manifest and unset tokens use the same default palettes', () => {
  const defaults = Object.fromEntries(
    themeAppearanceManifest.configSchema!.map(({ key, defaultValue }) => [key, defaultValue]),
  );
  for (const [theme, bg, fg] of [
    ['light', '#ffffff', '#141518'],
    ['dark', '#0f1013', '#f1f3f7'],
  ]) {
    assert.equal(defaults[theme + 'Bg'], bg);
    assert.equal(defaults[theme + 'Fg'], fg);
    const { cssVars, datasets } = buildThemeTokens({ theme });
    assert.deepEqual(datasets, { theme, contrast: 'default' });
    assert.equal(cssVars['--bg'], bg);
    assert.equal(cssVars['--fg'], fg);
  }
});

test('high contrast changes borders without replacing explicit colors, including previous defaults', () => {
  const colors = {
    lightBg: '#ffeedd', lightFg: '#0A0A0C', lightAccent: '#123456',
    darkBg: '#111317', darkFg: '#EEF1F6', darkAccent: '#abcdef',
  };
  for (const theme of ['light', 'dark'] as const) {
    const normal = buildThemeTokens({ theme, ...colors });
    const high = buildThemeTokens({ theme, ...colors, contrast: 'high' });
    assert.deepEqual(high.datasets, { theme, contrast: 'high' });
    assert.notEqual(high.cssVars['--border'], normal.cssVars['--border']);
    for (const { cssVars } of [normal, high]) {
      assert.equal(cssVars['--bg'], colors[`${theme}Bg`]);
      assert.equal(cssVars['--fg'], colors[`${theme}Fg`]);
      assert.equal(cssVars['--accent'], colors[`${theme}Accent`]);
    }
  }
});
