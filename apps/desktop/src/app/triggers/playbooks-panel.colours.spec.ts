import { screen, within } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../core/fleet-api.service';
import type { PlaybookView } from '../core/playbook-trigger-views';
import { ERROR_LINE_PAINT, errorLinePaintOf, ringIn, ringPaintOf } from '../design/painted-colours.spec-support';
import { renderTriggers, type FakeApi } from './triggers-spec-support';

const playbook: PlaybookView = {
  id: 'pb1', projectId: 'p1', name: 'Release', inputs: [], contentRev: 3, agentLocked: false, flow: { cells: [] },
  policy: { allowedHosts: [], browserAutoGrant: false, autoDistill: false, maxRunsToKeep: 50 },
  approvedDigest: 'd', approvedAt: '2026-11-05T10:00:00Z', origin: 'native', updatedAt: '2026-11-05T10:00:00Z', secrets: [], unreferencedSecrets: [],
};

async function openPlaybooks(api: FakeApi = {}) {
  await renderTriggers({
    api: {
      listPlaybooks: vi.fn(() => Promise.resolve([playbook])),
      listPlaybookVersions: vi.fn(() => Promise.resolve({ currentContentRev: 3, versions: [{ rev: 2, source: 'app', cellCount: 1 }] })),
      ...api,
    },
  });
  await userEvent.click(screen.getByRole('tab', { name: 'Playbooks' }));
}

const openRelease = async () => userEvent.click(await screen.findByRole('button', { name: /Release/ }));

describe('Playbooks: colours of the state words', () => {
  it('writes a missing secret in the foreground colour inside an error ring', async () => {
    await openPlaybooks({
      listPlaybooks: vi.fn(() => Promise.resolve([{ ...playbook, secrets: ['TOKEN'] }])),
      getPlaybookSecretStatus: vi.fn(() => Promise.resolve({ status: 'missing' })),
    });

    await openRelease();
    const secret = await screen.findByTestId('secret-TOKEN');

    expect(ringPaintOf(within(secret).getByText('Missing'))).toEqual(ringIn('state-error'));
  });

  it('says why a playbook was not created in an error line', async () => {
    await openPlaybooks({ createPlaybook: vi.fn(() => Promise.reject(new ApiError(400, 'bad', 'validation_failed'))) });
    await userEvent.click(screen.getByRole('button', { name: 'New playbook' }));

    await userEvent.click(screen.getByRole('button', { name: 'Create' }));

    expect(errorLinePaintOf(await screen.findByTestId('create-playbook-error'))).toEqual(ERROR_LINE_PAINT);
  });

  it('says why a revision cannot be read in an error line', async () => {
    await openPlaybooks({ getPlaybookVersion: vi.fn(() => Promise.reject(new ApiError(500, 'boom', 'internal_error'))) });
    await openRelease();

    await userEvent.click(await screen.findByRole('button', { name: 'Read revision 2' }));

    expect(errorLinePaintOf(await screen.findByTestId('version-error'))).toEqual(ERROR_LINE_PAINT);
  });

  it('says why a revision was not restored in an error line', async () => {
    await openPlaybooks({ restorePlaybookVersion: vi.fn(() => Promise.reject(new ApiError(409, 'stale', 'content_rev_conflict'))) });
    await openRelease();

    await userEvent.click(await screen.findByRole('button', { name: 'Restore revision 2' }));

    expect(errorLinePaintOf(await screen.findByTestId('restore-error'))).toEqual(ERROR_LINE_PAINT);
  });
});
