import { useEffect, useEffectEvent, useMemo, useRef, useState, lazy, Suspense } from 'react';
import { useTranslation } from 'react-i18next';
import ConfirmDialog from '../shared/ConfirmDialog';

// Monaco is bundled locally (lib/monaco-setup) so it works under the shipped
// CSP (`script-src 'self'`); the editor chunk stays lazy until a file opens.
const Editor = lazy(async () => {
  const [{ configureLocalMonaco }, monacoReact] = await Promise.all([
    import('../../lib/monaco-setup'),
    import('@monaco-editor/react'),
  ]);
  configureLocalMonaco();
  return monacoReact;
});
import { ChevronLeft, ChevronRight, Download, Eye, RotateCcw, Save, X, FileCode, Circle } from 'lucide-react';
import { motion } from 'framer-motion';
import { useThemeStore } from '../../stores/themeStore';
import { getFileTypeInfo, isMarkdownFile } from './fileTypes';
import MarkdownPreview from './MarkdownPreview';

/** Markdown files open rendered; the toggle returns to the source (#449). */
type MarkdownView = 'preview' | 'source';

type FileDraft = {
 path: string;
 name: string;
 content: string;
 originalContent: string;
};

type Props = {
 file: FileDraft | null;
 isLoading: boolean;
 isSaving: boolean;
 isDirty: boolean;
 isSuspended?: boolean;
 onChange: (value: string) => void;
 onSave: () => void;
 onDownload?: () => void;
 onReset: () => void;
 onClose: () => void;
 /** Adjacent file in the current listing, for side-by-side comparison. */
 previousName?: string;
 nextName?: string;
 onPrevious?: () => void;
 onNext?: () => void;
};

const resolveLanguage = (fileName: string) => {
 const extension = fileName.split('.').pop()?.toLowerCase() ?? '';
 switch (extension) {
 case 'json':
 return 'json';
 case 'yml':
 case 'yaml':
 return 'yaml';
 case 'js':
 case 'jsx':
 return 'javascript';
 case 'ts':
 case 'tsx':
 return 'typescript';
 case 'sh':
 case 'bash':
 return 'shell';
 case 'properties':
 case 'cfg':
 case 'ini':
 return 'ini';
 case 'toml':
 return 'toml';
 case 'xml':
 return 'xml';
 case 'html':
 case 'htm':
 return 'html';
 case 'css':
 return 'css';
 case 'md':
 case 'markdown':
 return 'markdown';
 case 'sql':
 return 'sql';
 case 'py':
 return 'python';
 case 'rs':
 return 'rust';
 case 'java':
 return 'java';
 case 'log':
 case 'txt':
 default:
 return 'plaintext';
 }
};

