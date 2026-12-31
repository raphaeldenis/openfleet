import { screen } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../core/fleet-api.service';
import { FIRST, PROJECT, choose, deferred, letPendingAnswersLand, managerOf, openEditor, renderTriggers, sessionOf, trigger } from './triggers-spec-support';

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

describe('Triggers: the detail names the session a trigger acts on', () => {
  it.each([
    ['Prompts manager Éclaireur', { kind: 'prompt_manager', managerId: 'm2', prompt: 'x' }],
    ['Prompts session Worker A', { kind: 'prompt_session', sessionId: 's1', prompt: 'x' }],
    ['Closes session Worker A', { kind: 'close_session', sessionId: 's1' }],
  ] as const)('reads "%s"', async (sentence, run) => {
    await renderTriggers({ triggers: [trigger({ run })], sessions });

    await choose(FIRST);

    expect(await screen.findByText(sentence)).toBeVisible();
  });

  it('reads the id of a session the project does not have', async () => {
    await renderTriggers({ triggers: [trigger({ run: { kind: 'close_session', sessionId: 'gone-5' } })], sessions });

    await choose(FIRST);

    expect(await screen.findByText('Closes session gone-5')).toBeVisible();
  });

  it('still names the session when the edit form is cancelled before the sessions are listed', async () => {
    const listed = deferred<typeof sessions>();
    const listSessions = vi.fn(() => listed.promise);
    await renderTriggers({ triggers: [trigger({ run: { kind: 'close_session', sessionId: 's1' } })], api: { listSessions } });
    await choose(FIRST);
    await openEditor();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    listed.resolve(sessions);

    expect(await screen.findByText('Closes session Worker A')).toBeVisible();
  });
});

describe('Triggers: the names follow what the daemon lists now', () => {
  const nightlySweep = { id: 'pb-1', name: 'Nightly sweep', projectId: 'p1', contentRev: 1, flow: { cells: [] } };
  const runsPlaybook = { kind: 'run_playbook', playbookId: 'pb-1', inputs: {} } as const;
  const closesWorker = { kind: 'close_session', sessionId: 's1' } as const;
  const chooseAgain = () => choose(FIRST);

  it('reads the id of a playbook that a later list no longer has', async () => {
    const listPlaybooks = vi.fn().mockResolvedValueOnce([nightlySweep]).mockResolvedValue([]);
    await renderTriggers({ triggers: [trigger({ run: runsPlaybook })], api: { listPlaybooks } });
    await choose(FIRST);
    await screen.findByText('Runs playbook Nightly sweep');

    await chooseAgain();

    expect(await screen.findByText('Runs playbook pb-1')).toBeVisible();
  });

  it('reads the id of a session that a later list no longer has', async () => {
    const listSessions = vi.fn().mockResolvedValueOnce(sessions).mockResolvedValue([]);
    await renderTriggers({ triggers: [trigger({ run: closesWorker })], api: { listSessions } });
    await choose(FIRST);
    await screen.findByText('Closes session Worker A');

    await chooseAgain();

    expect(await screen.findByText('Closes session s1')).toBeVisible();
  });

  it('keeps the newer list when an older one answers after it', async () => {
    const older = deferred<typeof sessions>();
    const listSessions = vi.fn().mockReturnValueOnce(older.promise).mockResolvedValue([]);
    const { fixture } = await renderTriggers({ triggers: [trigger({ run: closesWorker })], api: { listSessions } });
    await choose(FIRST);
    await chooseAgain();

    older.resolve(sessions);
    await letPendingAnswersLand(fixture);

    expect(screen.getByText('Closes session s1')).toBeVisible();
  });

  it.each([
    ['playbook', runsPlaybook, 'Runs playbook pb-1'],
    ['session', closesWorker, 'Closes session s1'],
  ] as const)('reads the id, not the %s name of the project just left', async (_, run, sentence) => {
    const onlyFirstProject = <T>(value: T) => vi.fn().mockResolvedValueOnce(value).mockRejectedValue(new ApiError(500, 'boom'));
    const listProjects = vi.fn(() => Promise.resolve({ items: [PROJECT, { id: 'p2', name: 'Beta' }], total: 2, limit: 200, offset: 0 }));
    const listTriggers = vi.fn((projectId: string) => Promise.resolve([trigger({ projectId, run })]));
    await renderTriggers({ api: { listProjects, listTriggers, listPlaybooks: onlyFirstProject([nightlySweep]), listSessions: onlyFirstProject(sessions) } });
    await choose(FIRST);
    await vi.waitFor(() => expect(screen.queryByText(sentence)).toBeNull());

    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Project' }), 'p2');
    await choose(FIRST);

    expect(await screen.findByText(sentence)).toBeVisible();
  });

  it('names the playbook of a trigger that a refused arming turns into a playbook run', async () => {
    const listTriggers = vi.fn().mockResolvedValueOnce([trigger()]).mockResolvedValue([trigger({ run: runsPlaybook, contentRev: 3 })]);
    const armTrigger = vi.fn(() => Promise.reject(new ApiError(409, 'conflict', 'stale_revision')));
    await renderTriggers({ api: { listTriggers, armTrigger, listPlaybooks: vi.fn(() => Promise.resolve([nightlySweep])) } });
    await choose(FIRST);

    await userEvent.click(screen.getByRole('button', { name: 'Arm revision 2' }));

    expect(await screen.findByText('Runs playbook Nightly sweep')).toBeVisible();
  });
});

describe('Triggers: the names beside each other, after a cancelled form, and with hidden characters', () => {
  const playbookNamed = (name: string) => ({ id: 'pb-1', name, projectId: 'p1', contentRev: 1, flow: { cells: [] } });
  const runsPlaybook = { kind: 'run_playbook', playbookId: 'pb-1', inputs: {} } as const;

  it('names both the owner and the playbook in the review', async () => {
    await renderTriggers({ triggers: [trigger({ run: runsPlaybook })], sessions, api: { listPlaybooks: vi.fn(() => Promise.resolve([playbookNamed('Nightly sweep')])) } });

    await choose(FIRST);

    await vi.waitFor(() => expect(reviewText()).toHaveTextContent('Nightly sweep (pb-1)'));
    expect(reviewText()).toHaveTextContent('Capitaine (m1)');
  });

  it('still names the playbook when the edit form is cancelled before the playbooks are listed', async () => {
    const listed = deferred<ReturnType<typeof playbookNamed>[]>();
    await renderTriggers({ triggers: [trigger({ run: runsPlaybook })], api: { listPlaybooks: vi.fn(() => listed.promise) } });
    await choose(FIRST);
    await openEditor();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    listed.resolve([playbookNamed('Nightly sweep')]);

    expect(await screen.findByText('Runs playbook Nightly sweep')).toBeVisible();
  });

  it.each([
    ['playbook', runsPlaybook, 'Runs playbook Net\\u202etoyage'],
    ['session', { kind: 'close_session', sessionId: 's9' } as const, 'Closes session Net\\u202etoyage'],
  ])('writes a hidden direction character of a %s name as its code', async (_, run, sentence) => {
    const listPlaybooks = vi.fn(() => Promise.resolve([playbookNamed('Net\u202Etoyage')]));
    await renderTriggers({ triggers: [trigger({ run })], sessions: [sessionOf({ id: 's9', name: 'Net\u202Etoyage' })], api: { listPlaybooks } });

    await choose(FIRST);

    expect(await screen.findByText(sentence)).toBeVisible();
    expect(reviewText().textContent).not.toContain('\u202E');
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
