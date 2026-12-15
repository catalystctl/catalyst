import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useQuery } from '@tanstack/react-query';
import { qk } from '@/lib/queryKeys';

import { ChevronDown, File, Folder, FolderOpen, Server } from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';
import { filesApi } from '../../services/api/files';
import type { FileEntry } from '../../types/file';
import { normalizePath } from '../../utils/filePaths';

type Props = {
  serverId: string;
  activePath: string;
  onNavigate: (path: string) => void;
};

const sortDirectories = (entries: FileEntry[]) =>
  entries.filter((entry) => entry.isDirectory).sort((a, b) => a.name.localeCompare(b.name));

const sortFiles = (entries: FileEntry[]) =>
  entries.filter((entry) => !entry.isDirectory).sort((a, b) => a.name.localeCompare(b.name));

type NodeProps = {
  serverId: string;
  entry: FileEntry;
  depth: number;
  activePath: string;
  expanded: Set<string>;
  onToggle: (path: string) => void;
  onNavigate: (path: string) => void;
};

function FileTreeNode({ serverId, entry, depth, activePath, expanded, onToggle, onNavigate }: NodeProps) {
  const { t } = useTranslation('server-tabs');
  const isExpanded = expanded.has(entry.path);
  const isActive = normalizePath(activePath) === entry.path;
  const { data, isLoading } = useQuery({
    queryKey: qk.files(serverId, entry.path),
    queryFn: () => filesApi.list(serverId, entry.path),
    enabled: Boolean(serverId) && isExpanded,
    refetchOnWindowFocus: false,
    staleTime: 30_000,
    // Matches the useFileManager listing poll (30s).
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
  });
  const files = data?.files;
  const entries = useMemo(() => files ?? [], [files]);
  const childDirectories = useMemo(() => sortDirectories(entries), [entries]);
  const childFiles = useMemo(() => sortFiles(entries), [entries]);
  const isActuallyEmpty = Boolean(data) && entries.length === 0;

  return (
    <div className="relative">
      {depth > 0 && (
        <div
          className="absolute top-0 bottom-0 w-px bg-border/40"
          style={{ left: depth * 12 + 6 }}
        />
      )}
      <div
        className={`flex items-center gap-0.5 rounded-sm py-1 transition-colors ${
          isActive
            ? 'bg-primary/10 text-foreground'
            : 'text-muted-foreground hover:bg-surface-1/40 hover:text-foreground'
        }`}
        style={{ paddingLeft: depth * 12 }}
      >
        <button
          type="button"
          className="flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:text-foreground"
          onClick={(e) => {
            e.stopPropagation();
            onToggle(entry.path);
          }}
          aria-label={isExpanded ? t('files.tree.collapse') : t('files.tree.expand')}
        >
          <motion.div animate={{ rotate: isExpanded ? 0 : -90 }} transition={{ duration: 0.15 }}>
            <ChevronDown className="h-3 w-3" />
          </motion.div>
        </button>
        <button
          type="button"
          className="flex min-h-7 flex-1 items-center gap-1.5 truncate px-2 text-left text-mini"
          onClick={() => onNavigate(entry.path)}
        >
          {isExpanded ? (
            <FolderOpen className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
          ) : (
            <Folder className="h-3.5 w-3.5 shrink-0 text-muted-foreground/70" />
          )}
          <span className="truncate font-medium">{entry.name}</span>
          {childDirectories.length > 0 && isExpanded && (
            <span className="mr-1 ml-auto font-mono text-micro tabular-nums text-muted-foreground/50">
              {childDirectories.length}
            </span>
          )}
        </button>
      </div>
      <AnimatePresence initial={false}>
        {isExpanded && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
            className="overflow-hidden"
          >
            <div className="mt-0.5 space-y-0.5">
              {isLoading ? (
                <div
                  style={{ paddingLeft: (depth + 1) * 12 + 24 }}
                  className="flex items-center gap-1.5 py-1"
                >
                  <div className="h-1.5 w-1.5 animate-pulse rounded-sm bg-surface-3" />
                  <span className="text-micro text-muted-foreground/60">{t('files.tree.scanning')}</span>
                </div>
              ) : isActuallyEmpty ? (
                <div
                  style={{ paddingLeft: (depth + 1) * 12 + 24 }}
                  className="py-1 text-micro text-muted-foreground/50"
                >
                  {t('files.tree.emptyFolder')}
                </div>
              ) : (
                <div className="space-y-0.5">
                  {childDirectories.map((child) => (
                    <FileTreeNode
                      key={child.path}
                      serverId={serverId}
                      entry={child}
                      depth={depth + 1}
                      activePath={activePath}
                      expanded={expanded}
                      onToggle={onToggle}
                      onNavigate={onNavigate}
                    />
                  ))}
                  {childFiles.map((file) => (
                    <div
                      key={file.path}
                      style={{ paddingLeft: (depth + 1) * 12 + 16 }}
                      className="flex w-full items-center gap-1.5 truncate rounded-sm py-1 text-left text-mini text-muted-foreground/60"
                      title={file.name}
                    >
                      <File className="h-3 w-3 shrink-0 text-muted-foreground/50" />
                      <span className="truncate">{file.name}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function FileTree({ serverId, activePath, onNavigate }: Props) {
  const { t } = useTranslation('server-tabs');
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(['/']));
  const { data, isLoading, isError } = useQuery({
    queryKey: qk.files(serverId, '/'),
    queryFn: () => filesApi.list(serverId, '/'),
    enabled: Boolean(serverId),
    refetchOnWindowFocus: false,
    staleTime: 30_000,
    // Matches the useFileManager listing poll (30s).
    refetchInterval: 30_000,
    refetchIntervalInBackground: false,
  });

  const directories = useMemo(() => (data ? sortDirectories(data.files) : []), [data]);

  const handleToggle = (path: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  return (
    <div className="space-y-0.5">
      <button
        type="button"
        className={`flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-mini transition-colors ${
          normalizePath(activePath) === '/'
            ? 'bg-primary/10 text-foreground'
            : 'text-muted-foreground hover:bg-surface-1/40 hover:text-foreground'
        }`}
        onClick={() => onNavigate('/')}
      >
        <Server className="h-3.5 w-3.5 shrink-0 text-foreground" />
        <span className="font-medium">{t('files.tree.serverRoot')}</span>
      </button>

      {isLoading ? (
        <div className="space-y-0.5 px-2 py-1">
          {[1, 2, 3].map((i) => (
            <div key={i} className="flex items-center gap-2 py-1.5">
              <div className="h-3.5 w-3.5 animate-pulse rounded-sm bg-surface-3" />
              <div className="h-3 w-20 animate-pulse rounded-sm bg-surface-3" />
            </div>
          ))}
        </div>
      ) : isError && !data ? (
        <div className="px-2 py-2 text-micro text-danger">{t('files.tree.loadFailed')}</div>
      ) : directories.length ? (
        directories.map((entry) => (
          <FileTreeNode
            key={entry.path}
            serverId={serverId}
            entry={entry}
            depth={1}
            activePath={activePath}
            expanded={expanded}
            onToggle={handleToggle}
            onNavigate={onNavigate}
          />
        ))
      ) : (
        <div className="px-2 py-2 text-micro text-muted-foreground/60">{t('files.tree.noFolders')}</div>
      )}
    </div>
  );
}

export default FileTree;
