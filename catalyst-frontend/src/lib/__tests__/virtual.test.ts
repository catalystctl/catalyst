// @vitest-environment jsdom
/**
 * F7 — the virtual list layer is @tanstack/react-virtual now.
 * `useFileListVirtualizer` is the panel's file-list adapter; this pins the
 * contract it hands the library (count, fixed row height, overscan) and that
 * the exposed items/size/measureElement come from the virtualizer.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useRef } from 'react';

const virtualizerResult = {
  getVirtualItems: () => [{ index: 0, key: 0, start: 0, end: 44, size: 44, lane: 0 }],
  getTotalSize: () => 88,
  measureElement: vi.fn(),
};

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: vi.fn(() => virtualizerResult),
}));

import { useVirtualizer } from '@tanstack/react-virtual';
import { useFileListVirtualizer } from '../../hooks/useFileListVirtualizer';

describe('useFileListVirtualizer (TanStack Virtual adapter)', () => {
  beforeEach(() => {
    vi.mocked(useVirtualizer).mockClear();
  });

  it('delegates count, fixed row estimate and overscan to @tanstack/react-virtual', () => {
    const { result } = renderHook(() => {
      const ref = useRef<HTMLDivElement | null>(null);
      return useFileListVirtualizer(10, ref);
    });

    expect(useVirtualizer).toHaveBeenCalledTimes(1);
    const options = vi.mocked(useVirtualizer).mock.calls[0][0] as {
      count: number;
      overscan: number;
      estimateSize: (index: number) => number;
    };
    expect(options.count).toBe(10);
    expect(options.overscan).toBe(20);
    expect(options.estimateSize(3)).toBe(44);
    expect(result.current.totalSize).toBe(88);
    expect(result.current.virtualItems).toHaveLength(1);
    expect(result.current.measureElement).toBe(virtualizerResult.measureElement);
  });
});
