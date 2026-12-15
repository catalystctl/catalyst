import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, args?: Record<string, unknown>) =>
      args ? `${key}:${JSON.stringify(args)}` : key,
  }),
}));

import UpdateConfirmModal from '../UpdateConfirmModal';

describe('UpdateConfirmModal', () => {
  afterEach(cleanup);

  it('reports background job progress while an update is running', () => {
    render(
      <UpdateConfirmModal
        itemKind="mod"
        items={[
          { name: 'a.jar', currentVersion: '1.0.0', latestVersion: '1.1.0' },
          { name: 'b.jar', currentVersion: '1.0.0', latestVersion: '1.1.0' },
        ]}
        isUpdating
        progress={{ processed: 1, total: 2 }}
        warningMessage="stop the server first"
        onCancel={() => {}}
        onConfirm={() => {}}
      />,
    );
    const status = screen.getByRole('status');
    expect(status.textContent).toContain('shared.updateConfirm.progress');
    expect(status.textContent).toContain('"processed":1');
    expect(status.textContent).toContain('"total":2');
  });

  it('hides the progress line when idle', () => {
    render(
      <UpdateConfirmModal
        itemKind="plugin"
        items={[{ name: 'p.jar', currentVersion: '1.0.0', latestVersion: '1.1.0' }]}
        isUpdating={false}
        warningMessage="stop the server first"
        onCancel={() => {}}
        onConfirm={() => {}}
      />,
    );
    expect(screen.queryByRole('status')).toBeNull();
  });
});
