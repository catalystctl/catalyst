import { createHash, type Hash } from "node:crypto";
import { createReadStream } from "node:fs";
import { Transform } from "node:stream";

/**
 * Backup integrity helpers (audit finding 9).
 *
 * The agent records a SHA-256 hex checksum of the finished archive in
 * `Backup.checksum`. Pterodactyl migration can also import a legacy
 * `sha1:<hex>` checksum. Both formats are verified before an archive is
 * restored or downloaded; an unparseable/absent checksum is reported as
 * "not verifiable" rather than silently treated as a match.
 */
export type ParsedBackupChecksum = {
  algorithm: "sha256" | "sha1";
  expected: string; // lower-case hex digest
};

const SHA256_HEX = /^[0-9a-f]{64}$/i;
const SHA1_PREFIXED = /^sha1:([0-9a-f]{40})$/i;

export function parseBackupChecksum(
  checksum: string | null | undefined,
): ParsedBackupChecksum | null {
  if (typeof checksum !== "string") return null;
  const trimmed = checksum.trim();
  if (SHA256_HEX.test(trimmed)) {
    return { algorithm: "sha256", expected: trimmed.toLowerCase() };
  }
  const sha1 = SHA1_PREFIXED.exec(trimmed);
  if (sha1) {
    return { algorithm: "sha1", expected: sha1[1].toLowerCase() };
  }
  return null;
}

export function checksumMismatchMessage(
  expected: ParsedBackupChecksum,
  actual: string,
): string {
  return `Backup checksum mismatch: expected ${expected.expected}, got ${actual}`;
}

/** Compute a file's digest and compare it with the recorded checksum. */
export async function fileChecksumMatches(
  filePath: string,
  expected: ParsedBackupChecksum,
): Promise<boolean> {
  const hash = createHash(expected.algorithm);
  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve());
    stream.on("error", (err) => reject(err));
  });
  return hash.digest("hex").toLowerCase() === expected.expected;
}

/** Incremental hasher for streams that are forwarded to a client/agent. */
export class BackupChecksumHasher {
  private hash: Hash;
  constructor(readonly expected: ParsedBackupChecksum) {
    this.hash = createHash(expected.algorithm);
  }
  update(chunk: Buffer): void {
    this.hash.update(chunk);
  }
  matches(): boolean {
    return this.hash.copy().digest("hex").toLowerCase() === this.expected.expected;
  }
}

/**
 * Pass-through Transform that verifies the streamed bytes in its flush step,
 * so a mismatch surfaces as a stream error before the consumer sees EOF.
 */
export function checksumTransform(expected: ParsedBackupChecksum): Transform {
  const hasher = new BackupChecksumHasher(expected);
  return new Transform({
    transform(chunk, _encoding, callback) {
      hasher.update(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      callback(null, chunk);
    },
    flush(callback) {
      if (!hasher.matches()) {
        callback(
          new Error(
            checksumMismatchMessage(expected, "different sha256 digest"),
          ),
        );
        return;
      }
      callback();
    },
  });
}
