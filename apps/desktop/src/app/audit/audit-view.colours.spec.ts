import { signal } from '@angular/core';
import { provideRouter } from '@angular/router';
import { render, screen, within } from '@testing-library/angular/zoneless';
import { describe, expect, it } from 'vitest';
import { FILE_DOWNLOAD } from '../core/file-download';
import { FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';
import { barPaintOf, ERROR_BAR_PAINT, ringIn, ringPaintOf, wordsColourOf } from '../design/painted-colours.spec-support';
import { AuditViewComponent } from './audit-view.component';

const rowOf = (outcome: 'ok' | 'denied' | 'error', { id = 7, action = 'create_note' } = {}) => ({ id, at: '2026-11-01T14:10:03.250Z', actorKind: 'agent', actorLabel: 'gimli', source: 'mcp', action, outcome });

const renderAudit = (...items: ReturnType<typeof rowOf>[]) =>
  render(AuditViewComponent, {
    providers: [
      provideRouter([]),
      { provide: FleetApiService, useValue: { listActivity: () => Promise.resolve({ items }) } },
      { provide: FleetEventsService, useValue: { sessions: signal([]), managers: signal([]) } },
      { provide: FILE_DOWNLOAD, useValue: () => undefined },
    ],
  });

describe('Audit log: colours of the outcome words', () => {
  it.each(['denied', 'error'] as const)('marks a %s row with a bar and keeps its action in the text colour', async (outcome) => {
    await renderAudit(rowOf(outcome), rowOf('ok', { id: 8, action: 'update_note' }));
    const firstCellOf = async (id: number) => within(await screen.findByTestId(`audit-row-${id}`)).getAllByRole('cell')[0]!;

    const troubledCell = await firstCellOf(7);
    const successfulCell = await firstCellOf(8);

    expect(barPaintOf(troubledCell).bar).toBe(ERROR_BAR_PAINT.bar);
    expect(barPaintOf(successfulCell).bar).not.toBe(ERROR_BAR_PAINT.bar);
    expect(wordsColourOf(screen.getByText('create_note'))).toBe(wordsColourOf(screen.getByText('update_note')));
  });

  it.each(['denied', 'error'] as const)('writes a %s outcome in the foreground colour inside an error ring', async (outcome) => {
    await renderAudit(rowOf(outcome));

    const line = await screen.findByTestId('audit-row-7');

    expect(ringPaintOf(within(line).getByText(outcome))).toEqual(ringIn('state-error'));
  });
});
