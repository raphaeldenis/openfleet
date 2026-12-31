import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { signal } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppRoot } from './app-root';
import { routes } from './app.routes';
import { FleetEventsService } from './core/fleet-events.service';
import { fakeFleetEvents } from './testing/fleet-events.testing';

function stubDaemonIsUp() {
  const daemonAnswersHealth = () => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true }) } as unknown as Response);
  vi.stubGlobal('fetch', vi.fn(daemonAnswersHealth));
}

describe('AppRoot', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('connects to the fleet event stream when only the manager dashboard route is active (a direct load or refresh of /manager/:id)', async () => {
    stubDaemonIsUp();
    const connect = vi.fn();
    TestBed.configureTestingModule({
      providers: [
        provideRouter(routes),
        {
          provide: FleetEventsService,
          useValue: fakeFleetEvents({ connect, connected: signal(true), snapshotReceived: signal(true) }),
        },
      ],
    });

    const fixture = TestBed.createComponent(AppRoot);
    fixture.detectChanges();
    await fixture.componentInstance.notificationsStarted;
    const router = TestBed.inject(Router);
    await router.navigateByUrl('/manager/m1');
    fixture.detectChanges();

    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('wears the remembered dark theme on any route, including the onboarding that lives outside the shell', async () => {
    stubDaemonIsUp();
    vi.stubGlobal('localStorage', { getItem: (key: string) => (key === 'openfleet.theme' ? 'dark' : null), setItem: () => undefined });
    document.documentElement.removeAttribute('data-theme');
    TestBed.configureTestingModule({
      providers: [
        provideRouter(routes),
        {
          provide: FleetEventsService,
          useValue: fakeFleetEvents({ connected: signal(true), snapshotReceived: signal(true) }),
        },
      ],
    });

    const fixture = TestBed.createComponent(AppRoot);
    fixture.detectChanges();
    await fixture.componentInstance.notificationsStarted;
    await TestBed.inject(Router).navigateByUrl('/onboarding');
    fixture.detectChanges();

    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
  });

  describe('a held key on a button', () => {
    /** The browser clicks a focused button on every Enter it receives, unless that keydown is cancelled. */
    const isKeydownLeftToTheBrowser = (element: Element, init: KeyboardEventInit) =>
      element.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));

    async function showScreen(url: string): Promise<HTMLElement> {
      stubDaemonIsUp();
      TestBed.configureTestingModule({
        providers: [
          provideRouter(routes),
          { provide: FleetEventsService, useValue: fakeFleetEvents({ connected: signal(true), snapshotReceived: signal(true) }) },
        ],
      });
      const fixture = TestBed.createComponent(AppRoot);
      document.body.append(fixture.nativeElement);
      await fixture.componentInstance.notificationsStarted;
      await TestBed.inject(Router).navigateByUrl(url);
      fixture.detectChanges();
      return fixture.nativeElement;
    }

    const firstButtonOf = (screenElement: HTMLElement) => screenElement.querySelector('button')!;

    it.each(['/onboarding', '/components', '/manager/m1'])('leaves the first Enter to the browser and cancels its auto-repeat on %s', async (url) => {
      const button = firstButtonOf(await showScreen(url));

      expect(isKeydownLeftToTheBrowser(button, { key: 'Enter' })).toBe(true);
      expect(isKeydownLeftToTheBrowser(button, { key: 'Enter', repeat: true })).toBe(false);
      expect(isKeydownLeftToTheBrowser(button, { key: 'Enter' })).toBe(true);
    });

    it.each(['Tab', 'ArrowDown'])('leaves a held %s on a button to the browser', async (key) => {
      const button = firstButtonOf(await showScreen('/components'));

      expect(isKeydownLeftToTheBrowser(button, { key, repeat: true })).toBe(true);
    });

    it('leaves a held Enter outside a button to the browser', async () => {
      const screenElement = await showScreen('/components');

      expect(isKeydownLeftToTheBrowser(screenElement, { key: 'Enter', repeat: true })).toBe(true);
    });
  });
});
