import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import type { PluginManifest } from '../src/kernel/shared/types';
import { AGENT_ORCHESTRATOR_MANIFEST } from '../src/plugins/agent-orchestrator/manifest';
import { paneLauncherManifest } from '../src/plugins/pane-launcher/manifest';
import { chatModeOptions } from '../src/plugins/pane-chat/chatModes';
import { placeComposerPopup } from '../src/plugins/pane-chat/composerPopup';
import { formatModelDisplayLabel } from '../src/plugins/pane-chat/modelCatalog';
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
  test(`${name} host and client keep tools in the pane picker and settings`, () => {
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
    assert.deepEqual(host.contributes?.slots, ['pane.type', 'settings.section']);
  });
}

test('launcher only provides a pane; orchestrator retains sidebar and titlebar actions', () => {
  assert.deepEqual(paneLauncherManifest.contributes?.slots, ['pane.type']);
  const slots = AGENT_ORCHESTRATOR_MANIFEST.contributes?.slots;
  assert.ok(slots?.includes('sidebar.section'));
  assert.ok(slots?.includes('titlebar.actions'));
});

test('composer menus fit the viewport above or below the input, including narrow splits and zoom', () => {
  const top = placeComposerPopup({ top: 80, bottom: 112, left: 14, right: 46 }, 820, 540, 242);
  assert.deepEqual(top, { left: 14, top: 120, width: 242, maxHeight: 410 });
  const bottom = placeComposerPopup({ top: 470, bottom: 502, left: 668, right: 730 }, 820, 540, 232, 'end');
  assert.deepEqual(bottom, { left: 498, bottom: 78, width: 232, maxHeight: 452 });
  for (const width of [380, 820, 1420]) {
    const menu = placeComposerPopup({ top: 318, bottom: 350, left: width - 64, right: width }, width, 540, 504);
    assert.ok(menu.left >= 10);
    assert.equal(menu.left + menu.width, width - 10);
    assert.equal(menu.maxHeight, 300);
  }
});

test('model labels stay readable while a catalog loads and retain custom identifiers', () => {
  assert.equal(formatModelDisplayLabel('gemini-4-neon-xhigh', []), 'Gemini 4 Neon 매우 높음');
  assert.equal(formatModelDisplayLabel('gemini-3.8-flash', []), 'Gemini 3.8 Flash');
  assert.equal(formatModelDisplayLabel('workspace/own-model-xhigh', []), 'workspace/own-model-xhigh');
  assert.equal(formatModelDisplayLabel('default', [], '기본 모델'), '기본 모델');
});

test('the inspector and composer use the same provider-specific mode labels', () => {
  assert.equal(chatModeOptions('agent-agy', 'auto').label, '자동');
  assert.equal(chatModeOptions('agent-pi', 'auto').label, '승인 요청');
  assert.equal(chatModeOptions('agent-pi', 'strict').label, '읽기 전용');
  const legacy = chatModeOptions('agent-pi', 'turbo');
  assert.equal(legacy.mode, 'accept-edits');
  assert.equal(legacy.label, '편집 허용');
  assert.ok(legacy.modes.every(item => item.value !== 'turbo'));
});

test('theme manifest and unset tokens use the same default palettes', () => {
  const defaults = Object.fromEntries(
    themeAppearanceManifest.configSchema!.map(({ key, defaultValue }) => [key, defaultValue]),
  );
  assert.equal(buildThemeTokens({}).cssVars['--chat-font-size'], defaults.fontSizePx + 'px');
  assert.equal(buildThemeTokens({ fontSizePx: 14 }).cssVars['--chat-font-size'], '14px');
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
