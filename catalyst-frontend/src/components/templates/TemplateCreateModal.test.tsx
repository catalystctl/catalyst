import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import i18n from '../../i18n';

// `vi.mock` factories are hoisted above the module body, so the spies they
// close over have to be hoisted too.
const { templateCreate, nestCreate, invalidateQueries, nests, importDefaults } = vi.hoisted(() => ({
  templateCreate: vi.fn(),
  nestCreate: vi.fn(),
  invalidateQueries: vi.fn(),
  importDefaults: vi.fn(),
  // Mutable so a test can start from an empty nest list (the D13 inline path).
  nests: { current: [] as { id: string; name: string }[] },
}));

vi.mock('@/lib/queryClient', () => ({ queryClient: { invalidateQueries } }));
vi.mock('../../services/api/templates', () => ({
  templatesApi: {
    create: (...args: unknown[]) => templateCreate(...args),
    importPterodactylBatch: vi.fn(),
    importDefaults: (...args: unknown[]) => importDefaults(...args),
  },
}));
vi.mock('../../services/api/nests', () => ({
  nestsApi: {
    list: () => Promise.resolve(nests.current),
    create: (...args: unknown[]) => nestCreate(...args),
  },
}));
vi.mock('../../services/api/systemErrors', () => ({ reportSystemError: vi.fn() }));
vi.mock('../../utils/notify', () => ({ notifyError: vi.fn(), notifySuccess: vi.fn() }));
vi.mock('../../components/ui/combobox', () => ({
  default: ({ value, onChange, options, placeholder }: {
    value: string;
    onChange: (value: string) => void;
    options: { value: string; label: ReactNode }[];
    placeholder?: string;
  }) => (
    <button
      type="button"
      role="combobox"
      aria-label={placeholder}
      onClick={() => options[0] && onChange(options[0].value)}
    >
      {value}
    </button>
  ),
}));
vi.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children, open }: { children: ReactNode; open: boolean }) => (open ? <div>{children}</div> : null),
  DialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogBody: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  DialogDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
}));
vi.mock('@tanstack/react-query', () => ({
  useQuery: () => ({ data: nests.current, isLoading: false }),
  useMutation: (options: {
    mutationFn: (vars: unknown) => Promise<unknown>;
    onSuccess?: (result: unknown) => void;
    onError?: (error: unknown) => void;
    onSettled?: () => void;
  }) => ({
    isPending: false,
    variables: undefined,
    mutate: (vars: unknown) => {
      options
        .mutationFn(vars)
        .then(options.onSuccess, options.onError)
        .finally(options.onSettled);
    },
    mutateAsync: (vars: unknown) => options.mutationFn(vars),
  }),
}));

import TemplateCreateModal from './TemplateCreateModal';

const t = (key: string) => i18n.t(key, { ns: 'templates' });
/** Interpolated templates namespace string (counts in the import result). */
const tc = (key: string, options: Record<string, unknown>) =>
  i18n.t(key, { ns: 'templates', ...options });

/** An egg whose Catalyst `ports` extension declares game + query ports. */
const eggWithPorts = {
  meta: { version: 'PTDL_v2' },
  name: 'Enshrouded',
  author: 'catalystctl',
  description: 'Survival RPG',
  docker_images: { java: 'itzg/en shrounded:latest' },
  startup: './enshrouded_server --port $SERVER_PORT',
  config: { stop: '^C' },
  ports: [15637, 15638],
  variables: [
    {
      name: 'Server Port',
      env_variable: 'SERVER_PORT',
      default_value: '15637',
      rules: 'required|integer|between:1024,65535',
    },
  ],
};

/** Upload an egg through the hidden file input, as the "Choose file" path does. */
function uploadEgg(egg: unknown) {
  const input = document.querySelector('input[type="file"]') as HTMLInputElement;
  const file = new File([JSON.stringify(egg)], 'egg.json', { type: 'application/json' });
  // jsdom's File.text() is what handleImportFile awaits for multi-file; the
  // single-file branch uses FileReader, which jsdom implements over this blob.
  fireEvent.change(input, { target: { files: [file] } });
  return file;
}

/** Wait for the import to populate the ports field. */
async function portsField() {
  return waitFor(() => {
    const label = screen.getByText(t('form.ports'));
    const field = label.parentElement?.querySelector('input');
    if (!field) throw new Error('ports field missing');
    return field as HTMLInputElement;
  });
}

