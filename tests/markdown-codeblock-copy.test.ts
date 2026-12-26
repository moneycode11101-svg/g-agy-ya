import assert from 'node:assert/strict';
import test from 'node:test';
import { DOMParser, Node, parseHTML } from 'linkedom';
import { handleMarkdownCodeCopyClick, renderSanitizedMarkdown } from '../src/plugins/pane-chat/sanitizeMarkdown';

// linkedom expects a complete HTML document rather than a body fragment.
function parseBody(html = '') {
  return parseHTML('<html><head></head><body>' + html + '</body></html>').document;
}

test('without DOMParser markdown remains escaped plain text', () => {
  assert.equal(renderSanitizedMarkdown('<button>x</button>'), '&lt;button&gt;x&lt;/button&gt;');
});

test('sanitized markdown code blocks', async t => {
  const previous = { DOMParser: globalThis.DOMParser, Node: globalThis.Node, document: globalThis.document };
  t.after(() => Object.assign(globalThis, previous));
  Object.assign(globalThis, {
    Node,
    DOMParser: class extends DOMParser {
      parseFromString(html: string) { return parseBody(html); }
    },
    document: { implementation: { createHTMLDocument: () => parseBody() } },
  });

  await t.test('trusted headers and safe language classes for each fence, not inline code', () => {
    const languages = ['ts', 'c++', 'c#', 'tsx', 'shell', ''];
    const markdown = languages.map(lang => '```' + lang + '\nx\n```').join('\n\n');
    const { body } = parseBody(renderSanitizedMarkdown(markdown + '\n\n`inline`'));
    const blocks = body.querySelectorAll('.md-code-block');
    assert.equal(blocks.length, languages.length);
    assert.equal(body.querySelectorAll('button').length, languages.length);
    blocks.forEach((block, i) => {
      const header = block.firstElementChild!;
      assert.equal(header.className, 'md-code-header');
      assert.equal(header.querySelector('.md-code-lang')?.textContent, languages[i] || 'text');
      assert.equal(header.querySelector('button.md-code-copy[type="button"][data-code-copy="true"][aria-label="코드 복사"]')?.textContent, '복사');
      const code = block.querySelector('.md-code-header + pre > code')!;
      assert.equal(code.className, /^[a-z0-9_-]+$/.test(languages[i]) ? 'language-' + languages[i] : '');
    });
  });

  await t.test('nested fences copy decoded code only and repeated clicks extend feedback', async t => {
    const source = '  <tag> & "literal"\n```ts\n  const n = 1;\n```\n';
    const { body } = parseBody(renderSanitizedMarkdown('````markdown\n' + source + '````'));
    assert.equal(body.querySelector('pre > code')?.textContent, source);
    const button = body.querySelector('button')!;
    const writes: string[] = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => { writes.push(text); } },
    });
    t.after(() => Reflect.deleteProperty(navigator, 'clipboard'));
    t.mock.timers.enable({ apis: ['setTimeout'] });
    assert.equal(handleMarkdownCodeCopyClick(body), false);
    assert.equal(handleMarkdownCodeCopyClick(button), true);
    await Promise.resolve();
    t.mock.timers.tick(1000);
    assert.equal(handleMarkdownCodeCopyClick(button), true);
    await Promise.resolve();
    assert.deepEqual(writes, [source, source]);
    t.mock.timers.tick(1799);
    assert.equal(button.textContent, '복사됨');
    assert.equal(button.dataset.copied, 'true');
    t.mock.timers.tick(1);
    assert.equal(button.textContent, '복사');
    assert.equal(button.hasAttribute('data-copied'), false);
  });

  await t.test('mixed HTML stays a plain pre without copy controls', () => {
    for (const html of ['echo <code>hello</code> world', '<code>A<br>B</code>', '<code>A</code><code>B</code>']) {
      const { body } = parseBody(renderSanitizedMarkdown('<pre>' + html + '</pre>'));
      assert.ok(body.querySelector('pre'));
      assert.equal(body.querySelector('.md-code-block, button'), null);
    }
  });

  await t.test('empty fence copies empty text and a rejected retry clears success immediately', async t => {
    const { body } = parseBody(renderSanitizedMarkdown('```\n```'));
    const button = body.querySelector('button')!;
    const writes: string[] = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async (text: string) => {
        writes.push(text);
        if (writes.length > 1) throw new Error('denied');
      } },
    });
    t.after(() => Reflect.deleteProperty(navigator, 'clipboard'));
    t.mock.timers.enable({ apis: ['setTimeout'] });
    handleMarkdownCodeCopyClick(button);
    await Promise.resolve();
    assert.deepEqual(writes, ['']);
    assert.equal(button.dataset.copied, 'true');
    t.mock.timers.tick(500);
    handleMarkdownCodeCopyClick(button);
    await Promise.resolve();
    assert.equal(writes.length, 2);
    assert.equal(button.hasAttribute('data-copied'), false);
    assert.equal(button.textContent, '복사');
  });

  await t.test('raw buttons unwrap to text and forged copy attributes are removed', () => {
    const { body } = parseBody(renderSanitizedMarkdown('<button onclick="alert(1)">x</button><span data-code-copy="true"></span>'));
    assert.equal(body.textContent.trim(), 'x');
    assert.equal(body.querySelector('button, [onclick], [data-code-copy]'), null);
  });
});
