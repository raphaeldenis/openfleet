import { screen, within } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../core/fleet-api.service';
import type { PlaybookRunView, PlaybookView } from '../core/playbook-trigger-views';
import { ERROR_LINE_PAINT, errorLinePaintOf, ringIn, ringPaintOf } from '../design/painted-colours.spec-support';
import { renderTriggers, type FakeApi } from './triggers-spec-support';

const playbook: PlaybookView = {
  id: 'pb1', projectId: 'p1', name: 'Release', inputs: [], contentRev: 3, agentLocked: false,
  flow: { cells: [{ id: 'build', kind: 'script', label: 'Build', program: 'b.sh', args: [], env: {} }] },
  policy: { allowedHosts: [], browserAutoGrant: false, autoDistill: false, maxRunsToKeep: 50 },
  approvedDigest: 'd', approvedAt: '2026-11-05T10:00:00Z', origin: 'native', updatedAt: '2026-11-05T10:00:00Z', secrets: [], unreferencedSecrets: [],
};

const run = (status: PlaybookRunView['status']): PlaybookRunView => ({
  id: 'r1', playbookId: 'pb1', playbookRev: 3, status, errorCode: null, startedAt: '2026-11-05T11:00:00Z', endedAt: null,
  steps: [{ seq: 1, stepId: 'build', status: 'failed', output: null, errorCode: 'script_failed', startedAt: '2026-11-05T11:00:00Z', endedAt: null }],
});

async function openPlaybook(api: FakeApi) {
  await renderTriggers({
    api: {
      listPlaybooks: vi.fn(() => Promise.resolve([playbook])),
      listPlaybookVersions: vi.fn(() => Promise.resolve({ currentContentRev: 3, versions: [] })),
      ...api,
    },
  });
  await userEvent.click(screen.getByRole('tab', { name: 'Playbooks' }));
  await userEvent.click(await screen.findByRole('button', { name: /Release/ }));
}

describe('Playbook runs: colours of the state words', () => {
  it.each(['failed', 'needs_review'] as const)('writes a %s run in the foreground colour inside an error ring', async (status) => {
    await openPlaybook({ listPlaybookRuns: vi.fn(() => Promise.resolve([run(status)])) });

    const entry = await screen.findByTestId('run-r1');

    expect(ringPaintOf(within(entry).getByText(status))).toEqual(ringIn('state-error'));
  });

  it('shows the error code of a cell in an error line', async () => {
    await openPlaybook({ listPlaybookRuns: vi.fn(() => Promise.resolve([run('failed')])), getPlaybookRun: vi.fn(() => Promise.resolve(run('failed'))) });

    await userEvent.click(await screen.findByTestId('run-r1'));
    const [cell] = within(await screen.findByRole('list', { name: 'Cell results' })).getAllByRole('listitem');

    expect(errorLinePaintOf(cell!)).toEqual(ERROR_LINE_PAINT);
  });

  it('sets the error code of a cell apart from its status ring', async () => {
    await openPlaybook({ listPlaybookRuns: vi.fn(() => Promise.resolve([run('failed')])), getPlaybookRun: vi.fn(() => Promise.resolve(run('failed'))) });

    await userEvent.click(await screen.findByTestId('run-r1'));
    const [cell] = within(await screen.findByRole('list', { name: 'Cell results' })).getAllByRole('listitem');

    expect(getComputedStyle(cell!.querySelector('of-error-line')!).marginLeft).toBe('0.5rem');
  });

  it('says why a run was refused in an error line', async () => {
    await openPlaybook({ runPlaybook: vi.fn(() => Promise.reject(new ApiError(409, 'not approved', 'playbook_unapproved'))) });

    await userEvent.click(await screen.findByRole('button', { name: 'Run' }));

    expect(errorLinePaintOf(await screen.findByTestId('run-refused'))).toEqual(ERROR_LINE_PAINT);
  });

  it('says why a run cannot be read in an error line', async () => {
    await openPlaybook({ listPlaybookRuns: vi.fn(() => Promise.resolve([run('failed')])), getPlaybookRun: vi.fn(() => Promise.reject(new ApiError(500, 'boom', 'internal_error'))) });

    await userEvent.click(await screen.findByTestId('run-r1'));

    expect(errorLinePaintOf(await screen.findByTestId('run-error'))).toEqual(ERROR_LINE_PAINT);
  });
});
