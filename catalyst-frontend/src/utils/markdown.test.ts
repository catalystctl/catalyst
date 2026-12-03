import { describe, expect, it } from 'vitest';
import { renderMarkdown, isSafeLinkHref, stripUnsafeHtml } from './markdown';

// Template overviews (issue #450) are Markdown written by template authors and
// rendered inside the panel, so everything must be escaped or filtered: no raw
// HTML, no javascript:/data: links, no event handlers.

describe('stripUnsafeHtml', () => {
  it('leaves ordinary text and comparisons in prose alone', () => {
    expect(stripUnsafeHtml('Needs 2 GB and 5 > 3')).toBe('Needs 2 GB and 5 > 3');
    expect(stripUnsafeHtml('Use <memory> for the heap')).toBe('Use &lt;memory> for the heap');
  });

  it.each([
    '<script>alert(1)</script>',
    '<svg onload=alert(1)>',
    '<iframe src="https://evil.test"></iframe>',
    '<object data="x"></object>',
    '<embed src="x">',
    '<link rel=stylesheet href="x">',
    '<style>body{display:none}</style>',
    '<base href="https://evil.test">',
    '<meta http-equiv="refresh" content="0">',
    '<form action="https://evil.test"></form>',
  ])('removes %s', (html) => {
    const cleaned = stripUnsafeHtml(`before ${html} after`);
    expect(cleaned).toBe('before  after');
    expect(cleaned).not.toMatch(/<script|<img|<svg|<iframe|<object|<embed|<link|<style|<base|<meta|<form/i);
  });

  it('removes an unclosed dangerous tag', () => {
    expect(stripUnsafeHtml('start <script src="x">')).toBe('start ');
  });

  it('neutralizes an event-handler element into inert text', () => {
    const cleaned = stripUnsafeHtml('before <img src=x onerror="alert(1)"> after');
    expect(cleaned).not.toMatch(/<img/i);
    expect(cleaned).toBe('before &lt;img src=x onerror="alert(1)"> after');
  });

  it('neutralizes a harmless element into visible text', () => {
    // Nothing reaches the Markdown parser as markup: a stray tag is shown.
    expect(stripUnsafeHtml('<details open>text</details>')).toBe('&lt;details open>text&lt;/details>');
  });
});

describe('isSafeLinkHref', () => {
  it.each(['https://example.com/guide', 'http://example.com', 'mailto:a@b.test', '/servers/1/backups', '#section', '?tab=1'])(
    'accepts %s',
    (href) => {
      expect(isSafeLinkHref(href)).toBe(true);
    },
  );

  it.each([
    'javascript:alert(1)',
    'JavaScript:alert(1)',
    ' javascript:alert(1)',
    'java\tscript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox',
    'file:///etc/passwd',
  ])('rejects %s', (href) => {
    expect(isSafeLinkHref(href)).toBe(false);
  });
});

describe('renderMarkdown', () => {
  it('renders headings, lists, emphasis, code and links', () => {
    const html = renderMarkdown(
      [
        '# How players join',
        '',
        'Set the **public listing** switch, then share the address.',
        '',
        '- port `25565`',
        '- [Port forwarding](https://example.com/ports)',
      ].join('\n'),
    );
    expect(html).toContain('<h1>How players join</h1>');
    expect(html).toContain('<strong>public listing</strong>');
    expect(html).toContain('<li>port <code>25565</code></li>');
    expect(html).toContain('<a href="https://example.com/ports"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('target="_blank"');
  });

  it('never renders raw HTML from the source as markup', () => {
    const html = renderMarkdown('Watch out for <script>alert(1)</script> and <img src=x onerror=alert(1)>');
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/<img/i);
    expect(html).toContain('&lt;img');
  });

  it('drops javascript: and data: links', () => {
    const html = renderMarkdown('[click me](javascript:alert(1)) [and me](data:text/html,x)');
    expect(html).not.toMatch(/href="javascript:/i);
    expect(html).not.toMatch(/href="data:/i);
    expect(html).toContain('click me');
  });

  it('returns an empty string for empty or whitespace-only input', () => {
    expect(renderMarkdown('')).toBe('');
    expect(renderMarkdown('   \n\n  ')).toBe('');
  });
});
