import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { Check, Info, Shield, X } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { cn } from '@/lib/utils';
import { roleLabel } from '@/utils/constants';

import type {
  EffectiveAccessCardProps,
  EffectiveAccessRow,
  EffectiveAccessRowCollection,
  EffectiveAccessRows,
  EffectiveAccessSourceInput,
} from './types';

import { rbacPermissionLabel } from './permissionLabels';

export type {
  EffectiveAccessCardProps,
  EffectiveAccessRow,
  EffectiveAccessRowCollection,
  EffectiveAccessRows,
  EffectiveAccessSource,
  EffectiveAccessSourceInput,
} from './types';

type SectionKind = 'panel' | 'node' | 'server';

function asRows(collection: EffectiveAccessRowCollection | undefined): EffectiveAccessRow[] {
  if (!collection) return [];
  return Array.isArray(collection) ? [...collection] : [collection as EffectiveAccessRow];
}

function sourceLabel(source: EffectiveAccessSourceInput, t: TFunction<'admin-access'>): string {
  if (typeof source === 'string') return source;
  const supplied = source.label ?? source.name ?? source.title;
  if (supplied) return supplied;

  // Kind is authoritative: a personal role still has a roleName, but it must
  // not be presented as an assignable role source.
  if (source.kind === 'direct') {
    return (source.migratedFrom?.length ?? 0) > 0
      ? t('rbac.effective.sources.directMigrated', {
          roles: source.migratedFrom?.join(' + ') ?? '',
        })
      : t('rbac.effective.sources.direct');
  }
  if (source.kind === 'superuser') return t('rbac.effective.sources.superuser');
  if (source.kind === 'owner') return t('rbac.effective.sources.owner');
  if (source.kind === 'role' && source.roleName) {
    return t('rbac.effective.roleSource', { role: roleLabel(t, source.roleName) });
  }
  if (source.kind === 'node-assignment') {
    return source.roleName
      ? t('rbac.effective.sources.nodeAssignmentRole', { role: roleLabel(t, source.roleName) })
      : t('rbac.effective.sources.nodeAssignment');
  }
  if (source.detail) return source.detail;
  if (source.roleName)
    return t('rbac.effective.roleSource', { role: roleLabel(t, source.roleName) });

  switch (source.kind) {
    case 'role':
      return t('rbac.effective.sources.role');
    case 'share':
      return t('rbac.effective.sources.share');
    case 'legacy':
      return t('rbac.effective.sources.legacy');
    case 'api-key':
      return t('rbac.effective.sources.apiKey');
    default:
      return t('rbac.effective.sources.unknown');
  }
}

function rowLabel(row: EffectiveAccessRow, t: TFunction<'admin-access'>): string {
  if (row.label ?? row.name) return row.label ?? row.name ?? '';
  if (row.permission) return rbacPermissionLabel(t, row.permission);
  return row.target ?? t('rbac.effective.unnamedRow');
}

function rowsFor(props: EffectiveAccessCardProps, section: SectionKind): EffectiveAccessRow[] {
  const nested = props.rows ?? props.effective;
  const nestedRows: EffectiveAccessRows | undefined = nested;
  if (section === 'panel') {
    return asRows(props.panelRows ?? props.panel ?? nestedRows?.panel);
  }
  if (section === 'node') {
    return asRows(
      props.nodeRows ?? props.node ?? props.nodes ?? nestedRows?.node ?? nestedRows?.nodes,
    );
  }
  return asRows(
    props.serverRows ?? props.server ?? props.servers ?? nestedRows?.server ?? nestedRows?.servers,
  );
}

function sectionLabel(t: TFunction<'admin-access'>, section: SectionKind): string {
  switch (section) {
    case 'panel':
      return t('rbac.sections.panel');
    case 'node':
      return t('rbac.sections.nodes');
    case 'server':
      return t('rbac.sections.servers');
  }
}

function noAccessLabel(t: TFunction<'admin-access'>, section: SectionKind): string {
  switch (section) {
    case 'panel':
      return t('rbac.effective.noPanelAccess');
    case 'node':
      return t('rbac.effective.noNodeAccess');
    case 'server':
      return t('rbac.effective.noServerAccess');
  }
}

