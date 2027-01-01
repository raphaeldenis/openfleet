import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { signal } from '@angular/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppRoot } from './app-root';
import { routes } from './app.routes';
import { DiagnosticsExport } from './core/diagnostics-export';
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

  describe('a held key', () => {
    /** The browser clicks a button or submits a form on every Enter it receives, unless that keydown is cancelled. */
    const isKeydownLeftToTheBrowser = (element: Element, init: KeyboardEventInit) =>
      element.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init }));

    async function showScreen(url: string): Promise<HTMLElement> {
      stubDaemonIsUp();
      TestBed.configureTestingModule({
        providers: [
          provideRouter(routes),
          { provide: FleetEventsService, useValue: fakeFleetEvents({ connected: signal(true), snapshotReceived: signal(true) }) },
          { provide: DiagnosticsExport, useValue: { isAvailable: true } },
        ],
      });
      const fixture = TestBed.createComponent(AppRoot);
      document.body.append(fixture.nativeElement);
      await fixture.componentInstance.notificationsStarted;
      await TestBed.inject(Router).navigateByUrl(url);
      fixture.detectChanges();
      return fixture.nativeElement;
    }

    it.each([
      ['/onboarding', 'button'],
      ['/components', 'button'],
      ['/manager/m1', 'button'],
      ['/settings?tab=diagnostics', '[data-testid="diagnostics-export"]'],
    ])('leaves the first Enter to the browser and cancels its auto-repeat on %s', async (url, buttonSelector) => {
      const button = (await showScreen(url)).querySelector(buttonSelector)!;
      expect(button).toBeEnabled();

      expect(isKeydownLeftToTheBrowser(button, { key: 'Enter' })).toBe(true);
      expect(isKeydownLeftToTheBrowser(button, { key: 'Enter', repeat: true })).toBe(false);
      expect(isKeydownLeftToTheBrowser(button, { key: 'Enter' })).toBe(true);
    });

    it.each(['Tab', 'ArrowDown'])('leaves a held %s on a button to the browser', async (key) => {
      const button = (await showScreen('/components')).querySelector('button')!;

      expect(isKeydownLeftToTheBrowser(button, { key, repeat: true })).toBe(true);
    });

    /** An element of the screen under test, as a feature would render it. */
    async function showElement(markup: string): Promise<HTMLElement> {
      const screenElement = await showScreen('/components');
      screenElement.insertAdjacentHTML('beforeend', `<div data-testid="held-key-fixture">${markup}</div>`);
      return screenElement.querySelector('[data-testid="held-key-fixture"] [data-target]')!;
    }

    it.each([
      ['a single-line input', '<input data-target type="text">'],
      ['a link', '<a data-target href="/inbox">Inbox</a>'],
      ['a focused row', '<div data-target tabindex="0">Row</div>'],
      ['the icon inside a button', '<button type="button"><span data-target>+</span></button>'],
      ['an element that refuses editing', '<div data-target contenteditable="false">Read only</div>'],
    ])('cancels the auto-repeat of Enter on %s', async (_, markup) => {
      const element = await showElement(markup);

      expect(isKeydownLeftToTheBrowser(element, { key: 'Enter', repeat: true })).toBe(false);
    });

    it.each([
      ['a textarea', '<textarea data-target></textarea>'],
      ['an editable text', '<div contenteditable="true"><p data-target>Line</p></div>'],
      ['a control marked as repeating while held', '<button data-target data-repeats-while-held type="button">+</button>'],
    ])('leaves the auto-repeat of Enter on %s to the browser', async (_, markup) => {
      const element = await showElement(markup);

      expect(isKeydownLeftToTheBrowser(element, { key: 'Enter', repeat: true })).toBe(true);
    });

    it.each([
      ['a textarea', '<textarea data-target></textarea>'],
      ['an editable text', '<div contenteditable="true"><p data-target>Line</p></div>'],
    ])('cancels the auto-repeat on %s of an Enter pressed on another control', async (_, markup) => {
      const element = await showElement(`<button type="button">Edit</button>${markup}`);
      const opener = element.closest('[data-testid="held-key-fixture"]')!.querySelector('button')!;

      isKeydownLeftToTheBrowser(opener, { key: 'Enter' });

      expect(isKeydownLeftToTheBrowser(element, { key: 'Enter', repeat: true })).toBe(false);
      isKeydownLeftToTheBrowser(element, { key: 'Enter' });
      expect(isKeydownLeftToTheBrowser(element, { key: 'Enter', repeat: true })).toBe(true);
    });

    it('cancels the auto-repeat on a textarea when another key is pressed there while Enter stays down', async () => {
      const textarea = await showElement('<button type="button">Edit</button><textarea data-target></textarea>');
      const opener = textarea.closest('[data-testid="held-key-fixture"]')!.querySelector('button')!;

      isKeydownLeftToTheBrowser(opener, { key: 'Enter' });
      isKeydownLeftToTheBrowser(textarea, { key: 'Shift' });

      expect(isKeydownLeftToTheBrowser(textarea, { key: 'Enter', repeat: true })).toBe(false);
    });

    it('keeps the auto-repeat of Enter away from the handlers of the element and of the document', async () => {
      const input = await showElement('<input data-target type="text">');
      const onElement = vi.fn();
      const onDocument = vi.fn();
      input.addEventListener('keydown', onElement);
      document.addEventListener('keydown', onDocument);

      isKeydownLeftToTheBrowser(input, { key: 'Enter', repeat: true });
      expect(onElement).not.toHaveBeenCalled();
      expect(onDocument).not.toHaveBeenCalled();

      isKeydownLeftToTheBrowser(input, { key: 'Enter' });
      expect(onElement).toHaveBeenCalledOnce();
      document.removeEventListener('keydown', onDocument);
    });
  });
});
