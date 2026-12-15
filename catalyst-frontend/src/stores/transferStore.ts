import { create } from 'zustand';

/**
 * Shared factory for the upload and download progress stores (audit F26).
 *
 * Both stores tracked identical session/files/abort bookkeeping and differed
 * only in the id prefix and the exported type names; this keeps one
 * implementation and one set of invariants.
 */
export interface TransferFileState {
  /** Path of the file on the server, used for display. */
  path: string;
  name: string;
  /** Bytes transferred so far. */
  loaded: number;
  /** Total bytes, when the browser reports it as computable. */
  total?: number;
  /** 0-100, -1 while waiting for the first progress event. */
  progress: number;
  status: 'active' | 'done' | 'error';
  errorMessage?: string;
}

export interface TransferSession {
  id: string;
  createdAt: number;
  /** When the session reached a terminal state (done/error/canceled). */
  finishedAt?: number;
  files: TransferFileState[];
  status: 'active' | 'done' | 'error' | 'canceled';
}

export interface TransferState {
  sessions: TransferSession[];
  beginSession: (
    files: Array<Pick<TransferFileState, 'path' | 'name' | 'total'>>,
  ) => string;
  setFileProgress: (sessionId: string, fileIndex: number, loaded: number, total?: number) => void;
  setFileDone: (sessionId: string, fileIndex: number) => void;
  setFileError: (sessionId: string, fileIndex: number, message: string) => void;
  /** Force-finishes any still-active files (e.g. caller resolved without per-file events). */
  markSessionDone: (sessionId: string) => void;
  /** Marks a session canceled (user abort). Sticky: later file errors don't override it. */
  markSessionCanceled: (sessionId: string) => void;
  dismissSession: (sessionId: string) => void;
  cancelSession: (sessionId: string) => void;
  registerAbort: (sessionId: string, controller: AbortController) => void;
}

const MAX_SESSIONS = 20;
/** How long completed sessions stay visible before auto-dismissal. */
export const COMPLETED_SESSION_TTL_MS = 5000;

/** Derives coarse session status from per-file statuses. */
const recomputeSessionStatus = (session: TransferSession): TransferSession['status'] => {
  if (session.status === 'canceled') return 'canceled';
  if (session.files.some((f) => f.status === 'active')) return 'active';
  return session.files.some((f) => f.status === 'error') ? 'error' : 'done';
};

const mapSession = (
  sessions: TransferSession[],
  sessionId: string,
  fn: (session: TransferSession) => TransferSession,
): TransferSession[] =>
  sessions.map((session) =>
    session.id === sessionId
      ? (() => {
          const next = fn(session);
          // Stamp completion time the first time the session turns terminal
          // so finished sessions get a full TTL before auto-dismissal.
          const becameTerminal =
            next.status !== 'active' && session.status === 'active' && !next.finishedAt;
          return becameTerminal ? { ...next, finishedAt: Date.now() } : next;
        })()
      : session,
  );

/**
 * Creates one transfer store (upload/download) with its own id prefix and
 * module-level abort registry.
 */
export function createTransferStore(idPrefix: string) {
  /**
   * Abort controllers for in-flight transfers, keyed by session id. Kept in a
   * module-level map (outside React state) so cancels never trigger re-renders.
   */
  const abortRegistry = new Map<string, AbortController>();

  let sessionCounter = 0;
  const nextSessionId = () => {
    sessionCounter += 1;
    return `${idPrefix}-${Date.now()}-${sessionCounter}`;
  };

  const useStore = create<TransferState>((set) => ({
    sessions: [],

    beginSession: (files) => {
      const id = nextSessionId();
      const session: TransferSession = {
        id,
        createdAt: Date.now(),
        status: 'active',
        files: files.map((f) => ({
          ...f,
          loaded: 0,
          progress: f.total === 0 ? 100 : -1,
          status: 'active',
        })),
      };
      set((state) => ({
        sessions: [...state.sessions.slice(-(MAX_SESSIONS - 1)), session],
      }));
      return id;
    },

    setFileProgress: (sessionId, fileIndex, loaded, total) => {
      set((state) => ({
        sessions: mapSession(state.sessions, sessionId, (session) => ({
          ...session,
          files: session.files.map((file, idx) => {
            if (idx !== fileIndex) return file;
            const safeTotal = total ?? file.total;
            const pct =
              safeTotal && safeTotal > 0
                ? Math.min(99, Math.round((loaded / safeTotal) * 100))
                : file.progress;
            return { ...file, loaded, total: safeTotal, progress: pct };
          }),
        })),
      }));
    },

    setFileDone: (sessionId, fileIndex) => {
      set((state) => ({
        sessions: mapSession(state.sessions, sessionId, (session) => {
          const files = session.files.map((file, idx) =>
            idx === fileIndex
              ? { ...file, loaded: file.total ?? file.loaded, progress: 100, status: 'done' as const }
              : file,
          );
          const next = { ...session, files };
          return { ...next, status: recomputeSessionStatus(next) };
        }),
      }));
    },

    setFileError: (sessionId, fileIndex, message) => {
      set((state) => ({
        sessions: mapSession(state.sessions, sessionId, (session) => {
          const files = session.files.map((file, idx) =>
            idx === fileIndex ? { ...file, status: 'error' as const, errorMessage: message } : file,
          );
          const next = { ...session, files };
          return { ...next, status: recomputeSessionStatus(next) };
        }),
      }));
    },

    markSessionDone: (sessionId) => {
      set((state) => ({
        sessions: mapSession(state.sessions, sessionId, (session) => {
          const next = {
            ...session,
            files: session.files.map((file) =>
              file.status === 'active' ? { ...file, status: 'done' as const, progress: 100 } : file,
            ),
          };
          return { ...next, status: recomputeSessionStatus(next) };
        }),
      }));
    },

    markSessionCanceled: (sessionId) => {
      set((state) => ({
        sessions: mapSession(state.sessions, sessionId, (session) => ({
          ...session,
          status: 'canceled' as const,
        })),
      }));
    },

    dismissSession: (sessionId) => {
      set((state) => ({
        sessions: state.sessions.filter((session) => session.id !== sessionId),
      }));
      abortRegistry.delete(sessionId);
    },

    cancelSession: (sessionId) => {
      abortRegistry.get(sessionId)?.abort();
    },

    registerAbort: (sessionId, controller) => {
      abortRegistry.set(sessionId, controller);
    },
  }));

  const resetForTests = () => {
    useStore.setState({ sessions: [] });
    abortRegistry.clear();
    sessionCounter = 0;
  };

  return { useStore, resetForTests };
}
