import { render, screen } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { inputBinding, type Type } from '@angular/core';
import { provideRouter } from '@angular/router';
import type { ManagerView } from '@openfleet/shared';
import { describe, expect, it, vi } from 'vitest';
import { ApiError, FleetApiService } from '../core/fleet-api.service';
import { SessionListComponent } from '../sessions/session-list.component';
import { ManagerCardComponent } from './manager-card.component';
import { ManagerDashboardComponent } from './manager-dashboard.component';
import { ManagerLinksComponent } from './manager-links.component';

const linkedManager: ManagerView = {
  sessionId: 'm1', pulseSeconds: 1800, pulseEnabled: true, childrenCap: 2, missionText: 'x',
  nextPulseAt: '2026-01-01T00:30:00.000Z', childrenCount: 1,
  missionNoteId: 'note-mission', pinMissionNote: true, logStoreId: 'store-log',
};

function shippedStylesOf(component: Type<unknown>): string {
  const { styles } = (component as unknown as { ɵcmp: { styles: string[] } }).ɵcmp;
  return styles.join('\n').replace(/\[_ngcontent-%COMP%\]/g, '').replaceAll('%NS%', '').replace(/(?<![\d])0\./g, '.').replace(/\s+/g, ' ');
}

const renderCard = (providers: unknown[] = []) =>
  render(ManagerCardComponent, {
    bindings: [inputBinding('manager', () => linkedManager)],
    providers: [provideRouter([]), ...(providers as never[])],
  });

describe('manager links layout', () => {
  it('wraps the links as one group, so "Log table" never sits alone on a line', () => {
    expect(shippedStylesOf(ManagerLinksComponent)).toMatch(/\[_nghost[^{]*\{[^}]*display: inline-flex[^}]*white-space: nowrap/);
  });

  it('shows "pinned" as a bordered badge', () => {
    expect(shippedStylesOf(ManagerLinksComponent)).toMatch(/\.pinned \{[^}]*border: 1px solid var\(--line-2\); border-radius: \.25rem/);
  });

  it('gives each link a target at least 24px tall', () => {
    expect(shippedStylesOf(ManagerLinksComponent)).toMatch(/\.link \{[^}]*min-height: 1\.5rem/);
    expect(shippedStylesOf(SessionListComponent)).toMatch(/\.project-home \{[^}]*min-height: 1\.5rem/);
  });

  it('strengthens the link colour against the sidebar', () => {
    expect(shippedStylesOf(ManagerLinksComponent)).toMatch(/\.link \{[^}]*color: color-mix\(in oklch, var\(--accent\) 80%, var\(--fg\)\)/);
  });

  it.each([
    ['card links', ManagerLinksComponent, 'link'],
    ['sidebar project link', SessionListComponent, 'project-home'],
  ])('rings the %s with a 2px accent outline at 2px offset from the keyboard', (_name, component, className) => {
    expect(shippedStylesOf(component)).toMatch(
      new RegExp(`\\.${className}:focus-visible \\{[^}]*outline: \\.125rem solid var\\(--accent\\); outline-offset: \\.125rem`),
    );
  });
});

describe('manager card buttons and failure message', () => {
  it('uses compact secondary buttons', async () => {
    await renderCard();

    expect(screen.getByRole('button', { name: 'Pulse now' })).toHaveClass('of-btn--compact');
    expect(screen.getByRole('button', { name: /pause pulses/i })).toHaveClass('of-btn--compact');
  });

  it('shows a failed pause request as an error', async () => {
    const api = { setPulsePaused: vi.fn(), updateManager: vi.fn().mockRejectedValue(new ApiError(500, 'boom')) };
    await renderCard([{ provide: FleetApiService, useValue: api }]);

    await userEvent.click(screen.getByRole('button', { name: /pause pulses/i }));

    expect(await screen.findByRole('alert')).toHaveClass('pulse-message');
  });

  it.each([
    ['card', ManagerCardComponent],
    ['dashboard', ManagerDashboardComponent],
  ])('colours the %s alert with the error token', (_name, component) => {
    expect(shippedStylesOf(component)).toMatch(/\.pulse-message\[role=["']?alert["']?\] \{[^}]*color: var\(--state-error-fill\)/);
  });
});
