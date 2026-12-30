import { inputBinding } from '@angular/core';
import { render, screen, within } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { FleetApiService } from '../core/fleet-api.service';
import { ERROR_BAR_PAINT, ERROR_LINE_PAINT, barPaintOf, errorLinePaintOf, ringIn, ringPaintOf } from '../design/painted-colours.spec-support';
import { ToolkitActivityComponent } from './toolkit-activity.component';

const rowOf = (outcome: 'denied' | 'error') => ({
  id: 1, at: '2026-11-02T10:00:00.000Z', actorKind: 'agent', actorLabel: 'Gimli', source: 'mcp', action: 'create_note', outcome, resultExcerpt: '[result len=40]',
});

async function renderActivity(listActivity: () => Promise<unknown>) {
  await render(ToolkitActivityComponent, {
    providers: [{ provide: FleetApiService, useValue: { listActivity: vi.fn(listActivity) } }],
    bindings: [inputBinding('tool', () => undefined)],
  });
}

describe('Toolkit activity: colours of the failed words', () => {
  it.each(['denied', 'error'] as const)('writes a %s status in the foreground colour inside an error ring', async (outcome) => {
    await renderActivity(() => Promise.resolve({ items: [rowOf(outcome)] }));

    const call = await screen.findByTestId('toolkit-activity-row-1');

    expect(ringPaintOf(within(call).getByText(outcome))).toEqual(ringIn('state-error'));
  });

  it('writes the result of a failed call in the foreground colour beside an error bar', async () => {
    await renderActivity(() => Promise.resolve({ items: [rowOf('error')] }));

    expect(barPaintOf(await screen.findByText(/→ \[result len=40\]/))).toEqual(ERROR_BAR_PAINT);
  });

  it('announces a failed "Load more" in an error line', async () => {
    const pages = vi.fn().mockResolvedValueOnce({ items: [rowOf('error')], nextCursor: 'c' }).mockRejectedValue(new Error('down'));
    await renderActivity(pages);

    await userEvent.click(await screen.findByRole('button', { name: 'Load more' }));

    expect(errorLinePaintOf(await screen.findByRole('alert'))).toEqual(ERROR_LINE_PAINT);
  });
});
