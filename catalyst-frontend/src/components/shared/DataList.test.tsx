/**
 * F25 — shared list primitives used by the admin list views.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { DataList, DataListHeader } from './DataList';
import { useRowSelection } from './useRowSelection';

afterEach(cleanup);

describe('useRowSelection', () => {
  const ids = ['a', 'b', 'c'];

  it('toggles individual rows, groups and select-all without duplicates', () => {
    const { result } = renderHook(() => useRowSelection(ids));

    expect(result.current.allSelected).toBe(false);
    expect(result.current.someSelected).toBe(false);

    act(() => result.current.toggle('a'));
    expect(result.current.selectedIds).toEqual(['a']);
    expect(result.current.isSelected('a')).toBe(true);
    expect(result.current.someSelected).toBe(true);

    // Toggling a selected row again removes it.
    act(() => result.current.toggle('a'));
    expect(result.current.selectedIds).toEqual([]);

    // Group toggle selects all, then clears them.
    act(() => result.current.toggleMany(['a', 'b']));
    expect(result.current.selectedIds).toEqual(['a', 'b']);
    act(() => result.current.toggleMany(['a', 'b']));
    expect(result.current.selectedIds).toEqual([]);

    // select-all on the visible ids.
    act(() => result.current.toggleAll(ids));
    expect(result.current.selectedIds).toEqual(ids);
    expect(result.current.allSelected).toBe(true);

    act(() => result.current.clear());
    expect(result.current.selectedIds).toEqual([]);
  });

  it('prunes ids that are no longer in the dataset', () => {
    const { result, rerender } = renderHook(
      ({ valid }: { valid: string[] }) => useRowSelection(valid),
      { initialProps: { valid: ['a', 'b', 'c'] } },
    );

    act(() => result.current.toggleAll(['a', 'b', 'c']));
    expect(result.current.selectedIds).toEqual(['a', 'b', 'c']);

    rerender({ valid: ['b'] });
    expect(result.current.selectedIds).toEqual(['b']);
    // A fully selected remaining set counts as all-selected.
    expect(result.current.allSelected).toBe(true);
  });

  it('supports explicit selected=false to unselect without toggling', () => {
    const { result } = renderHook(() => useRowSelection(ids));
    act(() => result.current.toggle('a'));
    act(() => result.current.toggle('a', true));
    expect(result.current.selectedIds).toEqual(['a']);
    act(() => result.current.toggle('a', false));
    expect(result.current.selectedIds).toEqual([]);
  });
});

describe('DataList / DataListHeader', () => {
  it('renders a labelled role=list container with the virtual window height', () => {
    render(
      <DataList label="Templates" totalSize={120}>
        <div role="listitem">row one</div>
      </DataList>,
    );
    const list = screen.getByRole('list', { name: 'Templates' });
    expect(list).toHaveStyle({ height: '120px' });
    expect(screen.getByRole('listitem')).toHaveTextContent('row one');
  });

  it('aligns the header strip with the shared grid template', () => {
    render(<DataListHeader gridClass="grid-cols-3">Header</DataListHeader>);
    const header = screen.getByText('Header');
    expect(header.className).toContain('grid-cols-3');
    expect(header.className).toContain('sticky');
  });
});
