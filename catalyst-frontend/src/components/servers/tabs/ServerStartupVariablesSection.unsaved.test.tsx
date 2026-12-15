// @vitest-environment jsdom
/**
 * F20 — a startup-variable refetch (e.g. SSE `server_updated` invalidating
 * `qk.serverVariables`) must merge server values into untouched fields without
 * wiping the admin's unsaved edits.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';

const h = vi.hoisted(() => ({
  getVariables: vi.fn(),
}));

vi.mock('../../../services/api/servers', () => ({
  serversApi: {
    getVariables: (...args: unknown[]) => h.getVariables(...args),
    updateVariables: vi.fn(),
  },
}));
vi.mock('../../../utils/notify', () => ({ notifyError: vi.fn(), notifySuccess: vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import { queryClient } from '../../../lib/queryClient';
import { qk } from '../../../lib/queryKeys';
import ServerStartupVariablesSection from './ServerStartupVariablesSection';

const VARS = [
  { name: 'MAX_PLAYERS', value: '20', input: 'text', required: false, rules: [], default: '20' },
  { name: 'MOTD', value: 'hello', input: 'text', required: false, rules: [], default: 'hello' },
];

function renderSection() {
  return render(
    <QueryClientProvider client={queryClient}>
      <ServerStartupVariablesSection serverId="server-1" isSuspended={false} canEdit />
    </QueryClientProvider>,
  );
}

describe('ServerStartupVariablesSection unsaved edits (F20)', () => {
  beforeEach(() => {
    queryClient.clear();
    h.getVariables.mockReset().mockResolvedValue(VARS);
  });

  afterEach(() => {
    cleanup();
    queryClient.clear();
  });

  it('preserves a touched field across a variables refetch and updates untouched fields', async () => {
    renderSection();
    const maxPlayers = await screen.findByDisplayValue('20');

    // Admin edits MAX_PLAYERS without saving.
    fireEvent.change(maxPlayers, { target: { value: '50' } });
    expect(maxPlayers).toHaveValue('50');

    // A refetch arrives (SSE invalidation): MAX_PLAYERS still 20 on the server,
    // MOTD changed elsewhere.
    h.getVariables.mockResolvedValue([
      { ...VARS[0], value: '20' },
      { ...VARS[1], value: 'welcome' },
    ]);
    await queryClient.invalidateQueries({ queryKey: qk.serverVariables('server-1') });

    await waitFor(() => expect(screen.getByDisplayValue('welcome')).toBeInTheDocument());
    // Unsaved edit wins over the refetched server value.
    expect(screen.getByDisplayValue('50')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('20')).not.toBeInTheDocument();
  });
});
