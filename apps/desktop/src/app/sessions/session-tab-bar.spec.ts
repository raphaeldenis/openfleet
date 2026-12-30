import { fireEvent, render, screen, within } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { inputBinding, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { Subject } from 'rxjs';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Session } from '@openfleet/shared';
import { SessionViewComponent } from './session-view.component';
import { FleetApiService } from '../core/fleet-api.service';
import { FleetEventsService } from '../core/fleet-events.service';
import { SidebarState } from '../core/sidebar-state';
import { silentWorkingStateSignals } from '../working-state/working-state-fixtures';

const sessionOf = (id: string, name: string, patch: Partial<Session> = {}) =>
  ({ id, name, emoji: '🧪', directory: '/repo', harness: 'claude-cli', state: 'idle', stateSince: 't', createdAt: 't', ...patch }) as Session;

async function openSessionView(sessions = [sessionOf('s1', 'Gimli'), sessionOf('s2', 'Nori')]) {
  const shownSessionId = signal('s1');
  const events = {
    ...silentWorkingStateSignals(),
    sessions: signal(sessions),
    approvals: signal([]), managers: signal([]), connected: signal(true), reconnectCount: signal(0),
    deliveredMessageIds: signal(new Set<string>()),
    output: () => new Subject<string>(), sendInput: vi.fn(), sendResize: vi.fn(), sendAttach: vi.fn(), dropQueuedSendsFor: vi.fn(),
  };
  const view = await render(SessionViewComponent, {
    bindings: [inputBinding('sessionId', shownSessionId)],
    providers: [{ provide: FleetApiService, useValue: {} }, { provide: FleetEventsService, useValue: events }],
  });
  const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
  const show = async (sessionId: string) => {
    shownSessionId.set(sessionId);
    await view.fixture.whenStable();
  };
  const tabBar = () => within(screen.getByRole('navigation', { name: 'Open sessions' }));
  return { show, tabBar, navigate, events, view };
}

