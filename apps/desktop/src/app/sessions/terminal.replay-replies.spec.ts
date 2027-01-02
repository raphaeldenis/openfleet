import { fireEvent, render, screen, waitFor } from '@testing-library/angular/zoneless';
import { inputBinding, signal } from '@angular/core';
import type { Terminal } from '@xterm/xterm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TerminalComponent } from './terminal.component';
import { FleetEventsService } from '../core/fleet-events.service';
import { fakeFleetEvents } from '../testing/fleet-events.testing';

// A colour, the device attributes, the cursor position.
const REQUESTS = '\x1b]11;?\x07\x1b[c\x1b[6n';
const COLOR_REPLY_START = '\x1b]11;rgb:';
const PAUSE = '\x1b]9999;pause\x07';

async function renderTerminal() {
  const fake = fakeFleetEvents({ connected: signal(true) });
  const { fixture } = await render(TerminalComponent, {
    bindings: [inputBinding('sessionId', () => 's1')],
    providers: [{ provide: FleetEventsService, useValue: fake }],
  });
  const terminal = fixture.componentInstance.terminal!;
  const output = fake.output('s1');
  const sent = () => fake.sendInput.mock.calls.map(([, data]) => data as string);
  const writeReplay = (data: string) => output.next({ data, isReplay: true });
  const writeLive = (data: string) => output.next({ data, isReplay: false });
  const writingDone = () => new Promise<void>((resolve) => terminal.write('', resolve));
  return { terminal, sent, writeReplay, writeLive, writingDone };
}

/** Holds the write that contains PAUSE until resumed, so a gesture lands while the terminal is writing it. */
function pauseAt(terminal: Terminal) {
  let resume = () => {};
  const resumed = new Promise<boolean>((resolve) => { resume = () => resolve(true); });
  const isPaused = new Promise<void>((paused) => {
    terminal.parser.registerOscHandler(9999, () => {
      paused();
      return resumed;
    });
  });
  return { isPaused, resume };
}

/** The daemon side of the events socket: records the frames the app sends and speaks when a test asks it to. */
class FakeDaemonSocket {
  static latest: FakeDaemonSocket;
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  readyState = FakeDaemonSocket.CONNECTING;
  readonly sent: { type: string; sessionId: string }[] = [];
  private readonly listeners: Record<string, ((event: { data: string }) => void)[]> = {};

  constructor() {
    FakeDaemonSocket.latest = this;
  }

  addEventListener(type: string, listener: (event: { data: string }) => void): void {
    (this.listeners[type] ??= []).push(listener);
  }

  send(frame: string): void {
    this.sent.push(JSON.parse(frame));
  }

  open(): void {
    this.readyState = FakeDaemonSocket.OPEN;
    this.emit('open', '');
  }

  replay(sessionId: string, data: string): void {
    this.emit('message', JSON.stringify({ type: 'session.replay', sessionId, data }));
  }

  private emit(type: string, data: string): void {
    for (const listener of this.listeners[type] ?? []) listener({ data });
  }
}

describe('TerminalComponent on a return to a session', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows the replay again and sends no input for the requests it holds', async () => {
    vi.stubGlobal('WebSocket', FakeDaemonSocket);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: () => Promise.resolve({ ticket: 'fake-ticket' }) }));
    const events = new FleetEventsService();
    await events.connect();
    const daemon = FakeDaemonSocket.latest;
    daemon.open();
    const sessionId = signal('a');
    const { fixture } = await render(TerminalComponent, {
      bindings: [inputBinding('sessionId', sessionId)],
      providers: [{ provide: FleetEventsService, useValue: events }],
    });
    const terminal = () => fixture.componentInstance.terminal!;
    const replayAndWrite = async (id: string) => {
      daemon.replay(id, `history of ${id}${REQUESTS}`);
      await new Promise<void>((resolve) => terminal().write('', resolve));
    };
    const showSession = async (id: string) => {
      sessionId.set(id);
      await fixture.whenStable();
      await replayAndWrite(id);
    };

    await replayAndWrite('a');
    await showSession('b');
    await showSession('a');

    const attachedSessionIds = daemon.sent.filter(({ type }) => type === 'attach').map((frame) => frame.sessionId);
    expect(attachedSessionIds).toEqual(['a', 'b', 'a']);
    expect(terminal().buffer.active.getLine(0)?.translateToString(true)).toBe('history of a');
    expect(daemon.sent.filter(({ type }) => type === 'input')).toEqual([]);
  });
});

describe('TerminalComponent while it writes a replay', () => {
  it('sends nothing in answer to the requests the replay holds', async () => {
    const { sent, writeReplay, writingDone } = await renderTerminal();

    writeReplay(`history${REQUESTS}`);
    await writingDone();

    expect(sent()).toEqual([]);
  });

  it('answers the requests the session writes live, before and after the replay', async () => {
    const { sent, writeReplay, writeLive, writingDone } = await renderTerminal();

    writeLive(REQUESTS);
    writeReplay(REQUESTS);
    writeLive(REQUESTS);
    await writingDone();

    expect(sent().filter((data) => data.startsWith(COLOR_REPLY_START))).toHaveLength(2);
    expect(sent()).toHaveLength(6);
  });

  it.each([
    { gesture: 'a typed key', act: (terminal: Terminal) => fireEvent.keyDown(screen.getByRole('textbox', { name: 'Terminal input' }), { key: 'ArrowUp', keyCode: 38 }), expected: '\x1b[A' },
    { gesture: 'a paste', act: (terminal: Terminal) => terminal.paste('pasted'), expected: 'pasted' },
    {
      gesture: 'an input method composition',
      act: () => {
        const textarea = screen.getByRole('textbox', { name: 'Terminal input' }) as HTMLTextAreaElement;
        fireEvent.compositionStart(textarea);
        textarea.value = 'é';
        fireEvent.compositionEnd(textarea);
      },
      expected: 'é',
    },
    {
      gesture: 'a mouse click the session tracks',
      // jsdom lays nothing out, so the click enters where xterm turns a pointer position into a report.
      act: (terminal: Terminal) => (terminal as unknown as { _core: { coreMouseService: { triggerMouseEvent(event: object): void } } })
        ._core.coreMouseService.triggerMouseEvent({ col: 1, row: 1, x: 1, y: 1, button: 0, action: 1, ctrl: false, alt: false, shift: false }),
      expected: '\x1b[<0;2;2M',
    },
  ])('sends $gesture made meanwhile', async ({ act, expected }) => {
    const { terminal, sent, writeReplay } = await renderTerminal();
    const pause = pauseAt(terminal);
    writeReplay(`\x1b[?1000h\x1b[?1006h${PAUSE}`);
    await pause.isPaused;

    act(terminal);

    await waitFor(() => expect(sent()).toEqual([expected]));
    pause.resume();
  });

  // Limit: xterm reports a focus change the way it answers a request.
  it('does not report a focus change made meanwhile', async () => {
    const { terminal, sent, writeReplay, writingDone } = await renderTerminal();
    const pause = pauseAt(terminal);
    writeReplay(`\x1b[?1004h${PAUSE}`);
    await pause.isPaused;

    terminal.blur();
    terminal.focus();
    pause.resume();
    await writingDone();

    expect(sent()).toEqual([]);
  });
});
