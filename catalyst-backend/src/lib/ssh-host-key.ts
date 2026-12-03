import crypto from "crypto";

/**
 * OpenSSH's SHA-256 host-key fingerprint prefix. A pin is the SHA-256 digest of
 * the SSH wire-format host public key, base64 encoded:
 *
 *   SHA256:47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU
 *
 * This is the format printed by `ssh-keygen -lf <known_hosts>` and
 * `ssh-keyscan <host> | ssh-keygen -lf -`. Base64 padding (`=`) is optional;
 * OpenSSH omits it. No other hash algorithm or encoding is accepted.
 */
export const SSH_HOST_KEY_FINGERPRINT_PREFIX = "SHA256:";

const SHA256_DIGEST_BYTES = 32;

/**
 * Parse a `SHA256:<base64>` host-key fingerprint into its raw 32-byte digest.
 * Returns null for missing, malformed, non-SHA-256, or wrong-length input.
 */
export const parseSshHostKeyFingerprint = (value: unknown): Buffer | null => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith(SSH_HOST_KEY_FINGERPRINT_PREFIX)) return null;

  const encoded = trimmed.slice(SSH_HOST_KEY_FINGERPRINT_PREFIX.length);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null;

  const digest = Buffer.from(encoded, "base64");
  if (digest.length !== SHA256_DIGEST_BYTES) return null;

  // Buffer.from() is lenient about trailing padding bits. Re-encode and compare
  // so only the canonical base64 form (with or without the single `=` OpenSSH
  // omits) is accepted.
  const canonical = digest.toString("base64").replace(/=+$/, "");
  const unpadded = encoded.replace(/=+$/, "");
  if (unpadded !== canonical) return null;
  if (encoded !== unpadded && encoded !== `${canonical}=`) return null;

  return digest;
};

/** Format a raw 32-byte SHA-256 digest as `SHA256:<base64>` (no padding). */
export const formatSshHostKeyFingerprint = (digest: Buffer): string =>
  `${SSH_HOST_KEY_FINGERPRINT_PREFIX}${digest
    .toString("base64")
    .replace(/=+$/, "")}`;

/** Compute the OpenSSH-style SHA-256 fingerprint of a raw SSH host key blob. */
export const fingerprintSshHostKey = (hostKey: Buffer): string =>
  formatSshHostKeyFingerprint(
    crypto.createHash("sha256").update(hostKey).digest(),
  );

/**
 * Build the `hostVerifier` callback for ssh2. Fails closed: a missing or
 * malformed pin, a non-Buffer key, or a digest mismatch all reject the
 * handshake. Comparison is constant-time for equal-length digests.
 */
export const createSftpHostVerifier =
  (pinnedFingerprint: unknown) =>
  (hostKey: Buffer): boolean => {
    const expected = parseSshHostKeyFingerprint(pinnedFingerprint);
    if (!expected || !Buffer.isBuffer(hostKey)) return false;
    const actual = crypto.createHash("sha256").update(hostKey).digest();
    return crypto.timingSafeEqual(actual, expected);
  };