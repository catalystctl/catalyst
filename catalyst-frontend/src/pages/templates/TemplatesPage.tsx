import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useVirtualizer } from '@tanstack/react-virtual';

/** Fixed height of the sticky "Select all" header (matches h-[30px]). */
const LIST_HEADER_HEIGHT = 30;
import { qk } from '@/lib/queryKeys';
import { queryClient } from '@/lib/queryClient';
import {
  FileCode,
  Search,
  Filter,
  ArrowUpDown,
  Trash2,
  MoreHorizontal,
  ExternalLink,
  Cpu,
  HardDrive,
  X,
  FolderOpen,
} from 'lucide-react';
import { useTemplate, useTemplates } from '../../hooks/useTemplates';
import TemplateCreateModal from '../../components/templates/TemplateCreateModal';
import TemplateEditModal from '../../components/templates/TemplateEditModal';
import NestsManagerModal from '../../components/templates/NestsManagerModal';
import TabLoadingState from '../../components/servers/tabs/TabLoadingState';
import { DataList, DataListHeader } from '../../components/shared/DataList';
import { useRowSelection } from '../../components/shared/useRowSelection';
import ConfirmDialog from '../../components/shared/ConfirmDialog';
import EmptyState from '../../components/shared/EmptyState';
import { BracketLabel, Segmented } from '../../components/deck/primitives';
import { Button } from '../../components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../components/ui/select';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu';
import { useEffectiveAccess } from '../../hooks/useEffectiveAccess';
import { templatesApi } from '../../services/api/templates';
import { nestsApi } from '../../services/api/nests';
import { notifyError, notifySuccess } from '../../utils/notify';
import { cn } from '@/lib/utils';
import type { Template, Nest } from '../../types/template';

/**
 * One grid template shared by the select-all strip and every row.
 *   base : checkbox · identity · actions
 *   lg   : checkbox · identity · cpu · memory · actions
 */
const TEMPLATE_GRID =
  'grid grid-cols-[1.5rem_minmax(0,1fr)_4.5rem] items-center gap-x-3 gap-y-1 ' +
  'lg:grid-cols-[1.5rem_minmax(0,1fr)_5rem_5.5rem_5.5rem]';

