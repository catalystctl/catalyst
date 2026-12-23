import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { createPortal } from 'react-dom';
import {
 Archive,
 ArchiveRestore,
 ClipboardCopy,
 Copy,
 Scissors,
 Download,
 FolderOpen,
 FileText,
 Pencil,
 Shield,
 Trash2,
 MoreHorizontal,
} from 'lucide-react';
import {
 DropdownMenu,
 DropdownMenuContent,
 DropdownMenuItem,
 DropdownMenuSeparator,
 DropdownMenuTrigger,
} from '../ui/dropdown-menu';
import type { FileEntry } from '../../types/file';

type Props = {
 entry: FileEntry;
 onOpen: () => void;
 onDownload?: () => void;
 onCopyPath?: () => void;
 onCopy?: () => void;
 onCut?: () => void;
 onRename?: () => void;
 onDelete: () => void;
 onCompress?: () => void;
 onDecompress?: () => void;
 onPermissions?: () => void;
 contextPosition?: { x: number; y: number } | null;
 onRequestClose?: () => void;
};

function FileContextMenu({
 entry,
 onOpen,
 onDownload,
 onCopyPath,
 onCopy,
 onCut,
 onRename,
 onDelete,
 onCompress,
 onDecompress,
 onPermissions,
 contextPosition,
 onRequestClose,
}: Props) {
 const { t } = useTranslation('server-tabs');
 const menuRef = useRef<HTMLDivElement | null>(null);
 const [adjustedPos, setAdjustedPos] = useState<{ x: number; y: number } | null>(null);
 const [open, setOpen] = useState(false);

 const close = () => {
 setOpen(false);
 onRequestClose?.();
 };

 const wrap = (action?: () => void) => () => {
 action?.();
 close();
 };

 // Context-menu mode: measure and adjust position after first paint
 useLayoutEffect(() => {
 if (!contextPosition || !menuRef.current) {
 setAdjustedPos(null);
 return;
 }
 const rect = menuRef.current.getBoundingClientRect();
 const padding = 8;
 let x = contextPosition.x;
 let y = contextPosition.y;

 // Right-edge check
 if (x + rect.width > window.innerWidth - padding) {
 x = window.innerWidth - rect.width - padding;
 }
 // Bottom-edge check
 if (y + rect.height > window.innerHeight - padding) {
 y = window.innerHeight - rect.height - padding;
 }
 // Left/top minimum
 x = Math.max(padding, x);
 y = Math.max(padding, y);

 setAdjustedPos({ x, y });
 }, [contextPosition]);

 // Render as fixed-position context menu (right-click)
 if (contextPosition) {
 const itemClass =
 'flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-mini text-muted-foreground transition-colors hover:bg-surface-1/40 hover:text-foreground';
 const itemIconClass = 'h-3.5 w-3.5 shrink-0 text-muted-foreground/70';
 const dangerClass =
 'flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-mini text-danger transition-colors hover:bg-danger/10';

 const menuEl = (
 <div
 data-file-context-menu="true"
 className="fixed z-[100]"
 style={{
 left: adjustedPos?.x ?? contextPosition.x,
 top: adjustedPos?.y ?? contextPosition.y,
 }}
 onMouseDown={(e) => e.stopPropagation()}
 onClick={(e) => e.stopPropagation()}
 onContextMenu={(e) => {
 e.preventDefault();
 e.stopPropagation();
 }}
 >
 <div
 ref={menuRef}
 className="w-52 rounded-sm border border-border/60 bg-card p-1 shadow-elevated"
 >
 <button type="button" className={itemClass} onClick={wrap(onOpen)}>
 {entry.isDirectory ? (
 <FolderOpen className={itemIconClass} />
 ) : (
 <FileText className={itemIconClass} />
 )}
 <span className="flex-1 text-left">{entry.isDirectory ? t('files.contextMenu.openFolder') : t('files.contextMenu.openFile')}</span>
 <kbd className="hidden font-mono text-micro text-muted-foreground/50 sm:inline">↵</kbd>
 </button>

 {onDownload && (
 <button type="button" className={itemClass} onClick={wrap(onDownload)}>
 <Download className={itemIconClass} />
 <span className="flex-1 text-left">{t('common:actions.download')}</span>
 </button>
 )}

 <div className="my-1 border-t border-border/40" />

 {onCopyPath && (
 <button type="button" className={itemClass} onClick={wrap(onCopyPath)}>
 <ClipboardCopy className={itemIconClass} />
 <span className="flex-1 text-left">{t('files.contextMenu.copyPath')}</span>
 </button>
 )}
 {onCopy && (
 <button type="button" className={itemClass} onClick={wrap(onCopy)}>
 <Copy className={itemIconClass} />
 <span className="flex-1 text-left">{t('files.contextMenu.copy')}</span>
 <kbd className="hidden font-mono text-micro text-muted-foreground/50 sm:inline">Ctrl+C</kbd>
 </button>
 )}
 {onCut && (
 <button type="button" className={itemClass} onClick={wrap(onCut)}>
 <Scissors className={itemIconClass} />
 <span className="flex-1 text-left">{t('files.contextMenu.cut')}</span>
 <kbd className="hidden font-mono text-micro text-muted-foreground/50 sm:inline">Ctrl+X</kbd>
 </button>
 )}
 {onRename && (
 <button type="button" className={itemClass} onClick={wrap(onRename)}>
 <Pencil className={itemIconClass} />
 <span className="flex-1 text-left">{t('files.contextMenu.rename')}</span>
 <kbd className="hidden font-mono text-micro text-muted-foreground/50 sm:inline">F2</kbd>
 </button>
 )}

 <div className="my-1 border-t border-border/40" />

 {onCompress && (
 <button type="button" className={itemClass} onClick={wrap(onCompress)}>
 <Archive className={itemIconClass} />
 <span className="flex-1 text-left">{t('files.actions.compress')}</span>
 </button>
 )}
 {onDecompress && (
 <button type="button" className={itemClass} onClick={wrap(onDecompress)}>
 <ArchiveRestore className={itemIconClass} />
 <span className="flex-1 text-left">{t('files.actions.extract')}</span>
 </button>
 )}
 {onPermissions && (
 <button type="button" className={itemClass} onClick={wrap(onPermissions)}>
 <Shield className={itemIconClass} />
 <span className="flex-1 text-left">{t('files.contextMenu.permissions')}</span>
 </button>
 )}

 <div className="my-1 border-t border-border/40" />

 <button type="button" className={dangerClass} onClick={wrap(onDelete)}>
 <Trash2 className={`${itemIconClass} text-danger`} />
 <span className="flex-1 text-left">{t('common:actions.delete')}</span>
 <kbd className="hidden font-mono text-micro text-destructive/50 sm:inline">Del</kbd>
 </button>
 </div>
 </div>
 );
 return createPortal(menuEl, document.body);
 }

 // Inline dropdown ("..." button) uses a portal so the virtualized list's
 // overflow and per-row transform stacking contexts cannot clip it or paint
 // later rows above it.
 const itemIconClass = 'h-3.5 w-3.5 shrink-0';
 return (
 <DropdownMenu open={open} onOpenChange={setOpen}>
 <DropdownMenuTrigger asChild>
 <button
 type="button"
 className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-1/40 hover:text-foreground"
 aria-label={t('files.contextMenu.fileActions')}
 onClick={(e) => e.stopPropagation()}
 >
 <MoreHorizontal className="h-4 w-4" />
 </button>
 </DropdownMenuTrigger>
 <DropdownMenuContent align="end" sideOffset={4} className="w-52">
 <DropdownMenuItem className="gap-2 text-mini" onClick={wrap(onOpen)}>
 {entry.isDirectory ? (
 <FolderOpen className={itemIconClass} />
 ) : (
 <FileText className={itemIconClass} />
 )}
 <span className="flex-1 text-left">{entry.isDirectory ? t('files.contextMenu.openFolder') : t('files.contextMenu.openFile')}</span>
 <kbd className="hidden font-mono text-micro text-muted-foreground/50 sm:inline">↵</kbd>
 </DropdownMenuItem>

 {onDownload && (
 <DropdownMenuItem className="gap-2 text-mini" onClick={wrap(onDownload)}>
 <Download className={itemIconClass} />
 <span className="flex-1 text-left">{t('common:actions.download')}</span>
 </DropdownMenuItem>
 )}

 {(onCopyPath || onRename || onCopy || onCut) && <DropdownMenuSeparator />}

 {onCopyPath && (
 <DropdownMenuItem className="gap-2 text-mini" onClick={wrap(onCopyPath)}>
 <ClipboardCopy className={itemIconClass} />
 <span className="flex-1 text-left">{t('files.contextMenu.copyPath')}</span>
 </DropdownMenuItem>
 )}
 {onCopy && (
 <DropdownMenuItem className="gap-2 text-mini" onClick={wrap(onCopy)}>
 <Copy className={itemIconClass} />
 <span className="flex-1 text-left">{t('files.contextMenu.copy')}</span>
 <kbd className="hidden font-mono text-micro text-muted-foreground/50 sm:inline">Ctrl+C</kbd>
 </DropdownMenuItem>
 )}
 {onCut && (
 <DropdownMenuItem className="gap-2 text-mini" onClick={wrap(onCut)}>
 <Scissors className={itemIconClass} />
 <span className="flex-1 text-left">{t('files.contextMenu.cut')}</span>
 <kbd className="hidden font-mono text-micro text-muted-foreground/50 sm:inline">Ctrl+X</kbd>
 </DropdownMenuItem>
 )}
 {onRename && (
 <DropdownMenuItem className="gap-2 text-mini" onClick={wrap(onRename)}>
 <Pencil className={itemIconClass} />
 <span className="flex-1 text-left">{t('files.contextMenu.rename')}</span>
 <kbd className="hidden font-mono text-micro text-muted-foreground/50 sm:inline">F2</kbd>
 </DropdownMenuItem>
 )}

 {(onCompress || onDecompress || onPermissions) && <DropdownMenuSeparator />}

 {onCompress && (
 <DropdownMenuItem className="gap-2 text-mini" onClick={wrap(onCompress)}>
 <Archive className={itemIconClass} />
 <span className="flex-1 text-left">{t('files.actions.compress')}</span>
 </DropdownMenuItem>
 )}
 {onDecompress && (
 <DropdownMenuItem className="gap-2 text-mini" onClick={wrap(onDecompress)}>
 <ArchiveRestore className={itemIconClass} />
 <span className="flex-1 text-left">{t('files.actions.extract')}</span>
 </DropdownMenuItem>
 )}
 {onPermissions && (
 <DropdownMenuItem className="gap-2 text-mini" onClick={wrap(onPermissions)}>
 <Shield className={itemIconClass} />
 <span className="flex-1 text-left">{t('files.contextMenu.permissions')}</span>
 </DropdownMenuItem>
 )}

 <DropdownMenuSeparator />
 <DropdownMenuItem className="gap-2 text-mini text-danger focus:text-danger" onClick={wrap(onDelete)}>
 <Trash2 className={`${itemIconClass} text-danger`} />
 <span className="flex-1 text-left">{t('common:actions.delete')}</span>
 <kbd className="hidden font-mono text-micro text-destructive/50 sm:inline">Del</kbd>
 </DropdownMenuItem>
 </DropdownMenuContent>
 </DropdownMenu>
 );
}

export default FileContextMenu;
