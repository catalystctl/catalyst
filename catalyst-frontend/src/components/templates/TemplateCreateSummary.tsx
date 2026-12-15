import { useTranslation } from 'react-i18next';
import { BracketLabel } from '../deck/primitives';

function SummaryRow({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-2 border-b border-border/70 px-3 py-2 last:border-b-0">
      <span className="shrink-0 text-micro text-muted-foreground">{label}</span>
      <span className="flex min-w-0 items-center justify-end">{children}</span>
    </div>
  );
}

export default function TemplateCreateSummary({
  name,
  description,
  selectedNest,
  image,
  validImageOptions,
  definedVariables,
  parsedPorts,
  runtimePolicy,
}: {
  name: string;
  description: string;
  selectedNest: { name: string; icon?: string | null } | null | undefined;
  image: string;
  validImageOptions: unknown[];
  definedVariables: unknown[];
  parsedPorts: number[];
  runtimePolicy: {
    javaMemory: { enabled: boolean };
    eula: { enabled: boolean };
    steamcmd: { retryOnSelfUpdate: boolean; maxAttempts: number };
    steamCompat: { implicitDefaults: boolean };
  };
}) {
  const { t } = useTranslation('templates');
  return (
 <aside className="min-w-0 space-y-3 overflow-y-auto border-t border-border/70 bg-surface-1/40 p-4 lg:border-l lg:border-t-0">
 <BracketLabel tone="muted">{t('details.title')}</BracketLabel>

 <div className="overflow-hidden rounded-sm border border-border bg-card">
 <div className="border-b border-border/70 px-3 py-2.5">
 <span className="block truncate text-data font-semibold text-foreground">
 {name.trim() || '—'}
 </span>
 <p className="mt-1 line-clamp-2 text-micro text-muted-foreground">
 {description.trim() || '—'}
 </p>
 </div>

 <SummaryRow label={t('form.nestOptional')}>
 {selectedNest ? (
 <span className="flex min-w-0 items-center gap-2">
 {selectedNest.icon ? (
 <img
 src={selectedNest.icon}
 alt=""
 className="h-4 w-4 rounded-sm object-cover"
 />
 ) : (
 <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-sm bg-surface-2 font-display text-micro font-semibold text-muted-foreground">
 {selectedNest.name.slice(0, 2)}
 </span>
 )}
 <span className="truncate text-micro text-foreground">{selectedNest.name}</span>
 </span>
 ) : (
 <span className="text-micro text-muted-foreground">{t('state.notAvailable')}</span>
 )}
 </SummaryRow>

 <SummaryRow label={t('details.runtime')}>
 <span className="truncate text-micro text-foreground">
 {image.trim() || '—'}
 </span>
 </SummaryRow>

 <SummaryRow label={t('details.imageVariants')}>
 <span className="text-micro text-foreground">
 {validImageOptions.length ? validImageOptions.length : '—'}
 </span>
 </SummaryRow>

 <SummaryRow label={t('details.variables')}>
 <span className="text-micro text-foreground">
 {definedVariables.length ? definedVariables.length : '—'}
 </span>
 </SummaryRow>

 <SummaryRow label={t('details.ports')}>
 <span className="truncate text-micro text-foreground">
 {parsedPorts.length ? parsedPorts.join(', ') : '—'}
 </span>
 </SummaryRow>
 </div>

 {/* ── Effective runtime behavior (#433): read-only, so the author sees
 the optional agent behavior this template selects before creating it. ── */}
 <div className="overflow-hidden rounded-sm border border-border bg-card">
 <div className="border-b border-border/70 px-3 py-2.5">
 <span className="block text-data font-semibold text-foreground">
 {t('create.runtimeBehaviourTitle')}
 </span>
 <p className="mt-1 text-micro text-muted-foreground">
 {t('create.runtimeBehaviourHint')}
 </p>
 </div>

 <SummaryRow label={t('create.runtimeJavaMemory')}>
 <span className="text-micro text-foreground">
 {runtimePolicy.javaMemory.enabled ? t('create.runtimeOn') : t('create.runtimeOff')}
 </span>
 </SummaryRow>

 <SummaryRow label={t('create.runtimeEula')}>
 <span className="text-micro text-foreground">
 {runtimePolicy.eula.enabled ? t('create.runtimeOn') : t('create.runtimeOff')}
 </span>
 </SummaryRow>

 <SummaryRow label={t('create.runtimeSteamcmd')}>
 <span className="text-micro text-foreground">
 {runtimePolicy.steamcmd.retryOnSelfUpdate
 ? t('create.runtimeAttempts', { max: runtimePolicy.steamcmd.maxAttempts })
 : t('create.runtimeOff')}
 </span>
 </SummaryRow>

 <SummaryRow label={t('create.runtimeSteamCompat')}>
 <span className="text-micro text-foreground">
 {runtimePolicy.steamCompat.implicitDefaults
 ? t('create.runtimeOn')
 : t('create.runtimeOff')}
 </span>
 </SummaryRow>
 </div>
 </aside>
  );
}
