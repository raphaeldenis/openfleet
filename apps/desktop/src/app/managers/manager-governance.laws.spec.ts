import { render, screen, waitFor, within } from '@testing-library/angular/zoneless';
import { inputBinding, signal } from '@angular/core';
import userEvent from '@testing-library/user-event';
import { provideRouter } from '@angular/router';
import type { LawView, ManagerGovernanceWithLawsView } from '@openfleet/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';
import { connectToScriptedDaemon } from '../inbox/governance-events-harness';
import { expectActionable } from '../../testing/busy-control.testing';
import { ManagerGovernanceComponent } from './manager-governance.component';

const MANAGER_ID = 'm1';
const CONFLICT_COPY = 'This law changed since you opened it, so it was not withdrawn. Read it again before you withdraw it.';
const EDIT_CONFLICT_COPY = 'This law changed since you opened it. Change your draft to save over it.';
const UNSAVED_CONFLICT_COPY = 'This law changed since you opened it. Your change was not saved.';

const law = (patch: Partial<LawView> = {}): LawView => ({
  id: 'law-1', managerId: MANAGER_ID, text: 'Never force-push', status: 'active', revision: 1,
  createdAt: '2026-10-13T10:00:00.000Z', updatedAt: '2026-10-13T10:00:00.000Z', approvedBy: 'admin', source: 'proposal', proposalId: 'prop-1', ...patch,
});

const viewWith = (laws: LawView[]): ManagerGovernanceWithLawsView => ({ laws, resourceGrants: [], pending: [], queued: [], denied: [], history: [], governanceEvictedDenials: 0 });

const lawConflict = () => new ApiError(409, 'PATCH → 409', 'law_revision_conflict', {
  error: 'law_revision_conflict', kind: 'conflict', retry: 'after_refresh', message: 'the law changed since it was read.', detail: { currentRev: 2 },
});

/** A save the daemon has not answered yet: the test decides when and how it does. */
function pendingSave() {
  let accept: () => void = () => undefined;
  let refuse: (reason: ApiError) => void = () => undefined;
  const answer = new Promise<void>((resolve, reject) => {
    accept = resolve;
    refuse = reject;
  });
  return { answer, accept: () => accept(), refuse: (reason: ApiError) => refuse(reason) };
}

async function renderSection(laws: LawView[], apiPatch: Record<string, unknown> = {}) {
  const daemon = await connectToScriptedDaemon();
  const api = {
    getManagerGovernance: vi.fn().mockResolvedValue(viewWith(laws)),
    editLaw: vi.fn().mockResolvedValue({}),
    withdrawLaw: vi.fn().mockResolvedValue({}),
    getNote: vi.fn(),
    getDataStore: vi.fn(),
    ...apiPatch,
  };
  await render(ManagerGovernanceComponent, {
    bindings: [inputBinding('managerId', signal(MANAGER_ID)), inputBinding('projectId', () => 'p1')],
    providers: [provideRouter([]), { provide: FleetApiService, useValue: api }, { provide: FleetEventsService, useValue: daemon.events }],
  });
  return { ...daemon, api };
}

const lawsSection = () => screen.findByTestId('manager-governance-laws');
const editButton = (excerpt: string) => screen.getByRole('button', { name: `Edit law: ${excerpt}` });
const withdrawButton = (excerpt: string) => screen.getByRole('button', { name: `Withdraw law: ${excerpt}` });

afterEach(() => vi.unstubAllGlobals());

