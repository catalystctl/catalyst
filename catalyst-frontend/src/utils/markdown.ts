/**
 * A small, dependency-free Markdown reader for the file manager preview
 * (issue #449). It covers the subset a server guide actually uses —
 * headings, paragraphs, emphasis, links, code spans and fenced blocks, lists,
 * quotes, horizontal rules and GFM tables — and emits plain data, never HTML.
 * React escapes every string, and link targets are filtered, so a template's
 * README cannot inject markup into the panel.
 */

export type MarkdownAlign = 'left' | 'center' | 'right' | null;

export type MarkdownInline =
  | { type: 'text'; text: string }
  | { type: 'code'; text: string }
  | { type: 'break' }
  | { type: 'strong'; children: MarkdownInline[] }
  | { type: 'em'; children: MarkdownInline[] }
  | { type: 'del'; children: MarkdownInline[] }
  | { type: 'link'; href: string | null; children: MarkdownInline[] }
  | { type: 'image'; src: string | null; alt: string };

export type MarkdownBlock =
  | { type: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; children: MarkdownInline[] }
  | { type: 'paragraph'; children: MarkdownInline[] }
  | { type: 'code'; lang: string; text: string }
  | { type: 'list'; ordered: boolean; start: number; items: MarkdownBlock[][] }
  | { type: 'quote'; children: MarkdownBlock[] }
  | { type: 'table'; align: MarkdownAlign[]; header: MarkdownInline[][]; rows: MarkdownInline[][][] }
  | { type: 'hr' };

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)[^]*$/;
const HEADING_RE = /^ {0,3}(#{1,6})(?:\s+|$)([^]*?)(?:\s+#+)?\s*$/;
const HR_RE = /^ {0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;
const QUOTE_RE = /^ {0,3}>\s?(.*)$/;
const LIST_RE = /^(\s*)(?:([-*+])|(\d{1,9})[.)])\s+(.*)$/;
const TABLE_DIVIDER_RE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const INDENTED_CODE_RE = /^(?: {4}|\t)/;
const AUTOLINK_RE = /^<((?:https?:\/\/|mailto:)[^>\s]*|[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)>/;

/** Schemes a preview may link to; anything else (javascript:, data:, …) stays text. */
const SAFE_SCHEMES = new Set(['http', 'https', 'mailto']);
export function safeHref(href: string): string | null {
  const trimmed = href.trim();
  if (!trimmed) return null;
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(trimmed);
  if (scheme && !SAFE_SCHEMES.has(scheme[1].toLowerCase())) return null;
  // Control characters and whitespace never belong in a target.
  if (/[\p{Cc}\s]/u.test(trimmed)) return null;
  return trimmed;
}

// ── Inline ──

const ESCAPABLE = new Set('\\`*_{}[]()#+-.!<>=|~'.split(''));

function findClosing(text: string, from: number, delimiter: string, intraword = false): number {
  for (let i = from; i + delimiter.length <= text.length; i += 1) {
    if (text.startsWith(delimiter, i)) {
      // A closing delimiter must touch a non-space character on its left,
      // and must not open a longer run (`***`).
      const before = text[i - 1];
      const after = text[i + delimiter.length];
      if (before === undefined || before === ' ' || before === '\n' || before === '\t') continue;
      if (delimiter.length === 1 && after === delimiter) continue;
      if (intraword && after !== undefined && /[A-Za-z0-9]/.test(after)) continue;
      return i;
    }
    // Skip escaped characters so `\*` never closes.
    if (text[i] === '\\') i += 1;
  }
  return -1;
}

/** Bracket contents up to the matching `]`, allowing one level of nesting. */
function readBracket(text: string, start: number): { label: string; end: number } | null {
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '\\') {
      i += 1;
      continue;
    }
    if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth === 0) return { label: text.slice(start + 1, i), end: i };
    }
  }
  return null;
}