describe('TemplateCreateModal egg import (D12)', () => {
  beforeEach(() => {
    templateCreate.mockReset().mockResolvedValue({ id: 'created-1' });
    nestCreate.mockReset().mockResolvedValue({ id: 'nest-9', name: 'Minecraft' });
    invalidateQueries.mockReset();
    nests.current = [{ id: 'nest-1', name: 'Minecraft' }];
  });
  afterEach(cleanup);

  it('seeds every port an egg declares in its `ports` extension', async () => {
    render(<TemplateCreateModal />);
    fireEvent.click(screen.getByRole('button', { name: t('create.newTemplate') }));
    uploadEgg(eggWithPorts);

    const ports = await portsField();
    await waitFor(() => expect(ports.value).toBe('15637, 15638'));
  });

  it('offers one-click "Import & create" when the imported egg needs no edits', async () => {
    render(<TemplateCreateModal />);
    fireEvent.click(screen.getByRole('button', { name: t('create.newTemplate') }));
    uploadEgg(eggWithPorts);

    const quickCreate = await screen.findByRole('button', { name: new RegExp(t('create.importAndCreate')) });
    fireEvent.click(quickCreate);

    await waitFor(() => expect(templateCreate).toHaveBeenCalledTimes(1));
    const payload = templateCreate.mock.calls[0][0];
    expect(payload.name).toBe('Enshrouded');
    expect(payload.supportedPorts).toEqual([15637, 15638]);
    // The one-click path must not need a second press of the regular submit.
    expect(screen.queryByRole('button', { name: new RegExp(t('create.importAndCreate')) }))
      .not.toBeInTheDocument();
  });

  it('withholds one-click create and keeps the review form when the egg is incomplete', async () => {
    render(<TemplateCreateModal />);
    fireEvent.click(screen.getByRole('button', { name: t('create.newTemplate') }));
    uploadEgg({ meta: { version: 'PTDL_v2' }, name: 'Broken egg', variables: [] });

    // Name present, everything else (author/version/image/startup) missing.
    await waitFor(() => expect(screen.getByDisplayValue('Broken egg')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: new RegExp(t('create.importAndCreate')) }))
      .not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: t('create.submit') })).toBeDisabled();
  });
});

describe('TemplateCreateModal inline nest create (D13)', () => {
  beforeEach(() => {
    templateCreate.mockReset().mockResolvedValue({ id: 'created-1' });
    nestCreate.mockReset().mockResolvedValue({ id: 'nest-9', name: 'Vanilla' });
    invalidateQueries.mockReset();
    nests.current = [];
  });
  afterEach(cleanup);

  it('creates a nest from the inline field and selects it without leaving the dialog', async () => {
    render(<TemplateCreateModal />);
    fireEvent.click(screen.getByRole('button', { name: t('create.newTemplate') }));

    // No nests exist, so the inline creator is the only way forward.
    const nameField = screen.getByPlaceholderText(t('create.nestNamePlaceholder'));
    fireEvent.change(nameField, { target: { value: 'Vanilla' } });
    fireEvent.click(screen.getByRole('button', { name: i18n.t('actions.create', { ns: 'common' }) }));

    await waitFor(() => expect(nestCreate).toHaveBeenCalledWith({ name: 'Vanilla' }));
    // The nests manager is NOT opened on top of this dialog any more.
    expect(screen.getByRole('heading', { name: t('create.titleStep2') })).toBeInTheDocument();
    await waitFor(() => expect(invalidateQueries).toHaveBeenCalledWith({ queryKey: ['nests'] }));
  });

  it('does not submit an empty nest name', () => {
    render(<TemplateCreateModal />);
    fireEvent.click(screen.getByRole('button', { name: t('create.newTemplate') }));
    expect(screen.getByRole('button', { name: i18n.t('actions.create', { ns: 'common' }) })).toBeDisabled();
    expect(nestCreate).not.toHaveBeenCalled();
  });

  it('keeps the template payload when a nest is created inline', async () => {
    render(<TemplateCreateModal />);
    fireEvent.click(screen.getByRole('button', { name: t('create.newTemplate') }));
    fireEvent.change(screen.getByPlaceholderText('Minecraft Paper'), { target: { value: 'Paper' } });
    fireEvent.change(screen.getByPlaceholderText(t('create.nestNamePlaceholder')), {
      target: { value: 'Vanilla' },
    });
    fireEvent.click(screen.getByRole('button', { name: i18n.t('actions.create', { ns: 'common' }) }));
    await waitFor(() => expect(nestCreate).toHaveBeenCalled());
    // The typed template name survives the nest creation.
    expect(screen.getByDisplayValue('Paper')).toBeInTheDocument();
  });
});

