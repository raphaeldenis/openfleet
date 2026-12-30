import { signal } from '@angular/core';
import { provideRouter } from '@angular/router';
import { render, screen, within } from '@testing-library/angular/zoneless';
import { describe, expect, it } from 'vitest';
import { FILE_DOWNLOAD } from '../core/file-download';
import { FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';
import { ringIn, ringPaintOf } from '../design/painted-colours.spec-support';
import { AuditViewComponent } from './audit-view.component';

const rowOf = (outcome: 'denied' | 'error') => ({ id: 7, at: '2026-11-01T14:10:03.250Z', actorKind: 'agent', actorLabel: 'gimli', source: 'mcp', action: 'create_note', outcome });

describe('Audit log: colours of the outcome words', () => {
  it.each(['denied', 'error'] as const)('writes a %s outcome in the foreground colour inside an error ring', async (outcome) => {
    await render(AuditViewComponent, {
      providers: [
        provideRouter([]),
        { provide: FleetApiService, useValue: { listActivity: () => Promise.resolve({ items: [rowOf(outcome)] }) } },
        { provide: FleetEventsService, useValue: { sessions: signal([]), managers: signal([]) } },
        { provide: FILE_DOWNLOAD, useValue: () => undefined },
      ],
    });

    const line = await screen.findByTestId('audit-row-7');

    expect(ringPaintOf(within(line).getByText(outcome))).toEqual(ringIn('state-error'));
  });
});
