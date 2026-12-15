import dns from "node:dns";
import net from "node:net";
import { isPrivateIp } from "../plugins/marketplace/packaging.js";

export class MigrationTargetError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "MigrationTargetError";
    this.code = code;
  }
}

function envFlag(value: string | undefined): boolean {
  return ["1", "true", "yes", "on"].includes((value ?? "").trim().toLowerCase());
}

export function migrationTargetPolicyFromEnv(env: Record<string, string | undefined> = process.env): {
  allowInsecure: boolean;
  allowPrivate: boolean;
} {
  return {
    allowInsecure: envFlag(env.ALLOW_INSECURE_MIGRATION_TARGET),
    allowPrivate: envFlag(env.ALLOW_PRIVATE_MIGRATION_TARGET),
  };
}

/**
 * Validate a Pterodactyl panel URL before the migration client sends it the
 * application API key.
 *
 * - https only unless ALLOW_INSECURE_MIGRATION_TARGET is explicitly set
 * - no embedded credentials
 * - loopback / private / link-local / metadata targets (literal or resolved
 *   through DNS) are rejected unless ALLOW_PRIVATE_MIGRATION_TARGET is set
 */
export async function assertMigrationTargetUrl(
  rawUrl: string,
  opts: {
    allowPrivate?: boolean;
    allowInsecure?: boolean;
    lookup?: (host: string) => Promise<Array<{ address: string }>>;
  } = {},
): Promise<URL> {
  const policy = migrationTargetPolicyFromEnv();
  const allowPrivate = opts.allowPrivate ?? policy.allowPrivate;
  const allowInsecure = opts.allowInsecure ?? policy.allowInsecure;

  let url: URL;
  try {
    url = new URL(String(rawUrl).trim());
  } catch {
    throw new MigrationTargetError("INVALID_URL", "Invalid migration panel URL");
  }
  if (url.username || url.password) {
    throw new MigrationTargetError("INVALID_URL", "Migration panel URL must not include credentials");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new MigrationTargetError("INVALID_URL", "Migration panel URL must use https");
  }
  if (url.protocol === "http:" && !allowInsecure) {
    throw new MigrationTargetError(
      "INSECURE_PROTOCOL",
      "Migration panel URL must use https (set ALLOW_INSECURE_MIGRATION_TARGET=1 to allow plaintext http)",
    );
  }
  let host = url.hostname.toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (!host) {
    throw new MigrationTargetError("INVALID_URL", "Migration panel URL has no host");
  }
  if (!allowPrivate) {
    const bareHost = host.endsWith(".") ? host.slice(0, -1) : host;
    if (
      bareHost === "localhost" ||
      bareHost.endsWith(".localhost") ||
      bareHost.endsWith(".local")
    ) {
      throw new MigrationTargetError(
        "FORBIDDEN_TARGET",
        "Refusing local migration target; set ALLOW_PRIVATE_MIGRATION_TARGET=1 to allow it",
      );
    }
    if (net.isIP(bareHost) !== 0) {
      if (isPrivateIp(bareHost)) {
        throw new MigrationTargetError(
          "FORBIDDEN_TARGET",
          "Refusing to connect to a private/loopback migration target",
        );
      }
    } else {
      let addresses: string[];
      try {
        const lookup =
          opts.lookup ??
          ((h: string) => dns.promises.lookup(h, { all: true }).then((r) => r.map((x) => ({ address: x.address }))));
        addresses = (await lookup(bareHost)).map((x) => x.address);
      } catch {
        throw new MigrationTargetError("DNS_FAILURE", `Could not resolve migration host: ${bareHost}`);
      }
      if (addresses.length === 0 || addresses.some((ip) => isPrivateIp(ip))) {
        throw new MigrationTargetError(
          "FORBIDDEN_TARGET",
          `Migration host ${bareHost} resolves to a private/loopback address`,
        );
      }
    }
  }
  // Normalize trailing slashes so the client's base URL is stable.
  const normalized = url.toString().replace(/\/+$/, "");
  return new URL(normalized);
}

/** Normalize a SHA-256 cert fingerprint (`AA:BB:...` or plain hex) to lowercase hex. */
export function normalizePinnedFingerprint(raw: string): string | null {
  const hex = raw.replace(/[:\\s-]/g, "").toLowerCase();
  return /^[0-9a-f]{64}$/.test(hex) ? hex : null;
}

/**
 * TLS settings for the migration client. Certificate verification is ON by
 * default; a self-signed panel requires an explicit SHA-256 fingerprint pin
 * via MIGRATION_TLS_PINNED_FINGERPRINT.
 */
export function resolveMigrationTlsConfig(env: Record<string, string | undefined> = process.env): {
  rejectUnauthorized: boolean;
  pinnedCertificateSha256: string | null;
} {
  const raw = env.MIGRATION_TLS_PINNED_FINGERPRINT?.trim();
  if (raw) {
    const pin = normalizePinnedFingerprint(raw);
    if (!pin) {
      throw new MigrationTargetError(
        "INVALID_TLS_PIN",
        "MIGRATION_TLS_PINNED_FINGERPRINT must be a SHA-256 hex fingerprint",
      );
    }
    // Verification is enforced by comparing the leaf certificate's SHA-256
    // to the pinned value in checkServerIdentity.
    return { rejectUnauthorized: false, pinnedCertificateSha256: pin };
  }
  return { rejectUnauthorized: true, pinnedCertificateSha256: null };
}
