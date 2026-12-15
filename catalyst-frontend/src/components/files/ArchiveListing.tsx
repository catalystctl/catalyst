import { useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useVirtualizer } from '@tanstack/react-virtual';
import { File, Folder } from 'lucide-react';

/* ── Archive virtual directory listing ── */

type ArchiveItem = { name: string; size: number; isDirectory: boolean; modified?: string };

/** Shared by the archive column header and its rows so sizes stay aligned. */
const ARCHIVE_GRID = 'grid grid-cols-[minmax(0,1fr)_6rem] items-center gap-x-2';

function formatSize(bytes: number) {
  if (bytes === 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export default function ArchiveListing({
  entries,
  currentDir,
  onNavigate,
}: {
  entries: ArchiveItem[];
  currentDir: string;
  onNavigate: (dir: string) => void;
}) {
  const { t } = useTranslation('server-tabs');
  const prefix = currentDir === '/' ? '' : currentDir.replace(/^\//, '') + '/';
  const archiveRef = useRef<HTMLDivElement>(null);

  const visible = useMemo(() => {
    const seen = new Set<string>();
    const items: (ArchiveItem & { displayName: string })[] = [];

    for (const entry of entries) {
      const { name } = entry;
      if (prefix && !name.startsWith(prefix)) continue;
      const rest = name.slice(prefix.length);
      if (!rest) continue;

      const slashIdx = rest.indexOf('/');
      if (slashIdx === -1) {
        if (!seen.has(rest)) {
          seen.add(rest);
          items.push({ ...entry, displayName: rest });
        }
      } else {
        const dirName = rest.slice(0, slashIdx);
        if (!seen.has(dirName)) {
          seen.add(dirName);
          items.push({ name: prefix + dirName, displayName: dirName, size: 0, isDirectory: true });
        }
      }
    }

    items.sort((a, b) => {
      if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
      return a.displayName.localeCompare(b.displayName);
    });
    return items;
  }, [entries, prefix]);
  const archiveVirtualizer = useVirtualizer({
    count: visible.length,
    getScrollElement: () => archiveRef.current,
    estimateSize: () => 40,
    overscan: 8,
    getItemKey: (index) => visible[index]?.name ?? index,
  });

  if (visible.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center gap-2 py-12 text-mini text-muted-foreground">
        <Folder className="h-5 w-5 text-muted-foreground/30" />
        {t('files.manager.emptyDirectory')}
      </div>
    );
  }

  return (
    <div className="deck-panel overflow-hidden">
      {/* Column header — same grid template as the rows */}
      <div
        className={`${ARCHIVE_GRID} border-b border-border/50 bg-surface-1 px-3 py-1.5 type-overline text-muted-foreground/70`}
      >
        <span>{t('files.list.name')}</span>
        <span className="text-right">{t('files.list.size')}</span>
      </div>
      <div ref={archiveRef} className="max-h-[28rem] overflow-y-auto">
        <div className="relative" style={{ height: archiveVirtualizer.getTotalSize() }}>
          {archiveVirtualizer.getVirtualItems().map((virtualRow) => {
            const item = visible[virtualRow.index];
            if (!item) return null;
            return (
              <div
                ref={archiveVirtualizer.measureElement}
                data-index={virtualRow.index}
                key={item.name}
                className={`${ARCHIVE_GRID} absolute left-0 right-0 px-3 py-1.5 transition-colors hover:bg-surface-1/40 ${virtualRow.index > 0 ? 'border-t border-border/40' : ''}`}
                style={{ transform: `translateY(${virtualRow.start}px)` }}
                onDoubleClick={() => item.isDirectory && onNavigate('/' + item.name)}
              >
                <button
                  type="button"
                  className="flex min-w-0 items-center gap-2 text-left text-data text-foreground disabled:cursor-default"
                  onClick={() => item.isDirectory && onNavigate('/' + item.name)}
                  disabled={!item.isDirectory}
                >
                  {item.isDirectory ? (
                    <Folder className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  ) : (
                    <File className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <span className="truncate">{item.displayName}</span>
                </button>
                <span className="text-right font-mono text-micro tabular-nums text-muted-foreground">
                  {item.isDirectory ? '—' : formatSize(item.size)}
                </span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

