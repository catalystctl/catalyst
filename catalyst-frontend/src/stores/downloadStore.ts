import { createTransferStore, COMPLETED_SESSION_TTL_MS } from './transferStore';

/**
 * Tracks in-flight file downloads so progress stays visible even when the
 * user navigates elsewhere in the app.
 *
 * Mirrors the upload store: a "session" groups one user action (usually a
 * single file download). Sessions survive navigation and support canceling
 * in-flight downloads via the store's abort registry.
 */
export interface DownloadFileState {
  /** Path of the file on the server, used for display. */
  path: string;
  name: string;
  /** Bytes received so far. */
  loaded: number;
  /** Total bytes, when known (file listing size or Content-Length). */
  total?: number;
  /** 0-100, -1 while waiting for the first progress event. */
  progress: number;
  status: 'active' | 'done' | 'error';
  errorMessage?: string;
}

export interface DownloadSession {
  id: string;
  createdAt: number;
  /** When the session reached a terminal state (done/error/canceled). */
  finishedAt?: number;
  files: DownloadFileState[];
  status: 'active' | 'done' | 'error' | 'canceled';
}

/** Shared generic implementation: transferStore.ts (audit F26). */
const transfer = createTransferStore('download');

export const useDownloadStore = transfer.useStore;
export const COMPLETED_DOWNLOAD_TTL_MS = COMPLETED_SESSION_TTL_MS;
/** Test helper: resets the store and the internal abort registry. */
export const resetDownloadStoreForTests = transfer.resetForTests;
