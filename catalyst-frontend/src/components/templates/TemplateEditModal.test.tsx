import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import i18n from '../../i18n';
import type { Template } from '../../types/template';

const { nests } = vi.hoisted(() => ({
  nests: { current: [] as { id: string; name: string }[] },
}));

vi.mock('react-router', () => ({
  Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a>,
}));
vi.mock('../../components/ui/combobox', () => ({ default: () => <div data-testid="nest-combobox" /> }));
vi.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children, open }: { children: ReactNode; open: boolean }) => (open ? <div>{children}</div> : null),
  DialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogBody: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
}));
vi.mock('@/components/ui/form-section', () => ({
  FormSection: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock('./TemplateProviderEditor', () => ({
  default: () => null,
  extractProviderIds: () => [],
}));
vi.mock('@/lib/queryClient', () => ({ queryClient: { invalidateQueries: vi.fn() } }));
vi.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: nests.current, isLoading: false }),
  useMutation: () => ({ isPending: false, mutate: vi.fn(), mutateAsync: vi.fn() }),
}));

import TemplateEditModal from './TemplateEditModal';

const template: Template = {
  id: 'template-1',
  name: 'Paper',
  author: 'catalystctl',
  version: '1.0.0',
  image: 'itzg/minecraft-server',
  startup: 'java -jar server.jar',
  stopCommand: 'stop',
  sendSignalTo: 'SIGTERM',
  variables: [],
  supportedPorts: [25565],
  allocatedMemoryMb: 1024,
  allocatedCpuCores: 2,
  allocatedDiskMb: 10240,
};

const t = (key: string) => i18n.t(key, { ns: 'templates' });

describe('TemplateEditModal inline nest capability', () => {
  beforeEach(() => {
    nests.current = [];
  });
  afterEach(cleanup);

  it('hides the create-nest link from a template.update-only user', () => {
    render(<TemplateEditModal template={template} open canCreateNest={false} />);

    expect(screen.getByText(t('edit.noNests'))).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: t('edit.createOne') })).not.toBeInTheDocument();
  });

  it('shows the create-nest link when template.create is granted', () => {
    render(<TemplateEditModal template={template} open canCreateNest />);

    expect(screen.getByRole('link', { name: t('edit.createOne') })).toBeInTheDocument();
  });
});