function EffectiveRow({
  row,
  section,
  index,
  t,
}: {
  row: EffectiveAccessRow;
  section: SectionKind;
  index: number;
  t: TFunction<'admin-access'>;
}) {
  const sources =
    row.sources === undefined ? [] : Array.isArray(row.sources) ? row.sources : [row.sources];
  const label = rowLabel(row, t);
  return (
    <li
      className="rounded-sm border border-border/60 bg-surface-1/20 px-3 py-2"
      data-testid={`effective-${section}-${row.allowed ? 'row' : 'denied-row'}-${index}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <span className="block break-words text-mini font-medium text-foreground">{label}</span>
          {row.level && <span className="block text-micro text-muted-foreground">{row.level}</span>}
        </div>
        <Badge variant={row.allowed ? 'success' : 'secondary'} className="shrink-0 gap-1">
          {row.allowed ? (
            <Check className="h-3 w-3" aria-hidden="true" />
          ) : (
            <X className="h-3 w-3" aria-hidden="true" />
          )}
          {row.allowed ? t('rbac.effective.allowed') : t('rbac.effective.notAllowed')}
        </Badge>
      </div>
      {row.description && (
        <p className="mt-1 text-micro text-muted-foreground">{row.description}</p>
      )}
      {row.allowed && (
        <div className="mt-2 text-micro">
          <span className="font-medium text-foreground">{t('rbac.effective.sourcesLabel')}</span>
          {sources.length > 0 ? (
            <ul
              className="mt-1 space-y-1"
              aria-label={t('rbac.effective.sourcesFor', { row: label })}
            >
              {sources.map((source, sourceIndex) => (
                <li
                  key={`${sourceIndex}-${sourceLabel(source, t)}`}
                  className="flex items-start gap-1.5 text-muted-foreground"
                >
                  <span
                    aria-hidden="true"
                    className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-primary"
                  />
                  <span>{sourceLabel(source, t)}</span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-1 text-muted-foreground">{t('rbac.effective.noSources')}</p>
          )}
        </div>
      )}
    </li>
  );
}

/** Read-only explanation of effective panel, node, and server access. */
export function EffectiveAccessCard(props: EffectiveAccessCardProps) {
  const { t } = useTranslation('admin-access');
  const id = useId();
  const sections: SectionKind[] = ['panel', 'node', 'server'];
  const [expandedSections, setExpandedSections] = useState<Record<SectionKind, boolean>>({
    panel: false,
    node: false,
    server: false,
  });

  return (
    <Card className={cn('space-y-0', props.className)} data-testid="effective-access-card">
      <CardHeader>
        <div className="flex items-center gap-2">
          <Shield className="h-4 w-4 text-primary" aria-hidden="true" />
          <CardTitle className="text-mini">{t('rbac.effective.title')}</CardTitle>
        </div>
        <CardDescription>{t('rbac.effective.description')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {props.loading ? (
          <p
            className="rounded-sm border border-border/50 px-3 py-2 text-micro italic text-muted-foreground"
            data-testid="effective-access-loading"
          >
            {t('rbac.effective.loading')}
          </p>
        ) : props.unavailable ? (
          <p
            className="rounded-sm border border-border/50 px-3 py-2 text-micro italic text-muted-foreground"
            data-testid="effective-access-unavailable"
          >
            {t('rbac.effective.unavailable')}
          </p>
        ) : (
          <>
            {sections.map((section) => {
              const rows = rowsFor(props, section);
              const allowedRows = rows.filter((row) => row.allowed);
              const deniedRows = rows.filter((row) => !row.allowed);
              const deniedExpanded = expandedSections[section];
              const headingId = `${id}-${section}-heading`;
              const deniedRegionId = `${id}-${section}-denied`;
              return (
                <section
                  key={section}
                  aria-labelledby={headingId}
                  data-testid={`effective-${section}-section`}
                >
                  <h3 id={headingId} className="mb-2 text-micro font-semibold text-foreground">
                    {sectionLabel(t, section)}
                  </h3>
                  {allowedRows.length === 0 ? (
                    <p className="rounded-sm border border-border/50 px-3 py-2 text-micro italic text-muted-foreground">
                      {noAccessLabel(t, section)}
                    </p>
                  ) : (
                    <ul className="space-y-2">
                      {allowedRows.map((row, index) => (
                        <EffectiveRow
                          key={row.id ?? `${section}-${index}`}
                          row={row}
                          section={section}
                          index={index}
                          t={t}
                        />
                      ))}
                    </ul>
                  )}
                  {deniedRows.length > 0 && (
                    <div className="mt-2">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="h-6 px-2 text-micro"
                        aria-expanded={deniedExpanded}
                        aria-controls={deniedRegionId}
                        data-testid={`effective-${section}-denied-toggle`}
                        onClick={() =>
                          setExpandedSections((current) => ({
                            ...current,
                            [section]: !current[section],
                          }))
                        }
                      >
                        {deniedExpanded
                          ? t('rbac.effective.hideDenied', { count: deniedRows.length })
                          : t('rbac.effective.showDenied', { count: deniedRows.length })}
                      </Button>
                      {deniedExpanded && (
                        <ul id={deniedRegionId} className="mt-2 space-y-2">
                          {deniedRows.map((row, index) => (
                            <EffectiveRow
                              key={row.id ?? `${section}-denied-${index}`}
                              row={row}
                              section={section}
                              index={index}
                              t={t}
                            />
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </section>
              );
            })}
            <p className="flex items-start gap-2 border-t border-border/60 pt-3 text-micro text-muted-foreground">
              <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              <span>{t('rbac.effective.readOnlyNote')}</span>
            </p>
          </>
        )}
      </CardContent>
    </Card>
  );
}

export default EffectiveAccessCard;
