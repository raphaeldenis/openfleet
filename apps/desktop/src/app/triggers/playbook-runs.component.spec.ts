import { screen, within } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../core/fleet-api.service';
import type { PlaybookRunStepView, PlaybookRunView, PlaybookView } from '../core/playbook-trigger-views';
import { absoluteDateLabel } from '../design/age-label';
import { renderTriggers, type FakeApi } from './triggers-spec-support';

const playbook: PlaybookView = {
  id: 'pb1', projectId: 'p1', name: 'Release', inputs: [], contentRev: 3, agentLocked: false,
  flow: { cells: [{ id: 'build', kind: 'script', label: 'Build', program: 'b.sh', args: [], env: {} }, { id: 'publish', kind: 'manual', label: 'Publish', prompt: 'ok?' }] },
  policy: { allowedHosts: [], browserAutoGrant: false, autoDistill: false, maxRunsToKeep: 50 },
  approvedDigest: 'd', approvedAt: '2026-11-05T10:00:00Z', origin: 'native', updatedAt: '2026-11-05T10:00:00Z', secrets: [], unreferencedSecrets: [],
};

const step = (overrides: Partial<PlaybookRunStepView> = {}): PlaybookRunStepView => ({
  seq: 1, stepId: 'build', status: 'succeeded', output: { exitCode: 0 }, errorCode: null, startedAt: '2026-11-05T11:00:00Z', endedAt: '2026-11-05T11:00:02Z', ...overrides,
});

const run = (overrides: Partial<PlaybookRunView> = {}): PlaybookRunView => ({
  id: 'r1', playbookId: 'pb1', playbookRev: 3, status: 'succeeded', errorCode: null, startedAt: '2026-11-05T11:00:00Z', endedAt: '2026-11-05T11:00:02Z', steps: [step()], ...overrides,
});

async function openPlaybook(api: FakeApi = {}) {
  const rendered = await renderTriggers({
    api: {
      listPlaybooks: vi.fn(() => Promise.resolve([playbook])),
      listPlaybookVersions: vi.fn(() => Promise.resolve({ currentContentRev: 3, versions: [] })),
      ...api,
    },
  });
  await userEvent.click(screen.getByRole('tab', { name: 'Playbooks' }));
  await userEvent.click(await screen.findByRole('button', { name: /Release/ }));
  return rendered;
}

const clickRun = async () => userEvent.click(await screen.findByRole('button', { name: 'Run' }));
const cellResults = async () => within(await screen.findByRole('list', { name: 'Cell results' })).getAllByRole('listitem');

