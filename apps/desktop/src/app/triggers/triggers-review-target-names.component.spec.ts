import { screen } from '@testing-library/angular/zoneless';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../core/fleet-api.service';
import { FIRST, choose, managerOf, renderTriggers, sessionOf, trigger } from './triggers-spec-support';

const reviewText = () => screen.getByTestId('review-fields');
const sessions = [managerOf('m1', 'Capitaine'), managerOf('m2', 'Éclaireur'), sessionOf({ id: 's1', name: 'Worker A' })];

describe('Triggers: the review names the targets it knows', () => {
  it.each([
    ['the manager a prompt goes to', { run: { kind: 'prompt_manager', managerId: 'm2', prompt: 'x' } }, 'Éclaireur'],
    ['the session a prompt goes to', { run: { kind: 'prompt_session', sessionId: 's1', prompt: 'x' } }, 'Worker A'],
    ['the session a close goes to', { run: { kind: 'close_session', sessionId: 's1' } }, 'Worker A'],
    ['the owner', { ownerManagerId: 'm1' }, 'Capitaine'],
  ] as const)('shows the name of %s', async (_label, overrides, expectedName) => {
    await renderTriggers({ triggers: [trigger(overrides)], sessions });

    await choose(FIRST);

    await vi.waitFor(() => expect(reviewText()).toHaveTextContent(expectedName));
  });

  it('keeps the id visible next to the name, so the human still reads what the daemon uses', async () => {
    await renderTriggers({ triggers: [trigger({ run: { kind: 'close_session', sessionId: 's1' } })], sessions });

    await choose(FIRST);

    await vi.waitFor(() => expect(reviewText()).toHaveTextContent('Worker A'));
    expect(reviewText()).toHaveTextContent('s1');
  });

  it('shows the raw id when no session of the project has it', async () => {
    await renderTriggers({ triggers: [trigger({ run: { kind: 'close_session', sessionId: 'gone-5' } })], sessions });

    await choose(FIRST);

    expect(reviewText()).toHaveTextContent('gone-5');
    expect(reviewText()).not.toHaveTextContent('Worker A');
  });

  it('shows the raw id when the sessions cannot be listed', async () => {
    const listSessions = vi.fn(() => Promise.reject(new ApiError(500, 'boom')));
    await renderTriggers({ triggers: [trigger({ run: { kind: 'close_session', sessionId: 's1' } })], api: { listSessions } });

    await choose(FIRST);

    expect(reviewText()).toHaveTextContent('s1');
    expect(reviewText()).not.toHaveTextContent('Worker A');
  });
});

describe('Triggers: the detail names the playbook a trigger runs', () => {
  const PLAYBOOK_ID = 'pb-7f3a';
  const runsPlaybook = trigger({ run: { kind: 'run_playbook', playbookId: PLAYBOOK_ID, inputs: {} } });
  const listPlaybooks = vi.fn(() => Promise.resolve([{ id: PLAYBOOK_ID, name: 'Nightly sweep', projectId: 'p1', contentRev: 1, flow: { cells: [] } }]));

  it('reads the playbook by name in what the trigger runs', async () => {
    await renderTriggers({ triggers: [runsPlaybook], api: { listPlaybooks } });

    await choose(FIRST);

    expect(await screen.findByText('Runs playbook Nightly sweep')).toBeVisible();
  });

  it('shows the name next to the id in the review', async () => {
    await renderTriggers({ triggers: [runsPlaybook], api: { listPlaybooks } });

    await choose(FIRST);

    await vi.waitFor(() => expect(reviewText()).toHaveTextContent(`Nightly sweep (${PLAYBOOK_ID})`));
  });

  it('reads the id when the playbooks cannot be listed', async () => {
    const refused = vi.fn(() => Promise.reject(new ApiError(500, 'boom')));
    await renderTriggers({ triggers: [runsPlaybook], api: { listPlaybooks: refused } });

    await choose(FIRST);

    expect(await screen.findByText(`Runs playbook ${PLAYBOOK_ID}`)).toBeVisible();
  });
});
