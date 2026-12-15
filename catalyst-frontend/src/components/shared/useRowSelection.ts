import { useCallback, useMemo, useState } from 'react';

/**
 * F25 — shared row-selection state for the admin list views.
 *
 * The seven list pages each hand-rolled `string[]` selection with the same
 * "select all on this page", "toggle one", "toggle a group" and "prune ids
 * that no longer exist" logic. This hook owns that contract so the pages can
 * share a DataList shell (see `DataList.tsx`).
 */
export interface RowSelection {
  selectedIds: string[];
  selectedSet: Set<string>;
  /** True when every currently visible row is selected. */
  allSelected: boolean;
  someSelected: boolean;
  isSelected: (id: string) => boolean;
  toggle: (id: string, selected?: boolean) => void;
  toggleMany: (ids: string[], selected?: boolean) => void;
  toggleAll: (visibleIds: string[]) => void;
  clear: () => void;
  /** Raw setter for flows that need to replace the selection wholesale. */
  setSelectedIds: React.Dispatch<React.SetStateAction<string[]>>;
}

export function useRowSelection(
  validIds?: Iterable<string>,
): RowSelection {
  const [selectedIds, setSelectedIds] = useState<string[]>([]);

  // Prune ids that vanished from the dataset (render-phase so the UI never
  // paints a stale selection count).
  if (validIds) {
    const validSet = new Set(validIds);
    const pruned = selectedIds.filter((id) => validSet.has(id));
    if (pruned.length !== selectedIds.length) {
      setSelectedIds(pruned);
    }
  }

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);

  const isSelected = useCallback((id: string) => selectedSet.has(id), [selectedSet]);

  const toggle = useCallback((id: string, selected?: boolean) => {
    setSelectedIds((prev) => {
      const nextSelected = selected ?? !prev.includes(id);
      if (nextSelected) return prev.includes(id) ? prev : [...prev, id];
      return prev.filter((value) => value !== id);
    });
  }, []);

  const toggleMany = useCallback((ids: string[], selected?: boolean) => {
    if (ids.length === 0) return;
    setSelectedIds((prev) => {
      const allOn = ids.every((id) => prev.includes(id));
      const nextSelected = selected ?? !allOn;
      if (nextSelected) {
        return Array.from(new Set([...prev, ...ids]));
      }
      const remove = new Set(ids);
      return prev.filter((value) => !remove.has(value));
    });
  }, []);

  const toggleAll = useCallback((visibleIds: string[]) => {
    toggleMany(visibleIds);
  }, [toggleMany]);

  const clear = useCallback(() => setSelectedIds([]), []);

  const allSelected =
    selectedIds.length > 0 &&
    validIds !== undefined &&
    [...validIds].every((id) => selectedSet.has(id));

  return {
    selectedIds,
    selectedSet,
    allSelected,
    someSelected: selectedIds.length > 0,
    isSelected,
    toggle,
    toggleMany,
    toggleAll,
    clear,
    setSelectedIds,
  };
}
