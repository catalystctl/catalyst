import i18n from './index';
import { getErrorMessage } from '../utils/errors';
import { activeLocale } from './format';
import {
  backupLocalDirReasonText,
  isBackupLocalDirRejectReason,
} from '../lib/backupLocalDir';

interface ApiErrorBody {
  code?: unknown;
  type?: unknown;
  params?: unknown;
}

interface ApiErrorShape {
  code?: unknown;
  response?: { data?: ApiErrorBody };
}

const PROBLEM_TYPE_SUFFIX = '/problems/';

/** Extract a stable code from an RFC 9457 `type` URI when `code` is absent. */
function codeFromProblemType(type: unknown): string | undefined {
  if (typeof type !== 'string' || !type) return undefined;
  const index = type.lastIndexOf(PROBLEM_TYPE_SUFFIX);
  if (index === -1) return undefined;
  const code = type.slice(index + PROBLEM_TYPE_SUFFIX.length);
  return /^[A-Z0-9_]+$/.test(code) ? code : undefined;
}

/**
 * Stable error code carried by API errors. The backend sends an RFC 9457
 * problem-details body `{ type, title, status, detail, code, ... }`; `code` is
 * the primary key and `type` is accepted during the transition. Axios-level
 * errors used to expose the code directly on the error object.
 */
export function getApiErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const err = error as ApiErrorShape;
  const bodyCode = err.response?.data?.code;
  if (typeof bodyCode === 'string' && bodyCode) return bodyCode;
  const problemCode = codeFromProblemType(err.response?.data?.type);
  if (problemCode) return problemCode;
  if (typeof err.code === 'string' && err.code) return err.code;
  return undefined;
}

/**
 * Response data may be a problem-details body or a legacy `{ error }` shape.
 * Returns the human message the server attached, if any.
 */
export function getApiErrorBodyMessage(error: unknown): string | undefined {
  const data = (error as ApiErrorShape | undefined)?.response?.data as
    | (ApiErrorBody & { error?: unknown; detail?: unknown; title?: unknown; message?: unknown })
    | undefined;
  if (!data) return undefined;
  for (const candidate of [data.error, data.detail, data.title, data.message]) {
    if (typeof candidate === 'string' && candidate) return candidate;
  }
  return undefined;
}

/** Interpolation values the backend attaches to a coded error (min, max, …). */
export function getApiErrorParams(error: unknown): Record<string, unknown> | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const err = error as ApiErrorShape & { params?: unknown };
  const params = err.response?.data?.params ?? err.params;
  return params && typeof params === 'object' ? (params as Record<string, unknown>) : undefined;
}

/**
 * Backend `params` are interpolation values, never i18next options. Filtering
 * the reserved option names stops a param such as `ns`, `lng`, `count` or
 * `defaultValue` from switching namespace/language/plural form mid-error.
 */
const RESERVED_I18N_OPTIONS = new Set([
  'ns', 'nsSeparator', 'lng', 'languages', 'fallbackLng', 'fallbackNS',
  'lowerCaseLng', 'cleanCode', 'keySeparator', 'pluralSeparator', 'context',
  'ordinal', 'count', 'replace', 'interpolation', 'postProcess',
  'returnObjects', 'returnDetails', 'returnedObjectHandler', 'joinArrays',
  'defaultValue', 'defaultVariables', 'skipInterpolation', 'missingKeyHandler',
  'parseMissingKeyHandler', 'appendNamespaceToMissingKey',
  'missingKeyNoValueFallbackToKey', 'ignoreJSONStructure', 'maxReplaces',
  'transform', 'supportedLngs',
]);

export function sanitizeErrorParams(
  params?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!params || typeof params !== 'object') return undefined;
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(params)) {
    if (RESERVED_I18N_OPTIONS.has(key)) continue;
    safe[key] = value;
  }
  return Object.keys(safe).length > 0 ? safe : undefined;
}

function translateCode(code: string, params?: Record<string, unknown>): string | undefined {
  // BACKUP_LOCAL_DIR_INVALID carries the specific rule that rejected the path
  // in `params.reason`; surface that reason's text instead of the generic
  // code message. The reason strings live in the `errors` namespace, which is
  // bundled into the initial payload, so they resolve synchronously here.
  if (code === 'BACKUP_LOCAL_DIR_INVALID' && params) {
    const reason = params.reason;
    if (isBackupLocalDirRejectReason(reason)) {
      return backupLocalDirReasonText(i18n.t.bind(i18n), reason);
    }
  }
  const safeParams = sanitizeErrorParams(params);
  for (const namespace of ['errors', 'validation'] as const) {
    if (i18n.exists(code, { ns: namespace })) {
      return i18n.t(code, { ns: namespace, ...(safeParams ?? {}) });
    }
  }
  return undefined;
}

