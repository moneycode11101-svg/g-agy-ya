import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server.edge';
import { ProviderIcon, getProviderBrandMeta, type ProviderIconProps } from '../src/components/ProviderIcon';

const providers = [
  ['agent-agy', 'Google Gemini (반중력)', '#4285F4', 'M12 0C12 6.627 6.627 12 0 12'],
  ['agent-claude', 'Claude', '#D97757', 'm4.7144 15.9555 4.7174-2.6471'],
  ['agent-codex', 'OpenAI Codex', '#10A37F', 'M22.282 9.821a6 6 0 0 0-.516-4.91'],
] as const;

function render(props: ProviderIconProps) {
  return renderToStaticMarkup(createElement(ProviderIcon, props));
}

test('ProviderIcon renders the provider-specific solid SVG marks', () => {
  for (const [adapterId, , , pathStart] of providers) {
    const svg = render({ adapterId });
    assert.match(svg, /^<svg .*viewBox="0 0 24 24" fill="currentColor"/);
    assert.ok(svg.includes(`data-provider="${adapterId}"`));
    assert.ok(svg.includes(`<path d="${pathStart}`));
  }
});

test('ProviderIcon inherits color by default and respects explicit color over brand tone', () => {
  for (const [adapterId, , color] of providers) {
    assert.doesNotMatch(render({ adapterId }), /color:/);
    const mono = render({ adapterId, tone: 'mono' });
    assert.doesNotMatch(mono, /color:/);
    const brand = render({ adapterId, tone: 'brand' });
    assert.ok(brand.includes(`color:${color}`));
    const override = render({ adapterId, tone: 'brand', style: { color: 'var(--fg)' } });
    assert.match(override, /color:var\(--fg\)/);
    assert.ok(!override.includes(color));

    const solid = [mono, override];
    if (adapterId === 'agent-agy') {
      assert.match(brand, /<linearGradient id="([^"]+)".*<path [^>]*fill="url\(#\1\)"/);
    } else {
      solid.push(brand);
    }
    for (const svg of solid) {
      assert.doesNotMatch(svg, /<defs|<linearGradient/);
      assert.match(svg, /<path [^>]*fill="currentColor"/);
    }
  }
});

test('ProviderIcon falls back to a CPU for unknown or missing adapters', () => {
  const svg = render({ adapterId: 'custom', tone: 'brand' });
  assert.match(svg, /lucide-cpu/);
  assert.match(svg, /data-provider="custom"/);
  assert.match(svg, /color:var\(--muted\)/);
  assert.match(render({}), /data-provider="unknown"/);
});

test('getProviderBrandMeta returns provider labels and colors with a muted fallback', () => {
  for (const [adapterId, label, brandColor] of providers) {
    assert.deepEqual(getProviderBrandMeta(adapterId), { label, brandColor });
  }
  assert.deepEqual(getProviderBrandMeta('custom'), { label: 'custom', brandColor: 'var(--muted)' });
  assert.deepEqual(getProviderBrandMeta(null), { label: 'AI', brandColor: 'var(--muted)' });
});
