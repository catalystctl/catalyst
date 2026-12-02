import type { TemplateRuntimePolicy } from '../types/template';

const MAX_RUNTIME_DIRECTORIES = 32;
const MAX_DIRECTORY_LEN = 256;
const MAX_STEAMCMD_ATTEMPTS = 5;
const MAX_JAVA_MEMORY_MB = 262_144;

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
    ? value
    : undefined;
}

/** Mirror the agent's runtime.directories validation for the effective view. */
function safeDirectories(value: unknown): string[] {
  const raw: unknown[] =
    typeof value === 'string' ? [value] : Array.isArray(value) ? value : [];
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
  const retry =
    typeof runtime?.steamcmd?.retryOnSelfUpdate === 'boolean'
      ? runtime.steamcmd.retryOnSelfUpdate
      : true;
  const declaredAttempts = positiveInt(runtime?.steamcmd?.maxAttempts);
  const maxAttempts = retry
    ? declaredAttempts === undefined
      ? 2
      : Math.min(MAX_STEAMCMD_ATTEMPTS, Math.max(1, declaredAttempts))
    : 1;
  const declaredXmsMb = positiveInt(runtime?.javaMemory?.xmsMb);
  const xmsMb =
    declaredXmsMb !== undefined && declaredXmsMb <= MAX_JAVA_MEMORY_MB
      ? declaredXmsMb
      : undefined;
  const xmsPercent = positiveInt(runtime?.javaMemory?.xmsPercent);

  return {
    directories: safeDirectories(runtime?.directories),
    javaMemory: {
      enabled:
        typeof runtime?.javaMemory?.enabled === 'boolean'
          ? runtime.javaMemory.enabled
          : true,
      ...(xmsMb !== undefined ? { xmsMb } : {}),
      ...(xmsPercent !== undefined && xmsPercent <= 100 ? { xmsPercent } : {}),
    },
    eula: {
      enabled:
        typeof runtime?.eula?.enabled === 'boolean' ? runtime.eula.enabled : true,
    },
    steamcmd: {
      retryOnSelfUpdate: retry,
      maxAttempts,
    },
    steamCompat: {
      implicitDefaults:
        typeof runtime?.steamCompat?.implicitDefaults === 'boolean'
          ? runtime.steamCompat.implicitDefaults
          : true,
    },
  };
}