/**
 * Whether a server message looks like something written for the user, rather
 * than an internal detail. The backend sanitizes its own messages in
 * `mapHttpError`, but routes that pass a caught `error.message` straight into
 * `apiError` can leak driver or runtime text.
 */
function looksUserFacing(message: string): boolean {
  if (!message || message.length > 200) return false;
  if (message.includes('\n')) return false;
  return !/prisma|Unique constraint|Foreign key|PrismaClient|at Object\.|undefined is not/i.test(message);
}

/** Connection-level failures that never reach the API. */
function isNetworkFailure(error: unknown): boolean {
  if (typeof DOMException !== 'undefined' && error instanceof DOMException && error.name === 'AbortError') {
    return false;
  }
  const message = error instanceof Error ? error.message : '';
  return /failed to fetch|network ?error|load failed|fetch failed/i.test(message);
}

/**
 * Resolve any thrown API error to a localized message.
 *
 * Order: translated backend code (non-English locales) -> server-provided
 * message (English, when it looks user-facing) -> catalog text -> localized
 * generic fallback. The server message is often more specific than the catalog
 * text — one code such as VALIDATION_ERROR covers many distinct messages — so
 * English readers keep it; other locales get the translation of the code.
 * Untranslated codes keep working exactly as before localization, so the
 * backend can add codes incrementally.
 *
 * `fallback` is the last resort: a namespaced catalog key or ready-made text
 * (a missing key resolves to itself, so pre-translated text passes through).
 */
export function getLocalizedErrorMessage(error: unknown, fallback = 'generic'): string {
  const code = getApiErrorCode(error);
  const translated = code ? translateCode(code, getApiErrorParams(error)) : undefined;
  // BACKUP_LOCAL_DIR_INVALID's only specific detail is params.reason, so its
  // translated reason wins over the generic server message in every locale.
  if (translated !== undefined && (activeLocale() !== 'en' || code === 'BACKUP_LOCAL_DIR_INVALID')) {
    return withFieldDetails(error, translated);
  }
  if (translated === undefined && isNetworkFailure(error)) {
    return i18n.t('NETWORK_ERROR', { ns: 'errors' });
  }
  const serverMessage = getErrorMessage(error, '');
  if (translated !== undefined && !looksUserFacing(serverMessage)) return withFieldDetails(error, translated);
  return withFieldDetails(
    error,
    serverMessage || translated || i18n.t(fallback, { ns: 'errors' }),
  );
}

/**
 * Append the offending fields to a validation message.
 *
 * A schema rejection arrives as `{ error, code, details: [{ field, code, params }] }`.
 * Without this the panel showed only the summary text — the "Invalid request
 * body" that made a real schema/client mismatch undiagnosable. Field paths are
 * technical identifiers and stay literal; the reason comes from the translated
 * `validation` catalog. Capped so a large map does not fill the toast.
 */
function withFieldDetails(error: unknown, message: string): string {
  const details = (error as { response?: { data?: { details?: unknown } } })?.response?.data?.details;
  if (!Array.isArray(details) || details.length === 0) return message;
  const fields = getLocalizedFieldErrors(error);
  if (fields.length === 0) return message;
  const head = fields.slice(0, 3).map(({ field, message: text }) => (field ? `${field}: ${text}` : text));
  const extra = fields.length > head.length ? ` (+${fields.length - head.length})` : '';
  return `${message}: ${head.join('; ')}${extra}`;
}

/** A field-level validation failure: which input, and what to tell the user. */
export interface LocalizedFieldError {
  field?: string;
  message: string;
}

/**
 * Field errors from a `VALIDATION_ERROR` response, translated through the
 * `validation` namespace when the backend sent a stable rule code
 * (`VALIDATION_TOO_SMALL`, …) and falling back to the server's English text.
 */
export function getLocalizedFieldErrors(error: unknown): LocalizedFieldError[] {
  const details = (error as { response?: { data?: { details?: unknown } } })?.response?.data?.details;
  if (!Array.isArray(details)) return [];
  const out: LocalizedFieldError[] = [];
  for (const detail of details) {
    if (!detail || typeof detail !== 'object') continue;
    const { field, message, code, params } = detail as {
      field?: unknown;
      message?: unknown;
      code?: unknown;
      params?: unknown;
    };
    const safeParams = sanitizeErrorParams(
      params && typeof params === 'object' ? (params as Record<string, unknown>) : undefined,
    );
    const translated =
      typeof code === 'string' && i18n.exists(code, { ns: 'validation' })
        ? i18n.t(code, {
            ns: 'validation',
            ...(safeParams ?? {}),
          })
        : undefined;
    const text = translated ?? (typeof message === 'string' ? message : undefined);
    if (!text) continue;
    out.push({ field: typeof field === 'string' ? field : undefined, message: text });
  }
  return out;
}
