import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import ServerHeaderStats from '../ServerHeaderStats';
import type { ServerMetrics } from '../../../types/server';

const sample = {
  cpuPercent: 12,
  memoryPercent: 40,
  memoryUsageMb: 1024,
  diskUsageMb: 1024,
  diskTotalMb: 10240,
  networkRxBytes: 0,
  networkTxBytes: 0,
} as unknown as ServerMetrics;

const LABELS = ['metrics.labels.cpu', 'metrics.labels.memory', 'metrics.labels.disk', 'metrics.labels.network'];

/** The wide header (lg) carries all four labels; the mid one (md) only two. */
const wideHeader = () => screen.getByText('metrics.labels.disk').closest<HTMLDivElement>('div.items-end')!;

/**
 * #417: the header returned early while no metrics sample existed, so opening
 * a server showed an empty resource area until the first SSE/REST reading
 * landed. Labels are static and now render immediately with placeholders.
 */
describe('ServerHeaderStats before the first sample', () => {
  afterEach(cleanup);

  it('shows every resource label with placeholder values while metrics load', () => {
    render(<ServerHeaderStats metrics={null} serverStatus="running" metricsStatus="connecting" />);

    const header = wideHeader();
    for (const label of LABELS) expect(within(header).getByText(label)).toBeInTheDocument();
    const stats = within(header).getAllByText('—');
    expect(stats).toHaveLength(4);
    expect(header.querySelectorAll('[aria-busy="true"]')).toHaveLength(4);
    expect(screen.queryByText('metrics.unavailable')).not.toBeInTheDocument();
  });

  it('says telemetry is unavailable once the metrics stream has failed', () => {
    render(<ServerHeaderStats metrics={null} serverStatus="running" metricsStatus="error" />);

    // One note per breakpoint variant (md and lg both render in jsdom).
    expect(screen.getAllByText('metrics.unavailable')).toHaveLength(2);
    expect(screen.getAllByText('metrics.labels.cpu')).toHaveLength(2);
  });

  it('does not claim telemetry is unavailable without a failed stream', () => {
    render(<ServerHeaderStats metrics={null} serverStatus="running" />);
    expect(screen.queryByText('metrics.unavailable')).not.toBeInTheDocument();
  });

  it('replaces the placeholders with readings once a sample arrives', () => {
    const view = render(<ServerHeaderStats metrics={null} serverStatus="running" />);
    expect(screen.getByText('metrics.labels.disk')).toBeInTheDocument();

    view.rerender(
      <ServerHeaderStats metrics={sample} serverStatus="running" allocatedMemoryMb={2048} allocatedDiskMb={10240} />,
    );
    const header = wideHeader();
    expect(header.querySelector('[aria-busy]')).toBeNull();
    expect(within(header).queryByText('—')).not.toBeInTheDocument();
    expect(within(header).getByText('1.0 GB / 2.0 GB')).toBeInTheDocument();
    expect(within(header).getByText('1.0 GB / 10 GB')).toBeInTheDocument();
  });
});