function readDestination(text: string, start: number): { href: string; end: number } | null {
  // `start` points at `(`. The destination is a <…> span or a run of
  // non-space characters in which parentheses stay balanced.
  let i = start + 1;
  while (text[i] === ' ' || text[i] === '\t') i += 1;
  let href = '';
  if (text[i] === '<') {
    const close = text.indexOf('>', i + 1);
    if (close === -1) return null;
    href = text.slice(i + 1, close);
    i = close + 1;
  } else {
    let depth = 0;
    let j = i;
    for (; j < text.length; j += 1) {
      const ch = text[j];
      if (ch === '\\') {
        j += 1;
        continue;
      }
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        if (depth === 0) break;
        depth -= 1;
      } else if (ch === ' ' || ch === '\t' || ch === '\n') break;
    }
    if (j >= text.length) return null;
    href = text.slice(i, j);
    i = j;
    if (text[i] === ' ' || text[i] === '\t' || text[i] === '\n') {
      // Optional title: "…" , '…' or (…) after whitespace.
      const title = /^\s+(?:"[^"]*"|'[^']*'|\([^)]*\))\s*\)/.exec(text.slice(i));
      if (!title) return null;
      i += title[0].length - 1;
    }
  }
  while (text[i] === ' ' || text[i] === '\t') i += 1;
  if (text[i] !== ')') return null;
  return { href, end: i };
}

export function parseMarkdownInline(text: string): MarkdownInline[] {
  const out: MarkdownInline[] = [];
  let buffer = '';
  const flush = () => {
    if (buffer) {
      out.push({ type: 'text', text: buffer });
      buffer = '';
    }
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i];

    if (ch === '\\' && i + 1 < text.length && ESCAPABLE.has(text[i + 1])) {
      buffer += text[i + 1];
      i += 2;
      continue;
    }

    // Code span: a run of backticks closed by a run of the same length.
    if (ch === '`') {
      let run = 1;
      while (text[i + run] === '`') run += 1;
      const marker = '`'.repeat(run);
      const close = text.indexOf(marker, i + run);
      if (close !== -1) {
        flush();
        out.push({ type: 'code', text: text.slice(i + run, close).replace(/\n/g, ' ') });
        i = close + run;
        continue;
      }
      buffer += marker;
      i += run;
      continue;
    }

    // Image: ![alt](src). Rendered as a labelled link; the panel cannot
    // resolve a README's relative image paths.
    if (ch === '!' && text[i + 1] === '[') {
      const label = readBracket(text, i + 1);
      const dest = label ? readDestination(text, label.end + 1) : null;
      if (label && dest) {
        flush();
        out.push({ type: 'image', src: safeHref(dest.href), alt: label.label });
        i = dest.end + 1;
        continue;
      }
    }

    // Link: [label](dest) or an autolink <https://…>.
    if (ch === '[') {
      const label = readBracket(text, i);
      const dest = label ? readDestination(text, label.end + 1) : null;
      if (label && dest) {
        flush();
        out.push({ type: 'link', href: safeHref(dest.href), children: parseMarkdownInline(label.label) });
        i = dest.end + 1;
        continue;
      }
    }
    if (ch === '<') {
      const match = AUTOLINK_RE.exec(text.slice(i));
      if (match) {
        const href = match[1].includes('@') && !match[1].includes(':') ? `mailto:${match[1]}` : match[1];
        flush();
        out.push({ type: 'link', href: safeHref(href), children: [{ type: 'text', text: match[1] }] });
        i += match[0].length;
        continue;
      }
    }

    // Emphasis: **strong**, *em*, __strong__, _em_, ~~strike~~.
    if (ch === '*' || ch === '_' || ch === '~') {
      const delimiter = ch === '~' ? '~~' : text[i + 1] === ch ? ch + ch : ch;
      const intraword = ch === '_';
      const next = text[i + delimiter.length];
      const opens = next !== undefined && next !== ' ' && next !== '\n' && next !== '\t';
      const canOpen = ch === '_' ? opens && !/[A-Za-z0-9]/.test(text[i - 1] ?? '') : opens;
      if (canOpen) {
        const close = findClosing(text, i + delimiter.length, delimiter, intraword);
        if (close !== -1) {
          flush();
          const children = parseMarkdownInline(text.slice(i + delimiter.length, close));
          out.push(
            ch === '~'
              ? { type: 'del', children }
              : delimiter.length === 2
                ? { type: 'strong', children }
                : { type: 'em', children },
          );
          i = close + delimiter.length;
          continue;
        }
      }
      buffer += ch;
      i += 1;
      continue;
    }

    // Hard line break: two trailing spaces (optionally followed by a newline).
    if (ch === ' ' && text[i + 1] === ' ' && (text[i + 2] === '\n' || i + 2 === text.length)) {
      flush();
      out.push({ type: 'break' });
      i += 2;
      if (text[i] === '\n') i += 1;
      continue;
    }
    // Soft line breaks read as spaces.
    if (ch === '\n') {
      buffer += ' ';
      i += 1;
      continue;
    }

    buffer += ch;
    i += 1;
  }
  flush();
  return out;
}

