import { screen } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../core/fleet-api.service';
import { renderTriggers, trigger } from './triggers-spec-support';

const startNewTrigger = async () => userEvent.click(await screen.findByRole('button', { name: 'New trigger' }));
const create = () => userEvent.click(screen.getByRole('button', { name: 'Create' }));

/** An idle-session WHEN and a notification RUN: the least the form accepts. */
async function fillMinimalRule(): Promise<void> {
  await userEvent.type(screen.getByLabelText('Title'), 'Nightly');
  await userEvent.type(screen.getByLabelText('Minutes'), '10');
  await userEvent.type(screen.getByLabelText('Notification title'), 'Idle');
  await userEvent.type(screen.getByLabelText('Message'), 'A session sleeps.');
}

const createdRecord = trigger({ id: 't2', title: 'Nightly', ownerManagerId: null, reviewDigest: undefined });
const listedAfterCreation = trigger({ id: 't2', title: 'Nightly', ownerManagerId: null });

describe('New trigger', () => {
  it('sends the whole rule with a null owner, then shows the new trigger disarmed', async () => {
    const createTrigger = vi.fn(() => Promise.resolve(createdRecord));
    const listTriggers = vi.fn().mockResolvedValueOnce([]).mockResolvedValue([listedAfterCreation]);
    await renderTriggers({ api: { createTrigger, listTriggers } });

    await startNewTrigger();
    await fillMinimalRule();
    await create();

    expect(createTrigger).toHaveBeenCalledWith({
      projectId: 'p1', ownerManagerId: null, title: 'Nightly',
      when: { source: 'session_state', state: 'idle', minutes: 10 },
      run: { kind: 'notify', title: 'Idle', message: 'A session sleeps.' },
      policy: { cooldownSeconds: 0, batchMode: 'per_event', backlogPolicy: 'fire_all' },
    });
    expect(await screen.findByRole('heading', { name: 'Nightly' })).toHaveFocus();
    expect(screen.getByTestId('trigger-arming-pill')).toHaveTextContent('Disarmed');
  });

  it('keeps the form and says why when the daemon refuses', async () => {
    const createTrigger = vi.fn(() => Promise.reject(new ApiError(400, 'bad request', 'validation_failed')));
    await renderTriggers({ api: { createTrigger }, triggers: [] });

    await startNewTrigger();
    await fillMinimalRule();
    await create();

    expect(await screen.findByTestId('write-error')).toBeInTheDocument();
    expect(screen.getByLabelText('Title')).toHaveValue('Nightly');
  });

  it('keeps Create busy and ignores a second activation while the creation is in flight', async () => {
    const createTrigger = vi.fn(() => new Promise<typeof createdRecord>(() => undefined));
    await renderTriggers({ api: { createTrigger }, triggers: [] });
    await startNewTrigger();
    await fillMinimalRule();

    await create();
    await vi.waitFor(() => expect(screen.getByRole('button', { name: 'Create' })).toHaveAttribute('aria-disabled', 'true'));
    await create();

    expect(createTrigger).toHaveBeenCalledTimes(1);
  });

  it('cannot be created while the rule is incomplete, and offers no arming', async () => {
    await renderTriggers({ triggers: [] });

    await startNewTrigger();

    expect(screen.getByRole('button', { name: 'Create' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: /^Arm/ })).toBeNull();
  });
});
