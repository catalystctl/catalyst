import { createTransferStore, COMPLETED_SESSION_TTL_MS } from './transferStore';

/**
 * Tracks in-flight file uploads so progress stays visible even when the
 * upload modal closes or the user navigates elsewhere in the app.
 *
 * A "session" groups one user action (a drop or a modal submit). Sessions
 * from drag-and-drop are global (visible anywhere in the app); modal
 * uploads are scoped per server so unrelated pages aren't cluttered.
 */
export interface UploadFileState {
  /** Path of the file on the server (target dir + name), used for display. */
  path: string;
  name: string;
  /** Bytes sent so far. */
  loaded: number;
  /** Total bytes, when the browser reports it as computable. */
  total?: number;
  /** 0-100, -1 while waiting for the first progress event. */
  progress: number;
  status: 'active' | 'done' | 'error';
  errorMessage?: string;
}

export interface UploadSession {
  id: string;
  createdAt: number;
  /** When the session reached a terminal state (done/error/canceled). */
  finishedAt?: number;
  files: UploadFileState[];
  status: 'active' | 'done' | 'error' | 'canceled';
}

/** Shared generic implementation: transferStore.ts (audit F26). */
const transfer = createTransferStore('upload');

export const useUploadStore = transfer.useStore;
export { COMPLETED_SESSION_TTL_MS };
/** Test helper: resets the store and the internal abort registry. */
export const resetUploadStoreForTests = transfer.resetForTests;
