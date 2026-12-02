import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildDefaultThemeSnapshot,
  buildInteractiveHtmlSrcdoc,
  INTERACTIVE_HTML_CSP,
  isHtmlArtifactPath,
  parseAgentEmbedSegments,
  resolveAgentEmbedLocalPath,
} from '../src/plugins/pane-artifact/interactiveHtml';

test('isHtmlArtifactPath matches .html and .htm with query/hash stripped', () => {
  assert.equal(isHtmlArtifactPath('/tmp/mockup.html'), true);
  assert.equal(isHtmlArtifactPath('/tmp/MOCKUP.HTM?preset=real#top'), true);
  assert.equal(isHtmlArtifactPath('/tmp/notes.md'), false);
  assert.equal(isHtmlArtifactPath('/tmp/app.tsx'), false);
});

test('resolveAgentEmbedLocalPath accepts local HTML paths and rejects unsafe URLs or non-HTML', () => {
  assert.equal(
    resolveAgentEmbedLocalPath('file:///Users/lee/scratch/ui%20mockup.html'),
    '/Users/lee/scratch/ui mockup.html'
  );
  assert.equal(resolveAgentEmbedLocalPath('/Users/lee/mockup.htm'), '/Users/lee/mockup.htm');
  assert.equal(resolveAgentEmbedLocalPath('~/mockup.html'), '~/mockup.html');
  assert.equal(resolveAgentEmbedLocalPath('sub/widget.html', '/Users/lee/proj'), '/Users/lee/proj/sub/widget.html');

  // Reject non-local protocols and non-HTML files
  assert.equal(resolveAgentEmbedLocalPath('https://evil.example/a.html'), null);
  assert.equal(resolveAgentEmbedLocalPath('javascript:alert(1)'), null);
  assert.equal(resolveAgentEmbedLocalPath('data:text/html,<h1>x</h1>'), null);
  assert.equal(resolveAgentEmbedLocalPath('file:///Users/lee/script.js'), null);
  assert.equal(resolveAgentEmbedLocalPath('/Users/lee/bad\0.html'), null);
});

test('parseAgentEmbedSegments splits markdown and <agent-embed> while ignoring fenced and inline code', () => {
  const md = [
    '여기에 위젯 설명:',
    '',
    '```html',
    '<agent-embed src="file:///Users/lee/ignored-fence.html"></agent-embed>',
    '```',
    '',
    '인라인 예시 `<agent-embed src="file:///Users/lee/ignored-inline.html"></agent-embed>` 입니다.',
    '',
    '<agent-embed src="file:///Users/lee/live-widget.html"></agent-embed>',
    '',
    '아래에 두 번째 위젯:',
    '<agent-embed src="/Users/lee/second.htm" />',
  ].join('\n');

  const segs = parseAgentEmbedSegments(md);
  const embeds = segs.filter((s) => s.type === 'embed');
  assert.equal(embeds.length, 2);
  assert.equal(embeds[0].filePath, '/Users/lee/live-widget.html');
  assert.equal(embeds[1].filePath, '/Users/lee/second.htm');

  const mdChunks = segs.filter((s) => s.type === 'markdown').map((s) => s.text).join('\n');
  assert.ok(mdChunks.includes('ignored-fence.html'));
  assert.ok(mdChunks.includes('ignored-inline.html'));
});

test('buildInteractiveHtmlSrcdoc injects strict CSP first, Antigravity theme tokens, and bridge script', () => {
  const theme = buildDefaultThemeSnapshot('dark');
  const fullDoc = `<!DOCTYPE html><html><head><title>Test</title><style>body{color:red;}</style></head><body><button id="b">Go</button></body></html>`;
  const out = buildInteractiveHtmlSrcdoc(fullDoc, {
    token: 'tok-</script>-safe',
    mode: 'inline',
    theme,
  });

  // CSP meta comes immediately after <head> and before author <title>/<style>
  const headIdx = out.indexOf('<head>');
  const cspIdx = out.indexOf(INTERACTIVE_HTML_CSP);
  const titleIdx = out.indexOf('<title>Test</title>');
  assert.ok(headIdx >= 0 && cspIdx > headIdx && cspIdx < titleIdx, 'CSP meta must precede author head content');

  // Semantic Antigravity generative_ui tokens + host tokens present
  assert.ok(out.includes('--background:#111317'));
  assert.ok(out.includes('--foreground:#eef1f6'));
  assert.ok(out.includes('--card-border:#252932'));
  assert.ok(out.includes('--chart-1:#3b82f6'));
  assert.ok(out.includes('background:transparent'));

  // Escaped token cannot break out of inline <script>
  assert.ok(!out.includes('tok-</script>-safe'));
  assert.ok(out.includes('tok-\\u003c/script>-safe'));
  assert.ok(out.includes("new CustomEvent('themechange'"));
});

test('buildInteractiveHtmlSrcdoc wraps raw HTML fragments and uses solid background in standalone mode', () => {
  const theme = buildDefaultThemeSnapshot('light');
  const out = buildInteractiveHtmlSrcdoc('<div id="app">Hello</div>', {
    token: 'tok-frag',
    mode: 'standalone',
    theme,
  });

  assert.ok(out.startsWith('<!doctype html><html class="light" data-theme="light"><head>'));
  assert.ok(out.includes('background:var(--background)'));
  assert.ok(out.includes('<body><div id="app">Hello</div></body></html>'));
});