// ── Blocks ──

const isBlank = (line: string) => line.trim() === '';

/** Strip up to `count` leading spaces (a tab counts as the rest of the indent). */
function dedent(lines: string[], count: number): string[] {
  return lines.map((line) => {
    if (isBlank(line)) return '';
    let removed = 0;
    let i = 0;
    while (i < line.length && removed < count) {
      if (line[i] === ' ') {
        removed += 1;
        i += 1;
      } else if (line[i] === '\t') {
        const width = 4 - (removed % 4);
        removed += width;
        i += 1;
      } else break;
    }
    return line.slice(i);
  });
}

function splitTableRow(line: string): string[] | null {
  let row = line.trim();
  if (!row.includes('|')) return null;
  if (row.startsWith('|')) row = row.slice(1);
  if (row.endsWith('|') && !row.endsWith('\\|')) row = row.slice(0, -1);
  const cells: string[] = [];
  let current = '';
  for (let i = 0; i < row.length; i += 1) {
    if (row[i] === '\\' && row[i + 1] === '|') {
      current += '|';
      i += 1;
    } else if (row[i] === '|') {
      cells.push(current.trim());
      current = '';
    } else current += row[i];
  }
  cells.push(current.trim());
  return cells;
}

const dividerAlign = (cell: string): MarkdownAlign => {
  const left = cell.startsWith(':');
  const right = cell.endsWith(':');
  if (left && right) return 'center';
  if (right) return 'right';
  if (left) return 'left';
  return null;
};

/** True when the line would start a new block, ending a paragraph. */
function interruptsParagraph(line: string): boolean {
  return (
    FENCE_RE.test(line) ||
    HEADING_RE.test(line) ||
    HR_RE.test(line) ||
    QUOTE_RE.test(line) ||
    LIST_RE.test(line) ||
    INDENTED_CODE_RE.test(line)
  );
}

