import { fireEvent, render, screen, waitFor } from '@testing-library/angular/zoneless';
import { inputBinding, signal, type WritableSignal } from '@angular/core';
import { FitAddon } from '@xterm/addon-fit';
import type { Terminal } from '@xterm/xterm';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { TerminalComponent } from './terminal.component';
import { FleetEventsService } from '../core/fleet-events.service';
import { fakeFleetEvents } from '../testing/fleet-events.testing';

const fakeEventsService = () => fakeFleetEvents({ connected: signal(true) });

const live = (data: string) => ({ data, isReplay: false });
const replay = (data: string) => ({ data, isReplay: true });

const visibleText = (terminal: Terminal): string => {
  const lines = Array.from({ length: terminal.rows }, (_, row) => terminal.buffer.active.getLine(row)?.translateToString(true) ?? '');
  return lines.join('\n').trim();
};

describe('TerminalComponent', () => {
  it('forwards typed keys to the session and writes replay then live output in order, over one channel', async () => {
    const fake = fakeEventsService();
    const { fixture } = await render(TerminalComponent, {
      bindings: [inputBinding('sessionId', () => 's1')],
      providers: [{ provide: FleetEventsService, useValue: fake }],
    });
    const component = fixture.componentInstance;
    expect(fake.sendAttach).toHaveBeenCalledWith('s1');

    component.terminal!.input('y');
    expect(fake.sendInput).toHaveBeenCalledWith('s1', 'y');

    fake.output('s1').next(replay('replayed '));
    fake.output('s1').next(live('live'));
    await waitFor(() => {
      expect(component.terminal!.buffer.active.getLine(0)?.translateToString(true)).toContain('replayed live');
    });
  });

  it('subscribes before sending attach, so a reply arriving immediately is never missed', async () => {
    const fake = fakeEventsService();
    let subscriberPresentWhenAttachSent = false;
    fake.sendAttach = vi.fn((sessionId: string) => {
      subscriberPresentWhenAttachSent = fake.output(sessionId).observed;
    });
    await render(TerminalComponent, {
      bindings: [inputBinding('sessionId', () => 's1')],
      providers: [{ provide: FleetEventsService, useValue: fake }],
    });
    expect(subscriberPresentWhenAttachSent).toBe(true);
  });

  it('switching sessions twice fast leaves exactly one live subscription and writes nothing to a disposed terminal', async () => {
    const fake = fakeEventsService();
    const sessionId: WritableSignal<string> = signal('s1');
    const { fixture } = await render(TerminalComponent, {
      bindings: [inputBinding('sessionId', sessionId)],
      providers: [{ provide: FleetEventsService, useValue: fake }],
    });

    sessionId.set('s2');
    await fixture.whenStable();
    sessionId.set('s3');
    await fixture.whenStable();

    fake.output('s1').next(live('stale for s1'));
    fake.output('s2').next(live('stale for s2'));
    fake.output('s3').next(live('current live'));

    await waitFor(() => {
      expect(visibleText(fixture.componentInstance.terminal!)).toBe('current live');
    });
    expect(fake.output('s1').observed).toBe(false);
    expect(fake.output('s2').observed).toBe(false);
    expect(fake.output('s3').observed).toBe(true);
  });

  it.each([
    { keys: 'Tab', shiftKey: false },
    { keys: 'Shift+Tab', shiftKey: true },
  ])('prevents the browser default of $keys only while the session is not closed', async ({ shiftKey }) => {
    // Arrange
    const isSessionClosed = signal(false);
    const { fixture } = await render(TerminalComponent, {
      bindings: [inputBinding('sessionId', () => 's1'), inputBinding('isSessionClosed', isSessionClosed)],
      providers: [{ provide: FleetEventsService, useValue: fakeEventsService() }],
    });
    const pressIsLeftToBrowser = () => fireEvent.keyDown(screen.getByRole('textbox', { name: 'Terminal input' }), { key: 'Tab', keyCode: 9, shiftKey });

    // Act & Assert
    expect(pressIsLeftToBrowser()).toBe(false);

    isSessionClosed.set(true);
    await fixture.whenStable();
    expect(pressIsLeftToBrowser()).toBe(true);

    isSessionClosed.set(false);
    await fixture.whenStable();
    expect(pressIsLeftToBrowser()).toBe(false);
  });

  it.each([
    { keys: 'Tab', shiftKey: false },
    { keys: 'Shift+Tab', shiftKey: true },
  ])('leaves $keys to the browser while the connection is down', async ({ shiftKey }) => {
    // Arrange
    const connected = signal(true);
    const { fixture } = await render(TerminalComponent, {
      bindings: [inputBinding('sessionId', () => 's1')],
      providers: [{ provide: FleetEventsService, useValue: fakeFleetEvents({ connected }) }],
    });
    const pressIsLeftToBrowser = () => fireEvent.keyDown(screen.getByRole('textbox', { name: 'Terminal input' }), { key: 'Tab', keyCode: 9, shiftKey });

    // Act & Assert
    connected.set(false);
    await fixture.whenStable();
    expect(pressIsLeftToBrowser()).toBe(true);

    connected.set(true);
    await fixture.whenStable();
    expect(pressIsLeftToBrowser()).toBe(false);
  });

  it('sends what is typed only while the session is not closed', async () => {
    // Arrange
    const isSessionClosed = signal(true);
    const fake = fakeEventsService();
    const { fixture } = await render(TerminalComponent, {
      bindings: [inputBinding('sessionId', () => 's1'), inputBinding('isSessionClosed', isSessionClosed)],
      providers: [{ provide: FleetEventsService, useValue: fake }],
    });
    const pressArrowUp = () => fireEvent.keyDown(screen.getByRole('textbox', { name: 'Terminal input' }), { key: 'ArrowUp', keyCode: 38 });

    // Act
    pressArrowUp();
    fixture.componentInstance.terminal!.input('typed while closed');

    // Assert
    expect(fake.sendInput).not.toHaveBeenCalled();

    // Act
    isSessionClosed.set(false);
    await fixture.whenStable();
    pressArrowUp();

    // Assert
    expect(fake.sendInput).toHaveBeenCalledWith('s1', '\x1b[A');
  });

  it('leaves the view alone when the space around the terminal changes by less than a row or a column', async () => {
    // Arrange
    let reportResize = () => {};
    vi.stubGlobal('ResizeObserver', class {
      constructor(onResize: () => void) { reportResize = onResize; }
      observe() {}
      disconnect() {}
    });
    onTestFinished(() => { vi.unstubAllGlobals(); });
    const nextFrames = () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    const fake = fakeEventsService();
    const { fixture } = await render(TerminalComponent, {
      bindings: [inputBinding('sessionId', () => 's1')],
      providers: [{ provide: FleetEventsService, useValue: fake }],
    });
    await nextFrames();
    const scrollLines = vi.spyOn(fixture.componentInstance.terminal!, 'scrollLines');
    fake.sendResize.mockClear();

    // Act
    reportResize();
    await nextFrames();
    await nextFrames();

    // Assert
    expect(fake.sendResize).toHaveBeenCalled();
    expect(scrollLines).not.toHaveBeenCalled();
  });

  // A real fit measures the cell on the columns the terminal has, so what it proposes depends on them.
  it.each([
    { proposals: 'settle', proposedFrom: { 80: 114, 114: 115, 115: 115 } },
    { proposals: 'alternate', proposedFrom: { 80: 114, 114: 115, 115: 114 } },
  ])('sends the daemon one size, the one of the second fit, when the proposals $proposals', async ({ proposedFrom }) => {
    // Arrange
    const proposals: Record<number, number> = proposedFrom;
    const fit = vi.spyOn(FitAddon.prototype, 'proposeDimensions').mockImplementation(function (this: FitAddon) {
      const { cols, rows } = (this as unknown as { _terminal: Terminal })._terminal;
      return { cols: proposals[cols]!, rows };
    });
    onTestFinished(() => { fit.mockRestore(); });
    const fake = fakeEventsService();

    // Act
    await render(TerminalComponent, {
      bindings: [inputBinding('sessionId', () => 's1')],
      providers: [{ provide: FleetEventsService, useValue: fake }],
    });

    // Assert
    expect(fake.sendResize.mock.calls).toEqual([['s1', 115, 24]]);
  });

  it('clears the terminal and re-attaches to the current session on reconnect', async () => {
    const fake = fakeEventsService();
    const { fixture } = await render(TerminalComponent, {
      bindings: [inputBinding('sessionId', () => 's1')],
      providers: [{ provide: FleetEventsService, useValue: fake }],
    });
    expect(fake.sendAttach).toHaveBeenCalledTimes(1);
    fake.output('s1').next(live('stale before the drop\r\n')); // xterm's clear() keeps the cursor line, so the text sits on the line above it
    await waitFor(() => {
      expect(visibleText(fixture.componentInstance.terminal!)).toBe('stale before the drop');
    });

    fake.reconnectCount.set(1);
    await fixture.whenStable();

    await waitFor(() => {
      expect(visibleText(fixture.componentInstance.terminal!)).toBe('');
    });
    expect(fake.sendAttach).toHaveBeenCalledTimes(2);
    expect(fake.sendAttach).toHaveBeenLastCalledWith('s1');
  });
});
