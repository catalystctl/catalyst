import type { Variants } from 'motion/react';

export type CreatePayload = {
  name: string;
  isDirectory: boolean;
  content?: string;
};

export type SortField = 'name' | 'size' | 'modified' | 'mode';
export type SortDirection = 'asc' | 'desc';

export const isArchive = (name: string) =>
  name.endsWith('.tar.gz') || name.endsWith('.tgz') || name.endsWith('.zip');

export const isBufferError = (
  error: any,
): { currentMaxBufferMb: number; recommendedMaxBufferMb: number } | null => {
  const msg = (error as { message?: string } | null | undefined)?.message ?? '';
  if (msg.includes('MAX_BUFFER_EXCEEDED') || msg.includes('buffer limit')) {
    const currentMatch = msg.match(/(\d+)\s*MB/i);
    const recommendedMatch = msg.match(/(\d+)\s*MB/gi);
    return {
      currentMaxBufferMb: currentMatch ? parseInt(currentMatch[1], 10) : 50,
      recommendedMaxBufferMb: recommendedMatch?.[1] ? parseInt(recommendedMatch[1], 10) : 100,
    };
  }
  return null;
};

export const containerVariants: Variants = {
  hidden: { opacity: 0 },
  visible: { opacity: 1, transition: { staggerChildren: 0.04, delayChildren: 0.05 } },
};

export const itemVariants: Variants = {
  hidden: { opacity: 0, y: 8 },
  visible: { opacity: 1, y: 0, transition: { type: 'spring', stiffness: 350, damping: 26 } },
};

/**
 * Files-tab state that must survive a tab switch lives in the URL: the folder
 * (`?path=`), the filter (`?q=`) and the sort (`?sort=field:dir`). Returning to
 * the Files tab therefore resumes where the user left off instead of at root.
 * Selection is deliberately not persisted — it is a transient clipboard.
 */
export type UrlState = {
  path?: string;
  onPathChange?: (next: string) => void;
  searchQuery?: string;
  onSearchQueryChange?: (next: string) => void;
  sortField?: SortField;
  sortDirection?: SortDirection;
  onSortChange?: (field: SortField, direction: SortDirection) => void;
};

export const parseSort = (raw: string | null): { field: SortField; direction: SortDirection } | null => {
  if (!raw) return null;
  const [field, direction] = raw.split(':');
  if (field !== 'name' && field !== 'size' && field !== 'modified' && field !== 'mode') return null;
  return { field, direction: direction === 'desc' ? 'desc' : 'asc' };
};

/**
 * One item in the file-manager clipboard. `path` is the server-relative source
 * path; `name` and `isDirectory` travel with it so a paste into another folder
 * can derive a copy name without re-listing the source directory.
 */
export type ClipboardEntry = {
  path: string;
  name: string;
  isDirectory: boolean;
};

/**
 * Copy/Cut clipboard. Lives in component state only (never persisted) and
 * survives directory changes so a cut/copy can be pasted into another folder.
 */
export type FileClipboard = {
  mode: 'copy' | 'cut';
  paths: string[];
  sourceDir: string;
  entries: ClipboardEntry[];
};

const splitCopyName = (name: string, isDirectory: boolean): { base: string; ext: string } => {
  // Directories and dotfiles never split on a dot: `.env` → `.env (copy)`,
  // `configs` → `configs (copy)`.
  if (isDirectory || name.startsWith('.')) return { base: name, ext: '' };
  // Double extension: `archive.tar.gz` → `archive (copy).tar.gz`.
  if (name.endsWith('.tar.gz') && name.length > '.tar.gz'.length) {
    return { base: name.slice(0, -'.tar.gz'.length), ext: '.tar.gz' };
  }
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return { base: name, ext: '' };
  return { base: name.slice(0, dot), ext: name.slice(dot) };
};

/**
 * Next free name for a copy pasted into a folder that already contains
 * `name`: `name (copy).ext`, then `name (copy 2).ext`, …
 */
export const getCopyName = (
  name: string,
  isDirectory: boolean,
  existingNames: Set<string>,
): string => {
  const { base, ext } = splitCopyName(name, isDirectory);
  let candidate = `${base} (copy)${ext}`;
  let counter = 2;
  while (existingNames.has(candidate)) {
    candidate = `${base} (copy ${counter})${ext}`;
    counter += 1;
  }
  return candidate;
};

