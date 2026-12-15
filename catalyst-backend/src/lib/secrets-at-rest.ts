import type { PrismaClient } from '../generated/prisma/client.js';
import {
  decryptSecretValue,
  encryptSecretValue,
} from "../services/backup-credentials.js";

/** Constant mask returned in place of any stored secret. */
export const SECRET_MASK = "********";

/** True for a value already encrypted by encryptSecretValue (`v1:` envelope). */
export function isEncryptedSecret(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("v1:");
}

/**
 * Encrypt a secret for storage at rest with the existing AES-256-GCM helper
 * (BACKUP_CREDENTIALS_ENCRYPTION_KEY). Empty/null values pass through, an
 * already-encrypted value is not double-wrapped, and failure is fail-closed.
 */
export function encryptAtRest(
  value: string | null | undefined,
): string | null | undefined {
  if (value === null || value === undefined || value === "") return value;
  if (isEncryptedSecret(value)) return value;
  return encryptSecretValue(value);
}

/**
 * Decrypt a stored secret. Legacy plaintext (non `v1:`) and unreadable values
 * pass through unchanged so upgrades remain backwards compatible until the
 * backfill migrates them.
 */
export function decryptAtRest(
  value: string | null | undefined,
): string | null | undefined {
  if (value === null || value === undefined || value === "") return value;
  return decryptSecretValue(value);
}

/** True when a write-back carries the UI mask instead of a new secret. */
export function isMaskedSecretInput(value: unknown): boolean {
  return (
    typeof value === "string" &&
    (value === SECRET_MASK || value.includes("•"))
  );
}

// ── Plugin config password fields ───────────────────────────────────────────

/** True when the plugin schema declares `key` as type "password". */
export function isPluginPasswordField(schema: unknown, key: string): boolean {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return false;
  const field = (schema as Record<string, unknown>)[key];
  return (
    !!field &&
    typeof field === "object" &&
    !Array.isArray(field) &&
    (field as Record<string, unknown>).type === "password"
  );
}

export function encryptPluginConfigSecrets(
  schema: unknown,
  config: unknown,
): Record<string, unknown> {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return (config ?? {}) as Record<string, unknown>;
  }
  const out: Record<string, unknown> = { ...(config as Record<string, unknown>) };
  for (const key of Object.keys(out)) {
    if (!isPluginPasswordField(schema, key)) continue;
    const value = out[key];
    if (typeof value === "string" && value !== "" && !isEncryptedSecret(value)) {
      out[key] = encryptAtRest(value);
    }
  }
  return out;
}

export function decryptPluginConfigSecrets(
  schema: unknown,
  config: unknown,
): Record<string, unknown> {
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return (config ?? {}) as Record<string, unknown>;
  }
  const out: Record<string, unknown> = { ...(config as Record<string, unknown>) };
  for (const key of Object.keys(out)) {
    if (!isPluginPasswordField(schema, key)) continue;
    const value = out[key];
    if (typeof value === "string" && isEncryptedSecret(value)) {
      out[key] = decryptAtRest(value);
    }
  }
  return out;
}

export function pluginConfigHasPlaintextSecret(
  schema: unknown,
  config: unknown,
): boolean {
  if (!config || typeof config !== "object" || Array.isArray(config)) return false;
  for (const [key, value] of Object.entries(config as Record<string, unknown>)) {
    if (!isPluginPasswordField(schema, key)) continue;
    if (typeof value === "string" && value !== "" && !isEncryptedSecret(value)) {
      return true;
    }
  }
  return false;
}

// ── OIDC provider secrets ───────────────────────────────────────────────────

type OidcProviderRecord = Record<string, any>;

// Provider names are user-supplied map keys; never let them reach the prototype.
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function encryptOidcProviders(
  providers: Record<string, OidcProviderRecord>,
): Record<string, OidcProviderRecord> {
  const out: Record<string, OidcProviderRecord> = Object.create(null);
  for (const [name, cfg] of Object.entries(providers ?? {})) {
    const copy = { ...(cfg ?? {}) };
    if (typeof copy.clientSecret === "string" && copy.clientSecret !== "") {
      copy.clientSecret = encryptAtRest(copy.clientSecret);
    }
    if (UNSAFE_KEYS.has(name)) continue;
    out[name] = copy;
  }
  return out;
}

export function decryptOidcProviders(
  providers: Record<string, OidcProviderRecord>,
): Record<string, OidcProviderRecord> {
  const out: Record<string, OidcProviderRecord> = Object.create(null);
  for (const [name, cfg] of Object.entries(providers ?? {})) {
    const copy = { ...(cfg ?? {}) };
    if (typeof copy.clientSecret === "string" && copy.clientSecret !== "") {
      copy.clientSecret = decryptAtRest(copy.clientSecret);
    }
    if (UNSAFE_KEYS.has(name)) continue;
    out[name] = copy;
  }
  return out;
}

/** Constant-mask every configured client secret for API responses. */
export function maskOidcProviders(
  providers: Record<string, OidcProviderRecord>,
): Record<string, OidcProviderRecord> {
  const out: Record<string, OidcProviderRecord> = Object.create(null);
  for (const [name, cfg] of Object.entries(providers ?? {})) {
    const copy = { ...(cfg ?? {}) };
    if ("clientSecret" in copy) {
      copy.clientSecret = copy.clientSecret ? SECRET_MASK : "";
    }
    if (UNSAFE_KEYS.has(name)) continue;
    out[name] = copy;
  }
  return out;
}

