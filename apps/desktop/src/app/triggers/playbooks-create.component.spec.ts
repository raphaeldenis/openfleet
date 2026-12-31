import { screen } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { PlaybookView } from '../core/playbook-trigger-views';
import { ApiError } from '../core/fleet-api.service';
import { renderTriggers } from './triggers-spec-support';

const created: PlaybookView = {
  id: 'pb2', projectId: 'p1', name: 'Release', inputs: [], flow: { cells: [] }, contentRev: 1, agentLocked: false,
  policy: { allowedHosts: [], browserAutoGrant: false, autoDistill: false, maxRunsToKeep: 50 },
  approvedDigest: null, approvedAt: null, origin: 'native', updatedAt: '2026-11-05T10:00:00Z', secrets: [], unreferencedSecrets: [],
};

async function renderPlaybooks(api: Parameters<typeof renderTriggers>[0]) {
  const rendered = await renderTriggers(api);
  await userEvent.click(screen.getByRole('tab', { name: 'Playbooks' }));
  return rendered;
}

const nameAndCreate = async (name: string) => {
  await userEvent.click(await screen.findByRole('button', { name: 'New playbook' }));
  if (name !== '') await userEvent.type(screen.getByLabelText('Name'), name);
  await userEvent.click(screen.getByRole('button', { name: 'Create' }));
};

describe('New playbook', () => {
  it('creates it in the project under the typed name, then opens it', async () => {
    const createPlaybook = vi.fn(() => Promise.resolve(created));
    const listPlaybooks = vi.fn().mockResolvedValueOnce([]).mockResolvedValue([created]);
    const listPlaybookVersions = vi.fn(() => Promise.resolve({ currentContentRev: 1, versions: [] }));
    await renderPlaybooks({ api: { createPlaybook, listPlaybooks, listPlaybookVersions } });

    await nameAndCreate('Release');

    expect(createPlaybook).toHaveBeenCalledWith({ projectId: 'p1', name: 'Release' });
    expect(await screen.findByRole('heading', { name: 'Release' })).toHaveFocus();
  });

  it('leaves the name to the daemon when none is typed', async () => {
    const createPlaybook = vi.fn(() => Promise.resolve(created));
    const listPlaybookVersions = vi.fn(() => Promise.resolve({ currentContentRev: 1, versions: [] }));
    await renderPlaybooks({ api: { createPlaybook, listPlaybookVersions } });

    await nameAndCreate('');

    expect(createPlaybook).toHaveBeenCalledWith({ projectId: 'p1' });
  });

  it('keeps Create busy and ignores a second activation while the creation is in flight', async () => {
    const createPlaybook = vi.fn(() => new Promise<PlaybookView>(() => undefined));
    await renderPlaybooks({ api: { createPlaybook } });
    await nameAndCreate('Release');
    const createButton = screen.getByRole('button', { name: 'Create' });

    await vi.waitFor(() => expect(createButton).toHaveAttribute('aria-disabled', 'true'));
    await userEvent.click(createButton);

    expect(createPlaybook).toHaveBeenCalledTimes(1);
  });

  it('keeps a new draft open when the creation of a cancelled one succeeds', async () => {
    let answerCreation: (value: PlaybookView) => void = () => {};
    let stored: PlaybookView[] = [];
    const createPlaybook = vi.fn(() => new Promise<PlaybookView>((resolve) => { answerCreation = resolve; }));
    const listPlaybooks = vi.fn(() => Promise.resolve(stored));
    await renderPlaybooks({ api: { createPlaybook, listPlaybooks } });

    await nameAndCreate('Release');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await userEvent.click(screen.getByRole('button', { name: 'New playbook' }));
    await userEvent.type(screen.getByLabelText('Name'), 'Nightly');
    stored = [created];
    answerCreation(created);

    expect(await screen.findByRole('button', { name: /Release/ })).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('Nightly');
  });

  it('closes the form on Escape without creating anything and puts the focus back on New playbook', async () => {
    const createPlaybook = vi.fn(() => Promise.resolve(created));
    await renderPlaybooks({ api: { createPlaybook } });
    await userEvent.click(await screen.findByRole('button', { name: 'New playbook' }));
    await userEvent.type(screen.getByLabelText('Name'), 'Release');

    await userEvent.keyboard('{Escape}');

    expect(screen.queryByRole('form', { name: 'New playbook' })).toBeNull();
    expect(screen.getByRole('button', { name: 'New playbook' })).toHaveFocus();
    expect(createPlaybook).not.toHaveBeenCalled();
  });

  it('keeps the form and says why when the daemon refuses', async () => {
    const createPlaybook = vi.fn(() => Promise.reject(new ApiError(400, 'bad request', 'validation_failed')));
    await renderPlaybooks({ api: { createPlaybook } });

    await nameAndCreate('Release');

    expect(await screen.findByTestId('create-playbook-error')).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toHaveValue('Release');
  });
});