describe('Playbook runs', () => {
  it('lists the runs newest first', async () => {
    const listPlaybookRuns = vi.fn(() => Promise.resolve([run({ id: 'old', status: 'failed' }), run({ id: 'new', status: 'succeeded' })]));

    await openPlaybook({ listPlaybookRuns });

    const entries = within(await screen.findByRole('list', { name: 'Runs of the playbook' })).getAllByRole('button');
    expect(entries.map((entry) => entry.getAttribute('data-testid'))).toEqual(['run-new', 'run-old']);
    expect(listPlaybookRuns).toHaveBeenCalledWith('pb1');
  });

  it('shows when a run started as a local date and time, not as the raw timestamp', async () => {
    await openPlaybook({ listPlaybookRuns: vi.fn(() => Promise.resolve([run()])) });

    const entry = await screen.findByTestId('run-r1');

    expect(entry).toHaveTextContent(absoluteDateLabel('2026-11-05T11:00:00Z')!);
    expect(entry).not.toHaveTextContent('2026-11-05T11:00:00Z');
  });

  it('says "1 cell" for a playbook of one cell', async () => {
    const single = { ...playbook, flow: { cells: playbook.flow.cells.slice(0, 1) } };

    await openPlaybook({ listPlaybooks: vi.fn(() => Promise.resolve([single])) });

    expect(screen.getByRole('button', { name: /Release/ })).toHaveTextContent('1 cell · rev. 3');
  });

  it('starts a run and shows the result of each cell, the ones not reached included', async () => {
    const started = run({ status: 'running', endedAt: null, steps: [step({ status: 'running', output: null, endedAt: null })] });
    const runPlaybook = vi.fn(() => Promise.resolve(started));
    const listPlaybookRuns = vi.fn().mockResolvedValueOnce([]).mockResolvedValue([started]);

    await openPlaybook({ runPlaybook, listPlaybookRuns, getPlaybookRun: vi.fn(() => Promise.resolve(started)) });
    await clickRun();

    expect(runPlaybook).toHaveBeenCalledWith('pb1');
    const [build, publish] = await cellResults();
    expect(build).toHaveTextContent('Build');
    expect(build).toHaveTextContent('running');
    expect(publish).toHaveTextContent('Publish');
    expect(publish).toHaveTextContent('not run');
  });

  it('reads one run again when it is chosen, with the output and error of its cells', async () => {
    const failed = run({ status: 'failed', errorCode: 'script_failed', steps: [step({ status: 'failed', errorCode: 'script_failed', output: { exitCode: 2 } })] });
    const getPlaybookRun = vi.fn(() => Promise.resolve(failed));

    await openPlaybook({ listPlaybookRuns: vi.fn(() => Promise.resolve([failed])), getPlaybookRun });
    await userEvent.click(await screen.findByTestId('run-r1'));

    expect(getPlaybookRun).toHaveBeenCalledWith('r1');
    const [build] = await cellResults();
    expect(build).toHaveTextContent('script_failed');
    expect(build).toHaveTextContent('"exitCode": 2');
  });

  it('names the steps of an older revision by their id, since a cell can be renamed since', async () => {
    const older = run({ playbookRev: 2 });

    await openPlaybook({ listPlaybookRuns: vi.fn(() => Promise.resolve([older])), getPlaybookRun: vi.fn(() => Promise.resolve(older)) });
    await userEvent.click(await screen.findByTestId('run-r1'));

    const [build] = await cellResults();
    expect(build).toHaveTextContent('build');
    expect(build).not.toHaveTextContent('Build');
  });

  it('keeps the run chosen while another one was starting', async () => {
    const earlier = run({ id: 'earlier', status: 'failed' });
    const started = run({ id: 'started', status: 'running' });
    let answerStart: (value: PlaybookRunView) => void = () => {};
    const runPlaybook = vi.fn(() => new Promise<PlaybookRunView>((resolve) => { answerStart = resolve; }));
    const listPlaybookRuns = vi.fn().mockResolvedValueOnce([earlier]).mockResolvedValue([earlier, started]);

    await openPlaybook({ runPlaybook, listPlaybookRuns, getPlaybookRun: vi.fn(() => Promise.resolve(earlier)) });
    await clickRun();
    await userEvent.click(await screen.findByTestId('run-earlier'));
    answerStart(started);

    expect(await screen.findByTestId('run-started')).not.toHaveAttribute('aria-current');
    expect(screen.getByTestId('run-earlier')).toHaveAttribute('aria-current', 'true');
  });

  it('keeps Run busy and ignores a second activation while the run is starting', async () => {
    const runPlaybook = vi.fn(() => new Promise<PlaybookRunView>(() => undefined));
    await openPlaybook({ runPlaybook });
    const runButton = await screen.findByRole('button', { name: 'Run' });

    await userEvent.click(runButton);
    await vi.waitFor(() => expect(runButton).toHaveAttribute('aria-disabled', 'true'));
    await userEvent.click(runButton);

    expect(runPlaybook).toHaveBeenCalledTimes(1);
  });

  it('shows the daemon refusal of an unapproved playbook', async () => {
    const runPlaybook = vi.fn(() => Promise.reject(new ApiError(409, 'not approved', 'playbook_unapproved')));

    await openPlaybook({ runPlaybook });
    await clickRun();

    expect(await screen.findByTestId('run-refused')).toHaveTextContent('No one approved this playbook as it stands');
  });
});
