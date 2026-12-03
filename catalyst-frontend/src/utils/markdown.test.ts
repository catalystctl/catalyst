import { describe, expect, it } from 'vitest';
import { parseMarkdown, parseMarkdownInline, safeHref } from './markdown';

/** Compact shape of the AST so assertions stay readable. */
function shape(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(shape);
  if (node && typeof node === 'object') {
    const n = node as Record<string, unknown>;
    const kids = (children: unknown) => unwrap(shape(children) as unknown[]);
    switch (n.type) {
      case 'text':
        return n.text;
      case 'code':
        // Block code carries `lang`; inline spans do not.
        return 'lang' in n ? ['pre', n.lang, n.text] : ['code', n.text];
      case 'break':
        return ['br'];
      case 'strong':
      case 'em':
      case 'del':
        return [n.type, kids(n.children)];
      case 'link':
        return ['link', n.href, kids(n.children)];
      case 'image':
        return ['image', n.src, n.alt];
      case 'heading':
        return ['h', n.level, kids(n.children)];
      case 'paragraph':
        return ['p', kids(n.children)];
      case 'list':
        return [n.ordered ? 'ol' : 'ul', n.start, (n.items as unknown[]).map(shape)];
      case 'quote':
        return ['quote', shape(n.children)];
      case 'table':
        return ['table', n.align, shape(n.header), shape(n.rows)];
      case 'hr':
        return ['hr'];
      default:
        return n;
    }
  }
  return node;
}

/** A single node is reported bare so simple cases stay one-liners. */
function unwrap(nodes: unknown[]) {
  return nodes.length === 1 ? nodes[0] : nodes;
}
const inline = (text: string) => unwrap(shape(parseMarkdownInline(text)) as unknown[]);
const md = (text: string) => unwrap(shape(parseMarkdown(text)) as unknown[]);

describe('markdown inline (issue #449)', () => {
  it('renders plain text and soft breaks as spaces', () => {
    expect(inline('hello world')).toBe('hello world');
    expect(inline('line one\nline two')).toBe('line one line two');
  });

  it('parses emphasis, strong and strike, including nesting', () => {
    expect(inline('*em* and **bold** and ~~gone~~')).toEqual([
      ['em', 'em'],
      ' and ',
      ['strong', 'bold'],
      ' and ',
      ['del', 'gone'],
    ]);
    expect(inline('**bold with *nested* em**')).toEqual(['strong', ['bold with ', ['em', 'nested'], ' em']]);
    expect(inline('snake_case_name stays')).toBe('snake_case_name stays');
    expect(inline('2 * 3 * 4 stays')).toBe('2 * 3 * 4 stays');
  });

  it('parses code spans without interpreting their contents', () => {
    expect(inline('use `<script>` and ``a ` b``')).toEqual([
      'use ',
      ['code', '<script>'],
      ' and ',
      ['code', 'a ` b'],
    ]);
  });

  it('parses links with titles and keeps the label formatting', () => {
    expect(inline('[Catalyst **docs**](https://docs.example.com/x "title")')).toEqual([
      'link',
      'https://docs.example.com/x',
      ['Catalyst ', ['strong', 'docs']],
    ]);
    expect(inline('<https://example.com> and <me@example.com>')).toEqual([
      ['link', 'https://example.com', 'https://example.com'],
      ' and ',
      ['link', 'mailto:me@example.com', 'me@example.com'],
    ]);
  });

  it('refuses unsafe link targets but keeps the label as text', () => {
    expect(safeHref('javascript:alert(1)')).toBeNull();
    expect(safeHref('HTTPS://example.com')).toBe('HTTPS://example.com');
    expect(safeHref('#ports')).toBe('#ports');
    expect(safeHref('/relative/path')).toBe('/relative/path');
    expect(inline('[click](javascript:alert(1))')).toEqual(['link', null, 'click']);
  });

  it('turns images into labelled links and keeps raw html as text', () => {
    expect(inline('![logo](img/logo.png)')).toEqual(['image', 'img/logo.png', 'logo']);
    expect(inline('<img src=x onerror=alert(1)>')).toBe('<img src=x onerror=alert(1)>');
    expect(inline('<b>not bold</b>')).toBe('<b>not bold</b>');
  });

  it('handles hard breaks and backslash escapes', () => {
    expect(inline('first  \nsecond')).toEqual(['first', ['br'], 'second']);
    expect(inline('\\*not em\\*')).toBe('*not em*');
  });

  it('leaves unmatched delimiters alone', () => {
    expect(inline('*unclosed')).toBe('*unclosed');
    expect(inline('[unclosed](https://x.com')).toBe('[unclosed](https://x.com');
  });
});

