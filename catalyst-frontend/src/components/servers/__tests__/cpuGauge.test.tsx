import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import type { ServerMetrics as ServerMetricsType } from '../../../types/server';
import { useThemeStore } from '../../../stores/themeStore';
import { useAuthStore } from '../../../stores/authStore';

/**
 * Minimal interpolation so assertions read the rendered numbers, e.g.
 * `2.6 / 3 cores` and `2.6 / 3 cores · 87% of allocated cores`.
 */
vi.mock('@tanstack/react-query', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@tanstack/react-query')>();
  return {
    ...actual,
    useQueryClient: () => ({
      invalidateQueries: vi.fn(),
      cancelQueries: vi.fn(),
      setQueryData: vi.fn(),
      getQueryData: () => undefined,
    }),
    useMutation: () => ({ isPending: false, mutate: vi.fn(), mutateAsync: vi.fn() }),
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => {
      const templates: Record<string, string> = {
        'metrics.cpuAllocationDetail': '{{used}} / {{total}} cores · {{percent}}% of allocated cores',
        'metrics.labels.cpu': 'CPU',
        'metrics.labels.memory': 'Memory',
        'metrics.labels.ram': 'RAM',
        'metrics.labels.disk': 'Disk',
        'metrics.labels.network': 'Network',
        'metrics.resourceUsage': 'Resource usage',
        'metrics.live': 'Live',
        'metrics.offline': 'Offline',
      };
      const template = templates[key] ?? key;
      return vars
        ? template.replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(vars[name]))
        : template;
    },
  }),
}));

import ServerHeaderStats from '../ServerHeaderStats';
import ServerMetrics from '../ServerMetrics';
import { useCpuFormat } from '../../../hooks/useCpuFormat';

/** Renders the compact CPU reading the server list uses (ServersPage inline row). */
function CompactCpu({ cpu, cores }: { cpu: number; cores?: number | null }) {
  const { read } = useCpuFormat();
  return <span>{read(cpu, cores, { compact: true }).text}</span>;
}

/**
 * The reported bug: on a 3-core server at 260% the gauge filled to the top
 * (100% width) although only ~87% of the allowance was in use.
 */
const THREE_CORE_CPU = 260;

const metrics = {
  cpuPercent: THREE_CORE_CPU,
  memoryPercent: 40,
  memoryUsageMb: 2000,
  diskUsageMb: 4096,
  diskTotalMb: 20480,
  networkRxBytes: 0,
  networkTxBytes: 0,
} as unknown as ServerMetricsType;

/**
 * Widths of every meter fill, in declaration order, as percentages.
 *
 * Compared numerically rather than as strings: a DOM implementation may
 * serialize `86.66666666666667%` as `86.6667%` (CSS values are serialized to
 * six significant digits), and the assertion is about the share of the
 * allocation, not about the serializer's rounding.
 */
function meterWidths(container: HTMLElement): number[] {
  return Array.from(container.querySelectorAll<HTMLElement>('span[style*="width"]')).map((el) =>
    Number.parseFloat(el.style.width),
  );
}

/** Put the store in a known CPU-format state for a test. */
function setCpuFormat(
  preference: 'panel' | 'cores' | 'perCore' | 'share',
  panelDefault?: string,
) {
  useThemeStore.setState({
    cpuFormatPreference: preference,
    themeSettings: panelDefault
      ? ({ ...(useThemeStore.getState().themeSettings ?? {}), cpuDisplayFormat: panelDefault } as never)
      : null,
  });
}

beforeEach(() => {
  setCpuFormat('panel');
  useAuthStore.setState({ user: null, isAuthenticated: false });
});

afterEach(() => {
  cleanup();
  setCpuFormat('panel');
});

describe('CPU gauge on a 3-core server at 260%', () => {
  it('header fills to the share of the allocation, not to 100%', () => {
    const { container } = render(
      <ServerHeaderStats metrics={metrics} serverStatus="running" allocatedCpuCores={3} />,
    );
    // 260 / 3 = 86.67% of the allowance: visible headroom remains.
    expect(meterWidths(container)[0]).toBeCloseTo(THREE_CORE_CPU / 3, 3);
    // Default format is cores.
    expect(screen.getAllByText('2.6 / 3 cores').length).toBeGreaterThan(0);
    // The detail (including the percentage) is available on hover.
    expect(screen.getAllByTitle('2.6 / 3 cores · 87% of allocated cores').length).toBeGreaterThan(0);
    // The raw per-core number must never be shown unqualified again.
    expect(screen.queryByText('260%')).not.toBeInTheDocument();
  });

  it('metrics panel fills to the share of the allocation', () => {
    const { container } = render(
      <ServerMetrics cpu={THREE_CORE_CPU} memory={40} allocatedCpuCores={3} />,
    );
    expect(meterWidths(container)[0]).toBeCloseTo(THREE_CORE_CPU / 3, 3);
    expect(screen.getByText('2.6 / 3 cores')).toBeInTheDocument();
  });

  it('compact reading prints cores and never clamps to 100%', () => {
    render(<CompactCpu cpu={THREE_CORE_CPU} cores={3} />);
    expect(screen.getByText('2.6/3')).toBeInTheDocument();
    // Regression: the old code clamped this reading to exactly "100%".
    expect(screen.queryByText('100%')).not.toBeInTheDocument();
  });
});

