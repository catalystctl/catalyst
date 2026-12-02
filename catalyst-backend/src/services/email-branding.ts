/**
 * Branding rules for the panel's transactional email.
 *
 * Two constraints shape everything here:
 *
 * 1. A panel invitation is a *small* message. It used to carry a 2 MB inline
 *    PNG on every send (#385); the whole rendered invitation now has a byte
 *    budget (`INVITE_EMAIL_MAX_BYTES`) and a configured logo only rides along
 *    inline while it fits in `MAX_INLINE_LOGO_BYTES`.
 * 2. Most mail clients block remote images, and several strip `data:` URIs
 *    outright. The invitation therefore never *depends* on the image: the
 *    panel name, the button and the plain-text link are always rendered, and
 *    the logo only ever decorates them (#389).
 */
import { DEFAULT_EMAIL_LOGO_BASE64 } from '../assets/email-brand-logo.js';

/** Rendered size of the logo in the invitation, in CSS pixels. */
export const EMAIL_LOGO_DISPLAY_PX = 56;

/**
 * Ceiling for a *configured* logo that is inlined into a message. Beyond this
 * the image does not ship with the mail: the server has no image pipeline, so
 * anything larger (the setup wizard accepts uploads up to 512 KB) would put
 * hundreds of kilobytes of base64 back into every invitation.
 */
export const MAX_INLINE_LOGO_BYTES = 8 * 1024;

/** Ceiling for a complete rendered invitation: subject + HTML + text part. */
export const INVITE_EMAIL_MAX_BYTES = 16 * 1024;

/** Inline raster types only: mail clients block SVG, and it can carry script. */
const INLINE_IMAGE_TYPES = ['png', 'jpeg', 'jpg', 'gif', 'webp', 'bmp', 'avif'];

const DATA_URI_PATTERN = new RegExp(
  `^data:image/(${INLINE_IMAGE_TYPES.join('|')});base64,[a-z0-9+/=\\s]+$`,
  'i',
);

/** The bundled Catalyst mark, used whenever the operator set no usable logo. */
export const DEFAULT_EMAIL_LOGO_SRC = `data:image/png;base64,${DEFAULT_EMAIL_LOGO_BASE64}`;

export type EmailLogoSource = 'configured' | 'default';

export type EmailLogo = {
  /** Value for the `<img src>` attribute. */
  src: string;
  /** Whether this is the operator's logo or the bundled Catalyst mark. */
  source: EmailLogoSource;
};

/**
 * Pick the image an invitation should display.
 *
 * Order of preference:
 * 1. the operator's logo, when it can be shown in email at all — an absolute
 *    http(s) URL (loaded remotely by the recipient) or a small raster data URI
 *    (inlined, so it works with no network access);
 * 2. the bundled Catalyst mark.
 *
 * Relative paths and oversized uploads fall to the default: a mail client has
 * no panel context to resolve `/logo.png` against, and a multi-hundred-kilobyte
 * upload cannot be inlined without reintroducing #385.
 */
export function resolveEmailLogo(configured: string | null | undefined): EmailLogo {
  const candidate = typeof configured === 'string' ? configured.trim() : '';
  if (!candidate) return defaultLogo();

  if (isAbsoluteHttpUrl(candidate)) {
    return { src: candidate, source: 'configured' };
  }

  if (DATA_URI_PATTERN.test(candidate)) {
    // `<=` on the raw string keeps the encoded payload (what actually travels
    // in the mail) inside the budget, not the decoded image.
    if (candidate.length <= MAX_INLINE_LOGO_BYTES) {
      return { src: candidate, source: 'configured' };
    }
    return defaultLogo();
  }

  // Relative path, `javascript:`, a bare filename or a malformed data URI:
  // nothing an email client can render safely.
  return defaultLogo();
}

function defaultLogo(): EmailLogo {
  return { src: DEFAULT_EMAIL_LOGO_SRC, source: 'default' };
}

function isAbsoluteHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Truncate operator-supplied text (panel name) before it reaches a header, so
 * no stored value can push a message past the budget on its own.
 */
export function clampEmailText(value: string, max = 80): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).trimEnd()}…`;
}

/** Bytes a rendered message costs on the wire: subject, HTML part and text part. */
export function renderedEmailBytes(parts: { subject: string; html: string; text: string }): number {
  return (
    Buffer.byteLength(parts.subject, 'utf8') +
    Buffer.byteLength(parts.html, 'utf8') +
    Buffer.byteLength(parts.text, 'utf8')
  );
}

/**
 * True when a rendered message fits the invitation budget. This is the
 * invariant `__tests__/invite-email.test.ts` asserts over every render path —
 * including an oversized stored logo, a huge panel name and all locales.
 */
export function fitsInviteBudget(parts: { subject: string; html: string; text: string }): boolean {
  return renderedEmailBytes(parts) <= INVITE_EMAIL_MAX_BYTES;
}