// ── Template Row ──
const TemplateRow = memo(function TemplateRow({
  template,
  isSelected,
  canWrite,
  canUpdate,
  canDelete,
  hideHeader,
  setSelectedIds,
  setEditingTemplateId,
  handleBulkDelete,
  deletePending,
}: {
  template: Template;
  isSelected: boolean;
  canWrite: boolean;
  canUpdate: boolean;
  canDelete: boolean;
  hideHeader?: boolean;
  setSelectedIds: React.Dispatch<React.SetStateAction<string[]>>;
  setEditingTemplateId: (id: string) => void;
  handleBulkDelete: (ids: string[], label: string) => void;
  deletePending: boolean;
}) {
  const { t } = useTranslation('templates');
  const iconUrl = template.features?.iconUrl;
  const description = template.description?.trim() || t('card.noDescription');
  const memory =
    template.allocatedMemoryMb >= 1024
      ? `${(template.allocatedMemoryMb / 1024).toFixed(1)} GB`
      : `${template.allocatedMemoryMb} MB`;

  return (
    <div
      role="listitem"
      className={cn(
        TEMPLATE_GRID,
        'py-1.5 pl-3 pr-3 transition-colors',
        isSelected ? 'bg-primary/10' : 'hover:bg-surface-1/40',
      )}
    >
      {/* checkbox column — the spacer keeps the grid aligned when hidden */}
      {canDelete && !hideHeader ? (
        <label className="-m-2 flex cursor-pointer items-center justify-center p-2">
          <input
            type="checkbox"
            checked={isSelected}
            onChange={() =>
              setSelectedIds((prev) =>
                prev.includes(template.id)
                  ? prev.filter((id) => id !== template.id)
                  : [...prev, template.id],
              )
            }
            className="h-3.5 w-3.5 rounded-sm border-border/60 bg-background/40 text-primary"
          />
        </label>
      ) : (
        <span aria-hidden />
      )}

      {/* identity — primary column */}
      <div className="flex min-w-0 items-center gap-2">
        {iconUrl ? (
          <img
            src={iconUrl}
            alt=""
            className="h-5 w-5 shrink-0 rounded-sm border border-border/50 object-cover"
          />
        ) : (
          <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-sm border border-border/50 font-display text-micro font-semibold text-muted-foreground">
            {template.name.slice(0, 2).toUpperCase()}
          </span>
        )}
        <div className="flex min-w-0 flex-col leading-tight">
          <span className="flex min-w-0 items-baseline gap-2">
            <Link
              to={`/admin/templates/${template.id}`}
              title={template.name}
              className="-my-1.5 truncate py-1.5 font-display text-data font-semibold tracking-tight text-foreground hover:text-primary"
            >
              {template.name}
            </Link>
            <Segmented muted className="hidden shrink-0 sm:inline">v{template.version}</Segmented>
          </span>
          <span className="flex min-w-0 items-center gap-2 text-micro text-muted-foreground">
            <span className="truncate" title={template.author}>{template.author}</span>
            <span aria-hidden>·</span>
            <span className="truncate font-mono tabular-nums opacity-70" title={template.defaultImage || template.image}>
              {template.defaultImage || template.image}
            </span>
            <span className="hidden truncate md:inline" title={description}>{description}</span>
            <span className="hidden shrink-0 lg:inline">
              {t('page.variablesCount', { count: template.variablesCount ?? template.variables?.length ?? 0 })}
            </span>
          </span>
        </div>
      </div>

      {/* cpu */}
      <span className="hidden flex-col items-end leading-tight lg:flex">
        <Segmented className="flex items-center gap-1">
          <Cpu className="h-3 w-3 text-muted-foreground/60" />
          {template.allocatedCpuCores}
        </Segmented>
        <span className="type-overline">{t('page.cores')}</span>
      </span>

      {/* memory */}
      <span className="hidden flex-col items-end leading-tight lg:flex">
        <Segmented className="flex items-center gap-1">
          <HardDrive className="h-3 w-3 text-muted-foreground/60" />
          {memory}
        </Segmented>
        <span className="type-overline">{t('page.memory')}</span>
      </span>

      {/* actions */}
      <span className="flex shrink-0 items-center justify-end gap-1">
        <Link
          to={`/admin/templates/${template.id}`}
          title={t('actions.view')}
          aria-label={t('actions.view')}
          className="flex h-8 w-8 items-center justify-center rounded-sm border border-border/60 text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
        >
          <ExternalLink className="h-3.5 w-3.5" />
        </Link>

        {canWrite && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                className="flex h-8 w-8 items-center justify-center rounded-sm text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground"
                title={t('common:actions.more')}
              >
                <MoreHorizontal className="h-3.5 w-3.5" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem asChild>
                <Link to={`/admin/templates/${template.id}`} className="gap-2 text-mini">
                  <ExternalLink className="h-3.5 w-3.5" />
                  {t('actions.view')}
                </Link>
              </DropdownMenuItem>
              {canUpdate && (
              <DropdownMenuItem
                onClick={() => setEditingTemplateId(template.id)}
                className="gap-2 text-mini"
              >
                <FileCode className="h-3.5 w-3.5" />
                {t('common:actions.edit')}
              </DropdownMenuItem>
              )}
              {canUpdate && canDelete && <DropdownMenuSeparator />}
              {canDelete && (
              <DropdownMenuItem
                onClick={() => handleBulkDelete([template.id], template.name)}
                disabled={deletePending}
                className="gap-2 text-mini text-danger"
              >
                <Trash2 className="h-3.5 w-3.5" />
                {t('common:actions.delete')}
              </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </span>
    </div>
  );
});

/**
 * A single virtualised row (or section header).
 *
 * The list re-renders on every scroll step, so the whole item tree — including
 * each section's select-all control — lives here behind `memo`. Props are all
 * primitives or identities that hold steady while scrolling, so React skips
 * re-rendering the rows that did not change instead of rebuilding ~50 rows'
 * worth of elements per frame (which profiling showed was the bulk of the jank).
 */
type ListItem =
  | { kind: 'header'; key: string; nest: Nest | null; templates: Template[] }
  | { kind: 'row'; key: string; template: Template };

const VirtualItem = memo(function VirtualItem({
  item,
  index,
  start,
  selectedIds,
  canWrite,
  canUpdate,
  canDelete,
  hideHeader,
  setSelectedIds,
  setEditingTemplateId,
  handleBulkDelete,
  deletePending,
}: {
  item: ListItem;
  index: number;
  start: number;
  selectedIds: string[];
  canWrite?: boolean;
  canUpdate?: boolean;
  canDelete?: boolean;
  hideHeader?: boolean;
  setSelectedIds: React.Dispatch<React.SetStateAction<string[]>>;
  setEditingTemplateId: (id: string | null) => void;
  handleBulkDelete: (templateIds: string[], label: string) => void;
  deletePending: boolean;
}) {
  const { t } = useTranslation('templates');

  return (
    <div
      data-index={index}
      role={item.kind === 'header' ? 'listitem' : 'presentation'}
      className="border-b border-border/40"
      style={{
        position: 'absolute',
        top: 0,
        left: 0,
        width: '100%',
        transform: `translateY(${start}px)`,
        // Keep each row's layout/paint self-contained so mounting one cannot
        // invalidate its neighbours.
        contain: 'layout paint',
      }}
    >
      {item.kind === 'header' ? (
        <NestSectionHeader
          nest={item.nest}
          count={item.templates.length}
          trailing={
            canDelete && !hideHeader ? (
              <label className="ml-auto -my-2 flex cursor-pointer items-center gap-2 py-2 text-micro text-muted-foreground">
                <input
                  type="checkbox"
                  checked={
                    item.templates.length > 0 &&
                    item.templates.every((tpl) => selectedIds.includes(tpl.id))
                  }
                  onChange={() =>
                    setSelectedIds((prev) => {
                      const groupIds = item.templates.map((tpl) => tpl.id);
                      if (groupIds.every((id) => prev.includes(id))) {
                        return prev.filter((id) => !groupIds.includes(id));
                      }
                      return Array.from(new Set([...prev, ...groupIds]));
                    })
                  }
                  className="h-3.5 w-3.5 rounded-sm border-border/60 bg-background/40 text-primary"
                />
                <span className="type-overline">{t('page.selectAllInSection')}</span>
              </label>
            ) : undefined
          }
        />
      ) : (
        <TemplateRow
          template={item.template}
          isSelected={selectedIds.includes(item.template.id)}
          canWrite={Boolean(canWrite)}
          canUpdate={Boolean(canUpdate)}
          canDelete={Boolean(canDelete)}
          hideHeader={Boolean(hideHeader)}
          setSelectedIds={setSelectedIds}
          setEditingTemplateId={setEditingTemplateId}
          handleBulkDelete={handleBulkDelete}
          deletePending={deletePending}
        />
      )}
    </div>
  );
});

// ── Nest Section Header ──
function NestSectionHeader({
  nest,
  count,
  trailing,
}: {
  nest: Nest | null;
  count: number;
  trailing?: React.ReactNode;
}) {
  const { t } = useTranslation('templates');
  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-border/50 bg-surface-1/40 px-3 py-1.5">
      <BracketLabel tone="muted">{nest ? nest.name : t('page.ungrouped')}</BracketLabel>
      <Segmented muted className="text-micro">
        {t('page.templateCount', { count })}
      </Segmented>
      {nest?.description && (
        <span className="type-meta hidden truncate sm:inline">
          {nest.description}
        </span>
      )}
      {trailing}
    </div>
  );
}

/** Nest filter tab — the deck's active marker is the magenta underline. */
function NestTab({
  active,
  onClick,
  label,
  count,
  icon,
}: {
  active: boolean;
  onClick: () => void;
  label: React.ReactNode;
  count: number;
  icon?: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'relative flex h-7 shrink-0 items-center gap-1.5 px-2.5 text-mini transition-colors',
        active ? 'text-foreground' : 'text-muted-foreground hover:text-foreground',
      )}
    >
      {active && <span className="absolute inset-x-1 bottom-0 h-[2px] bg-primary" aria-hidden />}
      {icon}
      <span>{label}</span>
      <Segmented muted className="text-micro">{count}</Segmented>
    </button>
  );
}

