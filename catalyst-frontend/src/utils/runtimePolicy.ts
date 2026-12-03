import type { TemplateRuntimePolicy } from '../types/template';

const MAX_RUNTIME_DIRECTORIES = 32;
const MAX_DIRECTORY_LEN = 256;
const MAX_STEAMCMD_ATTEMPTS = 5;
const MAX_JAVA_MEMORY_MB = 262_144;

/**
 * Imported templates store `features.runtime` as an opaque object, so a
 * section may be the boolean shorthand (`"eula": false`) or an object.
 * Read it the way the agent does (`catalyst-agent/src/runtime_policy.rs`).
 */
type RuntimeSection = Record<string, unknown> | boolean | null | undefined;

/** Mirror the agent's `value_u64`: a non-negative integer or a numeric string. */
function valueU64(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
    return value;
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  return undefined;
}

function sectionObject(section: RuntimeSection): Record<string, unknown> {
  return typeof section === 'object' && section !== null ? section : {};
}

/**
 * Mirror the agent's `apply_*` parsers: a boolean section sets the flag
 * directly, otherwise the named key inside the object does (issue #426).
 */
function sectionFlag(
  section: RuntimeSection,
  key: 'enabled' | 'retryOnSelfUpdate' | 'implicitDefaults',
): boolean | undefined {
  if (typeof section === 'boolean') return section;
  const value = sectionObject(section)[key];
  return typeof value === 'boolean' ? value : undefined;
}

function sectionU64(section: RuntimeSection, key: string): number | undefined {
  return valueU64(sectionObject(section)[key]);
}

/** Mirror the agent's runtime.directories validation for the effective view. */
function safeDirectories(value: unknown): string[] {
  const raw: unknown[] = typeof value === 'string' ? [value] : Array.isArray(value) ? value : [];
  const out: string[] = [];
  for (const entry of raw) {
    if (out.length >= MAX_RUNTIME_DIRECTORIES) break;
    if (typeof entry !== 'string') continue;
    const normalized = entry.trim().replace(/\\/g, '/');
    if (
      !normalized ||
      normalized.length > MAX_DIRECTORY_LEN ||
      normalized.startsWith('/') ||
      normalized.includes('\u0000') ||
      normalized.split('/').includes('..')
    ) {
      continue;
    }
    if (!out.includes(normalized)) out.push(normalized);
  }
  return out;
}

/**
 * Merge a template's declared runtime policy with the agent's migration
 * defaults so the UI shows the effective optional behavior.
 * Keep in sync with catalyst-agent `runtime_policy.rs`.
 */
export function effectiveRuntimePolicy(runtime?: TemplateRuntimePolicy) {
  const rt = runtime as unknown as Record<string, unknown> | undefined;
  const retry = sectionFlag(rt?.steamcmd as RuntimeSection, 'retryOnSelfUpdate') ?? true;
  const declaredAttempts = sectionU64(rt?.steamcmd as RuntimeSection, 'maxAttempts');
  const maxAttempts = retry
    ? declaredAttempts === undefined
      ? 2
      : Math.min(MAX_STEAMCMD_ATTEMPTS, Math.max(1, declaredAttempts))
    : 1;
  const declaredXmsMb = sectionU64(rt?.javaMemory as RuntimeSection, 'xmsMb');
  const xmsMb =
    declaredXmsMb !== undefined && declaredXmsMb > 0 && declaredXmsMb <= MAX_JAVA_MEMORY_MB
      ? declaredXmsMb
      : undefined;
  const xmsPercent = sectionU64(rt?.javaMemory as RuntimeSection, 'xmsPercent');

  return {
    directories: safeDirectories(rt?.directories),
    javaMemory: {
      enabled: sectionFlag(rt?.javaMemory as RuntimeSection, 'enabled') ?? true,
      ...(xmsMb !== undefined ? { xmsMb } : {}),
      ...(xmsPercent !== undefined && xmsPercent >= 1 && xmsPercent <= 100 ? { xmsPercent } : {}),
    },
    eula: {
      enabled: sectionFlag(rt?.eula as RuntimeSection, 'enabled') ?? true,
    },
    steamcmd: {
      retryOnSelfUpdate: retry,
      maxAttempts,
    },
    steamCompat: {
      implicitDefaults: sectionFlag(rt?.steamCompat as RuntimeSection, 'implicitDefaults') ?? true,
    },
  };
}
