import { type DragEvent, type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useInRouterContext, useSearchParams } from 'react-router';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { qk } from '@/lib/queryKeys';
import { motion, AnimatePresence } from 'motion/react';
import { ArrowUp, ChevronRight, FilePlus, FolderPlus, RefreshCw, Upload, Archive, ArchiveRestore, Trash2, XCircle, Home, X, Loader2, AlertTriangle, Menu, Search, Download, Copy, Scissors, ClipboardPaste } from 'lucide-react';
import FileEditor from './FileEditor';
import { hasInlineTextPreview } from './fileTypes';
import { describeError } from '../../utils/errors';
import FileList from './FileList';
import FileTree from './FileTree';
import FileUploader from './FileUploader';
import LastUpdated from '../shared/LastUpdated';
import { useFileManager } from '../../hooks/useFileManager';
import { filesApi, DEFAULT_MAX_UPLOAD_MB } from '../../services/api/files';
import { adminApi } from '../../services/api/admin';
import type { FileEntry } from '../../types/file';
import { formatFileMode } from '../../utils/formatters';
import { formatNumber } from '@/i18n/format';
import { notifyError, notifyInfo, notifySuccess } from '../../utils/notify';
import { collectDroppedFiles, groupByTargetDir, isFileDrag, type DroppedFile } from '../../utils/droppedFiles';
import { buildBreadcrumbs, getParentPath, joinPath, normalizePath } from '../../utils/filePaths';
import { useUploadStore } from '../../stores/uploadStore';
import { useDownloadStore } from '../../stores/downloadStore';
import { Dialog, DialogContent, DialogHeader, DialogToolbar, DialogBody, DialogFooter, DialogTitle, DialogDescription } from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { reportSystemError } from '../../services/api/systemErrors';
import { isArchive, isBufferError, parseSort, containerVariants, itemVariants, getCopyName } from './fileManagerHelpers.js';
import type { CreatePayload, SortField, SortDirection, UrlState, FileClipboard } from './fileManagerHelpers.js';
import ArchiveListing from './ArchiveListing.js';

































function FileManager({
  serverId,
  isSuspended = false,
  canWrite = false,
}: {
  serverId: string;
  isSuspended?: boolean;
  canWrite?: boolean;
}) {
  // useSearchParams throws outside a router; the manager also renders in tests
  // and embedded explorers, so the URL-backed branch is a separate component.
  const inRouter = useInRouterContext();
  return inRouter ? (
    <RoutedFileManager serverId={serverId} isSuspended={isSuspended} canWrite={canWrite} />
  ) : (
    <FileManagerImpl serverId={serverId} isSuspended={isSuspended} canWrite={canWrite} />
  );
}

