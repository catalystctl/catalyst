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