/** Mask OIDC provider secrets inside a ThemeSettings metadata blob. */
export function maskThemeMetadata(metadata: unknown): unknown {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return metadata;
  }
  const meta = metadata as Record<string, any>;
  if (!meta.oidcProviders || typeof meta.oidcProviders !== "object") {
    return metadata;
  }
  return { ...meta, oidcProviders: maskOidcProviders(meta.oidcProviders) };
}

/**
 * Merge incoming ThemeSettings metadata (which may carry masks or new secrets
 * for oidcProviders) with the stored metadata, encrypting any new secret and
 * keeping existing ones when the incoming value is a mask/omitted.
 */
export function mergeThemeMetadataOidcSecrets(
  incomingMetadata: unknown,
  existingMetadata: unknown,
): unknown {
  if (!incomingMetadata || typeof incomingMetadata !== "object" || Array.isArray(incomingMetadata)) {
    return incomingMetadata;
  }
  const incoming = incomingMetadata as Record<string, any>;
  const existing = (existingMetadata && typeof existingMetadata === "object" && !Array.isArray(existingMetadata)
    ? existingMetadata
    : {}) as Record<string, any>;
  if (!incoming.oidcProviders || typeof incoming.oidcProviders !== "object") {
    return incoming;
  }
  const existingProviders = (existing.oidcProviders && typeof existing.oidcProviders === "object"
    ? existing.oidcProviders
    : {}) as Record<string, OidcProviderRecord>;
  const incomingProviders = incoming.oidcProviders as Record<string, OidcProviderRecord>;
  const merged: Record<string, OidcProviderRecord> = Object.create(null);
  for (const [name, cfg] of Object.entries(incomingProviders)) {
    const stored = Object.hasOwn(existingProviders, name) ? existingProviders[name] ?? {} : {};
    const copy = { ...(cfg ?? {}) };
    if (copy.clientSecret === undefined || isMaskedSecretInput(copy.clientSecret)) {
      if (stored.clientSecret !== undefined) {
        copy.clientSecret = stored.clientSecret;
      } else {
        delete copy.clientSecret;
      }
    } else if (typeof copy.clientSecret === "string") {
      copy.clientSecret =
        copy.clientSecret.trim() === ""
          ? ""
          : encryptAtRest(copy.clientSecret.trim());
    }
    if (UNSAFE_KEYS.has(name)) continue;
    merged[name] = copy;
  }
  return { ...incoming, oidcProviders: merged };
}

// ── Backfill legacy plaintext rows ──────────────────────────────────────────

export interface SecretsMigrationResult {
  smtp: number;
  oidc: number;
  databaseHosts: number;
}

/**
 * One-way, idempotent backfill: encrypt plaintext (legacy) secret rows in
 * place. Already-encrypted rows are untouched. Failures are swallowed per
 * section by the caller so a missing encryption key cannot block startup.
 */
export async function migratePlaintextSecretsAtRest(
  prisma: PrismaClient,
): Promise<SecretsMigrationResult> {
  const result: SecretsMigrationResult = { smtp: 0, oidc: 0, databaseHosts: 0 };

  const smtp = await prisma.systemSetting.findUnique({
    where: { id: "smtp" },
    select: { id: true, smtpPassword: true },
  });
  if (smtp?.smtpPassword && !isEncryptedSecret(smtp.smtpPassword)) {
    await prisma.systemSetting.update({
      where: { id: smtp.id },
      data: { smtpPassword: encryptAtRest(smtp.smtpPassword) as string },
    });
    result.smtp += 1;
  }

  const theme = await prisma.themeSettings.findUnique({ where: { id: "default" } });
  const meta = (theme?.metadata ?? null) as Record<string, any> | null;
  if (meta?.oidcProviders && typeof meta.oidcProviders === "object") {
    let changed = false;
    const updated: Record<string, OidcProviderRecord> = Object.create(null);
    for (const [name, cfg] of Object.entries(meta.oidcProviders as Record<string, OidcProviderRecord>)) {
      const copy = { ...(cfg ?? {}) };
      if (typeof copy.clientSecret === "string" && copy.clientSecret !== "" && !isEncryptedSecret(copy.clientSecret)) {
        copy.clientSecret = encryptAtRest(copy.clientSecret);
        changed = true;
      }
      if (UNSAFE_KEYS.has(name)) continue;
      updated[name] = copy;
    }
    if (changed) {
      await prisma.themeSettings.update({
        where: { id: "default" },
        data: { metadata: { ...meta, oidcProviders: updated } },
      });
      result.oidc += 1;
    }
  }

  const hosts = await prisma.databaseHost.findMany({
    select: { id: true, password: true },
  });
  for (const host of hosts) {
    if (host.password && !isEncryptedSecret(host.password)) {
      await prisma.databaseHost.update({
        where: { id: host.id },
        data: { password: encryptAtRest(host.password) as string },
      });
      result.databaseHosts += 1;
    }
  }

  return result;
}