export function parseMarkdown(source: string): MarkdownBlock[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) {
      i += 1;
      continue;
    }

    // Fenced code block.
    const fence = FENCE_RE.exec(line);
    if (fence) {
      const marker = fence[1];
      const lang = fence[2] ?? '';
      const body: string[] = [];
      i += 1;
      while (i < lines.length) {
        const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(lines[i]);
        if (close && close[1][0] === marker[0] && close[1].length >= marker.length) {
          i += 1;
          break;
        }
        body.push(lines[i]);
        i += 1;
      }
      blocks.push({ type: 'code', lang, text: body.join('\n') });
      continue;
    }

    // Heading.
    const heading = HEADING_RE.exec(line);
    if (heading) {
      const level = heading[1].length as 1 | 2 | 3 | 4 | 5 | 6;
      blocks.push({ type: 'heading', level, children: parseMarkdownInline(heading[2].trim()) });
      i += 1;
      continue;
    }

    // Horizontal rule (checked before lists so `---` is never an empty bullet).
    if (HR_RE.test(line)) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    // Blockquote: consecutive `>` lines, with their lazy continuations.
    if (QUOTE_RE.test(line)) {
      const inner: string[] = [];
      while (i < lines.length) {
        const match = QUOTE_RE.exec(lines[i]);
        if (match) inner.push(match[1]);
        else if (!isBlank(lines[i]) && !interruptsParagraph(lines[i]) && inner.length > 0) inner.push(lines[i]);
        else break;
        i += 1;
      }
      blocks.push({ type: 'quote', children: parseMarkdown(inner.join('\n')) });
      continue;
    }

    // List (ordered or unordered), with nested content by indentation.
    const listStart = LIST_RE.exec(line);
    if (listStart) {
      const baseIndent = listStart[1].replace(/\t/g, '    ').length;
      if (baseIndent < 4) {
        const ordered = listStart[3] !== undefined;
        const start = ordered ? Number(listStart[3]) : 1;
        const items: string[][] = [];
        while (i < lines.length) {
          const match = LIST_RE.exec(lines[i]);
          const indent = match ? match[1].replace(/\t/g, '    ').length : -1;
          if (match && indent === baseIndent && (match[3] !== undefined) === ordered) {
            // New item. Continuation lines are the ones indented past the
            // marker column (`contentIndent`); nested lists and paragraphs
            // inside the item are parsed recursively from that dedented text.
            const contentIndent = indent + (match[0].length - match[1].length - match[4].length);
            const content = [match[4]];
            i += 1;
            while (i < lines.length) {
              const next = lines[i];
              const nextIndent = next.length - next.replace(/^ */, '').length;
              if (isBlank(next)) {
                // A blank line only continues the item when indented text follows it.
                const after = lines[i + 1];
                if (
                  after !== undefined &&
                  !isBlank(after) &&
                  after.length - after.replace(/^ */, '').length > baseIndent
                ) {
                  content.push('');
                  i += 1;
                  continue;
                }
                break;
              }
              if (nextIndent > baseIndent) {
                content.push(next);
                i += 1;
                continue;
              }
              break;
            }
            items.push(dedent(content, contentIndent));
            continue;
          }
          // Anything else at or before the base indent ends the list.
          break;
        }
        blocks.push({
          type: 'list',
          ordered,
          start,
          items: items.map((item) => parseMarkdown(item.join('\n'))),
        });
        continue;
      }
    }

    // GFM table: a header row followed by a divider row.
    const headerCells = splitTableRow(line);
    if (headerCells && i + 1 < lines.length && TABLE_DIVIDER_RE.test(lines[i + 1])) {
      const dividerCells = splitTableRow(lines[i + 1]) ?? [];
      if (
        dividerCells.length > 0 &&
        dividerCells.length === headerCells.length &&
        dividerCells.every((cell) => /^:?-+:?$/.test(cell))
      ) {
        const rows: string[][] = [];
        i += 2;
        while (i < lines.length && !isBlank(lines[i])) {
          const cells = splitTableRow(lines[i]);
          if (!cells) break;
          rows.push(cells);
          i += 1;
        }
        const width = headerCells.length;
        blocks.push({
          type: 'table',
          align: dividerCells.map(dividerAlign),
          header: headerCells.map((cell) => parseMarkdownInline(cell)),
          rows: rows.map((cells) =>
            Array.from({ length: width }, (_, c) => parseMarkdownInline(cells[c] ?? '')),
          ),
        });
        continue;
      }
    }

    // Indented code block.
    if (INDENTED_CODE_RE.test(line)) {
      const body: string[] = [];
      while (i < lines.length && (isBlank(lines[i]) || INDENTED_CODE_RE.test(lines[i]))) {
        body.push(lines[i]);
        i += 1;
      }
      while (body.length && isBlank(body[body.length - 1])) body.pop();
      blocks.push({ type: 'code', lang: '', text: dedent(body, 4).join('\n') });
      continue;
    }

    // Paragraph: everything up to the next blank line or block start.
    const paragraph: string[] = [line.trim()];
    i += 1;
    while (i < lines.length && !isBlank(lines[i]) && !interruptsParagraph(lines[i])) {
      paragraph.push(lines[i].trim());
      i += 1;
    }
    blocks.push({ type: 'paragraph', children: parseMarkdownInline(paragraph.join('\n')) });
  }

  return blocks;
}

/**
 * Markdown rendering for template overviews (issue #450).
 *
 * A template's overview is a runbook for the game: how to join, what to back
 * up before an update, which settings matter. It comes from a template author
 * (or from a README in an imported egg repository), so it is untrusted input:
 * this renders it to a safe subset of HTML — raw HTML in the source is
 * escaped, dangerous elements are dropped, and links are restricted to
 * http(s), mailto and in-panel paths.
 */
import { Marked, type MarkedExtension } from 'marked';
import DOMPurify from 'dompurify';