function FileEditor({
 file,
 isLoading,
 isSaving,
 isDirty,
 isSuspended = false,
 onChange,
 onSave,
 onDownload,
 onReset,
 onClose,
 previousName,
 nextName,
 onPrevious,
 onNext,
}: Props) {
 const { t } = useTranslation('server-tabs');
 const language = useMemo(() => (file ? resolveLanguage(file.name) : 'plaintext'), [file]);
 const theme = useThemeStore((s) => s.theme);
 const monacoTheme = theme === 'dark' ? 'vs-dark' : 'vs';
 const fileInfo = file ? getFileTypeInfo(file.name) : null;
 const [confirmCloseOpen, setConfirmCloseOpen] = useState(false);

 // Markdown opens on the rendered document so a guide can be read as
 // written; "Source" returns to the editor. The choice is keyed to the file
 // so Prev/Next lands on the same view for every new document.
 const isMarkdown = file ? isMarkdownFile(file.name) : false;
 const [markdownChoice, setMarkdownChoice] = useState<{ path: string; view: MarkdownView } | null>(null);
 const markdownView: MarkdownView =
   markdownChoice && file && markdownChoice.path === file.path ? markdownChoice.view : 'preview';

 // Ctrl+S keyboard shortcut — the effect event reads the latest props without
 // re-subscribing on every keystroke (F18).
 const onSaveShortcut = useEffectEvent(() => {
 if (isDirty && !isSaving && !isSuspended) onSave();
 });
 useEffect(() => {
 const handleKeyDown = (e: KeyboardEvent) => {
 if ((e.ctrlKey || e.metaKey) && e.key === 's') {
 e.preventDefault();
 onSaveShortcut();
 }
 };
 window.addEventListener('keydown', handleKeyDown);
 return () => window.removeEventListener('keydown', handleKeyDown);
 }, []);

 // Warn before closing page with unsaved changes
 useEffect(() => {
 if (!isDirty) return;

 const handleBeforeUnload = (e: BeforeUnloadEvent) => {
 e.preventDefault();
 e.returnValue = '';
 };

 window.addEventListener('beforeunload', handleBeforeUnload);
 return () => window.removeEventListener('beforeunload', handleBeforeUnload);
 }, [isDirty]);

 // Close and file-to-file navigation share one guard: a dirty buffer must be
 // discarded (or the user must cancel) before it is swapped underneath them.
 const pendingNavigation = useRef<(() => void) | null>(null);
 const navigateTo = (target: () => void) => {
 if (isDirty) {
 pendingNavigation.current = target;
 setConfirmCloseOpen(true);
 return;
 }
 target();
 };

 // Handle close with unsaved changes confirmation
 const handleClose = () => navigateTo(onClose);

 if (!file) return null;

const closeConfirmDialog = (
 <ConfirmDialog
 open={confirmCloseOpen}
 title={t('files.editor.unsavedTitle')}
 message={t('files.editor.unsavedMessage')}
 confirmText={t('files.editor.discard')}
 cancelText={t('files.editor.keepEditing')}
 variant="warning"
 onConfirm={() => {
 // A pending Prev/Next must not also close the editor.
 const target = pendingNavigation.current;
 pendingNavigation.current = null;
 setConfirmCloseOpen(false);
 if (target) target();
 else onClose();
 }}
 onCancel={() => {
 pendingNavigation.current = null;
 setConfirmCloseOpen(false);
 }}
 />
 );

 const btnSecondary =
 'inline-flex h-7 items-center gap-1.5 rounded-sm border border-border/60 px-2 text-mini font-medium text-muted-foreground transition-colors hover:bg-surface-1/40 hover:text-foreground disabled:opacity-50';
 const btnPrimary =
 'inline-flex h-8 items-center gap-1.5 rounded-sm bg-primary px-3 text-mini font-semibold text-primary-foreground transition-colors hover:bg-primary/90 disabled:opacity-50';

 return (
 <div className="flex h-full flex-col gap-2 sm:gap-3">
 {/* Header */}
 <div className="flex flex-wrap items-center justify-between gap-2 sm:gap-3">
 <div className="min-w-0 flex-1">
 <div className="flex items-center gap-2">
 {fileInfo && (
 <FileCode className={`h-3.5 w-3.5 shrink-0 ${fileInfo.color}`} />
 )}
 <h3 className="truncate font-display text-data font-semibold text-foreground">
 {file.name}
 </h3>
 <div className="flex items-center gap-1.5">
 {isDirty && (
 <motion.span
 initial={{ opacity: 0, scale: 0.8 }}
 animate={{ opacity: 1, scale: 1 }}
 className="inline-flex items-center gap-1 rounded-sm bg-warning/10 px-1.5 py-0.5 text-micro font-medium text-warning"
 >
 <Circle className="h-1.5 w-1.5 fill-warning" />
 {t('files.editor.unsaved')}
 </motion.span>
 )}
 {isSuspended && (
 <span className="rounded-sm bg-danger/10 px-1.5 py-0.5 text-micro font-medium text-danger">
 {t('common:status.suspended')}
 </span>
 )}
 </div>
 </div>
 <p className="mt-0.5 ml-5.5 truncate font-mono text-micro tabular-nums text-muted-foreground">
 {file.path}
 </p>
 </div>
 <div className="flex items-center gap-1 sm:gap-2">
 {/* Rendered / source switch, Markdown only. */}
 {isMarkdown && (
 <div className="flex items-center rounded-sm border border-border/60" role="group" aria-label={t('files.editor.viewMode')}>
 <button
 type="button"
 aria-pressed={markdownView === 'preview'}
 onClick={() => {
 if (file) setMarkdownChoice({ path: file.path, view: 'preview' });
 }}
 className={`flex h-7 items-center gap-1.5 rounded-l-sm px-2 text-mini font-medium transition-colors disabled:opacity-50 ${
 markdownView === 'preview' ? 'bg-surface-2 text-foreground' : 'text-muted-foreground hover:bg-surface-1/40 hover:text-foreground'
 }`}
 title={t('files.editor.previewTitle')}
 disabled={isLoading}
 >
 <Eye className="h-3.5 w-3.5" />
 <span className="hidden sm:inline">{t('files.editor.preview')}</span>
 </button>
 <button
 type="button"
 aria-pressed={markdownView === 'source'}
 onClick={() => {
 if (file) setMarkdownChoice({ path: file.path, view: 'source' });
 }}
 className={`flex h-7 items-center gap-1.5 rounded-r-sm border-l border-border/60 px-2 text-mini font-medium transition-colors disabled:opacity-50 ${
 markdownView === 'source' ? 'bg-surface-2 text-foreground' : 'text-muted-foreground hover:bg-surface-1/40 hover:text-foreground'
 }`}
 title={t('files.editor.sourceTitle')}
 disabled={isLoading}
 >
 <FileCode className="h-3.5 w-3.5" />
 <span className="hidden sm:inline">{t('files.editor.source')}</span>
 </button>
 </div>
 )}
 {/* File-to-file navigation, so two configs can be compared without
     closing (and re-finding) the first one. */}
 <div className="flex items-center rounded-sm border border-border/60">
 <button
 type="button"
 className="flex h-7 w-7 items-center justify-center rounded-l-sm text-muted-foreground transition-colors hover:bg-surface-1/40 hover:text-foreground disabled:opacity-40"
 onClick={() => navigateTo(onPrevious!)}
 disabled={!onPrevious || isLoading}
 aria-label={t('files.editor.previousFile')}
 title={previousName ? t('files.editor.previousFileNamed', { name: previousName }) : t('files.editor.previousFile')}
 >
 <ChevronLeft className="h-4 w-4" />
 </button>
 <button
 type="button"
 className="flex h-7 w-7 items-center justify-center rounded-r-sm border-l border-border/60 text-muted-foreground transition-colors hover:bg-surface-1/40 hover:text-foreground disabled:opacity-40"
 onClick={() => navigateTo(onNext!)}
 disabled={!onNext || isLoading}
 aria-label={t('files.editor.nextFile')}
 title={nextName ? t('files.editor.nextFileNamed', { name: nextName }) : t('files.editor.nextFile')}
 >
 <ChevronRight className="h-4 w-4" />
 </button>
 </div>
 <button
 type="button"
 className={btnSecondary}
 onClick={onReset}
 disabled={!isDirty || isSaving || isLoading || isSuspended}
 title={t('files.editor.revertTitle')}
 >
 <RotateCcw className="h-3.5 w-3.5" />
 <span className="hidden sm:inline">{t('files.editor.revert')}</span>
 </button>
 {onDownload && (
 <button
 type="button"
 className={btnSecondary}
 onClick={onDownload}
 disabled={isSaving || isLoading}
 title={t('files.editor.downloadTitle')}
 >
 <Download className="h-3.5 w-3.5" />
 <span className="hidden sm:inline">{t('common:actions.download')}</span>
 </button>
 )}
 <button
 type="button"
 className={btnPrimary}
 onClick={onSave}
 disabled={!isDirty || isSaving || isLoading || isSuspended}
 title={t('files.editor.saveTitle')}
 >
 <Save className="h-3.5 w-3.5" />
 <span className="hidden sm:inline">{t('common:actions.save')}</span>
 </button>
 <button
 type="button"
 className="flex h-7 w-7 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-1/40 hover:text-foreground"
 onClick={handleClose}
 title={t('common:actions.close')}
 >
 <X className="h-4 w-4" />
 </button>
 </div>
 </div>

 {/* Editor */}
 <div className="min-h-0 flex-1 overflow-hidden rounded-sm border border-border/60">
 {isLoading ? (
 <div className="flex h-full items-center justify-center text-mini text-muted-foreground">
 <div className="flex flex-col items-center gap-2">
 <div className="h-6 w-6 animate-spin rounded-full border-2 border-primary border-t-transparent" />
 {t('files.editor.loadingContents')}
 </div>
 </div>
 ) : isMarkdown && markdownView === 'preview' ? (
 // The preview follows the buffer, so unsaved edits render live and the
 // Save / Revert buttons above keep working exactly as in the editor.
 <MarkdownPreview source={file.content} className="h-full" />
 ) : (
 <Suspense
 fallback={
 <div className="flex h-full items-center justify-center text-mini text-muted-foreground">
 <div className="flex flex-col items-center gap-2">
 <div className="h-6 w-6 animate-spin rounded-full border-2 border-primary border-t-transparent" />
 {t('files.editor.loadingEditor')}
 </div>
 </div>
 }
 >
 <Editor
 height="100%"
 theme={monacoTheme}
 language={language}
 value={file.content}
 onChange={(value) => onChange(value ?? '')}
 options={{
 minimap: { enabled: false },
 fontSize: 13,
 fontFamily: "'JetBrains Mono', 'Fira Code', monospace",
 scrollBeyondLastLine: false,
 wordWrap: 'on',
 padding: { top: 12 },
 lineNumbers: 'on',
 renderLineHighlight: 'line',
 bracketPairColorization: { enabled: true },
 automaticLayout: true,
 overviewRulerLanes: 0,
 renderWhitespace: 'selection',
 }}
 />
 </Suspense>
 )}
 </div>
 {closeConfirmDialog}
 </div>
 );
}

export default FileEditor;
