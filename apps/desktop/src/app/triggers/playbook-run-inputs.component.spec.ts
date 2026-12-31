import { screen, within } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../core/fleet-api.service';
import type { PlaybookRunView, PlaybookView } from '../core/playbook-trigger-views';
import { renderTriggers } from './triggers-spec-support';

const playbook = (inputs: PlaybookView['inputs']): PlaybookView => ({
  id: 'pb1', projectId: 'p1', name: 'Release', inputs, contentRev: 3, agentLocked: false, flow: { cells: [] },
  policy: { allowedHosts: [], browserAutoGrant: false, autoDistill: false, maxRunsToKeep: 50 },
  approvedDigest: 'd', approvedAt: '2026-11-05T10:00:00Z', origin: 'native', updatedAt: '2026-11-05T10:00:00Z', secrets: [], unreferencedSecrets: [],
});

const declared: PlaybookView['inputs'] = [
  { name: 'branch', type: 'string', required: true, description: 'Branch to release' },
  { name: 'retries', type: 'number', required: false, default: 3 },
  { name: 'dryRun', type: 'bool', required: false },
  { name: 'labels', type: 'json', required: false },
];

const started: PlaybookRunView = { id: 'r1', playbookId: 'pb1', playbookRev: 3, status: 'running', errorCode: null, startedAt: '2026-11-05T11:00:00Z', endedAt: null, steps: [] };

async function openRunForm({ inputs = declared, runPlaybook = vi.fn(() => Promise.resolve(started)) } = {}) {
  await renderTriggers({
    api: {
      listPlaybooks: vi.fn(() => Promise.resolve([playbook(inputs)])),
      listPlaybookVersions: vi.fn(() => Promise.resolve({ currentContentRev: 3, versions: [] })),
      runPlaybook,
    },
  });
  await userEvent.click(screen.getByRole('tab', { name: 'Playbooks' }));
  await userEvent.click(await screen.findByRole('button', { name: /Release/ }));
  await userEvent.click(await screen.findByRole('button', { name: 'Run' }));
  return { runPlaybook };
}

const form = () => screen.queryByRole('form', { name: 'Run inputs' });
const field = (name: RegExp) => within(form()!).getByLabelText(name);
const startRun = () => userEvent.click(screen.getByRole('button', { name: 'Start run' }));
const type = (name: RegExp, text: string) => userEvent.type(field(name), text.replaceAll('{', '{{').replaceAll('[', '[['));

describe('Run inputs of a playbook', () => {
  it('asks for the declared inputs before running', async () => {
    const { runPlaybook } = await openRunForm();

    expect(field(/branch/)).toHaveFocus();
    expect(form()).toHaveTextContent('Branch to release');
    expect(field(/retries/)).toHaveAttribute('placeholder', '3');
    expect(runPlaybook).not.toHaveBeenCalled();
  });

  it('says that the values are kept in clear, so secrets do not belong there', async () => {
    await openRunForm();

    expect(form()).toHaveAccessibleDescription('These values are kept in clear in the run history. Do not put secrets here.');
  });

  it('runs with each value in its declared type', async () => {
    const { runPlaybook } = await openRunForm();

    await type(/branch/, 'main');
    await type(/retries/, '5');
    await userEvent.selectOptions(field(/dryRun/), 'false');
    await type(/labels/, '["a"]');
    await startRun();

    expect(runPlaybook).toHaveBeenCalledWith('pb1', { branch: 'main', retries: 5, dryRun: false, labels: ['a'] });
    expect(form()).toBeNull();
  });

  it('leaves out the fields left empty, so the daemon applies its defaults', async () => {
    const { runPlaybook } = await openRunForm();

    await type(/branch/, 'main');
    await startRun();

    expect(runPlaybook).toHaveBeenCalledWith('pb1', { branch: 'main' });
  });

  it('does not run while a required input is empty', async () => {
    const { runPlaybook } = await openRunForm();

    await startRun();

    expect(runPlaybook).not.toHaveBeenCalled();
  });

  it('names the required input left empty and moves to it', async () => {
    await openRunForm();
    await type(/retries/, '5');

    await startRun();

    expect(screen.getByRole('alert')).toHaveTextContent('branch is required.');
    expect(field(/branch/)).toHaveFocus();
  });

  it.each([
    { name: /retries/, text: 'many', problem: 'retries must be a number.' },
    { name: /labels/, text: '{oops', problem: 'labels must be valid JSON.' },
  ])('says that $problem and does not run', async ({ name, text, problem }) => {
    const { runPlaybook } = await openRunForm();

    await type(/branch/, 'main');
    await type(name, text);
    await startRun();

    expect(screen.getByRole('alert')).toHaveTextContent(problem);
    expect(runPlaybook).not.toHaveBeenCalled();
  });

  it('keeps Start run busy and ignores a second activation while the run is starting', async () => {
    const { runPlaybook } = await openRunForm({ runPlaybook: vi.fn(() => new Promise<PlaybookRunView>(() => undefined)) });
    await type(/branch/, 'main');

    await startRun();
    await vi.waitFor(() => expect(screen.getByRole('button', { name: 'Start run' })).toHaveAttribute('aria-disabled', 'true'));
    await startRun();

    expect(runPlaybook).toHaveBeenCalledTimes(1);
  });

  it('keeps what was typed when the daemon refuses the run', async () => {
    await openRunForm({ runPlaybook: vi.fn(() => Promise.reject(new ApiError(409, 'not approved', 'playbook_unapproved'))) });

    await type(/branch/, 'main');
    await startRun();

    expect(await screen.findByTestId('run-refused')).toBeInTheDocument();
    expect(field(/branch/)).toHaveValue('main');
  });

  it.each([
    { way: 'Cancel', close: () => userEvent.click(screen.getByRole('button', { name: 'Cancel' })) },
    { way: 'Escape', close: () => userEvent.keyboard('{Escape}') },
  ])('closes on $way without running and forgets the values', async ({ close }) => {
    const { runPlaybook } = await openRunForm();
    await type(/branch/, 'main');

    await close();

    expect(form()).toBeNull();
    expect(screen.getByRole('button', { name: 'Run' })).toHaveFocus();
    await userEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(field(/branch/)).toHaveValue('');
    expect(runPlaybook).not.toHaveBeenCalled();
  });

  it('runs a playbook without inputs at once', async () => {
    const { runPlaybook } = await openRunForm({ inputs: [] });

    expect(form()).toBeNull();
    expect(runPlaybook).toHaveBeenCalledWith('pb1');
  });
});
