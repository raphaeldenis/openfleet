import type { TriggerFireView } from '@openfleet/shared';
import { screen, within } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../core/fleet-api.service';
import { armed, renderTriggers, trigger } from './triggers-spec-support';

const fire = (overrides: Partial<TriggerFireView> = {}): TriggerFireView => ({
  id: 'f1', triggerId: 't1', ledgerState: 'completed', firedAt: '2026-11-05T11:00:00Z', settledAt: '2026-11-05T11:00:01Z', reason: null, runId: null, chainDepth: 0, ...overrides,
});

const disarmedOne = trigger({ id: 't1', title: 'Never armed' });
const armedOne = armed({ id: 't2', title: 'Running fine' });
const lapsedOne = armed({ id: 't3', title: 'Edited since arming', reviewDigest: 'digest-9' });
const failingOne = armed({ id: 't4', title: 'Last run failed' });

const failedLastRun = (id: string) => Promise.resolve(id === 't4' ? [fire({ triggerId: 't4', ledgerState: 'cancelled', reason: 'action_failed' }), fire({ id: 'f0' })] : [fire({ triggerId: id })]);

const renderFour = () => renderTriggers({ triggers: [disarmedOne, armedOne, lapsedOne, failingOne], api: { listTriggerFires: vi.fn(failedLastRun) } });

const filters = () => screen.findByRole('group', { name: 'Filter by state' });
const chip = async (name: RegExp) => within(await filters()).findByRole('button', { name });
const listed = () => within(screen.getByRole('navigation', { name: 'Triggers' })).queryAllByRole('listitem').map((item) => item.textContent);

describe('Triggers: state filters', () => {
  it('counts the triggers of each state', async () => {
    await renderFour();

    expect(await chip(/^all 4$/)).toHaveAttribute('aria-pressed', 'true');
    expect(await chip(/^needs arming 2$/)).toBeInTheDocument();
    expect(await chip(/^armed 1$/)).toBeInTheDocument();
    expect(await chip(/^error 1$/)).toBeInTheDocument();
  });

  it('offers no filter for a state the daemon does not record', async () => {
    await renderFour();

    const offered = within(await filters()).getAllByRole('button').map((button) => button.textContent?.replace(/\s*\d+$/, '').trim());

    expect(offered).toEqual(['all', 'needs arming', 'armed', 'error']);
  });

  it.each([
    [/^needs arming/, ['Never armed', 'Edited since arming']],
    [/^armed/, ['Running fine']],
    [/^error/, ['Last run failed']],
  ])('lists only the triggers of the filter %s', async (filterName, titles) => {
    await renderFour();
    await chip(/^error 1$/);

    await userEvent.click(await chip(filterName));

    expect(listed()).toHaveLength(titles.length);
    titles.forEach((title, position) => expect(listed()[position]).toContain(title));
  });

  it('writes the state of each trigger on its row', async () => {
    await renderFour();
    await chip(/^error 1$/);

    expect(listed()[0]).toContain('needs arming');
    expect(listed()[1]).toContain('armed');
    expect(listed()[3]).toContain('error');
  });

  it('says no trigger is in the chosen state', async () => {
    await renderTriggers({ triggers: [disarmedOne] });

    await userEvent.click(await chip(/^armed 0$/));

    expect(screen.getByTestId('triggers-none-in-state')).toHaveTextContent('No armed trigger.');
  });

  it('counts a trigger by its arming when its runs cannot be read', async () => {
    await renderTriggers({ triggers: [armedOne], api: { listTriggerFires: vi.fn(() => Promise.reject(new ApiError(500, 'boom'))) } });

    expect(await chip(/^armed 1$/)).toBeInTheDocument();
    expect(await chip(/^error 0$/)).toBeInTheDocument();
  });
});