describe('markdown blocks (issue #449)', () => {
  it('parses headings, paragraphs and horizontal rules', () => {
    expect(md('# Title #\n\nText with *em*.\n\n---\n\n## Sub')).toEqual([
      ['h', 1, 'Title'],
      ['p', ['Text with ', ['em', 'em'], '.']],
      ['hr'],
      ['h', 2, 'Sub'],
    ]);
  });

  it('parses a GFM port table with alignment and inline cells', () => {
    const ast = parseMarkdown(
      [
        '| Port | Protocol |',
        '|-----:|:--------:|',
        '| `2456` | **UDP** |',
        '| 27015 | TCP \\| note |',
      ].join('\n'),
    );
    expect(shape(ast)).toEqual([
      [
        'table',
        ['right', 'center'],
        [['Port'], ['Protocol']],
        [
          [
            [['code', '2456']],
            [['strong', 'UDP']],
          ],
          [['27015'], ['TCP | note']],
        ],
      ],
    ]);
  });

  it('parses fenced and indented code verbatim', () => {
    expect(md('```bash\n./run.sh --port 2456\n# not a heading\n```\n\n    indented\n')).toEqual([
      ['pre', 'bash', './run.sh --port 2456\n# not a heading'],
      ['pre', '', 'indented'],
    ]);
    expect(md('~~~\nclosed by tildes\n~~~')).toEqual(['pre', '', 'closed by tildes']);
    // An unclosed fence runs to the end of the document.
    expect(md('```\nnever closed')).toEqual(['pre', '', 'never closed']);
  });

  it('parses lists with nesting and ordered starts', () => {
    expect(md('- one\n- two\n  - nested **x**\n\n3. three\n4. four')).toEqual([
      ['ul', 1, [[['p', 'one']], [['p', 'two'], ['ul', 1, [[['p', ['nested ', ['strong', 'x']]]]]]]]],
      ['ol', 3, [[['p', 'three']], [['p', 'four']]]],
    ]);
  });

  it('parses blockquotes recursively', () => {
    expect(md('> Quoted line\n> more of it\n>\n> - item')).toEqual([
      'quote',
      [['p', 'Quoted line more of it'], ['ul', 1, [[['p', 'item']]]]],
    ]);
  });

  it('does not treat an html tag as a block start inside a paragraph', () => {
    expect(md('<div>\ntext\n</div>')).toEqual(['p', '<div> text </div>']);
  });

  it('normalizes CRLF line endings', () => {
    expect(md('## Heading\r\n\r\nBody\r\n')).toEqual([['h', 2, 'Heading'], ['p', 'Body']]);
  });

  it('never throws on arbitrary input (deterministic pseudo-random sweep)', () => {
    const alphabet = ['*', '_', '`', '[', ']', '(', ')', '<', '>', '#', '-', '|', '\n', ' ', 'a', '~', '\\', '!', '1.', '>'];
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    for (let n = 0; n < 300; n += 1) {
      const input = Array.from({ length: 40 }, () => alphabet[Math.floor(rnd() * alphabet.length)]).join('');
      expect(() => parseMarkdown(input)).not.toThrow();
      expect(() => parseMarkdownInline(input)).not.toThrow();
    }
  });
});

void shape;