describe('TemplateCreateModal runtime behavior review (#433)', () => {
  beforeEach(() => {
    templateCreate.mockReset().mockResolvedValue({ id: 'created-1' });
    nestCreate.mockReset();
    invalidateQueries.mockReset();
    nests.current = [{ id: 'nest-1', name: 'Minecraft' }];
  });
  afterEach(cleanup);

  it('shows the effective runtime behavior a new template records', () => {
    render(<TemplateCreateModal />);
    fireEvent.click(screen.getByRole('button', { name: t('create.newTemplate') }));

    expect(screen.getByText(t('create.runtimeBehaviourTitle'))).toBeInTheDocument();
    expect(screen.getByText(t('create.runtimeJavaMemory'))).toBeInTheDocument();
    expect(screen.getByText(t('create.runtimeEula'))).toBeInTheDocument();
    expect(screen.getByText(t('create.runtimeSteamcmd'))).toBeInTheDocument();
    expect(screen.getByText(t('create.runtimeSteamCompat'))).toBeInTheDocument();
    // Java memory, EULA and Steam compatibility defaults are on; SteamCMD retries
    // report the attempt ceiling the agent uses.
    expect(screen.getAllByText(t('create.runtimeOn'))).toHaveLength(3);
    expect(screen.getByText(tc('create.runtimeAttempts', { max: 2 }))).toBeInTheDocument();
  });

  it('reflects the runtime policy an imported egg declares', async () => {
    render(<TemplateCreateModal />);
    fireEvent.click(screen.getByRole('button', { name: t('create.newTemplate') }));
    uploadEgg({
      ...eggWithPorts,
      catalyst: {
        runtime: {
          javaMemory: { enabled: false },
          eula: { enabled: false },
          steamcmd: { retryOnSelfUpdate: false },
          steamCompat: { implicitDefaults: false },
        },
      },
    });

    await waitFor(() => expect(screen.getAllByText(t('create.runtimeOff'))).toHaveLength(4));
    expect(screen.queryByText(tc('create.runtimeAttempts', { max: 2 }))).toBeNull();
  });
});

describe('TemplateCreateModal default import (#451)', () => {
  beforeEach(() => {
    templateCreate.mockReset().mockResolvedValue({ id: 'created-1' });
    nestCreate.mockReset();
    invalidateQueries.mockReset();
    importDefaults.mockReset();
    nests.current = [{ id: 'nest-1', name: 'Minecraft' }];
  });
  afterEach(cleanup);

  it('offers one Current Defaults import instead of a per-repository egg import', () => {
    render(<TemplateCreateModal />);
    fireEvent.click(screen.getByRole('button', { name: t('create.newTemplate') }));
    fireEvent.click(screen.getByRole('button', { name: t('form.import') }));
    // The heading and the button both name the one default import.
    expect(screen.getAllByText(t('create.importDefaults')).length).toBeGreaterThan(0);
    expect(
      screen.getByRole('button', { name: t('create.importDefaultsButton') }),
    ).toBeInTheDocument();
    // The old per-repository "import all eggs" wording is gone.
    expect(screen.queryByText(/Import All Pterodactyl Eggs/)).toBeNull();
  });

  it('shows which source each imported template came from', async () => {
    importDefaults.mockResolvedValue({
      total: 2,
      imported: 2,
      skipped: 0,
      failed: 0,
      importedTemplates: ['Valheim (Catalyst)', 'Fabric'],
      skippedTemplates: [],
      importedEntries: [
        { name: 'Valheim (Catalyst)', source: 'catalyst', path: 'games/survival/valheim/egg-valheim-catalyst.json' },
        { name: 'Fabric', source: 'pterodactyl', path: 'games/sandbox/fabric/egg-fabric.json' },
      ],
      skippedEntries: [],
      failedEggs: [],
    });

    render(<TemplateCreateModal />);
    fireEvent.click(screen.getByRole('button', { name: t('create.newTemplate') }));
    fireEvent.click(screen.getByRole('button', { name: t('form.import') }));
    fireEvent.click(screen.getByRole('button', { name: t('create.importDefaultsButton') }));

    await waitFor(() => expect(importDefaults).toHaveBeenCalled());
    expect(await screen.findByText('Valheim (Catalyst)')).toBeInTheDocument();
    expect(screen.getByText(t('create.sourceCatalyst'))).toBeInTheDocument();
    expect(screen.getByText(t('create.sourcePterodactyl'))).toBeInTheDocument();
    expect(screen.getByText(tc('create.importedCount', { total: 2 }))).toBeInTheDocument();
  });

  it('reports skipped and failed entries from the server counts', async () => {
    importDefaults.mockResolvedValue({
      total: 2,
      imported: 0,
      skipped: 1,
      failed: 1,
      importedTemplates: [],
      skippedTemplates: ['Paper'],
      importedEntries: [],
      skippedEntries: [{ name: 'Paper', source: 'catalyst', path: 'games/minecraft/paper/egg-paper.json' }],
      failedEggs: [{ egg: 'games/x/egg-x.json', source: 'pterodactyl', path: 'games/x/egg-x.json', errors: [{ message: 'HTTP 404' }] }],
    });

    render(<TemplateCreateModal />);
    fireEvent.click(screen.getByRole('button', { name: t('create.newTemplate') }));
    fireEvent.click(screen.getByRole('button', { name: t('form.import') }));
    fireEvent.click(screen.getByRole('button', { name: t('create.importDefaultsButton') }));

    expect(await screen.findByText(tc('create.skippedCount', { total: 1 }))).toBeInTheDocument();
    expect(screen.getByText(tc('create.failedCount', { total: 1 }))).toBeInTheDocument();
  });
});