function LegendCount({ label, value }: { label: string; value: number }) {
  return (
    <span className="flex items-center gap-1.5">
      <Segmented muted className="text-micro">{value}</Segmented>
      <span className="type-overline">{label}</span>
    </span>
  );
}

// ── Main Component ──
type Props = {
  hideHeader?: boolean;
};

function TemplatesPage({ hideHeader }: Props) {
  const { t } = useTranslation('templates');
  const { data: templates = [], isLoading } = useTemplates();
  const { data: nests = [] } = useQuery({
    queryKey: qk.nests(),
    queryFn: nestsApi.list,
    staleTime: 5 * 60 * 1000,
    // P1-19: nest_* admin SSE only reaches admins — slow safety poll.
    refetchInterval: 300_000,
    refetchIntervalInBackground: false,
  });

  const [search, setSearch] = useState('');
  // F19: keep the input controlled directly, defer the expensive filter/sort
  // pass so typing over a large catalog stays responsive.
  const deferredSearch = useDeferredValue(search);
  const [authorFilter, setAuthorFilter] = useState('');
  const [sort, setSort] = useState('name-asc');
  const [selectedNestId, setSelectedNestId] = useState<string | null>(null);
  const currentTemplateIds = useMemo(() => templates.map((tpl) => tpl.id), [templates]);
  // F25: shared selection hook (prunes deleted ids, select-all on the visible page).
  const {
    selectedIds,
    setSelectedIds,
    allSelected,
    toggleAll,
    toggleMany,
    clear: clearSelection,
  } = useRowSelection(currentTemplateIds);
  const [showFilters, setShowFilters] = useState(false);
  const [deleteTargets, setDeleteTargets] = useState<{
    templateIds: string[];
    label: string;
  } | null>(null);
  const [editingTemplateId, setEditingTemplateId] = useState<string | null>(null);
  const { data: editingTemplate } = useTemplate(editingTemplateId ?? undefined);
  const [nestsModalOpen, setNestsModalOpen] = useState(false);

  useEffect(() => {
    const handler = () => setNestsModalOpen(true);
    window.addEventListener('catalyst:open-nests-modal', handler);
    return () => window.removeEventListener('catalyst:open-nests-modal', handler);
  }, []);

  const { check: checkEffectiveAccess } = useEffectiveAccess();
  const canCreate = checkEffectiveAccess(['template.create'], { scope: 'panel', includeTargets: false });
  const canUpdate = checkEffectiveAccess(['template.update'], { scope: 'panel', includeTargets: false });
  const canDelete = checkEffectiveAccess(['template.delete'], { scope: 'panel', includeTargets: false });
  const canWrite = canUpdate || canDelete;
  const canManageNests = canCreate || canWrite;

  // ── Derived data ──
  const authors = useMemo(() => {
    const map = new Map<string, number>();
    for (const t of templates) {
      map.set(t.author, (map.get(t.author) || 0) + 1);
    }
    return Array.from(map.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [templates]);

  const hasActiveFilters = authorFilter || selectedNestId !== null;

  const clearFilters = () => {
    setAuthorFilter('');
    setSelectedNestId(null);
  };

  const nestMap = useMemo(() => {
    const map = new Map<string, Nest>();
    for (const n of nests) {
      map.set(n.id, n);
    }
    return map;
  }, [nests]);

  const filteredTemplates = useMemo(() => {
    let filtered = templates;
    if (deferredSearch.trim()) {
      const query = deferredSearch.trim().toLowerCase();
      filtered = filtered.filter(
        (t) =>
          t.name.toLowerCase().includes(query) ||
          t.author.toLowerCase().includes(query) ||
          t.description?.toLowerCase().includes(query),
      );
    }
    if (authorFilter) {
      filtered = filtered.filter((t) => t.author === authorFilter);
    }
    if (selectedNestId === '__ungrouped__') {
      filtered = filtered.filter((t) => !t.nestId);
    } else if (selectedNestId !== null) {
      filtered = filtered.filter((t) => t.nestId === selectedNestId);
    }
    const sorted = [...filtered];
    sorted.sort((a, b) => {
      switch (sort) {
        case 'name-desc':
          return b.name.localeCompare(a.name);
        case 'author':
          return a.author.localeCompare(b.author);
        case 'version':
          return b.version.localeCompare(a.version);
        case 'memory':
          return (b.allocatedMemoryMb ?? 0) - (a.allocatedMemoryMb ?? 0);
        case 'cpu':
          return (b.allocatedCpuCores ?? 0) - (a.allocatedCpuCores ?? 0);
        default:
          return a.name.localeCompare(b.name);
      }
    });
    return sorted;
  }, [templates, deferredSearch, authorFilter, sort, selectedNestId]);

  const groupedByNest = useMemo(() => {
    const groups = new Map<string | null, Template[]>();
    for (const t of filteredTemplates) {
      const key = t.nestId || null;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(t);
    }
    const entries = Array.from(groups.entries()).sort((a, b) => {
      if (a[0] === null) return 1;
      if (b[0] === null) return -1;
      const nestA = nestMap.get(a[0]!);
      const nestB = nestMap.get(b[0]!);
      return (nestA?.name || '').localeCompare(nestB?.name || '');
    });
    return entries;
  }, [filteredTemplates, nestMap]);

  const filteredIds = useMemo(() => filteredTemplates.map((t) => t.id), [filteredTemplates]);

  // The header checkbox selected every filtered id; keep the union semantics.
  const selectAllFiltered = () => {
    if (allSelected) {
      setSelectedIds((prev) => prev.filter((id) => !filteredIds.includes(id)));
    } else {
      toggleAll(filteredIds);
    }
  };
  void toggleMany;

  const nestCounts = useMemo(() => {
    const counts = new Map<string, number>();
    let ungroupedCount = 0;
    for (const t of templates) {
      if (t.nestId) {
        counts.set(t.nestId, (counts.get(t.nestId) || 0) + 1);
      } else {
        ungroupedCount++;
      }
    }
    return { counts, ungroupedCount };
  }, [templates]);

  // ── Delete mutation ──
  const deleteMutation = useMutation({
    mutationFn: (templateIds: string[]) => {
      return Promise.all(templateIds.map((id) => templatesApi.remove(id)));
    },
    onSuccess: (_data, templateIds) => {
      notifySuccess(t('page.deleted', { count: templateIds.length }));
      setSelectedIds([]);
      setDeleteTargets(null);
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: qk.templates() });
      // Nest rows carry templateCount, so deleting templates changes them too.
      queryClient.invalidateQueries({ queryKey: qk.nests() });
    },
    onError: (error: unknown) => {
      notifyError(error, 'templates:page.deleteError');
    },
  });

  const handleBulkDelete = useCallback((templateIds: string[], label: string) => {
    if (!templateIds.length) return;
    setDeleteTargets({ templateIds, label });
  }, []);

  const showGroupedView = selectedNestId === null && nests.length > 0;

  /**
   * One flat model for both views so the list can be virtualised: 250
   * Pterodactyl eggs rendered 15k DOM nodes (512 links, 429 buttons) and took
   * ~9.5s to paint on a throttled CPU. Only the visible window renders now.
   */
  const listItems = useMemo<ListItem[]>(() => {
    if (showGroupedView) {
      const items: ListItem[] = [];
      for (const [nestId, groupTemplates] of groupedByNest) {
        items.push({
          kind: 'header',
          key: `nest:${nestId ?? '__ungrouped__'}`,
          nest: nestId ? (nestMap.get(nestId) ?? null) : null,
          templates: groupTemplates,
        });
        for (const template of groupTemplates) items.push({ kind: 'row', key: template.id, template });
      }
      return items;
    }
    return filteredTemplates.map((template) => ({ kind: 'row' as const, key: template.id, template }));
  }, [showGroupedView, groupedByNest, nestMap, filteredTemplates]);

  const rowsRef = useRef<HTMLDivElement | null>(null);
  // Heights are the measured values (31px section header, 47px row) and are
  // fixed rather than re-measured: a mismatch between estimate and reality made
  // react-virtual reposition every item as it entered, which read as rows
  // popping in and out while scrolling. Rows are one line by construction
  // (name/author/image/description all truncate), so a fixed height is stable.
  // Overscan keeps a screenful mounted ahead of the viewport either way.
  const showListHeader = !isLoading && canDelete && !hideHeader;
  const virtualizer = useVirtualizer({
    count: listItems.length,
    getScrollElement: () => rowsRef.current,
    estimateSize: (index) => (listItems[index]?.kind === 'header' ? 31 : 47),
    overscan: 12,
    getItemKey: (index) => listItems[index]?.key ?? index,
    // The sticky column header sits in flow above the absolutely positioned
    // rows; start them below it so the first row is not hidden.
    paddingStart: showListHeader ? LIST_HEADER_HEIGHT : 0,
  });
  const virtualItems = virtualizer.getVirtualItems();
  const totalSize = virtualizer.getTotalSize();


  const emptyState = (
    <div className="py-2">
      <EmptyState
        title={
          search.trim() || hasActiveFilters ? t('page.noTemplatesFound') : t('list.emptyTitle')
        }
        description={
          search.trim() || hasActiveFilters ? t('page.adjustSearch') : t('list.emptyDescription')
        }
        action={
          hasActiveFilters ? (
            <Button variant="outline" size="sm" className="h-7 gap-1.5 px-2.5 text-mini" onClick={clearFilters}>
              <X className="h-3 w-3" />
              {t('page.clearFilters')}
            </Button>
          ) : canCreate && !search.trim() ? (
            <TemplateCreateModal />
          ) : undefined
        }
      />
    </div>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      {!hideHeader && (
        <header className="flex flex-wrap items-end justify-between gap-x-4 gap-y-3">
          <div className="flex min-w-0 flex-col gap-1">
            <BracketLabel>{t('page.overview')}</BracketLabel>
            <h1 className="font-display text-lg font-semibold leading-none tracking-tight text-foreground">
              {t('page.title')}
            </h1>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {canManageNests && (
              <Button
                variant="outline"
                size="sm"
                className="h-8 gap-1.5 px-3 text-mini"
                onClick={() => setNestsModalOpen(true)}
              >
                <FolderOpen className="h-3.5 w-3.5" />
                {t('page.nests')}
              </Button>
            )}
            {canCreate ? (
              <TemplateCreateModal />
            ) : (
              <span className="type-meta">{t('page.adminRequired')}</span>
            )}
          </div>
        </header>
      )}

      {/* ── The deck: controls, tabs, rows and legend in one frame ── */}
      <div className="deck-panel flex min-h-0 flex-col overflow-hidden">
        {/* Control strip */}
        <div className="flex flex-wrap items-center gap-2 border-b border-border/50 bg-surface-1/40 px-3 py-1.5">
          <label className="relative flex min-w-[12rem] flex-1 items-center">
            <Search className="pointer-events-none absolute left-2 h-3.5 w-3.5 text-muted-foreground" />
            <input
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t('page.searchPlaceholder')}
              className="h-7 w-full rounded-sm border border-border/60 bg-background/40 pl-7 pr-2 text-mini text-foreground outline-none transition-colors placeholder:text-muted-foreground/70 focus:border-primary focus:ring-1 focus:ring-primary/40"
            />
          </label>

          <Button
            variant={hasActiveFilters ? 'default' : 'outline'}
            size="sm"
            onClick={() => setShowFilters(!showFilters)}
            className="h-7 gap-1.5 px-2.5 text-mini"
          >
            <Filter className="h-3 w-3" />
            {t('page.filters')}
            {hasActiveFilters && (
              <span className="font-mono text-micro tabular-nums">
                {[authorFilter, selectedNestId].filter(Boolean).length}
              </span>
            )}
          </Button>

          <Select value={sort} onValueChange={setSort}>
            <SelectTrigger aria-label={t('page.sortBy')} className="h-7 w-40 gap-1.5 rounded-sm border-border/60 bg-background/40 px-2 text-mini">
              <ArrowUpDown className="h-3 w-3 text-muted-foreground" />
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="name-asc">{t('page.sortNameAsc')}</SelectItem>
              <SelectItem value="name-desc">{t('page.sortNameDesc')}</SelectItem>
              <SelectItem value="author">{t('page.sortAuthor')}</SelectItem>
              <SelectItem value="version">{t('page.sortVersion')}</SelectItem>
              <SelectItem value="memory">{t('page.sortMemory')}</SelectItem>
              <SelectItem value="cpu">{t('page.sortCpu')}</SelectItem>
            </SelectContent>
          </Select>

          <span className="font-mono text-micro tabular-nums text-muted-foreground">
            {t('page.count', { filtered: filteredTemplates.length, total: templates.length })}
          </span>
        </div>

        {/* Expandable filter panel */}
        {showFilters && (
          <div className="flex flex-wrap items-end gap-4 border-b border-border/50 bg-surface-1/40 px-3 py-1.5">
            <label className="space-y-1">
              <span className="type-overline">{t('page.authorLabel')}</span>
              <Select
                value={authorFilter || 'all'}
                onValueChange={(value) => {
                  setAuthorFilter(value === 'all' ? '' : value);
                }}
              >
                <SelectTrigger aria-label={t('page.authorLabel')} className="h-7 w-44 rounded-sm border-border/60 bg-background/40 px-2 text-mini">
                  <SelectValue placeholder={t('page.allAuthors')} />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">{t('page.allAuthors')}</SelectItem>
                  {authors.map((author) => (
                    <SelectItem key={author.name} value={author.name}>
                      {author.name} ({author.count})
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
            {nests.length > 0 && (
              <label className="space-y-1">
                <span className="type-overline">{t('page.nestLabel')}</span>
                <Select
                  value={selectedNestId || 'all'}
                  onValueChange={(value) => {
                    setSelectedNestId(value === 'all' ? null : value);
                  }}
                >
                  <SelectTrigger aria-label={t('page.nestLabel')} className="h-7 w-44 rounded-sm border-border/60 bg-background/40 px-2 text-mini">
                    <SelectValue placeholder={t('page.allNests')} />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">{t('page.allNests')}</SelectItem>
                    {nests.map((nest) => (
                      <SelectItem key={nest.id} value={nest.id}>
                        <span className="flex items-center gap-2">
                          {nest.icon ? (
                            <img
                              src={nest.icon}
                              alt=""
                              className="h-3.5 w-3.5 rounded-sm object-cover"
                            />
                          ) : (
                            <span className="flex h-3.5 w-3.5 items-center justify-center rounded-sm bg-surface-2 font-display text-micro font-semibold text-muted-foreground">
                              {nest.name.slice(0, 2)}
                            </span>
                          )}
                          {nest.name}
                        </span>
                      </SelectItem>
                    ))}
                    {nestCounts.ungroupedCount > 0 && (
                      <SelectItem value="__ungrouped__">{t('page.ungrouped')}</SelectItem>
                    )}
                  </SelectContent>
                </Select>
              </label>
            )}
            {hasActiveFilters && (
              <Button
                variant="ghost"
                size="sm"
                onClick={clearFilters}
                className="h-7 gap-1.5 px-2.5 text-mini"
              >
                <X className="h-3 w-3" />
                {t('page.clearAll')}
              </Button>
            )}
          </div>
        )}

        {/* Nest selector tabs */}
        {nests.length > 0 && (
          <div className="flex items-center gap-0.5 overflow-x-auto border-b border-border/50 px-1 scrollbar-thin [mask-image:linear-gradient(to_right,black_calc(100%_-_2rem),transparent)] [-webkit-mask-image:linear-gradient(to_right,black_calc(100%_-_2rem),transparent)]">
            <NestTab
              active={selectedNestId === null}
              onClick={() => setSelectedNestId(null)}
              label={t('page.all')}
              count={templates.length}
            />
            {nests.map((nest) => {
              const count = nestCounts.counts.get(nest.id) || 0;
              if (count === 0) return null;
              return (
                <NestTab
                  key={nest.id}
                  active={selectedNestId === nest.id}
                  onClick={() => setSelectedNestId(nest.id)}
                  label={nest.name}
                  count={count}
                  icon={
                    nest.icon ? (
                      <img src={nest.icon} className="h-3.5 w-3.5 rounded-sm" alt="" />
                    ) : undefined
                  }
                />
              );
            })}
            {nestCounts.ungroupedCount > 0 && (
              <NestTab
                active={selectedNestId === '__ungrouped__'}
                onClick={() => setSelectedNestId('__ungrouped__')}
                label={t('page.ungrouped')}
                count={nestCounts.ungroupedCount}
                icon={<FolderOpen className="h-3 w-3" />}
              />
            )}
          </div>
        )}

        {/* Bulk actions strip */}
        {selectedIds.length > 0 && canDelete && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/50 bg-primary/5 px-3 py-1.5">
            <div className="flex items-center gap-3">
              <span className="text-mini font-medium text-foreground">
                {t('page.selected', { total: selectedIds.length })}
              </span>
              <button
                onClick={clearSelection}
                className="flex h-7 items-center rounded-sm px-2.5 text-mini text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground"
              >
                {t('page.clear')}
              </button>
            </div>
            <Button
              variant="destructive"
              size="sm"
              onClick={() =>
                handleBulkDelete(selectedIds, t('page.bulkLabel', { count: selectedIds.length }))
              }
              disabled={deleteMutation.isPending}
              className="h-7 gap-1.5 px-2.5 text-mini"
            >
              <Trash2 className="h-3 w-3" />
              {t('common:actions.delete')}
            </Button>
          </div>
        )}

        {/* Rows */}
        <DataList
          listRef={rowsRef}
          label={t('page.title')}
          totalSize={totalSize}
          className="max-h-[calc(100dvh-24rem)]"
        >
          {/* One column header shared by the grouped and flat views */}
          {showListHeader && (
            <DataListHeader gridClass={TEMPLATE_GRID} className="h-[30px]">
              <label className="-m-2 flex cursor-pointer items-center justify-center p-2">
                <input
                  type="checkbox"
                  checked={allSelected}
                  onChange={selectAllFiltered}
                  aria-label={t('page.selectAll')}
                  className="h-3.5 w-3.5 rounded-sm border-border/60 bg-background/40 text-primary"
                />
              </label>
              <span className="type-overline">{t('page.selectAll')}</span>
              <span className="type-overline hidden justify-end lg:inline-flex">{t('page.sortCpu')}</span>
              <span className="type-overline hidden justify-end lg:inline-flex">{t('page.sortMemory')}</span>
              <span className="type-overline justify-self-end">{t('actions.view')}</span>
            </DataListHeader>
          )}
          {isLoading ? (
            <div className="p-3">
              <TabLoadingState rows={6} />
            </div>
          ) : listItems.length > 0 ? (
            /* Virtualised window: the deck's rows are ~46px, so ~20 exist in
               the DOM instead of all 250. */
            <>
              {virtualItems.map((virtualRow) => {
                const item = listItems[virtualRow.index];
                if (!item) return null;
                return (
                  <VirtualItem
                    key={virtualRow.key}
                    item={item}
                    index={virtualRow.index}
                    start={virtualRow.start}
                    selectedIds={selectedIds}
                    canWrite={canWrite}
                    canUpdate={canUpdate}
                    canDelete={canDelete}
                    hideHeader={hideHeader}
                    setSelectedIds={setSelectedIds}
                    setEditingTemplateId={setEditingTemplateId}
                    handleBulkDelete={handleBulkDelete}
                    deletePending={deleteMutation.isPending}
                  />
                );
              })}
            </>
          ) : (
            emptyState
          )}
        </DataList>

        {/* Footer strip — fleet legend */}
        {!hideHeader && (
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 border-t border-border/50 bg-surface-1/40 px-3 py-1.5">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <LegendCount label={t('page.templates')} value={templates.length} />
              <LegendCount label={t('page.authors')} value={authors.length} />
              <LegendCount label={t('page.nestsStat')} value={nests.length} />
            </div>
            <span className="font-mono text-micro text-muted-foreground/60">
              {t('page.count', { filtered: filteredTemplates.length, total: templates.length })}
            </span>
          </div>
        )}
      </div>

      {/* ── Nests Manager Modal ── */}
      <NestsManagerModal
        open={canManageNests && nestsModalOpen}
        onOpenChange={setNestsModalOpen}
        canCreate={canCreate}
        canUpdate={canUpdate}
        canDelete={canDelete}
      />

      {/* ── Edit Template Modal ── */}
      {canUpdate && editingTemplateId &&
        (() => {
          // The list payload carries only a variables count, so the modal
          // needs the full record before it can build its variable drafts.
          const template = editingTemplate;
          if (!template) return null;
          return (
            <TemplateEditModal
              template={template}
              canCreateNest={canCreate}
              open
              onOpenChange={(open) => {
                if (!open) setEditingTemplateId(null);
              }}
            />
          );
        })()}

      {/* ── Delete Confirmation Dialog ── */}
      <ConfirmDialog
        open={canDelete && !!deleteTargets}
        title={t('page.deleteTitle')}
        message={
          <div className="space-y-3">
            <p>{t('page.deleteConfirm', { label: deleteTargets?.label })}</p>
            <p className="type-meta">
              {t('page.deleteWarning')}
            </p>
          </div>
        }
        confirmText={t('common:actions.delete')}
        cancelText={t('common:actions.cancel')}
        onConfirm={() => deleteTargets && deleteMutation.mutate(deleteTargets.templateIds)}
        onCancel={() => setDeleteTargets(null)}
        variant="danger"
        loading={deleteMutation.isPending}
      />
    </div>
  );
}

export default TemplatesPage;