function RoutedFileManager({
  serverId,
  isSuspended = false,
  canWrite = false,
}: {
  serverId: string;
  isSuspended?: boolean;
  canWrite?: boolean;
}) {
  const [searchParams, setSearchParams] = useSearchParams();

  const urlSort = parseSort(searchParams.get('sort'));
  const urlPath = searchParams.get('path') ?? undefined;
  const urlQuery = searchParams.get('q') ?? undefined;

  const setUrlParam = useCallback(
    (key: string, value: string | null) => {
      setSearchParams(
        (current) => {
          const next = new URLSearchParams(current);
          if (!value) next.delete(key);
          else next.set(key, value);
          return next;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  return (
    <FileManagerImpl
      serverId={serverId}
      isSuspended={isSuspended}
      canWrite={canWrite}
      urlState={{
        path: urlPath,
        onPathChange: (next) => setUrlParam('path', next === '/' ? null : next),
        searchQuery: urlQuery,
        onSearchQueryChange: (next) => setUrlParam('q', next.trim() ? next : null),
        sortField: urlSort?.field,
        sortDirection: urlSort?.direction,
        onSortChange: (field, direction) => setUrlParam('sort', `${field}:${direction}`),
      }}
    />
  );
}

function FileManagerImpl({
  serverId,
  isSuspended = false,
  canWrite = false,
  urlState,
}: {
  serverId: string;
  isSuspended?: boolean;
  canWrite?: boolean;
  urlState?: UrlState;
}) {
  const { t } = useTranslation('server-tabs');
  const fileManager = useFileManager(serverId, {
    path: urlState?.path,
    onPathChange: urlState?.onPathChange,
  });
  const {
    path,
    files,
    message,
    isLoading,
    isError,
    refetch,
    activeFile,
    isFileLoading,
    isDirty,
    openFile,
    updateActiveContent,
    markActiveSaved,
    closeActiveFile,
  } = fileManager;
  // Controlled by the URL when a router is present, local state otherwise.
  const setPath = fileManager.setPath;
  const queryClient = useQueryClient();

  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(new Set());
  // Copy/Cut clipboard. Deliberately not reset when the directory changes, so
  // items can be pasted into another folder.
  const [clipboard, setClipboard] = useState<FileClipboard | null>(null);
  const [showUpload, setShowUpload] = useState(false);
  const [createMode, setCreateMode] = useState<'file' | 'directory' | null>(null);
  const [createName, setCreateName] = useState('');
  const [showCompress, setShowCompress] = useState(false);
  const [showDecompress, setShowDecompress] = useState(false);
  const [archiveName, setArchiveName] = useState('archive.tar.gz');
  const [decompressTarget, setDecompressTarget] = useState(path);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // Existing target files the current upload would replace; non-null while the
  // overwrite confirmation dialog is open. The resolver settles the promise a
  // pending drop/selection is awaiting.
  const [overwriteConflicts, setOverwriteConflicts] = useState<string[] | null>(null);
  const overwriteResolverRef = useRef<((confirmed: boolean) => void) | null>(null);
  const [permissionsEntry, setPermissionsEntry] = useState<FileEntry | null>(null);
  const [permissionsValue, setPermissionsValue] = useState('');
  const [permissionsError, setPermissionsError] = useState<string | null>(null);
  const [renamingEntry, setRenamingEntry] = useState<FileEntry | null>(null);
  const [localSortField, setLocalSortField] = useState<SortField>('name');
  const [localSortDirection, setLocalSortDirection] = useState<SortDirection>('asc');
  const sortField = urlState?.sortField ?? localSortField;
  const sortDirection = urlState?.sortDirection ?? localSortDirection;
  const [archiveBrowsePath, setArchiveBrowsePath] = useState<string | null>(null);
  const [archiveBrowseDir, setArchiveBrowseDir] = useState('/');
  const [archiveEntries, setArchiveEntries] = useState<
    Array<{ name: string; size: number; isDirectory: boolean; modified?: string }>
  >([]);
  const [archiveLoading, setArchiveLoading] = useState(false);
  // A file without an inline text view (PDF, image, …) the user tried to
  // open: the dialog offers Download instead of the editor (#419).
  const [unpreviewableEntry, setUnpreviewableEntry] = useState<FileEntry | null>(null);
  const [bufferError, setBufferError] = useState<{
    currentMaxBufferMb: number;
    recommendedMaxBufferMb: number;
  } | null>(null);
  const [showSidebar, setShowSidebar] = useState(false);
  const [localSearchQuery, setLocalSearchQuery] = useState('');
  const searchQuery = urlState?.searchQuery ?? localSearchQuery;
  const setSearchQuery = (next: string) => {
    if (urlState?.onSearchQueryChange) urlState.onSearchQueryChange(next);
    else setLocalSearchQuery(next);
  };
  const [isFileDropActive, setIsFileDropActive] = useState(false);
  const fileDropDepthRef = useRef(0);

  const writeDisabled = isSuspended || !canWrite;

  // Without preventDefault on dragover, the browser treats a file drop as a
  // navigation and the explorer never sees `drop`. Keep that from stealing
  // drops anywhere on the Files tab.
  useEffect(() => {
    const onDragOver = (event: globalThis.DragEvent) => {
      if (isFileDrag(event.dataTransfer)) event.preventDefault();
    };
    const onDrop = (event: globalThis.DragEvent) => {
      if (isFileDrag(event.dataTransfer)) event.preventDefault();
    };
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('drop', onDrop);
    };
  }, []);

  // F21: reset per-directory UI state synchronously when the path changes
  // (render-phase adjust-state-on-previous-prop, no setTimeout paint gap and
  // no timer that could survive unmount). Decompress target derives from the
  // path rather than syncing through an effect.
  const [lastPath, setLastPath] = useState(path);
  if (lastPath !== path) {
    setLastPath(path);
    setSelectedPaths(new Set());
    setConfirmDelete(false);
    setShowCompress(false);
    setShowDecompress(false);
    setPermissionsEntry(null);
    setPermissionsError(null);
    setRenamingEntry(null);
  }
  useEffect(() => {
    setDecompressTarget(path);
  }, [path]);

  // Navigating away abandons an unresolved overwrite prompt instead of letting
  // it confirm an upload into the folder the user just left.
  useEffect(() => {
    const resolve = overwriteResolverRef.current;
    if (!resolve) return;
    overwriteResolverRef.current = null;
    setOverwriteConflicts(null);
    resolve(false);
  }, [path]);

  // Filter files by search
  const filteredFiles = useMemo(() => {
    if (!searchQuery.trim()) return files;
    const q = searchQuery.toLowerCase();
    return files.filter((f) => f.name.toLowerCase().includes(q));
  }, [files, searchQuery]);

  const sortedFiles = useMemo(() => {
    const next = [...filteredFiles];
    next.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
      let cmp = 0;
      switch (sortField) {
        case 'name':
          cmp = a.name.localeCompare(b.name);
          break;
        case 'size':
          cmp = a.size - b.size;
          break;
        case 'modified': {
          const am = a.modified ? new Date(a.modified).getTime() : 0;
          const bm = b.modified ? new Date(b.modified).getTime() : 0;
          cmp = am - bm;
          break;
        }
        case 'mode':
          cmp = (a.mode ?? 0) - (b.mode ?? 0);
          break;
      }
      return sortDirection === 'asc' ? cmp : -cmp;
    });
    return next;
  }, [filteredFiles, sortField, sortDirection]);

  const handleSort = useCallback((field: SortField) => {
    const apply = (nextField: SortField, nextDirection: SortDirection) => {
      if (urlState?.onSortChange) urlState.onSortChange(nextField, nextDirection);
      else {
        setLocalSortField(nextField);
        setLocalSortDirection(nextDirection);
      }
    };
    const sameField = sortField === field;
    apply(field, sameField ? (sortDirection === 'asc' ? 'desc' : 'asc') : 'asc');
  }, [sortField, sortDirection, urlState]);

  const breadcrumbs = useMemo(() => buildBreadcrumbs(path), [path]);
  const selectedEntries = useMemo(
    () => sortedFiles.filter((entry) => selectedPaths.has(entry.path)),
    [sortedFiles, selectedPaths],
  );
  const selectedArchive =
    selectedEntries.length === 1 &&
    !selectedEntries[0].isDirectory &&
    isArchive(selectedEntries[0].name)
      ? selectedEntries[0]
      : undefined;

  // Clipboard actions act on the full selection, including entries hidden by
  // the current search filter.
  const selectedClipboardEntries = useMemo(
    () => files.filter((entry) => selectedPaths.has(entry.path)),
    [files, selectedPaths],
  );

  const cutPaths = useMemo(
    () => new Set(clipboard?.mode === 'cut' ? clipboard.paths : []),
    [clipboard],
  );

  const allSelected = sortedFiles.length > 0 && selectedPaths.size === sortedFiles.length;

  // Editor Prev/Next walks the files in this listing (folders are skipped):
  // comparing two configs no longer needs close → reopen. Files without an
  // inline text view (PDFs, images, …) are skipped: Prev/Next must not land
  // on bytes (#419).
  const editorNeighbours = useMemo(() => {
    const openable = sortedFiles.filter(
      (entry) => !entry.isDirectory && hasInlineTextPreview(entry.name),
    );
    const index = activeFile
      ? openable.findIndex((entry) => entry.path === activeFile.path)
      : -1;
    return {
      previous: index > 0 ? openable[index - 1] : undefined,
      next: index >= 0 && index < openable.length - 1 ? openable[index + 1] : undefined,
    };
  }, [sortedFiles, activeFile]);

  const invalidateFiles = () => {
    queryClient.invalidateQueries({ queryKey: qk.files(serverId, path) });
  };

  const createMutation = useMutation({
    mutationFn: async ({ name, isDirectory, content }: CreatePayload) => {
      const targetPath = joinPath(path, name);
      if (isDirectory) {
        await filesApi.create(serverId, { path: targetPath, isDirectory: true });
        return { name, path: targetPath, isDirectory: true, size: 0 } as FileEntry;
      }
      try {
        await filesApi.create(serverId, { path: targetPath, isDirectory: false, content });
      } catch {
        await filesApi.write(serverId, targetPath, content ?? '');
      }
      return { name, path: targetPath, isDirectory: false, size: 0 } as FileEntry;
    },
    onSuccess: (entry) => {
      setCreateName('');
      setCreateMode(null);
      notifySuccess(
        entry.isDirectory ? t('files.manager.folderCreated') : t('files.manager.fileCreated'),
      );
      if (!entry.isDirectory) {
        openFile(entry);
      }
    },
    onError: (error: unknown) => {
      notifyError((error as { message?: string } | null | undefined)?.message || t('files.manager.createFailed'));
    },
    onSettled: () => {
      invalidateFiles();
    },
  });

  const saveMutation = useMutation({
    mutationFn: async () => {
      if (!activeFile) return;
      await filesApi.write(serverId, activeFile.path, activeFile.content);
    },
    onSuccess: () => {
      markActiveSaved();
      notifySuccess(t('files.manager.fileSaved'));
    },
    onError: (error: unknown) => {
      notifyError((error as { message?: string } | null | undefined)?.message || t('files.manager.saveFailed'));
    },
    onSettled: () => {
      invalidateFiles();
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async (paths: string[]) => {
      await Promise.all(paths.map((target) => filesApi.remove(serverId, target)));
    },
    onSuccess: (_, paths) => {
      setSelectedPaths(new Set());
      setConfirmDelete(false);
      if (activeFile && paths.includes(activeFile.path)) {
        closeActiveFile();
      }
      notifySuccess(t('files.manager.deletedSelection'));
    },
    onError: (error: unknown) => {
      notifyError((error as { message?: string } | null | undefined)?.message || t('files.manager.deleteFailed'));
    },
    onSettled: () => {
      invalidateFiles();
    },
  });

  const resolveMaxUploadMb = useCallback(async () => {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 5000);
      try {
        return await adminApi.getFileTunnelUploadLimit();
      } finally {
        clearTimeout(timeout);
      }
    } catch {
      return DEFAULT_MAX_UPLOAD_MB;
    }
  }, []);

  const assertUploadSize = useCallback(
    async (files: File[]) => {
      const maxUploadMb = await resolveMaxUploadMb();
      const maxBytes = maxUploadMb * 1024 * 1024;
      const oversized = files.filter((f) => f.size > maxBytes);
      if (oversized.length > 0) {
        const names = oversized.map((f) => f.name).join(', ');
        throw new Error(t('files.manager.uploadTooLarge', { max: maxUploadMb, names }));
      }
    },
    [resolveMaxUploadMb, t],
  );

  const uploadMutation = useMutation({
    mutationFn: async ({
      files,
      onProgress,
      signal,
      targetPath,
      batches,
    }: {
      files: File[];
      onProgress?: (fileIndex: number, progress: number) => void;
      signal?: AbortSignal;
      targetPath?: string;
      batches?: Array<{ files: File[]; targetPath: string }>;
    }) => {
      const uploadStore = useUploadStore.getState();
      const abortController = new AbortController();
      const abortSignal = abortController.signal;
      if (signal) {
        if (signal.aborted) abortController.abort();
        else signal.addEventListener('abort', () => abortController.abort(), { once: true });
      }

      const runBatch = async (batchFiles: File[], destPath: string) => {
        await assertUploadSize(batchFiles);
        const sessionId = uploadStore.beginSession(
          batchFiles.map((file) => ({
            path: joinPath(destPath, file.name),
            name: file.name,
            total: file.size,
          })),
        );
        uploadStore.registerAbort(sessionId, abortController);
        try {
          await filesApi.upload(
            serverId,
            destPath,
            batchFiles,
            (fileIndex, pct, loaded, total) => {
              onProgress?.(fileIndex, pct);
              if (loaded === undefined) return;
              const file = batchFiles[fileIndex];
              if (!file) return;
              uploadStore.setFileProgress(sessionId, fileIndex, loaded, total);
            },
            abortSignal,
            {
              // #414: the batch resolves only when every request settles, so a
              // file must be counted the moment its own request succeeds —
              // not after the slowest sibling finishes.
              onFileDone: (fileIndex) => uploadStore.setFileDone(sessionId, fileIndex),
              onFileError: (fileIndex, message) =>
                uploadStore.setFileError(sessionId, fileIndex, message),
            },
          );
          // Backstop for requests that settle without a per-file event.
          batchFiles.forEach((_, fileIndex) => uploadStore.setFileDone(sessionId, fileIndex));
        } catch (error: unknown) {
          const aborted = abortSignal.aborted || (error as { message?: string } | null | undefined)?.message === 'Upload aborted';
          if (aborted) {
            uploadStore.markSessionCanceled(sessionId);
          } else {
            const message = (error as { message?: string } | null | undefined)?.message || t('files.manager.uploadError');
            // Only files still in flight take the error; the ones that already
            // finished keep their done state instead of all turning red.
            const session = uploadStore.sessions.find((s) => s.id === sessionId);
            batchFiles.forEach((_, fileIndex) => {
              if (session?.files[fileIndex]?.status === 'done') return;
              uploadStore.setFileError(sessionId, fileIndex, message);
            });
          }
          throw error;
        }
      };

      if (batches?.length) {
        for (const batch of batches) {
          await runBatch(batch.files, batch.targetPath);
        }
        return;
      }
      await runBatch(files, targetPath ?? path);
    },
    onSuccess: () => {
      setShowUpload(false);
      notifySuccess(t('files.manager.uploadComplete'));
    },
    onError: (error: unknown) => {
      if ((error as { message?: string } | null | undefined)?.message === 'Upload aborted') {
        notifyInfo(t('files.manager.uploadCanceled'));
        return;
      }
      notifyError((error as { message?: string } | null | undefined)?.message || t('files.manager.uploadFailed'));
    },
    onSettled: () => {
      invalidateFiles();
    },
  });

  const compressMutation = useMutation({
    mutationFn: async ({ paths, archive }: { paths: string[]; archive: string }) =>
      filesApi.compress(serverId, { paths, archiveName: archive }),
    onSuccess: (data) => {
      setShowCompress(false);
      notifySuccess(
        data?.archivePath
          ? t('files.manager.archiveCreatedAt', { path: data.archivePath })
          : t('files.manager.archiveCreated'),
      );
    },
    onError: (error: unknown) => {
      const bufErr = isBufferError(error);
      if (bufErr) return setBufferError(bufErr);
      notifyError((error as { message?: string } | null | undefined)?.message || t('files.manager.compressFailed'));
    },
    onSettled: () => {
      invalidateFiles();
    },
  });

  const decompressMutation = useMutation({
    mutationFn: async ({ archivePath, targetPath }: { archivePath: string; targetPath: string }) =>
      filesApi.decompress(serverId, { archivePath, targetPath }),
    onSuccess: () => {
      setShowDecompress(false);
      notifySuccess(t('files.manager.archiveExtracted'));
    },
    onError: (error: unknown) => {
      const bufErr = isBufferError(error);
      if (bufErr) return setBufferError(bufErr);
      notifyError((error as { message?: string } | null | undefined)?.message || t('files.manager.extractFailed'));
    },
    onSettled: () => {
      invalidateFiles();
    },
  });

  const permissionsMutation = useMutation({
    mutationFn: async ({ path: targetPath, mode }: { path: string; mode: number }) =>
      filesApi.updatePermissions(serverId, targetPath, mode),
    onSuccess: () => {
      setPermissionsEntry(null);
      notifySuccess(t('files.manager.permissionsUpdated'));
    },
    onError: (error: unknown) => {
      notifyError((error as { message?: string } | null | undefined)?.message || t('files.manager.permissionsFailed'));
    },
    onSettled: () => {
      invalidateFiles();
    },
  });

  const renameMutation = useMutation({
    mutationFn: async ({ from, to }: { from: string; to: string }) =>
      filesApi.rename(serverId, from, to),
    onSuccess: () => {
      setRenamingEntry(null);
      notifySuccess(t('files.manager.renamed'));
    },
    onError: (error: unknown) => {
      notifyError((error as { message?: string } | null | undefined)?.message || t('files.manager.renameFailed'));
    },
    onSettled: () => {
      invalidateFiles();
    },
  });

  /**
   * Paste runs sequentially (not Promise.all) so one failure stays attributable
   * to its item and the rest still go through. Copy mode never overwrites — it
   * picks the next `name (copy).ext` against the live listing plus everything
   * produced during this paste. Cut mode skips items already in the target
   * folder and reports a name collision as a failure instead of overwriting.
   */
  const pasteMutation = useMutation({
    mutationFn: async ({
      clip,
      targetDir,
      existingNames,
    }: {
      clip: FileClipboard;
      targetDir: string;
      existingNames: string[];
    }) => {
      const current = normalizePath(targetDir);
      const names = new Set(existingNames);
      let succeeded = 0;
      const failedNames: string[] = [];
      const failedEntries: FileClipboard['entries'] = [];
      for (const item of clip.entries) {
        if (clip.mode === 'cut') {
          if (getParentPath(item.path) === current) continue;
          if (names.has(item.name)) {
            failedNames.push(item.name);
            failedEntries.push(item);
            continue;
          }
          try {
            await filesApi.rename(serverId, item.path, joinPath(current, item.name));
            names.add(item.name);
            succeeded += 1;
          } catch {
            failedNames.push(item.name);
            failedEntries.push(item);
          }
        } else {
          // Keep the original name unless it clashes in the target folder.
          const targetName = names.has(item.name)
            ? getCopyName(item.name, item.isDirectory, names)
            : item.name;
          try {
            await filesApi.copy(serverId, item.path, joinPath(current, targetName));
            names.add(targetName);
            succeeded += 1;
          } catch {
            failedNames.push(item.name);
          }
        }
      }
      return {
        mode: clip.mode,
        targetDir: current,
        sourceDir: normalizePath(clip.sourceDir),
        succeeded,
        failedNames,
        failedEntries,
      };
    },
    onSuccess: (result, { clip }) => {
      if (result.mode === 'cut') {
        // Keep items that did not move so the paste can be retried.
        setClipboard(
          result.failedEntries.length > 0
            ? {
                ...clip,
                entries: result.failedEntries,
                paths: result.failedEntries.map((entry) => entry.path),
              }
            : null,
        );
      }
      if (result.failedNames.length === 0) {
        if (result.succeeded > 0) {
          notifySuccess(t('files.manager.pasteSuccess', { count: result.succeeded }));
        } else {
          notifyInfo(t('files.manager.nothingToPaste'));
        }
      } else if (result.succeeded === 0) {
        notifyError(
          t('files.manager.pasteFailed', {
            count: result.failedNames.length,
            names: result.failedNames.join(', '),
          }),
        );
      } else {
        notifyError(
          t('files.manager.pastePartial', {
            count: result.failedNames.length,
            succeeded: result.succeeded,
            names: result.failedNames.join(', '),
          }),
        );
      }
      queryClient.invalidateQueries({ queryKey: qk.files(serverId, result.targetDir) });
      if (result.mode === 'cut' && result.sourceDir !== result.targetDir) {
        queryClient.invalidateQueries({ queryKey: qk.files(serverId, result.sourceDir) });
      }
    },
    onError: (error: unknown) => {
      notifyError(
        (error as { message?: string } | null | undefined)?.message || t('files.manager.pasteError'),
      );
    },
    onSettled: () => {
      invalidateFiles();
    },
  });

  const resetFileDrop = useCallback(() => {
    fileDropDepthRef.current = 0;
    setIsFileDropActive(false);
  }, []);

  const resolveOverwrite = useCallback((confirmed: boolean) => {
    const resolve = overwriteResolverRef.current;
    overwriteResolverRef.current = null;
    setOverwriteConflicts(null);
    resolve?.(confirmed);
  }, []);

  /**
   * Uploading over an existing file used to replace it silently. Compare the
   * picked files with the entries already in every destination directory
   * (the current listing for the open folder, a listing fetch for nested
   * folders created by a folder drop) and return the target paths that would
   * be overwritten.
   */
  const findUploadConflicts = useCallback(
    async (dropped: DroppedFile[]): Promise<string[]> => {
      const currentPath = normalizePath(path);
      const listings = new Map<string, Set<string>>();
      listings.set(currentPath, new Set(files.map((entry) => entry.name)));
      const conflicts: string[] = [];
      for (const batch of groupByTargetDir(dropped, path)) {
        const target = normalizePath(batch.targetPath);
        let existing = listings.get(target);
        if (!existing) {
          try {
            const listing = await filesApi.list(serverId, target);
            existing = new Set((listing?.files ?? []).map((entry) => entry.name));
          } catch {
            // A missing directory has nothing to overwrite.
            existing = new Set();
          }
          listings.set(target, existing);
        }
        const prefix =
          target === currentPath
            ? ''
            : `${target.slice(currentPath === '/' ? 1 : currentPath.length).replace(/^\/+/, '')}/`;
        for (const file of batch.files) {
          if (!existing.has(file.name)) continue;
          const label = `${prefix}${file.name}`;
          if (!conflicts.includes(label)) conflicts.push(label);
        }
      }
      return conflicts;
    },
    [files, path, serverId],
  );

  const confirmOverwrite = useCallback(
    async (dropped: DroppedFile[]): Promise<boolean> => {
      const conflicts = await findUploadConflicts(dropped);
      if (!conflicts.length) return true;
      return await new Promise<boolean>((resolve) => {
        overwriteResolverRef.current = resolve;
        setOverwriteConflicts(conflicts);
      });
    },
    [findUploadConflicts],
  );

  /**
   * Shared by both upload entry points (#415): a drop on the file list and a
   * drop/pick inside the Upload dialog. Each relative folder becomes one batch
   * under the current path, so the tree lands identically either way and the
   * global progress indicator tracks the same sessions.
   */
  const uploadDropped = useCallback(
    async (dropped: DroppedFile[]) => {
      if (!(await confirmOverwrite(dropped))) return;
      await uploadMutation.mutateAsync({
        files: dropped.map((item) => item.file),
        batches: groupByTargetDir(dropped, path),
      });
    },
    [confirmOverwrite, path, uploadMutation],
  );

  const handleExplorerDragEnter = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      if (writeDisabled || !isFileDrag(event.dataTransfer)) return;
      event.preventDefault();
      event.stopPropagation();
      fileDropDepthRef.current += 1;
      setIsFileDropActive(true);
    },
    [writeDisabled],
  );

  const handleExplorerDragOver = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      if (writeDisabled || !isFileDrag(event.dataTransfer)) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = 'copy';
    },
    [writeDisabled],
  );

  const handleExplorerDragLeave = useCallback((event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    fileDropDepthRef.current = Math.max(0, fileDropDepthRef.current - 1);
    if (fileDropDepthRef.current === 0) setIsFileDropActive(false);
  }, []);

  const handleExplorerDrop = useCallback(
    async (event: DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      event.stopPropagation();
      resetFileDrop();
      if (writeDisabled) {
        notifyError(
          isSuspended ? t('files.manager.serverSuspended') : t('files.manager.noPermission'),
        );
        return;
      }
      if (!isFileDrag(event.dataTransfer)) return;
      try {
        const dropped = await collectDroppedFiles(event.dataTransfer);
        if (!dropped.length) {
          notifyError(t('files.manager.noDropFiles'));
          return;
        }
        await uploadDropped(dropped);
      } catch (error: unknown) {
        notifyError(error instanceof Error ? error.message : t('files.manager.uploadFailed'));
      }
    },
    [isSuspended, resetFileDrop, uploadDropped, writeDisabled, t],
  );

  const handleOpen = (entry: FileEntry) => {
    if (entry.isDirectory) {
      setPath(entry.path);
      return;
    }
    if (isArchive(entry.name)) {
      openArchiveBrowser(entry.path);
      return;
    }
    // A known binary format has no inline renderer: the editor would only
    // show its bytes. Offer Download instead (#419).
    if (!hasInlineTextPreview(entry.name)) {
      setUnpreviewableEntry(entry);
      return;
    }
    openFile(entry);
  };

  const openArchiveBrowser = async (archivePath: string) => {
    setArchiveBrowsePath(archivePath);
    setArchiveBrowseDir('/');
    setArchiveLoading(true);
    try {
      const entries = await filesApi.listArchiveContents(serverId, archivePath);
      setArchiveEntries(entries);
    } catch (error: unknown) {
      reportSystemError({
        level: 'error',
        component: 'FileManager',
        message: describeError(error),
        stack: error instanceof Error ? error.stack : undefined,
        metadata: { context: 'read archive' },
      });
      const bufErr = isBufferError(error);
      if (bufErr) {
        setBufferError(bufErr);
        setArchiveBrowsePath(null);
      } else {
        notifyError(t('files.manager.readArchiveFailed'));
        setArchiveBrowsePath(null);
      }
    } finally {
      setArchiveLoading(false);
    }
  };

  const handleSelect = (entry: FileEntry, selected: boolean) => {
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (selected) next.add(entry.path);
      else next.delete(entry.path);
      return next;
    });
  };

  const handleSelectAll = () => {
    if (allSelected) {
      setSelectedPaths(new Set());
    } else {
      setSelectedPaths(new Set(sortedFiles.map((f) => f.path)));
    }
  };

  const handleShiftSelect = (entry: FileEntry) => {
    const lastSelected = [...selectedPaths].pop();
    if (!lastSelected) {
      setSelectedPaths(new Set([entry.path]));
      return;
    }
    const paths = sortedFiles.map((f) => f.path);
    const startIdx = paths.indexOf(lastSelected);
    const endIdx = paths.indexOf(entry.path);
    if (startIdx === -1 || endIdx === -1) return;
    const [from, to] = startIdx < endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
    const range = paths.slice(from, to + 1);
    setSelectedPaths((prev) => new Set([...prev, ...range]));
  };

  const handleDownload = async (entry: FileEntry) => {
    const store = useDownloadStore.getState();
    const controller = new AbortController();
    const knownTotal = entry.size > 0 ? entry.size : undefined;
    const sessionId = store.beginSession([
      { path: entry.path, name: entry.name, total: knownTotal },
    ]);
    store.registerAbort(sessionId, controller);
    try {
      const blob = await filesApi.download(
        serverId,
        entry.path,
        (loaded, total) => {
          useDownloadStore.getState().setFileProgress(sessionId, 0, loaded, total ?? knownTotal);
        },
        controller.signal,
      );
      useDownloadStore.getState().setFileDone(sessionId, 0);
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = entry.name;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      notifySuccess(t('files.manager.downloadComplete'));
    } catch (error: unknown) {
      const aborted = controller.signal.aborted || (error as { message?: string } | null | undefined)?.message === 'Download aborted';
      if (aborted) {
        useDownloadStore.getState().markSessionCanceled(sessionId);
        notifyInfo(t('files.manager.downloadCanceled'));
      } else {
        useDownloadStore
          .getState()
          .setFileError(sessionId, 0, (error as { message?: string } | null | undefined)?.message || t('files.manager.downloadFailed'));
        notifyError((error as { message?: string } | null | undefined)?.message || t('files.manager.downloadFailed'));
      }
    }
  };

  const handleCopyPath = (entry: FileEntry) => {
    navigator.clipboard.writeText(entry.path).then(
      () => notifyInfo(t('files.manager.pathCopied')),
      () => notifyError(t('files.manager.copyPathFailed')),
    );
  };

  const handleRename = (entry: FileEntry, newName: string) => {
    const trimmed = newName.trim();
    if (!trimmed || trimmed === entry.name) {
      setRenamingEntry(null);
      return;
    }
    const parentDir = getParentPath(entry.path);
    const newPath = joinPath(parentDir, trimmed);
    renameMutation.mutate({ from: entry.path, to: newPath });
  };

  /** Write gate shared by the clipboard actions, matching rename/delete. */
  const requireWritable = () => {
    if (!canWrite) {
      notifyError(t('files.manager.noPermission'));
      return false;
    }
    if (isSuspended) {
      notifyError(t('files.manager.serverSuspended'));
      return false;
    }
    return true;
  };

  const copyEntriesToClipboard = (entries: FileEntry[]) => {
    if (!requireWritable() || !entries.length) return;
    const items = entries.map((entry) => ({
      path: entry.path,
      name: entry.name,
      isDirectory: entry.isDirectory,
    }));
    setClipboard({
      mode: 'copy',
      paths: items.map((item) => item.path),
      sourceDir: normalizePath(path),
      entries: items,
    });
    notifyInfo(t('files.manager.clipboardCopied', { count: items.length }));
  };

  const cutEntriesToClipboard = (entries: FileEntry[]) => {
    if (!requireWritable() || !entries.length) return;
    const items = entries.map((entry) => ({
      path: entry.path,
      name: entry.name,
      isDirectory: entry.isDirectory,
    }));
    setClipboard({
      mode: 'cut',
      paths: items.map((item) => item.path),
      sourceDir: normalizePath(path),
      entries: items,
    });
    notifyInfo(t('files.manager.clipboardCut', { count: items.length }));
  };

  // A row action acts on the whole selection when the row is part of it,
  // otherwise on that row alone.
  const handleCopyEntry = (entry: FileEntry) => {
    copyEntriesToClipboard(selectedPaths.has(entry.path) ? selectedClipboardEntries : [entry]);
  };

  const handleCutEntry = (entry: FileEntry) => {
    cutEntriesToClipboard(selectedPaths.has(entry.path) ? selectedClipboardEntries : [entry]);
  };

  const handleCopySelection = () => copyEntriesToClipboard(selectedClipboardEntries);
  const handleCutSelection = () => cutEntriesToClipboard(selectedClipboardEntries);

  const handlePaste = () => {
    if (!requireWritable()) return;
    if (!clipboard || !clipboard.entries.length) return;
    const current = normalizePath(path);
    // Pasting a folder into itself (or one of its descendants) would recurse
    // or move it onto itself — reject before touching anything.
    const blocked = clipboard.entries.find(
      (item) => current === item.path || current.startsWith(`${item.path}/`),
    );
    if (blocked) {
      notifyError(t('files.manager.pasteIntoSelf'));
      return;
    }
    pasteMutation.mutate({
      clip: clipboard,
      targetDir: current,
      existingNames: files.map((entry) => entry.name),
    });
  };

  // Ctrl/Cmd+V must also work when focus is not inside the listing: opening a
  // folder unmounts the focused row (focus drops to <body>), and an empty
  // folder renders no listing at all.
  const pasteShortcutRef = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    pasteShortcutRef.current =
      writeDisabled || !clipboard || pasteMutation.isPending ? undefined : handlePaste;
  });
  const rootRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return; // the listing already handled it
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== 'v') return;
      const target = event.target as HTMLElement | null;
      const inside = target === document.body || (target && rootRef.current?.contains(target));
      if (!inside) return;
      if (
        target?.closest(
          'input, textarea, select, [contenteditable="true"], .cm-editor, .monaco-editor',
        )
      ) {
        return;
      }
      const paste = pasteShortcutRef.current;
      if (!paste) return;
      event.preventDefault();
      paste();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, []);

  /** Inline "New file / New folder" row: Enter creates, Esc cancels. */
  const handleCreateSubmit = (rawName?: string) => {
    if (!createMode) return;
    const name = (rawName ?? createName).trim();
    if (!name) return;
    createMutation.mutate({
      name,
      isDirectory: createMode === 'directory',
      content: '',
    });
  };

  const handleCompress = () => {
    const selected = Array.from(selectedPaths);
    const name = archiveName.trim();
    if (!selected.length || !name) {
      notifyError(t('files.manager.selectForArchive'));
      return;
    }
    const archivePath = name.startsWith('/') ? normalizePath(name) : joinPath(path, name);
    compressMutation.mutate({ paths: selected, archive: archivePath });
  };

  const handleDecompress = () => {
    if (!selectedArchive) return;
    const target = normalizePath(decompressTarget);
    decompressMutation.mutate({ archivePath: selectedArchive.path, targetPath: target });
  };

  const handleDeleteSelection = () => {
    const selected = Array.from(selectedPaths);
    if (!selected.length) return;
    deleteMutation.mutate(selected);
  };

  const parseModeInput = (value: string) => {
    const trimmed = value.trim();
    if (!/^[0-7]{3,4}$/.test(trimmed)) return null;
    const parsed = parseInt(trimmed, 8);
    return Number.isFinite(parsed) ? parsed : null;
  };

  const handlePermissionsOpen = (entry: FileEntry) => {
    const fallback = entry.isDirectory ? 0o755 : 0o644;
    const formatted = formatFileMode(entry.mode ?? fallback);
    setPermissionsValue(formatted === '---' ? '644' : formatted);
    setPermissionsEntry(entry);
    setPermissionsError(null);
  };

  const handlePermissionsSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!permissionsEntry) return;
    const parsed = parseModeInput(permissionsValue);
    if (!parsed) {
      setPermissionsError(t('files.manager.invalidMode'));
      return;
    }
    setPermissionsError(null);
    permissionsMutation.mutate({ path: permissionsEntry.path, mode: parsed });
  };

  const handleBulkCompressFromEntry = (entry: FileEntry) => {
    setSelectedPaths(new Set([entry.path]));
    setArchiveName(entry.name.endsWith('.tar.gz') ? entry.name : `${entry.name}.tar.gz`);
    setShowCompress(true);
  };

  const handleBulkDecompressFromEntry = (entry: FileEntry) => {
    if (!isArchive(entry.name)) return;
    setSelectedPaths(new Set([entry.path]));
    setShowDecompress(true);
  };

  const guardSuspended = (fn: () => void) => () => {
    if (isSuspended) {
      notifyError(t('files.manager.serverSuspended'));
      return;
    }
    fn();
  };

  // Toolbar button styles
  const tbtn =
    'inline-flex h-8 min-h-8 items-center gap-1.5 rounded-sm border border-border/60 px-2 text-mini font-medium text-muted-foreground transition-colors hover:bg-surface-1/40 hover:text-foreground disabled:opacity-40';
  const tbtnIcon =
    'inline-flex h-8 min-h-8 w-8 min-w-8 items-center justify-center rounded-sm border border-border/60 text-muted-foreground transition-colors hover:bg-surface-1/40 hover:text-foreground disabled:opacity-40';
  const tbtnDanger =
    'inline-flex h-8 min-h-8 items-center gap-1.5 rounded-sm border border-danger/30 px-2 text-mini font-medium text-danger transition-colors hover:bg-danger/10 disabled:opacity-40';

  return (
    <motion.div
      ref={rootRef}
      className="flex flex-1 flex-col gap-4 lg:flex-row"
      variants={containerVariants}
      initial="hidden"
      animate="visible"
    >
      {/* Ambient background (subtle, panel-style) */}

      {/* Mobile sidebar toggle */}
      <motion.button
        variants={itemVariants}
        type="button"
        className="flex h-8 items-center gap-2 rounded-sm border border-border/60 bg-card px-2.5 text-mini font-medium text-muted-foreground lg:hidden"
        onClick={() => setShowSidebar(!showSidebar)}
      >
        <Menu className="h-4 w-4" />
        {t('files.manager.folders')}
      </motion.button>

      {/* Mobile overlay */}
      <AnimatePresence>
        {showSidebar && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="fixed inset-0 z-40 bg-surface-0/50 backdrop-blur-sm lg:hidden"
            onClick={() => setShowSidebar(false)}
          />
        )}
      </AnimatePresence>

      {/* Sidebar */}
      <motion.div
        variants={itemVariants}
        className={`
 fixed inset-y-0 left-0 z-50 w-64 transform rounded-none border-r border-border bg-card p-3 transition-transform duration-normal ease-standard
 flex min-h-0 flex-col
 lg:static lg:z-auto lg:w-60 lg:shrink-0 lg:transform-none lg:rounded-sm lg:border lg:transition-none
 ${showSidebar ? 'translate-x-0' : '-translate-x-full lg:translate-x-0'}
 `}
      >
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            <span className="type-overline">{t('files.manager.directoryTree')}</span>
          </div>
          <button
            type="button"
            className="flex h-8 min-h-8 w-8 min-w-8 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-1/40 hover:text-foreground lg:hidden"
            onClick={() => setShowSidebar(false)}
            aria-label={t('common:actions.close')}
          >
            <X className="h-4 w-4" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto scrollbar-thin">
          <FileTree
            serverId={serverId}
            activePath={path}
            onNavigate={(nextPath) => {
              setPath(nextPath);
              setShowSidebar(false);
            }}
          />
        </div>
      </motion.div>

      {/* Main content */}
      <motion.div variants={itemVariants} className="flex min-w-0 flex-1 flex-col gap-3">
        {/* Breadcrumb + toolbar */}
        <div className="deck-panel px-3 py-2">
          {/* Breadcrumbs */}
          <nav className="flex items-center gap-1 overflow-x-auto pb-1.5 text-mini text-muted-foreground scrollbar-hide">
            <button
              type="button"
              className="flex h-7 shrink-0 items-center gap-1 rounded-sm px-2 transition-colors hover:bg-surface-1/40 hover:text-foreground"
              onClick={() => setPath('/')}
              title={t('files.manager.root')}
            >
              <Home className="h-3.5 w-3.5" />
              <span>{t('files.manager.root')}</span>
            </button>
            {breadcrumbs.map((crumb, idx) => (
              <div key={crumb.path} className="flex items-center gap-1 shrink-0">
                <ChevronRight className="h-3 w-3 text-muted-foreground/40" />
                <button
                  type="button"
                  className={`whitespace-nowrap rounded-sm px-1 py-0.5 transition-colors ${
                    idx === breadcrumbs.length - 1
                      ? 'font-medium text-foreground'
                      : 'text-muted-foreground hover:bg-surface-1/40 hover:text-foreground'
                  }`}
                  onClick={() => setPath(crumb.path)}
                >
                  {crumb.name}
                </button>
              </div>
            ))}
          </nav>

          {/* Search bar + toolbar */}
          <div className="mt-1 flex flex-wrap items-center gap-2">
            {/* Search */}
            <div className="relative min-w-[140px] flex-1 sm:max-w-xs">
              <Search className="absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground/60" />
              <input
                type="text"
                placeholder={t('files.manager.filterPlaceholder')}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="h-8 min-h-8 w-full rounded-sm border border-border/60 bg-background/40 pl-7 pr-2 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
              />
            </div>

            {/* One trailing group so a narrow viewport wraps the whole control run
 instead of orphaning the refresh button on its own row. */}
            <div className="flex max-w-full shrink-0 flex-wrap items-center gap-2">
              <div className="hidden sm:block h-4 w-px bg-border/60" />

              {/* Navigation */}
              <button
                type="button"
                className={tbtn}
                onClick={() => setPath(getParentPath(path))}
                disabled={path === '/'}
                title={t('files.manager.goUp')}
                aria-label={t('files.manager.goUp')}
              >
                <ArrowUp className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">{t('files.manager.up')}</span>
              </button>

              <div className="hidden sm:block h-4 w-px bg-border/60" />

              {/* Create actions */}
              {canWrite && (
                <>
                  <button
                    type="button"
                    className={tbtn}
                    onClick={guardSuspended(() => setShowUpload((prev) => !prev))}
                    disabled={writeDisabled}
                  >
                    <Upload className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">{t('common:actions.upload')}</span>
                  </button>
                  <button
                    type="button"
                    className={tbtn}
                    onClick={guardSuspended(() => setCreateMode('file'))}
                    disabled={writeDisabled}
                  >
                    <FilePlus className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">{t('files.manager.newFile')}</span>
                  </button>
                  <button
                    type="button"
                    className={tbtn}
                    onClick={guardSuspended(() => setCreateMode('directory'))}
                    disabled={writeDisabled}
                  >
                    <FolderPlus className="h-3.5 w-3.5" />
                    <span className="hidden sm:inline">{t('files.manager.newFolder')}</span>
                  </button>
                </>
              )}

              <div className="hidden sm:block h-4 w-px bg-border/60" />

              {/* Directory listing freshness (30s poll) next to the manual refresh. */}
              <LastUpdated queryKey={qk.files(serverId, path)} className="hidden md:inline" />

              <button
                type="button"
                className={tbtnIcon}
                onClick={() => refetch()}
                aria-label={t('common:actions.refresh')}
              >
                <RefreshCw className="h-3.5 w-3.5" />
              </button>

              {/* Clipboard: paste into the current folder + clear the clipboard */}
              {canWrite && clipboard && (
                <>
                  <div className="hidden sm:block h-4 w-px bg-border/60" />
                  <button
                    type="button"
                    className={tbtn}
                    onClick={guardSuspended(handlePaste)}
                    disabled={writeDisabled || pasteMutation.isPending}
                    title={t('files.actions.paste')}
                    aria-label={t('files.manager.pasteCount', { count: clipboard.paths.length })}
                  >
                    {pasteMutation.isPending ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <ClipboardPaste className="h-3.5 w-3.5" />
                    )}
                    <span className="hidden sm:inline">
                      {t('files.manager.pasteCount', { count: clipboard.paths.length })}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="inline-flex h-8 min-h-8 w-8 min-w-8 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-1/40 hover:text-foreground disabled:opacity-40"
                    onClick={() => setClipboard(null)}
                    title={t('files.manager.clearClipboard')}
                    aria-label={t('files.manager.clearClipboard')}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </>
              )}

              {/* Selection actions */}
              <AnimatePresence>
                {selectedEntries.length > 0 && (
                  <motion.div
                    initial={{ opacity: 0, width: 0 }}
                    animate={{ opacity: 1, width: 'auto' }}
                    exit={{ opacity: 0, width: 0 }}
                    className="flex items-center gap-2 overflow-hidden"
                  >
                    <div className="hidden sm:block h-4 w-px bg-border/60" />
                    <span className="font-mono text-micro tabular-nums text-foreground">
                      {selectedEntries.length}
                    </span>
                    {canWrite && (
                      <>
                        <button
                          type="button"
                          className={tbtn}
                          onClick={guardSuspended(handleCopySelection)}
                          disabled={writeDisabled}
                          title={t('files.actions.copy')}
                          aria-label={t('files.actions.copy')}
                        >
                          <Copy className="h-3.5 w-3.5" />
                          <span className="hidden sm:inline">{t('files.actions.copy')}</span>
                        </button>
                        <button
                          type="button"
                          className={tbtn}
                          onClick={guardSuspended(handleCutSelection)}
                          disabled={writeDisabled}
                          title={t('files.actions.cut')}
                          aria-label={t('files.actions.cut')}
                        >
                          <Scissors className="h-3.5 w-3.5" />
                          <span className="hidden sm:inline">{t('files.actions.cut')}</span>
                        </button>
                      </>
                    )}
                    {canWrite && (
                      <button
                        type="button"
                        className={tbtn}
                        onClick={guardSuspended(() => setShowCompress(true))}
                        disabled={writeDisabled}
                      >
                        <Archive className="h-3.5 w-3.5" />
                        <span className="hidden sm:inline">{t('files.actions.compress')}</span>
                      </button>
                    )}
                    {canWrite && selectedArchive && (
                      <button
                        type="button"
                        className={tbtn}
                        onClick={guardSuspended(() => setShowDecompress(true))}
                        disabled={writeDisabled}
                      >
                        <ArchiveRestore className="h-3.5 w-3.5" />
                        <span className="hidden sm:inline">{t('files.actions.extract')}</span>
                      </button>
                    )}
                    {canWrite && (
                      <button
                        type="button"
                        className={tbtnDanger}
                        onClick={guardSuspended(() => setConfirmDelete(true))}
                        disabled={writeDisabled}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        <span className="hidden sm:inline">{t('common:actions.delete')}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="inline-flex h-8 min-h-8 w-8 min-w-8 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-1/40 hover:text-foreground"
                      onClick={() => setSelectedPaths(new Set())}
                      title={t('files.manager.clearSelection')}
                      aria-label={t('files.manager.clearSelection')}
                    >
                      <XCircle className="h-4 w-4" />
                    </button>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          </div>

          {message && (
            <div className="mt-2 flex items-center gap-1.5 rounded-sm border border-warning/25 bg-warning/10 px-2.5 py-1.5 text-mini text-warning">
              <AlertTriangle className="h-3 w-3 shrink-0" />
              {message}
            </div>
          )}
        </div>

        {/* Delete confirmation */}
        <AnimatePresence>
          {confirmDelete && selectedEntries.length > 0 && (
            <motion.div
              initial={{ opacity: 0, y: -8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -8 }}
              transition={{ duration: 0.2 }}
              className="flex flex-col justify-between gap-2 rounded-sm border border-danger/25 bg-danger/10 px-3 py-2 sm:flex-row sm:items-center"
            >
              <div className="flex items-center gap-2">
                <Trash2 className="h-4 w-4 text-danger" />
                <span className="text-mini text-danger">
                  {t('files.manager.deleteConfirm', { count: selectedEntries.length })}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  className={tbtnDanger}
                  onClick={handleDeleteSelection}
                  disabled={deleteMutation.isPending || writeDisabled}
                >
                  {deleteMutation.isPending ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    t('files.manager.confirmDelete')
                  )}
                </button>
                <button type="button" className={tbtn} onClick={() => setConfirmDelete(false)}>
                  {t('common:actions.cancel')}
                </button>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* File list — drop target for explorer uploads (no Upload modal required) */}
        <div
          className={`deck-panel relative min-h-[12rem] flex-1 overflow-hidden transition-colors ${
            isFileDropActive ? 'border-primary' : ''
          }`}
          onDragEnter={handleExplorerDragEnter}
          onDragOver={handleExplorerDragOver}
          onDragLeave={handleExplorerDragLeave}
          onDrop={handleExplorerDrop}
        >
          {isFileDropActive && canWrite && !isSuspended && (
            <div className="pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 bg-primary/10">
              <Upload className="h-8 w-8 text-primary" />
              <p className="text-mini font-semibold text-primary">
                {t('files.manager.dropToUpload')}
              </p>
              <p className="font-mono text-micro tabular-nums text-muted-foreground">{path}</p>
            </div>
          )}
          <FileList
            files={sortedFiles}
            selectedPaths={selectedPaths}
            isLoading={isLoading}
            isError={isError && !files.length}
            allSelected={allSelected}
            sortField={sortField}
            sortDirection={sortDirection}
            renamingEntry={renamingEntry}
            renamePending={renameMutation.isPending}
            cutPaths={cutPaths}
            createMode={createMode}
            createName={createName}
            createPending={createMutation.isPending}
            onCreateNameChange={setCreateName}
            onCreateSubmit={handleCreateSubmit}
            onCreateCancel={() => {
              setCreateMode(null);
              setCreateName('');
            }}
            actions={{
            onSort: handleSort,
            onSelectAll: handleSelectAll,
            onOpen: handleOpen,
            onSelect: handleSelect,
            onShiftSelect: handleShiftSelect,
            onDownload: handleDownload,
            onCopyPath: handleCopyPath,
            onCopy: writeDisabled ? undefined : handleCopyEntry,
            onCut: writeDisabled ? undefined : handleCutEntry,
            onPaste:
              writeDisabled || !clipboard || pasteMutation.isPending ? undefined : handlePaste,
            onRename: (entry) => {
              if (!canWrite) {
                notifyError(t('files.manager.noPermission'));
                return;
              }
              if (isSuspended) {
                notifyError(t('files.manager.serverSuspended'));
                return;
              }
              setRenamingEntry(entry);
            },
            onRenameSubmit: handleRename,
            onRenameCancel: () => setRenamingEntry(null),
            onDelete: (entry) => {
              if (!canWrite) {
                notifyError(t('files.manager.noPermission'));
                return;
              }
              if (isSuspended) {
                notifyError(t('files.manager.serverSuspended'));
                return;
              }
              setSelectedPaths(new Set([entry.path]));
              setConfirmDelete(true);
            },
            onCompress: (entry) => {
              if (!canWrite) {
                notifyError(t('files.manager.noPermission'));
                return;
              }
              if (isSuspended) {
                notifyError(t('files.manager.serverSuspended'));
                return;
              }
              handleBulkCompressFromEntry(entry);
            },
            onDecompress: (entry) => {
              if (!canWrite) {
                notifyError(t('files.manager.noPermission'));
                return;
              }
              if (isSuspended) {
                notifyError(t('files.manager.serverSuspended'));
                return;
              }
              handleBulkDecompressFromEntry(entry);
            },
            onPermissions: (entry) => {
              if (!canWrite) {
                notifyError(t('files.manager.noPermission'));
                return;
              }
              if (isSuspended) {
                notifyError(t('files.manager.serverSuspended'));
                return;
              }
              handlePermissionsOpen(entry);
            },
            }}

          />
        </div>
      </motion.div>

      {/* File editor overlay */}
      <Dialog
        open={!!activeFile}
        onOpenChange={(open) => {
          if (!open) closeActiveFile();
        }}
      >
        <DialogContent
          size="full"
          showClose={false}
          className="h-[92dvh]"
          onOpenAutoFocus={(event) => event.preventDefault()}
        >
          <DialogTitle className="sr-only">{t('files.manager.editFile')}</DialogTitle>
          <DialogDescription className="sr-only">
            {activeFile ? activeFile.path : t('files.manager.fileEditor')}
          </DialogDescription>
          <DialogBody className="flex min-h-0 flex-1 flex-col overflow-hidden p-2 sm:p-4">
            {activeFile && (
              <FileEditor
                file={activeFile}
                isLoading={isFileLoading}
                isSaving={saveMutation.isPending}
                isDirty={isDirty}
                onChange={updateActiveContent}
                onSave={() => {
                  if (!canWrite) {
                    notifyError(t('files.manager.noPermission'));
                    return;
                  }
                  saveMutation.mutate();
                }}
                onDownload={() => activeFile && handleDownload(activeFile as unknown as FileEntry)}
                onReset={() => {
                  if (!activeFile) return;
                  updateActiveContent(activeFile.originalContent);
                }}
                onClose={closeActiveFile}
                isSuspended={isSuspended || !canWrite}
                previousName={editorNeighbours.previous?.name}
                nextName={editorNeighbours.next?.name}
                onPrevious={
                  editorNeighbours.previous
                    ? () => void openFile(editorNeighbours.previous as FileEntry)
                    : undefined
                }
                onNext={
                  editorNeighbours.next
                    ? () => void openFile(editorNeighbours.next as FileEntry)
                    : undefined
                }
              />
            )}
          </DialogBody>
        </DialogContent>
      </Dialog>

      {/* No inline preview (PDF, image, …): offer the download instead (#419) */}
      <Dialog
        open={!!unpreviewableEntry}
        onOpenChange={(open) => {
          if (!open) setUnpreviewableEntry(null);
        }}
      >
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle className="truncate">{unpreviewableEntry?.name}</DialogTitle>
            <DialogDescription className="truncate">
              {unpreviewableEntry?.path ?? t('files.manager.noInlinePreview')}
            </DialogDescription>
          </DialogHeader>
          <DialogBody>
            <p className="text-mini leading-relaxed text-muted-foreground">
              {t('files.manager.noInlinePreview')}
            </p>
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setUnpreviewableEntry(null)}>
              {t('common:actions.close')}
            </Button>
            <Button
              type="button"
              onClick={() => {
                const entry = unpreviewableEntry;
                setUnpreviewableEntry(null);
                if (entry) void handleDownload(entry);
              }}
            >
              <Download className="h-3.5 w-3.5" />
              {t('common:actions.download')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Permissions modal */}
      <Dialog
        open={!!permissionsEntry}
        onOpenChange={(open) => {
          if (!open) setPermissionsEntry(null);
        }}
      >
        <DialogContent size="sm">
          <form onSubmit={handlePermissionsSubmit} className="flex min-h-0 flex-1 flex-col">
            <DialogHeader>
              <DialogTitle>{t('files.manager.editPermissions')}</DialogTitle>
              <DialogDescription className="truncate">
                {permissionsEntry?.path ?? t('files.manager.permissionsDescription')}
              </DialogDescription>
            </DialogHeader>
            <DialogBody className="space-y-3">
              <div className="space-y-1.5">
                <Label htmlFor="file-permissions-mode">{t('files.manager.modeOctal')}</Label>
                <Input
                  id="file-permissions-mode"
                  className="font-mono"
                  value={permissionsValue}
                  onChange={(e) => {
                    setPermissionsValue(e.target.value);
                    setPermissionsError(null);
                  }}
                  placeholder={permissionsEntry?.isDirectory ? '755' : '644'}
                  autoFocus
                />
                <p className="text-micro text-muted-foreground/70">
                  {t('files.manager.modeHint.prefix')}
                  <span className="font-mono text-foreground/80">644</span>
                  {t('files.manager.modeHint.forFiles')}
                  <span className="font-mono text-foreground/80">755</span>
                  {t('files.manager.modeHint.forFolders')}
                </p>
              </div>
              {permissionsError && (
                <div className="rounded-sm border border-danger/25 bg-danger/10 px-3 py-2 text-mini text-danger">
                  {permissionsError}
                </div>
              )}
            </DialogBody>
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setPermissionsEntry(null)}>
                {t('common:actions.cancel')}
              </Button>
              <Button type="submit" disabled={permissionsMutation.isPending || writeDisabled}>
                {permissionsMutation.isPending ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  t('files.manager.updatePermissions')
                )}
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Archive browser modal */}
      <Dialog
        open={!!archiveBrowsePath}
        onOpenChange={(open) => {
          if (!open) setArchiveBrowsePath(null);
        }}
      >
        <DialogContent size="xl" className="h-[min(80dvh,40rem)]">
          <DialogHeader>
            <DialogTitle className="truncate">
              {archiveBrowsePath?.split('/').pop() || t('files.manager.archive')}
            </DialogTitle>
            <DialogDescription>{t('files.manager.readOnlyPreview')}</DialogDescription>
          </DialogHeader>
          <DialogToolbar>
            <div className="flex items-center gap-1 overflow-x-auto text-mini scrollbar-hide">
              <button
                type="button"
                className="shrink-0 rounded-sm px-1 py-0.5 font-medium text-muted-foreground transition-colors hover:bg-surface-1/40 hover:text-foreground"
                onClick={() => setArchiveBrowseDir('/')}
              >
                <Home className="inline h-3 w-3" />
              </button>
              {archiveBrowseDir !== '/' &&
                archiveBrowseDir
                  .split('/')
                  .filter(Boolean)
                  .map((seg, i, arr) => {
                    const segPath = '/' + arr.slice(0, i + 1).join('/');
                    return (
                      <span key={segPath} className="flex shrink-0 items-center gap-1">
                        <ChevronRight className="h-3 w-3 text-muted-foreground/40" />
                        <button
                          type="button"
                          className="whitespace-nowrap rounded-sm px-1 py-0.5 font-medium text-muted-foreground transition-colors hover:bg-surface-1/40 hover:text-foreground"
                          onClick={() => setArchiveBrowseDir(segPath)}
                        >
                          {seg}
                        </button>
                      </span>
                    );
                  })}
            </div>
          </DialogToolbar>
          <DialogBody className="p-0">
            {archiveLoading ? (
              <div className="flex flex-col items-center justify-center gap-2 py-12 text-mini text-muted-foreground">
                <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
                {t('files.manager.readingArchive')}
              </div>
            ) : (
              <ArchiveListing
                entries={archiveEntries}
                currentDir={archiveBrowseDir}
                onNavigate={setArchiveBrowseDir}
              />
            )}
          </DialogBody>
          <DialogFooter className="sm:justify-between">
            <span className="font-mono text-micro tabular-nums text-muted-foreground">
              {t('files.manager.entriesTotal', { count: archiveEntries.length })}
            </span>
            <Button type="button" variant="outline" onClick={() => setArchiveBrowsePath(null)}>
              {t('common:actions.close')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Buffer error modal */}
      <Dialog
        open={!!bufferError}
        onOpenChange={(open) => {
          if (!open) setBufferError(null);
        }}
      >
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>{t('files.manager.bufferLimitTitle')}</DialogTitle>
            <DialogDescription>{t('files.manager.bufferLimitDescription')}</DialogDescription>
          </DialogHeader>
          <DialogBody className="space-y-3">
            <div className="rounded-sm border border-border/40 bg-surface-1/40 px-3 py-2">
              <div className="flex justify-between text-mini">
                <span className="text-muted-foreground">{t('files.manager.currentLimit')}</span>
                <span className="font-mono tabular-nums text-foreground">
                  {formatNumber(bufferError?.currentMaxBufferMb ?? 0)} MB
                </span>
              </div>
              <div className="mt-1 flex justify-between text-mini">
                <span className="text-muted-foreground">{t('files.manager.recommended')}</span>
                <span className="font-mono tabular-nums text-foreground">
                  {formatNumber(bufferError?.recommendedMaxBufferMb ?? 0)} MB
                </span>
              </div>
            </div>
            <p className="text-mini leading-relaxed text-muted-foreground">
              {t('files.manager.bufferAdminHint.prefix')}
              <span className="font-medium text-foreground">
                {t('files.manager.bufferAdminHint.maxBufferSetting')}
              </span>
              {t('files.manager.bufferAdminHint.middle')}
              <span className="font-medium text-foreground">
                {t('files.manager.bufferAdminHint.adminSecurity')}
              </span>
              {t('files.manager.bufferAdminHint.suffix')}
            </p>
          </DialogBody>
          <DialogFooter>
            <Button type="button" onClick={() => setBufferError(null)}>
              {t('files.manager.gotIt')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Upload modal */}
      <Dialog open={showUpload} onOpenChange={setShowUpload}>
        <DialogContent size="md">
          <DialogHeader>
            <DialogTitle>{t('files.manager.uploadFiles')}</DialogTitle>
            <DialogDescription>
              {t('files.uploader.target')} <span className="font-mono">{path}</span>
            </DialogDescription>
          </DialogHeader>
          <DialogBody>
            <FileUploader
              path={path}
              isUploading={uploadMutation.isPending}
              confirmOverwrite={confirmOverwrite}
              onUpload={(dropped, onProgress, signal) => {
                // Same grouping as a drop on the list (#415). `mutate` (not
                // mutateAsync) because the uploader fires this without
                // awaiting; the mutation's onError already reports failures.
                uploadMutation.mutate({
                  files: dropped.map((item) => item.file),
                  batches: groupByTargetDir(dropped, path),
                  onProgress,
                  signal,
                });
              }}
              onClose={() => setShowUpload(false)}
              inModal
            />
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setShowUpload(false)}>
              {t('common:actions.close')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Overwrite confirmation — uploading never silently replaces a file */}
      <Dialog
        open={overwriteConflicts !== null}
        onOpenChange={(open) => {
          if (!open) resolveOverwrite(false);
        }}
      >
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>
              {t('files.manager.overwriteTitle', { count: overwriteConflicts?.length ?? 0 })}
            </DialogTitle>
            <DialogDescription>
              {t('files.manager.overwriteDescription', { count: overwriteConflicts?.length ?? 0 })}
            </DialogDescription>
          </DialogHeader>
          <DialogBody>
            <ul className="max-h-48 space-y-1 overflow-y-auto text-mini">
              {(overwriteConflicts ?? []).map((name) => (
                <li key={name} className="truncate font-mono text-foreground" title={name}>
                  {name}
                </li>
              ))}
            </ul>
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => resolveOverwrite(false)}>
              {t('common:actions.cancel')}
            </Button>
            <Button type="button" variant="destructive" onClick={() => resolveOverwrite(true)}>
              {t('files.manager.overwriteConfirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Create file/folder is an inline row in the list (see FileList), so a
          new entry costs two clicks and never blocks the listing. */}

      {/* Compress modal */}
      <Dialog open={showCompress && selectedPaths.size > 0} onOpenChange={setShowCompress}>
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>
              {t('files.manager.compressTitle', { count: selectedEntries.length })}
            </DialogTitle>
            <DialogDescription>{t('files.manager.compressDescription')}</DialogDescription>
          </DialogHeader>
          <DialogBody>
            <div className="space-y-1.5">
              <Label htmlFor="compress-archive-name">{t('files.manager.archiveName')}</Label>
              <Input
                id="compress-archive-name"
                value={archiveName}
                onChange={(e) => setArchiveName(e.target.value)}
                placeholder="archive.tar.gz"
                autoFocus
              />
            </div>
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setShowCompress(false)}>
              {t('common:actions.cancel')}
            </Button>
            <Button
              type="button"
              onClick={handleCompress}
              disabled={!selectedEntries.length || compressMutation.isPending || writeDisabled}
            >
              {compressMutation.isPending ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <>
                  <Archive className="h-3.5 w-3.5" />
                  {t('files.manager.createArchive')}
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Decompress modal */}
      <Dialog open={showDecompress && selectedPaths.size > 0 && !!selectedArchive} onOpenChange={setShowDecompress}>
        <DialogContent size="sm">
          <DialogHeader>
            <DialogTitle>{t('files.manager.extractArchive')}</DialogTitle>
            <DialogDescription className="truncate">
              {selectedArchive?.name ?? t('files.manager.extractDescription')}
            </DialogDescription>
          </DialogHeader>
          <DialogBody>
            <div className="space-y-1.5">
              <Label htmlFor="decompress-target-path">{t('files.manager.targetPath')}</Label>
              <Input
                id="decompress-target-path"
                value={decompressTarget}
                onChange={(e) => setDecompressTarget(e.target.value)}
                placeholder="/"
                autoFocus
              />
            </div>
          </DialogBody>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setShowDecompress(false)}>
              {t('common:actions.cancel')}
            </Button>
            <Button
              type="button"
              onClick={handleDecompress}
              disabled={decompressMutation.isPending || writeDisabled}
            >
              {decompressMutation.isPending ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <>
                  <ArchiveRestore className="h-3.5 w-3.5" />
                  {t('files.manager.extractArchive')}
                </>
              )}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </motion.div>
  );
}

export default FileManager;