describe('the laws of a manager', () => {
  it('shows each active law with its text, revision and provenance', async () => {
    await renderSection([law(), law({ id: 'law-2', text: 'Close a session before a new branch', revision: 3, source: 'legacy' })]);

    const section = await lawsSection();
    expect(within(section).getByText('Never force-push')).toBeVisible();
    expect(within(section).getByText('Close a session before a new branch')).toBeVisible();
    expect(within(section).getByText(/Revision 3/)).toBeVisible();
    expect(within(section).getByText(/Approved proposal/)).toBeVisible();
  });

  it('lists a withdrawn law apart from the active ones, without an Edit or a Withdraw', async () => {
    await renderSection([law(), law({ id: 'law-2', text: 'Old rule', status: 'withdrawn', revision: 2, withdrawnAt: '2026-10-14T10:00:00.000Z', withdrawnBy: 'admin' })]);

    const withdrawn = await screen.findByTestId('manager-governance-withdrawn-laws');
    expect(within(withdrawn).getByText('Old rule')).toBeVisible();
    expect(within(withdrawn).queryByRole('button')).toBeNull();
    expect(within(await lawsSection()).queryByText('Old rule')).toBeNull();
  });

  it('says nothing about the age of a law whose date cannot be read', async () => {
    await renderSection([
      law({ updatedAt: 'not-a-date' }),
      law({ id: 'law-2', text: 'Old rule', status: 'withdrawn', revision: 2, withdrawnAt: 'not-a-date', withdrawnBy: 'admin' }),
    ]);

    const active = await lawsSection();
    const withdrawn = await screen.findByTestId('manager-governance-withdrawn-laws');
    expect(within(active).getByText('Revision 1 · Approved proposal')).toBeVisible();
    expect(within(withdrawn).getByText('Revision 2 · Approved proposal · withdrawn')).toBeVisible();
  });

  describe('editing', () => {
    it('saves the new text with the revision that was read, then shows the new text', async () => {
      const { api } = await renderSection([law()]);
      await lawsSection();
      api.getManagerGovernance.mockResolvedValue(viewWith([law({ text: 'Never force-push to main', revision: 2 })]));

      await userEvent.click(editButton('Never force-push'));
      const field = screen.getByRole('textbox', { name: 'Law text' });
      expect(field).toHaveValue('Never force-push');
      await userEvent.clear(field);
      await userEvent.type(field, 'Never force-push to main');
      await userEvent.click(screen.getByRole('button', { name: 'Save law' }));

      expect(api.editLaw).toHaveBeenCalledWith({ lawId: 'law-1', text: 'Never force-push to main', expectedRevision: 1 });
      expect(await screen.findByText('Never force-push to main')).toBeVisible();
      expect(screen.queryByRole('textbox', { name: 'Law text' })).toBeNull();
    });

    it('refuses to save a blank text', async () => {
      const { api } = await renderSection([law()]);
      await lawsSection();

      await userEvent.click(editButton('Never force-push'));
      await userEvent.clear(screen.getByRole('textbox', { name: 'Law text' }));

      expect(screen.getByRole('button', { name: 'Save law' })).toBeDisabled();
      expect(api.editLaw).not.toHaveBeenCalled();
    });

    it('user cannot save a law twice while the save is in progress', async () => {
      const editLaw = vi.fn().mockReturnValue(new Promise(() => undefined));
      await renderSection([law()], { editLaw });
      await lawsSection();
      await userEvent.click(editButton('Never force-push'));
      const saveButton = screen.getByRole('button', { name: 'Save law' });

      await userEvent.click(saveButton);
      expect(saveButton).toHaveAttribute('aria-disabled', 'true');
      await userEvent.click(saveButton);

      expect(editLaw).toHaveBeenCalledTimes(1);
    });

    it('drops the edit and keeps the text when Cancel is pressed', async () => {
      const { api } = await renderSection([law()]);
      await lawsSection();
      await userEvent.click(editButton('Never force-push'));
      await userEvent.type(screen.getByRole('textbox', { name: 'Law text' }), ' anywhere');

      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));

      expect(screen.queryByRole('textbox', { name: 'Law text' })).toBeNull();
      expect(screen.getByText('Never force-push')).toBeVisible();
      expect(api.editLaw).not.toHaveBeenCalled();
    });

    it('tells that the law changed, reloads it and keeps the draft of the user when the revision is stale', async () => {
      const editLaw = vi.fn().mockRejectedValue(lawConflict());
      const { api } = await renderSection([law()], { editLaw });
      await lawsSection();
      api.getManagerGovernance.mockResolvedValue(viewWith([law({ text: 'Never force-push to main', revision: 2 })]));
      await userEvent.click(editButton('Never force-push'));
      const field = screen.getByRole('textbox', { name: 'Law text' });
      await userEvent.clear(field);
      await userEvent.type(field, 'My own wording');

      await userEvent.click(screen.getByRole('button', { name: 'Save law' }));

      expect(await screen.findByText(EDIT_CONFLICT_COPY)).toBeVisible();
      await waitFor(() => expect(api.getManagerGovernance).toHaveBeenCalledTimes(2));
      expect(screen.getByRole('textbox', { name: 'Law text' })).toHaveValue('My own wording');
      expect(await screen.findByText('Never force-push to main')).toBeVisible();
    });

    it('user cannot overwrite the newer revision with a second Enter on Save', async () => {
      const editLaw = vi.fn().mockRejectedValueOnce(lawConflict()).mockResolvedValue({});
      const { api } = await renderSection([law()], { editLaw });
      await lawsSection();
      api.getManagerGovernance.mockResolvedValue(viewWith([law({ text: 'Never force-push to main', revision: 2 })]));
      await userEvent.click(editButton('Never force-push'));
      await userEvent.type(screen.getByRole('textbox', { name: 'Law text' }), '!');
      const saveButton = screen.getByRole('button', { name: 'Save law' });
      saveButton.focus();
      await userEvent.keyboard('{Enter}');
      await screen.findByText('Never force-push to main');

      await userEvent.keyboard('{Enter}');

      expect(editLaw).toHaveBeenCalledTimes(1);
      expect(saveButton).toHaveFocus();
      expect(saveButton).toHaveAttribute('aria-disabled', 'true');
    });

    it('user can still cancel after a conflict, which drops the message about the draft', async () => {
      const editLaw = vi.fn().mockRejectedValue(lawConflict());
      await renderSection([law()], { editLaw });
      await lawsSection();
      await userEvent.click(editButton('Never force-push'));
      await userEvent.click(screen.getByRole('button', { name: 'Save law' }));
      await screen.findByText(EDIT_CONFLICT_COPY);

      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));

      expect(screen.queryByRole('textbox', { name: 'Law text' })).toBeNull();
      expect(screen.queryByText(EDIT_CONFLICT_COPY)).toBeNull();
    });

    it('saves another law against its own revision when the conflict of a cancelled edit arrives late', async () => {
      const lawA = law();
      const lawB = law({ id: 'law-2', text: 'Close idle sessions' });
      const firstSave = pendingSave();
      const editLaw = vi.fn().mockReturnValueOnce(firstSave.answer).mockResolvedValue({});
      const { api } = await renderSection([lawA, lawB], { editLaw });
      await lawsSection();
      api.getManagerGovernance.mockResolvedValue(viewWith([law({ text: 'Never force-push to main', revision: 2 }), lawB]));
      await userEvent.click(editButton('Never force-push'));
      await userEvent.click(screen.getByRole('button', { name: 'Save law' }));
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await userEvent.click(editButton('Close idle sessions'));
      firstSave.refuse(lawConflict());
      await screen.findByText('Never force-push to main');

      expectActionable(screen.getByRole('button', { name: 'Save law' }));
      expect(screen.getByText(UNSAVED_CONFLICT_COPY)).toBeVisible();
      await userEvent.click(screen.getByRole('button', { name: 'Save law' }));

      expect(editLaw).toHaveBeenLastCalledWith({ lawId: 'law-2', text: 'Close idle sessions', expectedRevision: 1 });
    });

    it('does not move a reopened editor to the revision that refused the cancelled one', async () => {
      const firstSave = pendingSave();
      const editLaw = vi.fn().mockReturnValueOnce(firstSave.answer).mockResolvedValue({});
      const { api } = await renderSection([law()], { editLaw });
      await lawsSection();
      api.getManagerGovernance.mockResolvedValue(viewWith([law({ text: 'Never force-push to main', revision: 2 })]));
      await userEvent.click(editButton('Never force-push'));
      await userEvent.click(screen.getByRole('button', { name: 'Save law' }));
      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await userEvent.click(editButton('Never force-push'));
      firstSave.refuse(lawConflict());
      await screen.findByText('Never force-push to main');

      await userEvent.type(screen.getByRole('textbox', { name: 'Law text' }), '!');
      await userEvent.click(screen.getByRole('button', { name: 'Save law' }));

      expect(editLaw).toHaveBeenLastCalledWith({ lawId: 'law-1', text: 'Never force-push!', expectedRevision: 1 });
    });

    it('keeps the draft of another law when an earlier save succeeds late', async () => {
      const firstSave = pendingSave();
      const editLaw = vi.fn().mockReturnValue(firstSave.answer);
      const { api } = await renderSection([law(), law({ id: 'law-2', text: 'Close idle sessions' })], { editLaw });
      await lawsSection();
      await userEvent.click(editButton('Never force-push'));
      await userEvent.click(screen.getByRole('button', { name: 'Save law' }));
      await userEvent.click(editButton('Close idle sessions'));
      await userEvent.type(screen.getByRole('textbox', { name: 'Law text' }), ' early');

      firstSave.accept();
      await waitFor(() => expect(api.getManagerGovernance).toHaveBeenCalledTimes(2));

      expect(screen.getByRole('textbox', { name: 'Law text' })).toHaveValue('Close idle sessions early');
    });

    it('drops the message about a draft once another law is edited', async () => {
      const editLaw = vi.fn().mockRejectedValue(lawConflict());
      await renderSection([law(), law({ id: 'law-2', text: 'Close idle sessions' })], { editLaw });
      await lawsSection();
      await userEvent.click(editButton('Never force-push'));
      await userEvent.click(screen.getByRole('button', { name: 'Save law' }));
      await screen.findByText(EDIT_CONFLICT_COPY);

      await userEvent.click(editButton('Close idle sessions'));

      expect(screen.queryByText(EDIT_CONFLICT_COPY)).toBeNull();
    });

    it.each([
      { change: 'adds a trailing space', typed: ' ' },
      { change: 'types a letter and deletes it', typed: 'x{Backspace}' },
    ])('keeps Save unavailable when the user $change, which leaves the refused text', async ({ typed }) => {
      const editLaw = vi.fn().mockRejectedValue(lawConflict());
      await renderSection([law()], { editLaw });
      await lawsSection();
      await userEvent.click(editButton('Never force-push'));
      await userEvent.click(screen.getByRole('button', { name: 'Save law' }));
      await screen.findByText(EDIT_CONFLICT_COPY);

      await userEvent.type(screen.getByRole('textbox', { name: 'Law text' }), typed);
      await userEvent.click(screen.getByRole('button', { name: 'Save law' }));

      expect(screen.getByRole('button', { name: 'Save law' })).toHaveAttribute('aria-disabled', 'true');
      expect(editLaw).toHaveBeenCalledTimes(1);
    });

    it('keeps Save unavailable for what was typed while the refused save was pending', async () => {
      const firstSave = pendingSave();
      const editLaw = vi.fn().mockReturnValueOnce(firstSave.answer).mockResolvedValue({});
      await renderSection([law()], { editLaw });
      await lawsSection();
      await userEvent.click(editButton('Never force-push'));
      await userEvent.click(screen.getByRole('button', { name: 'Save law' }));
      await userEvent.type(screen.getByRole('textbox', { name: 'Law text' }), ' anywhere');
      firstSave.refuse(lawConflict());
      await screen.findByText(EDIT_CONFLICT_COPY);

      await userEvent.click(screen.getByRole('button', { name: 'Save law' }));

      expect(screen.getByRole('button', { name: 'Save law' })).toHaveAttribute('aria-disabled', 'true');
      expect(editLaw).toHaveBeenCalledTimes(1);
    });

    it('describes the unavailable Save with the conflict message, until the draft changes', async () => {
      const editLaw = vi.fn().mockRejectedValue(lawConflict());
      await renderSection([law()], { editLaw });
      await lawsSection();
      await userEvent.click(editButton('Never force-push'));
      await userEvent.click(screen.getByRole('button', { name: 'Save law' }));
      await screen.findByText(EDIT_CONFLICT_COPY);
      const saveButton = screen.getByRole('button', { name: 'Save law' });

      expect(saveButton).toHaveAccessibleDescription(EDIT_CONFLICT_COPY);
      await userEvent.type(screen.getByRole('textbox', { name: 'Law text' }), '!');

      expect(saveButton).not.toHaveAccessibleDescription();
    });

    it('saves the kept draft against the reloaded revision', async () => {
      const editLaw = vi.fn().mockRejectedValueOnce(lawConflict()).mockResolvedValue({});
      const { api } = await renderSection([law()], { editLaw });
      await lawsSection();
      api.getManagerGovernance.mockResolvedValue(viewWith([law({ text: 'Never force-push to main', revision: 2 })]));
      await userEvent.click(editButton('Never force-push'));
      const field = screen.getByRole('textbox', { name: 'Law text' });
      await userEvent.clear(field);
      await userEvent.type(field, 'My own wording');
      await userEvent.click(screen.getByRole('button', { name: 'Save law' }));
      await screen.findByText('Never force-push to main');

      await userEvent.type(field, ' for good');
      expectActionable(screen.getByRole('button', { name: 'Save law' }));
      await userEvent.click(screen.getByRole('button', { name: 'Save law' }));

      expect(editLaw).toHaveBeenLastCalledWith({ lawId: 'law-1', text: 'My own wording for good', expectedRevision: 2 });
    });

    it('says the daemon cannot be reached after a network failure and keeps the draft', async () => {
      const editLaw = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));
      await renderSection([law()], { editLaw });
      await lawsSection();
      await userEvent.click(editButton('Never force-push'));
      await userEvent.type(screen.getByRole('textbox', { name: 'Law text' }), '!');

      await userEvent.click(screen.getByRole('button', { name: 'Save law' }));

      expect(await screen.findByText(/Can’t reach the OpenFleet daemon/)).toBeVisible();
      expect(screen.getByRole('textbox', { name: 'Law text' })).toHaveValue('Never force-push!');
    });
  });

  describe('where the keyboard focus goes when the editor closes', () => {
    async function openEditor() {
      const rendered = await renderSection([law(), law({ id: 'law-2', text: 'Always open a pull request' })]);
      await lawsSection();
      editButton('Never force-push').focus();
      await userEvent.keyboard('{Enter}');
      return rendered;
    }

    const expectFocusOnEdit = () => waitFor(() => expect(editButton('Never force-push')).toHaveFocus());

    it('returns to Edit when Escape closes the editor', async () => {
      await openEditor();

      await userEvent.keyboard('{Escape}');

      await expectFocusOnEdit();
    });

    it.each(['Cancel', 'Save law'])('returns to Edit after %s', async (name) => {
      await openEditor();

      screen.getByRole('button', { name }).focus();
      await userEvent.keyboard('{Enter}');

      await expectFocusOnEdit();
    });
  });

  describe('withdrawing', () => {
    it('asks for a confirmation before anything is sent', async () => {
      const { api } = await renderSection([law()]);
      await lawsSection();

      await userEvent.click(withdrawButton('Never force-push'));

      expect(screen.getByRole('button', { name: 'Confirm withdrawal' })).toBeVisible();
      expect(api.withdrawLaw).not.toHaveBeenCalled();
    });

    it('sends nothing when the confirmation is cancelled', async () => {
      const { api } = await renderSection([law()]);
      await lawsSection();
      await userEvent.click(withdrawButton('Never force-push'));

      await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));

      expect(screen.queryByRole('button', { name: 'Confirm withdrawal' })).toBeNull();
      expect(api.withdrawLaw).not.toHaveBeenCalled();
    });

    it('user cannot confirm a withdrawal twice while it is in progress', async () => {
      const withdrawLaw = vi.fn().mockReturnValue(new Promise(() => undefined));
      await renderSection([law()], { withdrawLaw });
      await lawsSection();
      await userEvent.click(withdrawButton('Never force-push'));
      const confirmButton = screen.getByRole('button', { name: 'Confirm withdrawal' });

      await userEvent.click(confirmButton);
      expect(confirmButton).toHaveAttribute('aria-disabled', 'true');
      await userEvent.click(confirmButton);

      expect(withdrawLaw).toHaveBeenCalledTimes(1);
    });

    it('withdraws the law at the revision that was read and moves it to the withdrawn laws', async () => {
      const { api } = await renderSection([law({ revision: 4 })]);
      await lawsSection();
      api.getManagerGovernance.mockResolvedValue(viewWith([law({ revision: 5, status: 'withdrawn', withdrawnAt: '2026-10-14T10:00:00.000Z', withdrawnBy: 'admin' })]));
      await userEvent.click(withdrawButton('Never force-push'));

      await userEvent.click(screen.getByRole('button', { name: 'Confirm withdrawal' }));

      expect(api.withdrawLaw).toHaveBeenCalledWith({ lawId: 'law-1', expectedRevision: 4 });
      const withdrawn = await screen.findByTestId('manager-governance-withdrawn-laws');
      expect(within(withdrawn).getByText('Never force-push')).toBeVisible();
    });

    it('tells that the law changed and reloads it when the revision is stale', async () => {
      const withdrawLaw = vi.fn().mockRejectedValue(lawConflict());
      const { api } = await renderSection([law()], { withdrawLaw });
      await lawsSection();
      api.getManagerGovernance.mockResolvedValue(viewWith([law({ text: 'Never force-push to main', revision: 2 })]));
      await userEvent.click(withdrawButton('Never force-push'));

      await userEvent.click(screen.getByRole('button', { name: 'Confirm withdrawal' }));

      expect(await screen.findByText(CONFLICT_COPY)).toBeVisible();
      expect(await screen.findByText('Never force-push to main')).toBeVisible();
    });

    describe('where the keyboard focus goes', () => {
      const FIRST_LAW = law();
      const SECOND_LAW = law({ id: 'law-2', text: 'Always open a pull request' });
      const withdrawnViewOf = (gone: LawView, kept: LawView[]) => viewWith([...kept, { ...gone, status: 'withdrawn', revision: 2 }]);

      async function openConfirmation(laws: LawView[], apiPatch: Record<string, unknown> = {}) {
        const section = await renderSection(laws, apiPatch);
        await lawsSection();
        withdrawButton('Never force-push').focus();
        await userEvent.keyboard('{Enter}');
        return section;
      }

      const confirmButton = () => screen.getByRole('button', { name: 'Confirm withdrawal' });
      const cancelButton = () => screen.getByRole('button', { name: 'Cancel' });

      it('goes to Cancel when the confirmation opens', async () => {
        await openConfirmation([FIRST_LAW]);

        await waitFor(() => expect(cancelButton()).toHaveFocus());
      });

      it.each([
        ['Cancel is pressed', '{Enter}'],
        ['Escape is pressed', '{Escape}'],
      ])('returns to Withdraw when %s', async (_, key) => {
        await openConfirmation([FIRST_LAW]);
        await waitFor(() => expect(cancelButton()).toHaveFocus());

        await userEvent.keyboard(key);

        await waitFor(() => expect(withdrawButton('Never force-push')).toHaveFocus());
      });

      it('returns to Withdraw when the law changed under the confirmation', async () => {
        await openConfirmation([FIRST_LAW], { withdrawLaw: vi.fn().mockRejectedValue(lawConflict()) });

        confirmButton().focus();
        await userEvent.keyboard('{Enter}');

        await screen.findByText(CONFLICT_COPY);
        await waitFor(() => expect(withdrawButton('Never force-push')).toHaveFocus());
      });

      it('goes to the Withdraw of the next law once the withdrawn one leaves', async () => {
        const { api } = await openConfirmation([FIRST_LAW, SECOND_LAW]);
        api.getManagerGovernance.mockResolvedValue(withdrawnViewOf(FIRST_LAW, [SECOND_LAW]));

        confirmButton().focus();
        await userEvent.keyboard('{Enter}');

        await screen.findByTestId('manager-governance-withdrawn-laws');
        await waitFor(() => expect(withdrawButton('Always open a pull request')).toHaveFocus());
      });

      it.each([
        ['Cancel', '{Enter}'],
        ['Escape', '{Escape}'],
      ])('returns to the Withdraw of the second law when %s leaves its confirmation', async (_, key) => {
        await renderSection([FIRST_LAW, SECOND_LAW]);
        await lawsSection();
        withdrawButton('Always open a pull request').focus();
        await userEvent.keyboard('{Enter}');
        await waitFor(() => expect(cancelButton()).toHaveFocus());

        await userEvent.keyboard(key);

        await waitFor(() => expect(withdrawButton('Always open a pull request')).toHaveFocus());
      });

      it('goes to the Withdraw of the law before once the last of three leaves', async () => {
        const lastLaw = law({ id: 'law-3', text: 'Ask before a release' });
        const { api } = await renderSection([FIRST_LAW, SECOND_LAW, lastLaw]);
        await lawsSection();
        api.getManagerGovernance.mockResolvedValue(withdrawnViewOf(lastLaw, [FIRST_LAW, SECOND_LAW]));
        withdrawButton('Ask before a release').focus();
        await userEvent.keyboard('{Enter}');
        await waitFor(() => expect(cancelButton()).toHaveFocus());

        confirmButton().focus();
        await userEvent.keyboard('{Enter}');

        await screen.findByTestId('manager-governance-withdrawn-laws');
        await waitFor(() => expect(withdrawButton('Always open a pull request')).toHaveFocus());
      });

      it('goes to the Laws heading once the only law leaves', async () => {
        const { api } = await openConfirmation([FIRST_LAW]);
        api.getManagerGovernance.mockResolvedValue(withdrawnViewOf(FIRST_LAW, []));

        confirmButton().focus();
        await userEvent.keyboard('{Enter}');

        await screen.findByTestId('manager-governance-withdrawn-laws');
        await waitFor(() => expect(screen.getByRole('heading', { name: 'Laws' })).toHaveFocus());
      });
    });

    describe('answered late', () => {
      const otherLaw = law({ id: 'law-2', text: 'Always open a pull request' });
      const confirmationOf = (excerpt: string) => screen.queryByRole('group', { name: `Withdraw law: ${excerpt}` });

      async function sendWithdrawalThenOpenAnotherConfirmation() {
        const pending = pendingSave();
        await renderSection([law(), otherLaw], { withdrawLaw: vi.fn().mockReturnValue(pending.answer) });
        await lawsSection();
        await userEvent.click(withdrawButton('Never force-push'));
        await userEvent.click(screen.getByRole('button', { name: 'Confirm withdrawal' }));
        await userEvent.click(withdrawButton('Always open a pull request'));
        return pending;
      }

      it('keeps the confirmation of another law open when the withdrawal succeeds', async () => {
        const pending = await sendWithdrawalThenOpenAnotherConfirmation();

        pending.accept();

        await waitFor(() => expectActionable(screen.getByRole('button', { name: 'Confirm withdrawal' })));
        expect(confirmationOf('Always open a pull request')).toBeVisible();
      });

      it('keeps the confirmation of another law open when the withdrawal is refused', async () => {
        const pending = await sendWithdrawalThenOpenAnotherConfirmation();

        pending.refuse(lawConflict());

        expect(await screen.findByText(CONFLICT_COPY)).toBeVisible();
        expect(confirmationOf('Always open a pull request')).toBeVisible();
      });

      it('closes a confirmation of the same law opened again, so the new text is read before withdrawing', async () => {
        const pending = await sendWithdrawalThenOpenAnotherConfirmation();
        await userEvent.click(withdrawButton('Never force-push'));

        pending.refuse(lawConflict());

        expect(await screen.findByText(CONFLICT_COPY)).toBeVisible();
        expect(confirmationOf('Never force-push')).toBeNull();
      });

      it('closes the confirmation that sent a withdrawal once it succeeds, before the laws are reloaded', async () => {
        await renderSection([law()]);
        await lawsSection();
        await userEvent.click(withdrawButton('Never force-push'));

        await userEvent.click(screen.getByRole('button', { name: 'Confirm withdrawal' }));

        await waitFor(() => expect(confirmationOf('Never force-push')).toBeNull());
      });
    });
  });

  it('reloads the laws when the daemon announces a change of one of this manager’s laws', async () => {
    const { api, lawEventOnDaemon } = await renderSection([law()]);
    await lawsSection();
    api.getManagerGovernance.mockResolvedValue(viewWith([law({ text: 'Reworded elsewhere', revision: 2 })]));

    lawEventOnDaemon('law.updated', law({ text: 'Reworded elsewhere', revision: 2 }));

    expect(await screen.findByText('Reworded elsewhere')).toBeVisible();
  });

  it('does not reload for the law of another manager', async () => {
    const { api, lawEventOnDaemon } = await renderSection([law()]);
    await lawsSection();

    lawEventOnDaemon('law.updated', law({ managerId: 'someone-else' }));
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(api.getManagerGovernance).toHaveBeenCalledTimes(1);
  });
});
