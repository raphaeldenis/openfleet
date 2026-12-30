import type { TriggerFireView } from '@openfleet/shared';
import { screen, within } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ApiError } from '../core/fleet-api.service';
import { ERROR_BAR_PAINT, ERROR_LINE_PAINT, barPaintOf, errorLinePaintOf, ringIn, ringPaintOf } from '../design/painted-colours.spec-support';
import { FIRST, armed, choose, openEditor, renderTriggers, save, trigger } from './triggers-spec-support';

const fire = (overrides: Partial<TriggerFireView> = {}): TriggerFireView => ({
  id: 'f1', triggerId: 't1', firedAt: '2026-11-05T13:00:00Z', ledgerState: 'delivered', reason: null, ...overrides,
}) as TriggerFireView;

const rowStateNamed = (text: string) => within(screen.getByRole('navigation', { name: 'Triggers' })).getByText(text, { selector: 'li span' });

describe('Triggers: colours of the state words', () => {
  it.each([
    ['needs arming', trigger(), [], 'state-waiting-permission'],
    ['armed', armed(), [], 'state-idle'],
    ['error', armed(), [fire({ reason: 'action_failed' })], 'state-error'],
  ])('writes the "%s" row state in the foreground colour inside a state ring', async (state, listed, fires, stateToken) => {
    await renderTriggers({ triggers: [listed], api: { listTriggerFires: vi.fn(() => Promise.resolve(fires)) } });

    await screen.findByRole('button', { name: new RegExp(FIRST) });

    expect(ringPaintOf(rowStateNamed(state))).toEqual(ringIn(stateToken));
  });

  it('writes a run that needs review in the foreground colour inside an error ring', async () => {
    await renderTriggers({ api: { listTriggerFires: vi.fn(() => Promise.resolve([fire({ ledgerState: 'needs_review' })])) } });

    await choose(FIRST);
    const run = await screen.findByTestId('fire-f1');

    expect(ringPaintOf(run.firstElementChild!)).toEqual(ringIn('state-error'));
  });

  it('writes a lapsed arming pill in the foreground colour inside an error ring', async () => {
    await renderTriggers({ triggers: [armed({ reviewDigest: 'digest-9' })] });

    await choose(FIRST);

    expect(ringPaintOf(await screen.findByTestId('trigger-arming-pill'))).toEqual(ringIn('state-error'));
  });

  it('says why arming is blocked in an error line', async () => {
    await renderTriggers({ triggers: [trigger({ run: { kind: 'notify', title: 'Long', message: 'word '.repeat(2000) } })] });

    await choose(FIRST);

    expect(errorLinePaintOf(await screen.findByTestId('arm-blocked'))).toEqual(ERROR_LINE_PAINT);
  });

  it('announces a refused write in an error line', async () => {
    const updateTrigger = vi.fn(() => Promise.reject(new ApiError(400, 'refused', 'validation_failed')));
    await renderTriggers({ api: { updateTrigger } });
    await choose(FIRST);
    await openEditor();
    await userEvent.type(screen.getByLabelText('Title'), ' again');

    await save();

    const alert = await screen.findByTestId('write-error');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(errorLinePaintOf(alert)).toEqual(ERROR_LINE_PAINT);
  });

  it('writes the saved notice in the foreground colour beside an error bar', async () => {
    await renderTriggers({ api: { updateTrigger: vi.fn(() => Promise.resolve(trigger({ contentRev: 3 }))) } });
    await choose(FIRST);
    await openEditor();
    await userEvent.type(screen.getByLabelText('Title'), ' again');

    await save();

    expect(barPaintOf(await screen.findByTestId('edit-saved-notice'))).toEqual(ERROR_BAR_PAINT);
  });
});