describe('Open session tab bar', () => {
  it('user finds one tab per session shown, kept as they switch sessions', async () => {
    const { show, tabBar } = await openSessionView();
    expect(tabBar().getByRole('button', { name: 'Gimli' })).toHaveAttribute('aria-current', 'page');
    expect(tabBar().queryByRole('button', { name: 'Nori' })).toBeNull();

    await show('s2');

    expect(tabBar().getByRole('button', { name: 'Nori' })).toHaveAttribute('aria-current', 'page');
    expect(tabBar().getByRole('button', { name: 'Gimli' })).not.toHaveAttribute('aria-current');
  });

  // Where the bar sits on screen and how the strip overflows are layout: no unit test covers them, browser QA checks them.
  it('user keeps + outside the strip of tabs that scrolls', async () => {
    const { tabBar } = await openSessionView();

    const strip = within(tabBar().getByRole('group', { name: 'Tabs' }));

    expect(strip.getByRole('button', { name: 'Gimli' })).toBeInTheDocument();
    expect(strip.queryByRole('button', { name: 'New session' })).toBeNull();
    expect(tabBar().getByRole('button', { name: 'New session' })).toBeInTheDocument();
  });

  it('user finds the tab of the session shown scrolled into view', async () => {
    const scrolledIntoView: string[] = [];
    const nativeScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = function recordScroll(this: HTMLElement) {
      scrolledIntoView.push(this.textContent ?? '');
    };
    onTestFinished(() => {
      HTMLElement.prototype.scrollIntoView = nativeScrollIntoView;
    });
    const { show, view } = await openSessionView();

    await show('s2');
    await view.fixture.whenStable();

    expect(scrolledIntoView.at(-1)).toContain('Nori');
  });

  it.each([
    { id: 's2', sessions: undefined, url: ['/session', 's2'] },
    { id: 'm1', sessions: [sessionOf('s1', 'Gimli'), sessionOf('m1', 'Nori', { role: 'manager' })], url: ['/manager', 'm1'] },
  ])('user clicks a tab to go to $url', async ({ id, sessions, url }) => {
    const { show, tabBar, navigate } = await openSessionView(sessions);
    await show(id);
    await show('s1');

    await userEvent.click(tabBar().getByRole('button', { name: 'Nori' }));

    expect(navigate).toHaveBeenCalledWith(url);
  });

  it('user closes a background tab and stays on the session shown', async () => {
    const { show, tabBar, navigate } = await openSessionView();
    await show('s2');

    await userEvent.click(tabBar().getByRole('button', { name: 'Close tab Gimli' }));

    expect(tabBar().queryByRole('button', { name: 'Gimli' })).toBeNull();
    expect(navigate).not.toHaveBeenCalled();
  });

  it('user closing the tab shown lands on the neighbouring one, then on the home page', async () => {
    const { show, tabBar, navigate } = await openSessionView();
    await show('s2');

    await userEvent.click(tabBar().getByRole('button', { name: 'Close tab Nori' }));
    expect(navigate).toHaveBeenLastCalledWith(['/session', 's1']);

    await show('s1');
    await userEvent.click(tabBar().getByRole('button', { name: 'Close tab Gimli' }));
    expect(navigate).toHaveBeenLastCalledWith(['/']);
  });

  it('user closes the tab shown with ⌘W and lands on the neighbouring one', async () => {
    const { show, tabBar, navigate, view } = await openSessionView();
    await show('s2');

    const wasLeftToTheApp = fireEvent.keyDown(document, { key: 'w', code: 'KeyW', metaKey: true });
    await view.fixture.whenStable();

    expect(tabBar().queryByRole('button', { name: 'Nori' })).toBeNull();
    expect(navigate).toHaveBeenLastCalledWith(['/session', 's1']);
    expect(wasLeftToTheApp).toBe(false);
  });

  it('user on an AZERTY keyboard closes the tab with the key that types w', async () => {
    const { navigate } = await openSessionView();

    fireEvent.keyDown(document, { key: 'z', code: 'KeyW', metaKey: true });
    expect(navigate).not.toHaveBeenCalled();

    fireEvent.keyDown(document, { key: 'w', code: 'KeyZ', metaKey: true });
    expect(navigate).toHaveBeenLastCalledWith(['/']);
  });

  it.each([
    { combination: 'Ctrl+W, which the terminal reads', modifiers: { ctrlKey: true } },
    { combination: '⇧⌘W', modifiers: { metaKey: true, shiftKey: true } },
    { combination: '⌥⌘W', modifiers: { metaKey: true, altKey: true } },
    { combination: 'a bare w', modifiers: {} },
  ])('user keeps the tab on $combination', async ({ modifiers }) => {
    const { tabBar } = await openSessionView();

    const wasLeftToTheApp = fireEvent.keyDown(document, { key: 'w', code: 'KeyW', ...modifiers });

    expect(tabBar().getByRole('button', { name: 'Gimli' })).toBeInTheDocument();
    expect(wasLeftToTheApp).toBe(true);
  });

  it('user holding ⌘W closes one tab only, and the repeat stays in the app', async () => {
    const { show, tabBar } = await openSessionView();
    await show('s2');
    await show('s1');

    const wasRepeatLeftToTheApp = fireEvent.keyDown(document, { key: 'w', metaKey: true, repeat: true });

    expect(tabBar().getByRole('button', { name: 'Gimli' })).toBeInTheDocument();
    expect(wasRepeatLeftToTheApp).toBe(false);
  });

  it('user pressing ⌘W with no tab for the screen leaves the key to the system', async () => {
    const { show } = await openSessionView();
    await show('unknown');

    const wasLeftToTheApp = fireEvent.keyDown(document, { key: 'w', metaKey: true });

    expect(wasLeftToTheApp).toBe(true);
  });

  const addToPage = (markup: string) => {
    const host = document.createElement('div');
    host.innerHTML = markup;
    document.body.append(host);
    onTestFinished(() => host.remove());
    return host.querySelector<HTMLElement>('[data-focused]')!;
  };

  it.each([
    { where: 'typing in a text field', markup: '<input data-focused />' },
    { where: 'typing in a text area', markup: '<textarea data-focused></textarea>' },
    { where: 'a modal dialog open', markup: '<div role="dialog" aria-modal="true"><button data-focused></button></div>' },
    { where: 'an alert dialog open', markup: '<div role="alertdialog"><button data-focused></button></div>' },
  ])('user keeps the tab on ⌘W with $where', async ({ markup }) => {
    const { navigate } = await openSessionView();
    const focused = addToPage(markup);
    focused.focus();

    const wasLeftToTheApp = fireEvent.keyDown(focused, { key: 'w', metaKey: true });

    expect(navigate).not.toHaveBeenCalled();
    expect(wasLeftToTheApp).toBe(false);
  });

  it('user keeps the tab on ⌘W with the focus inside a non-modal dialog', async () => {
    const { navigate } = await openSessionView();
    const focused = addToPage('<div role="dialog" aria-modal="false"><button data-focused></button></div>');
    focused.focus();

    const wasLeftToTheApp = fireEvent.keyDown(focused, { key: 'w', metaKey: true });

    expect(navigate).not.toHaveBeenCalled();
    expect(wasLeftToTheApp).toBe(false);
  });

  it('user closes the tab with ⌘W from outside an open non-modal dialog', async () => {
    const { navigate } = await openSessionView();
    const focused = addToPage('<div role="dialog" aria-modal="false"></div><button data-focused></button>');
    focused.focus();

    fireEvent.keyDown(focused, { key: 'w', metaKey: true });

    expect(navigate).toHaveBeenLastCalledWith(['/']);
  });

  it('user typing in the terminal closes the tab with ⌘W', async () => {
    const { navigate } = await openSessionView();
    const terminalInput = addToPage('<div class="xterm"><textarea data-focused></textarea></div>');
    terminalInput.focus();

    fireEvent.keyDown(terminalInput, { key: 'w', metaKey: true });

    expect(navigate).toHaveBeenLastCalledWith(['/']);
  });

  it('user reads the shortcuts on the tab buttons', async () => {
    const { tabBar } = await openSessionView();

    expect(tabBar().getByRole('button', { name: 'Close tab Gimli' })).toHaveAttribute('title', 'Close tab (⌘W)');
    expect(tabBar().getByRole('button', { name: 'New session' })).toHaveAttribute('title', 'New session (⌘T)');
  });

  it('user opens a new session with + and toggles the sidebar with ◧', async () => {
    const { tabBar, navigate } = await openSessionView();

    await userEvent.click(tabBar().getByRole('button', { name: 'New session' }));
    await userEvent.click(screen.getByRole('button', { name: 'Toggle sidebar' }));

    expect(navigate).toHaveBeenCalledWith(['/new']);
    expect(TestBed.inject(SidebarState).expanded()).toBe(false);
  });
});
