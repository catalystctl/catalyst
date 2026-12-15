import { useTranslation } from 'react-i18next';
import { useState } from 'react';
import { ChevronLeft, Download, Loader2, Package } from 'lucide-react';
import { motion } from 'motion/react';
import { normalizeVersionId, normalizeVersionLabel } from '../../../utils/modManagerUtils';
import { Button } from '../../../components/ui/button';
import { Skeleton } from '../../../components/ui/skeleton';

export function ResultThumb({ src }: { src?: string }) {
  const [failed, setFailed] = useState(false);
  if (!src || failed) {
    return (
      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-sm border border-border/50 bg-surface-2 text-muted-foreground">
        <Package className="h-4 w-4" />
      </div>
    );
  }
  return (
    <img
      src={src}
      alt=""
      loading="lazy"
      onError={() => setFailed(true)}
      className="h-8 w-8 shrink-0 rounded-sm border border-border/50 object-cover"
    />
  );
}

export function BrowseSkeleton() {
 return (
 <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
 {Array.from({ length: 6 }).map((_, i) => (
 <div
 key={i}
 className="rounded-sm border border-border/50 bg-card p-3"
 >
 <div className="flex gap-3">
 <Skeleton className="h-11 w-11 rounded-sm" />
 <div className="flex-1 space-y-2">
 <Skeleton className="h-4 w-3/5 rounded" />
 <Skeleton className="h-3 w-full rounded" />
 <Skeleton className="h-3 w-20 rounded" />
 </div>
 </div>
 </div>
 ))}
 </div>
 );
}

// ── Version Selector ──

export function VersionSelector({
 versionOptions,
 selectedVersion,
 onVersionChange,
 isLoading,
 isError,
 onInstall,
 isInstalling,
}: {
 versionOptions: any[];
 selectedVersion: string;
 onVersionChange: (id: string) => void;
 isLoading: boolean;
 isError: boolean;
 onInstall: () => void;
 isInstalling: boolean;
}) {
 const { t } = useTranslation('server-tabs');
 return (
 <motion.div
 initial={{ height: 0, opacity: 0 }}
 animate={{ height: 'auto', opacity: 1 }}
 exit={{ height: 0, opacity: 0 }}
 transition={{ duration: 0.2, ease: 'easeInOut' }}
 className="overflow-hidden"
 >
 <div className="mt-3 space-y-2 border-t border-border/50 pt-3">
 <label className="type-overline">
 {t('tabs.mods.versionLabel')}
 </label>
 {isError && (
 <p className="text-mini text-danger">{t('tabs.mods.versionsFailed')}</p>
 )}
 {isError && versionOptions.length === 0 ? null : (
 <div className="flex items-end gap-2">
 <div className="relative flex-1">
 <select
 className="h-7 w-full appearance-none rounded-sm border border-border/60 bg-background/40 px-2 pr-8 text-mini text-foreground outline-none transition-colors focus:border-primary focus:ring-1 focus:ring-primary/40"
 value={selectedVersion}
 onChange={(event) => onVersionChange(event.target.value)}
 disabled={isLoading}
 >
 <option value="">
 {isLoading ? t('common:actions.loading') : t('tabs.mods.selectVersion')}
 </option>
 {versionOptions.map((version: any) => {
 const vid = normalizeVersionId(version);
 const vlabel = normalizeVersionLabel(version);
 if (!vid) return null;
 return (
 <option key={vid} value={String(vid)}>
 {vlabel}
 </option>
 );
 })}
 </select>
 <ChevronLeft className="pointer-events-none absolute right-2.5 top-1/2 h-3.5 w-3.5 -rotate-90 text-muted-foreground" />
 </div>
 <Button
 size="sm"
 disabled={!selectedVersion || isInstalling}
 onClick={onInstall}
 className="gap-1.5"
 >
 {isInstalling ? (
 <Loader2 className="h-3.5 w-3.5 animate-spin" />
 ) : (
 <Download className="h-3.5 w-3.5" />
 )}
 {isInstalling ? t('tabs.mods.installing') : t('tabs.mods.install')}
 </Button>
 </div>
 )}
 </div>
 </motion.div>
 );
}