/** Elements whose content is code rather than markup; dropped with their body. */
const DANGEROUS_ELEMENTS =
  'script|style|iframe|object|embed|form|link|base|meta|svg|math|template|noscript|frame|frameset|applet';

const DANGEROUS_TAG_RE = new RegExp(
  `<\\s*(${DANGEROUS_ELEMENTS})\\b[^>]*>[\\s\\S]*?<\\s*/\\s*\\1\\s*>`,
  'gi',
);
/** Self-contained dangerous elements need no closing tag. */
const VOID_DANGEROUS_RE = /<\s*(embed|link|base|meta)\b[^>]*>/gi;
const DANGEROUS_UNCLOSED_RE = new RegExp(`<\\s*/?\\s*(${DANGEROUS_ELEMENTS})\\b[^>]*>`, 'gi');
/**
 * Every remaining tag is neutralized: `<` becomes `&lt;`, so no HTML reaches
 * the Markdown parser as markup and it all shows up as literal text.
 */
const ANY_TAG_RE = /<\s*\/?\s*[A-Za-z][^<>]*>/g;

/**
 * Remove the elements a Markdown document must never be able to inject:
 * scripts, styles, frames, forms, SVG/MathML (event handlers and hrefs inside
 * them are not filterable here) and document-level tags. Anything left over is
 * escaped by the renderer's `html` hook, and the result is sanitized again.
 */
export function stripUnsafeHtml(source: string): string {
  return source
    .replace(DANGEROUS_TAG_RE, '')
    .replace(VOID_DANGEROUS_RE, '')
    .replace(DANGEROUS_UNCLOSED_RE, '')
    .replace(ANY_TAG_RE, (tag) => `&lt;${tag.slice(1)}`);
}

/** True when `href` may be rendered as a link (no script or data URLs). */
export function isSafeLinkHref(href: string): boolean {
  // Browsers ignore tabs/newlines inside a scheme, so strip them before the
  // check: "java\tscript:" is javascript:.
  // eslint-disable-next-line no-control-regex -- stripping control characters is the point
  const compact = href.replace(/[\u0000-\u0020\u007f]/g, '').toLowerCase();
  if (!compact) return false;
  if (/^(https?:|mailto:)/.test(compact)) return true;
  // In-panel navigation only: no protocol-relative "//host" or backslash tricks.
  if (compact.startsWith('/') && !compact.startsWith('//') && !compact.startsWith('/\\')) return true;
  if (compact.startsWith('#') || compact.startsWith('?')) return true;
  return false;
}

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const marked = new Marked({
  gfm: true,
  breaks: true,
  async: false,
} as MarkedExtension);

const SAFE_TAGS = [
  'a', 'p', 'br', 'hr', 'strong', 'b', 'em', 'i', 'del', 's', 'code', 'pre',
  'blockquote', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'table', 'thead', 'tbody', 'tr', 'th', 'td', 'img', 'span', 'div', 'sup', 'sub',
];

const PURIFY_CONFIG = {
  ALLOWED_TAGS: SAFE_TAGS,
  ALLOWED_ATTR: ['href', 'src', 'alt', 'title', 'class', 'target', 'rel', 'loading', 'referrerpolicy'],
  ALLOW_DATA_ATTR: false,
  FORBID_TAGS: ['style', 'script', 'iframe', 'form', 'svg', 'math'],
};

function sanitize(html: string): string {
  // DOMPurify needs a DOM; the panel always has one (and jsdom in tests).
  if (typeof window === 'undefined' || !window.document) return '';
  return DOMPurify.sanitize(html, PURIFY_CONFIG) as unknown as string;
}

/** Render template Markdown to HTML safe to insert into the panel. */
export function renderMarkdown(source: string): string {
  if (!source || !source.trim()) return '';
  const parsed = marked.parse(stripUnsafeHtml(source), { async: false }) as string;
  const safe = sanitize(parsed);
  // A guide's links open outside the panel; relative in-panel links keep the
  // current tab, so only external targets are rewritten.
  return safe.replace(/<a href="(https?:[^"]*)"/g, '<a href="$1" target="_blank" rel="noopener noreferrer"');
}
