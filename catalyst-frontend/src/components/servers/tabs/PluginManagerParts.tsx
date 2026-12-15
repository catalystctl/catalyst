import { useTranslation } from 'react-i18next';
import { useState } from 'react';
import { ChevronLeft, Download, Loader2 } from 'lucide-react';
import { motion } from 'motion/react';
import { formatNumber } from '@/i18n/format';
import { normalizeVersionId, normalizeVersionLabel, isStableRelease } from '../../../utils/modManagerUtils';
import { Button } from '../../../components/ui/button';
import { Skeleton } from '../../../components/ui/skeleton';

export function ResultThumb({ src, fallbackLabel }: { src?: string; fallbackLabel: string }) {
  const [failed, setFailed] = useState(false);
  if (!src || failed) {
    return (
      <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-sm border border-border/50 bg-surface-2 text-mini font-semibold text-muted-foreground">
        {fallbackLabel || 'PL'}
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

// ── Version Selector Popover ──

export function VersionSelector({
 versionOptions,
 selectedVersion,
 onVersionChange,
 isLoading,
 isError,
 onInstall,
 isInstalling,
 gameVersionLabel,
 exactMatch,
 rawCount,
}: {
 versionOptions: any[];
 selectedVersion: string;
 onVersionChange: (id: string) => void;
 isLoading: boolean;
 isError: boolean;
 onInstall: () => void;
 isInstalling: boolean;
 gameVersionLabel?: string;
 exactMatch: boolean;
 rawCount: number;
}) {
 const { t } = useTranslation('server-tabs');
 const filterNote = (() => {
  if (!gameVersionLabel) return '';
  if (exactMatch)
   return t('tabs.plugins.versionCountFor', {
    formatted: formatNumber(versionOptions.length),
    version: gameVersionLabel,
   });
  if (versionOptions.length > 0)
   return t('tabs.plugins.versionFilterNote', { version: gameVersionLabel });
  return '';
 })();

 return (
 // Clicks inside the selector (opening the <select> dropdown, pressing
 // Install) must not bubble to the card, whose onClick toggles selection
 // and would unmount this panel mid-interaction.
 <div onClick={(event) => event.stopPropagation()}>
   <motion.div
    initial={{ height: 0, opacity: 0 }}
    animate={{ height: 'auto', opacity: 1 }}
    exit={{ height: 0, opacity: 0 }}
    transition={{ duration: 0.2, ease: 'easeInOut' }}
    className="overflow-hidden"
   >
    <div className="mt-3 space-y-2 border-t border-border/50 pt-3">
     <div className="flex items-center justify-between gap-2">
      <label className="type-overline">
       {t('tabs.plugins.versionLabel')}
      </label>
      {filterNote && (
       <span className="truncate text-micro text-muted-foreground">
        {filterNote}
       </span>
      )}
     </div>
     {isError && (
      <p className="text-mini text-danger">{t('tabs.plugins.versionsFailed')}</p>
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
          {isLoading ? t('common:actions.loading') : t('tabs.plugins.selectVersion')}
         </option>
         {versionOptions.map((version: any) => {
          const vid = normalizeVersionId(version);
          const rawLabel = normalizeVersionLabel(version);
          const vlabel =
            typeof rawLabel === 'string' ? rawLabel : String(rawLabel ?? '');
          if (!vid) return null;
          const stabilitySuffix = isStableRelease(version)
           ? ''
           : t('tabs.plugins.preRelease');
          return (
           <option key={vid} value={String(vid)}>
            {vlabel}
            {stabilitySuffix}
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
        {isInstalling ? t('tabs.plugins.installing') : t('tabs.plugins.install')}
       </Button>
      </div>
     )}
     {!isError && !isLoading && versionOptions.length === 0 && rawCount === 0 && (
      <p className="type-meta">
       {t('tabs.plugins.noVersions')}
      </p>
     )}
    </div>
   </motion.div>
  </div>
 );
}

// Stable empty fallback — inline `?? []` recreates identity every render and
// infinite-loops the React 19 prev-state sync below when providers are missing.
