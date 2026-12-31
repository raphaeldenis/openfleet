import { screen, within } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../core/fleet-api.service';
import { FIRST, armed, choose, letPendingAnswersLand, openEditor, renderTriggers, trigger } from './triggers-spec-support';

const cronWhen = { source: 'cron', expression: '*/7 * * * *', timezone: 'Asia/Tokyo', catchUp: 'run_once' } as const;

const DISARM_HINT = 'Choosing another option saves the trigger and disarms it.';

const group = (name: string) => screen.getByRole('group', { name });
const option = (groupName: string, label: string) => within(group(groupName)).getByRole('button', { name: label });
const pressedOptions = (groupName: string) => within(group(groupName)).getAllByRole('button', { pressed: true }).map((button) => button.textContent?.trim());

describe('Triggers: the policy as option groups', () => {
  it('shows each policy setting as a group with the stored option pressed', async () => {
    await renderTriggers({ triggers: [trigger({ when: cronWhen, policy: { cooldownSeconds: 30, batchMode: 'per_batch', backlogPolicy: 'discard_stale' } })] });

    await choose(FIRST);

    expect(pressedOptions('Batch mode')).toEqual(['batch during cooldown']);
    expect(pressedOptions('Backlog')).toEqual(['drop stale fires']);
    expect(pressedOptions('Catch-up')).toEqual(['run the last missed']);
  });

  it('shows no catch-up group for a WHEN that is not a cron', async () => {
    await renderTriggers();

    await choose(FIRST);

    expect(screen.queryByRole('group', { name: 'Catch-up' })).not.toBeInTheDocument();
  });

  it('saves a chosen option against the revision on screen, then says the trigger is disarmed', async () => {
    let stored = armed();
    const { api, fixture } = await renderTriggers({
      api: {
        listTriggers: () => Promise.resolve([stored]),
        updateTrigger: () => { stored = trigger({ contentRev: 3, reviewDigest: 'digest-3' }); return Promise.resolve(stored); },
      } as never,
    });
    await choose(FIRST);
    expect(screen.getByTestId('trigger-arming-pill')).toHaveTextContent('Armed');

    await userEvent.click(option('Backlog', 'replay the latest only'));
    await userEvent.click(screen.getByRole('button', { name: 'Save and disarm' }));
    await letPendingAnswersLand(fixture);

    expect(screen.getByTestId('trigger-arming-pill')).toHaveTextContent('Disarmed');
    expect(screen.getByTestId('edit-saved-notice')).toHaveTextContent('the trigger is disarmed');
    expect(api.armTrigger).not.toHaveBeenCalled();
  });

  it('sends the same changes as the editor, keeping what the groups do not show', async () => {
    const { api, fixture } = await renderTriggers();
    await choose(FIRST);

    await userEvent.click(option('Batch mode', 'batch during cooldown'));
    await letPendingAnswersLand(fixture);

    expect(api.updateTrigger).toHaveBeenCalledExactlyOnceWith({
      triggerId: 't1', expectedRev: 2,
      changes: { title: FIRST, policy: { cooldownSeconds: 0, batchMode: 'per_batch', backlogPolicy: 'fire_all', backlogMaxAgeMinutes: 45 } },
    });
  });

  it('keeps a chosen option busy and ignores a second activation while the save is in flight', async () => {
    const updateTrigger = vi.fn(() => new Promise(() => undefined));
    await renderTriggers({ api: { updateTrigger } });
    await choose(FIRST);
    const chosen = option('Backlog', 'replay the latest only');

    await userEvent.click(chosen);
    await vi.waitFor(() => expect(chosen).toHaveAttribute('aria-disabled', 'true'));
    await userEvent.click(chosen);

    expect(updateTrigger).toHaveBeenCalledTimes(1);
  });

  it('saves a chosen catch-up in the WHEN, keeping its expression and timezone', async () => {
    const { api, fixture } = await renderTriggers({ triggers: [trigger({ when: cronWhen })] });
    await choose(FIRST);

    await userEvent.click(option('Catch-up', 'skip missed'));
    await letPendingAnswersLand(fixture);

    expect(api.updateTrigger.mock.calls[0]?.[0]).toMatchObject({ changes: { when: { ...cronWhen, catchUp: 'skip' } } });
  });

  it('writes nothing when the stored option is chosen again, so an armed trigger stays armed', async () => {
    const { api } = await renderTriggers({ triggers: [armed()] });
    await choose(FIRST);

    await userEvent.click(option('Backlog', 'replay all'));

    expect(api.updateTrigger).not.toHaveBeenCalled();
    expect(screen.getByTestId('trigger-arming-pill')).toHaveTextContent('Armed');
  });

  it('says on each group of an armed trigger that choosing disarms it', async () => {
    await renderTriggers({ triggers: [armed({ when: cronWhen })] });

    await choose(FIRST);

    for (const name of ['Batch mode', 'Backlog', 'Catch-up']) expect(group(name)).toHaveAccessibleDescription(DISARM_HINT);
  });

  it('says nothing about disarming on a trigger that is not armed', async () => {
    await renderTriggers();

    await choose(FIRST);

    expect(screen.queryByText(DISARM_HINT)).not.toBeInTheDocument();
  });

  it('describes each option in the page, not only on hover', async () => {
    await renderTriggers();

    await choose(FIRST);

    const tip = 'A fire during the cooldown is dropped.';
    expect(screen.getByText(tip)).toBeInTheDocument();
    expect(option('Batch mode', 'skip during cooldown')).toHaveAccessibleDescription(tip);
  });

  it('locks the groups and says why when the stored trigger cannot be saved', async () => {
    await renderTriggers({ triggers: [trigger({ when: { ...cronWhen, expression: 'pas un cron' } })] });

    await choose(FIRST);

    expect(option('Backlog', 'replay the latest only')).toBeDisabled();
    expect(screen.getByText(/^Cannot save from here: When/)).toBeInTheDocument();
  });

  it.each([
    ['a disarmed trigger', trigger(), async () => undefined],
    ['an armed trigger, once confirmed', armed(), () => userEvent.click(screen.getByRole('button', { name: 'Save and disarm' }))],
  ])('keeps the focus on the chosen option after saving %s', async (_case, stored, confirm) => {
    const { fixture } = await renderTriggers({ triggers: [stored] });
    await choose(FIRST);

    await userEvent.click(option('Backlog', 'replay the latest only'));
    await confirm();
    await letPendingAnswersLand(fixture);

    expect(option('Backlog', 'replay the latest only')).toHaveFocus();
  });

  it('keeps the stored option pressed and shows why when the daemon refuses the save', async () => {
    const { fixture } = await renderTriggers({ api: { updateTrigger: vi.fn(() => Promise.reject(new ApiError(500, 'boom', 'internal_error'))) } });
    await choose(FIRST);

    await userEvent.click(option('Backlog', 'replay the latest only'));
    await letPendingAnswersLand(fixture);

    expect(pressedOptions('Backlog')).toEqual(['replay all']);
    expect(screen.getByTestId('write-error')).not.toBeEmptyDOMElement();
  });

  it('asks before saving a choice on an armed trigger, on Cancel, which holds the focus', async () => {
    const { api } = await renderTriggers({ triggers: [armed()] });
    await choose(FIRST);

    await userEvent.click(option('Backlog', 'replay the latest only'));

    const confirmation = screen.getByRole('group', { name: 'Confirm the policy change' });
    expect(confirmation).toHaveTextContent('Saving “replay the latest only” disarms the trigger');
    expect(within(confirmation).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    expect(api.updateTrigger).not.toHaveBeenCalled();
  });

  it.each([
    ['Cancel', () => userEvent.click(screen.getByRole('button', { name: 'Cancel' }))],
    ['Escape', () => userEvent.keyboard('{Escape}')],
  ])('writes nothing and keeps the trigger armed on %s', async (_way, dismiss) => {
    const { api } = await renderTriggers({ triggers: [armed()] });
    await choose(FIRST);
    await userEvent.click(option('Backlog', 'replay the latest only'));

    await dismiss();

    expect(screen.queryByRole('group', { name: 'Confirm the policy change' })).not.toBeInTheDocument();
    expect(option('Backlog', 'replay the latest only')).toHaveFocus();
    expect(screen.getByTestId('trigger-arming-pill')).toHaveTextContent('Armed');
    expect(api.updateTrigger).not.toHaveBeenCalled();
  });

  it('forgets a pending confirmation when the trigger is disarmed meanwhile', async () => {
    let stored = armed();
    const { api, fixture } = await renderTriggers({
      api: {
        listTriggers: () => Promise.resolve([stored]),
        disarmTrigger: () => { stored = trigger(); return Promise.resolve(stored); },
      } as never,
    });
    await choose(FIRST);
    await userEvent.click(option('Backlog', 'replay the latest only'));

    await userEvent.click(screen.getByRole('button', { name: 'Disarm' }));
    await letPendingAnswersLand(fixture);

    expect(screen.queryByRole('group', { name: 'Confirm the policy change' })).not.toBeInTheDocument();
    expect(api.updateTrigger).not.toHaveBeenCalled();
  });

  it('locks the groups while the editor is open, so a choice cannot drop what is being typed', async () => {
    await renderTriggers();
    await choose(FIRST);

    await openEditor();

    expect(option('Backlog', 'replay the latest only')).toBeDisabled();
  });
});