describe('the three formats print the same sample differently', () => {
  it('per-core prints the raw percentage and keeps the bar on the share', () => {
    setCpuFormat('perCore');
    const { container } = render(
      <ServerHeaderStats metrics={metrics} serverStatus="running" allocatedCpuCores={3} />,
    );
    expect(screen.getAllByText('260%').length).toBeGreaterThan(0);
    // The bar must NOT follow the per-core number, or a 1-of-4-cores server
    // would peg it and turn it danger-red.
    expect(meterWidths(container)[0]).toBeCloseTo(THREE_CORE_CPU / 3, 3);
  });

  it('share prints the share of the allocation', () => {
    setCpuFormat('share');
    const { container } = render(
      <ServerHeaderStats metrics={metrics} serverStatus="running" allocatedCpuCores={3} />,
    );
    expect(screen.getAllByText('87%').length).toBeGreaterThan(0);
    expect(meterWidths(container)[0]).toBeCloseTo(THREE_CORE_CPU / 3, 3);
  });

  it('cores stays the default and is unaffected by the others', () => {
    setCpuFormat('cores');
    render(<ServerMetrics cpu={THREE_CORE_CPU} memory={40} allocatedCpuCores={3} />);
    expect(screen.getByText('2.6 / 3 cores')).toBeInTheDocument();
  });

  it('the compact reading keeps each format terse', () => {
    setCpuFormat('perCore');
    const perCore = render(<CompactCpu cpu={THREE_CORE_CPU} cores={3} />);
    expect(screen.getByText('260%')).toBeInTheDocument();
    perCore.unmount();

    setCpuFormat('share');
    render(<CompactCpu cpu={THREE_CORE_CPU} cores={3} />);
    expect(screen.getByText('87%')).toBeInTheDocument();
  });
});

describe('the "panel default" preference', () => {
  it('follows the panel-wide format an admin set', () => {
    setCpuFormat('panel', 'share');
    render(<ServerMetrics cpu={THREE_CORE_CPU} memory={40} allocatedCpuCores={3} />);
    expect(screen.getByText('87%')).toBeInTheDocument();
  });

  it('lets a user pin a format over the panel default', () => {
    setCpuFormat('cores', 'share');
    render(<ServerMetrics cpu={THREE_CORE_CPU} memory={40} allocatedCpuCores={3} />);
    expect(screen.getByText('2.6 / 3 cores')).toBeInTheDocument();
    expect(screen.queryByText('87%')).not.toBeInTheDocument();
  });

  it('falls back to cores when the panel default is missing or unknown', () => {
    setCpuFormat('panel', undefined);
    const first = render(
      <ServerMetrics cpu={THREE_CORE_CPU} memory={40} allocatedCpuCores={3} />,
    );
    expect(screen.getByText('2.6 / 3 cores')).toBeInTheDocument();
    first.unmount();

    setCpuFormat('panel', 'not-a-format');
    render(<ServerMetrics cpu={THREE_CORE_CPU} memory={40} allocatedCpuCores={3} />);
    expect(screen.getByText('2.6 / 3 cores')).toBeInTheDocument();
  });
});

describe('CPU gauge on a single-core server at 100%', () => {
  it('fills the bar and reads one full core', () => {
    setCpuFormat('cores');
    const singleCoreMetrics = { ...metrics, cpuPercent: 100 } as unknown as ServerMetricsType;

    const header = render(
      <ServerHeaderStats metrics={singleCoreMetrics} serverStatus="running" allocatedCpuCores={1} />,
    );
    expect(meterWidths(header.container)[0]).toBe(100);
    expect(screen.getAllByText('1 / 1 cores').length).toBeGreaterThan(0);
    header.unmount();

    const panel = render(<ServerMetrics cpu={100} memory={0} allocatedCpuCores={1} />);
    // A single-core server at 100% is genuinely saturated: bar full.
    expect(meterWidths(panel.container)[0]).toBe(100);
  });
});

describe('CPU gauge without an allocation', () => {
  it('falls back to one core rather than dividing by zero', () => {
    setCpuFormat('cores');
    const { container } = render(<ServerMetrics cpu={100} memory={0} />);
    // 100% against an unknown allocation is one full core: bar full, no NaN.
    expect(meterWidths(container)[0]).toBe(100);
    expect(screen.getByText('1 / 1 cores')).toBeInTheDocument();
  });

  it('leaves an idle server gauge empty', () => {
    const idleMetrics = { ...metrics, cpuPercent: 0 } as unknown as ServerMetricsType;
    const { container } = render(
      <ServerHeaderStats metrics={idleMetrics} serverStatus="stopped" allocatedCpuCores={3} />,
    );
    expect(meterWidths(container)[0]).toBe(0);
  });
});
