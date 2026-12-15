/**
 * Pending-backup bookkeeping shared by the websocket gateway and the
 * stuck-backup watchdog.
 *
 * `Backup` rows have no status column: a backup is still pending while
 * `sizeMb` is 0 and the agent has not reported a result. A failure is recorded
 * in the row's metadata (with the reason) instead of deleting the row, so the
 * panel can explain why no archive was produced and a late completion can
 * still clear the marker and continue the configured upload.
 */
import type { Prisma } from '../generated/prisma/client.js';

export const BACKUP_STATUS_KEY = "backupStatus";
export const BACKUP_ERROR_KEY = "backupError";
export const BACKUP_FAILED_AT_KEY = "backupFailedAt";

export type BackupLifecycleStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed";

/**
 * True when a backup row has failed. Prefers the indexed `Backup.status`
 * column; falls back to the legacy metadata marker for rows/mocks that do not
 * carry the column yet.
 */
export function backupRowFailed(row: {
  status?: string | null;
  metadata?: unknown;
}): boolean {
  if (row.status) return row.status === "failed";
  return isFailedBackupMetadata(row.metadata);
}

/** True while a backup is queued/running (no archive yet). */
export function backupRowPending(row: {
  status?: string | null;
  sizeMb?: number | null;
  metadata?: unknown;
}): boolean {
  if (row.status) return row.status === "pending" || row.status === "running";
  return row.sizeMb === 0 && !isFailedBackupMetadata(row.metadata);
}
/**
 * Durable record of the encryption the operator asked for when the backup was
 * created. `encrypted` only says what the agent reported for the finished
 * archive, so the two together are the only way to tell "plaintext archive
 * nobody wanted encrypted" apart from "plaintext archive we promised to
 * encrypt" (GHSA-hg89-9qpg-jx76).
 */
export const BACKUP_ENCRYPTION_REQUESTED_KEY = "encryptionRequested";

const asMetadataObject = (metadata: unknown): Record<string, unknown> =>
  metadata && typeof metadata === "object" && !Array.isArray(metadata)
    ? { ...(metadata as Record<string, unknown>) }
    : {};

const asJsonObject = (value: Record<string, unknown>): Prisma.InputJsonObject =>
  value as Prisma.InputJsonObject;

/** Failure reason recorded on a backup row, or null when it did not fail. */
export function backupFailureReason(metadata: unknown): string | null {
  const value = asMetadataObject(metadata)[BACKUP_ERROR_KEY];
  return typeof value === "string" && value ? value : null;
}

/** True when the backup is known to have failed (no archive was produced). */
export function isFailedBackupMetadata(metadata: unknown): boolean {
  return asMetadataObject(metadata)[BACKUP_STATUS_KEY] === "failed";
}

/** Record a failure (and its reason) on a pending backup row. */
export function markBackupFailedMetadata(
  metadata: unknown,
  error: string,
  now: Date = new Date(),
): Prisma.InputJsonObject {
  const next = asMetadataObject(metadata);
  next[BACKUP_STATUS_KEY] = "failed" satisfies BackupLifecycleStatus;
  next[BACKUP_ERROR_KEY] = error.slice(0, 500);
  next[BACKUP_FAILED_AT_KEY] = now.toISOString();
  return asJsonObject(next);
}

/** Clear a previous failure marker once the agent reports a finished archive. */
export function markBackupCompletedMetadata(metadata: unknown): Prisma.InputJsonObject {
  const next = asMetadataObject(metadata);
  delete next[BACKUP_ERROR_KEY];
  delete next[BACKUP_FAILED_AT_KEY];
  next[BACKUP_STATUS_KEY] = "completed" satisfies BackupLifecycleStatus;
  return asJsonObject(next);
}

/** Merge a patch onto the metadata as it is stored right now. */
export function mergeBackupMetadata(
  metadata: unknown,
  patch: Record<string, unknown>,
): Prisma.InputJsonObject {
  return asJsonObject({ ...asMetadataObject(metadata), ...patch });
}

/**
 * True when the finished archive contradicts the encryption the backup was
 * created with: the operator asked for an encrypted archive and the agent
 * reported a plaintext one.
 *
 * Such an archive must never be published to S3/SFTP or recorded as encrypted
 * — a storage reader without the Catalyst key would get the server's files in
 * the clear, and every restore would then fail (GHSA-hg89-9qpg-jx76).
 */
export function backupEncryptionContradicted(
  metadata: unknown,
  verifiedEncrypted: boolean,
): boolean {
  const next = asMetadataObject(metadata);
  const requested = next[BACKUP_ENCRYPTION_REQUESTED_KEY] === true;
  return requested && verifiedEncrypted !== true;
}

/**
 * How long a pending backup may wait before the panel gives up on it.
 *
 * The agent archives one backup at a time per node (FIFO), so a backup queued
 * behind N others legitimately needs N+1 windows; only the running one gets a
 * single window. Without this, a queued or slow archive was expired while the
 * agent was still working on it (#447).
 */
export function backupExpiryDeadline(
  createdAt: Date,
  queuePosition: number,
  timeoutMs: number,
): number {
  return createdAt.getTime() + timeoutMs * (Math.max(0, queuePosition) + 1);
}
