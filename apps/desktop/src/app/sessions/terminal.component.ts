import { Component, effect, ElementRef, inject, input, OnDestroy, untracked, viewChild } from '@angular/core';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal, type IMarker } from '@xterm/xterm';
import type { Subscription } from 'rxjs';
import { FleetEventsService } from '../core/fleet-events.service';
import { ThemeService } from '../core/theme.service';
import { sendTerminalInput } from './terminal-input';
import { terminalThemeFromTokens } from './terminal-theme';

type Scroll = (terminal: Terminal) => void;

const SCROLLBACK_ROWS = 5000;

const SCROLLBACK_KEYS: Readonly<Record<string, Scroll>> = {
  PageUp: (terminal) => terminal.scrollPages(-1),
  PageDown: (terminal) => terminal.scrollPages(1),
  ArrowUp: (terminal) => terminal.scrollLines(-1),
  ArrowDown: (terminal) => terminal.scrollLines(1),
};

/** Where a terminal scrolled up is read from: a marker on the first row of the line first on screen. */
interface ReadingPosition {
  marker: IMarker;
  charsIntoLine: number;
}

// The marker goes on the first row of a wrapped line: re-wrapping it wider removes its other rows, and their markers.
function markReadingPosition(terminal: Terminal, previous: ReadingPosition | undefined): ReadingPosition | undefined {
  const { viewportY, baseY, cursorY } = terminal.buffer.active;
  const isFollowingOutput = viewportY === baseY;
  if (isFollowingOutput) return undefined;
  let firstRowOfLine = viewportY;
  while (firstRowOfLine > 0 && terminal.buffer.active.getLine(firstRowOfLine)?.isWrapped) firstRowOfLine--;
  // A marker is registered by its distance from the cursor's row.
  const marker = terminal.registerMarker(firstRowOfLine - (baseY + cursorY));
  const rowsIntoLine = viewportY - firstRowOfLine;
  // A re-wrap rarely puts the character read at the start of a row: taking the row's start instead would move the
  // view up on each further resize, so the character stays the one read while it is still on the row first on screen.
  // A marker trimmed or cleared away sits on line -1, so it matches no line.
  const isSameLine = previous?.marker.line === firstRowOfLine;
  const isStillOnTheRowShown = isSameLine && Math.floor(previous.charsIntoLine / terminal.cols) === rowsIntoLine;
  const charsIntoLine = isStillOnTheRowShown ? previous.charsIntoLine : rowsIntoLine * terminal.cols;
  return { marker, charsIntoLine };
}

/**
 * The line a resized terminal shows first: the end of the output when it was following it, else the line being read, or
 * the oldest kept one when the start of that line has left the scrollback.
 */
function lineToShowAfterResize(terminal: Terminal, readingPosition: ReadingPosition | undefined): number {
  const { baseY } = terminal.buffer.active;
  if (!readingPosition) return baseY;
  const { marker, charsIntoLine } = readingPosition;
  // The same text sits as many characters into the line, so on fewer rows when they are wider.
  const readLine = marker.line + Math.floor(charsIntoLine / terminal.cols);
  const isLineTrimmed = marker.line < 0;
  const wantedLine = isLineTrimmed ? 0 : readLine;
  // One row above the end at most: showing the end would make a terminal scrolled up follow new output again.
  return Math.max(Math.min(wantedLine, baseY - 1), 0);
}

@Component({
  selector: 'of-terminal',
  // flex: 1 1 auto + min-height: 0 lets this shrink below its content size — without min-height: 0 a
  // flex item's automatic minimum is its content size, so a sibling added next to it (the permission
  // gate card) gets pushed out of view instead of sharing the row.
  host: { style: 'display: block; position: relative; flex: 1 1 auto; min-height: 0; height: 100%;' },
  template: `
    <div #host class="host" data-testid="terminal"></div>
    @if (!connected()) {
      <div class="readonly-note" data-testid="terminal-readonly" role="status">Read-only — reconnecting…</div>
    }
  `,
  styles: `
    .host { height: 100% }
    /* Below the top row, where the session view floats its right panel toggle. */
    .readonly-note {
      position: absolute; top: 2.75rem; right: .5rem; padding: .25rem .625rem; border-radius: .375rem;
      border: 1px solid color-mix(in oklch, var(--state-waiting-permission) 45%, transparent);
      background: color-mix(in oklch, var(--state-waiting-permission) 20%, var(--panel));
      color: var(--fg); font-size: .6875rem; font-weight: 600;
    }
  `,
})
export class TerminalComponent implements OnDestroy {
  readonly sessionId = input.required<string>();
  /**
   * The terminal of a closed session is read-only: it sends nothing, its keys scroll the scrollback, and Tab moves past it,
   * as it also does while the connection is down.
   */
  readonly isSessionClosed = input(false);
  private readonly host = viewChild.required<ElementRef<HTMLDivElement>>('host');
  private readonly events = inject(FleetEventsService);
  private readonly theme = inject(ThemeService);
  protected readonly connected = this.events.connected;
  terminal?: Terminal;
  private outputSub?: Subscription;
  private readonly fit = new FitAddon();
  private pendingRefitFrame?: number;
  private pendingRestoreFrame?: number;
  private pendingFollowFrame?: number;
  /** A resize that leaves a scrolled-up terminal with no scrollback: it shows the end while xterm still holds it scrolled. */
  private isFollowLost = false;
  /**
   * Where the last resize read from. Its marker stays until the next resize, which compares it to the line read then and
   * releases it: the scroll restore of a resize must run before the next refit.
   */
  private lastPositionRead?: ReadingPosition;
  // Resizing the terminal from inside the ResizeObserver callback that reported the resize is what
  // the browser's "ResizeObserver loop completed with undelivered notifications" warning is about:
  // deferring the actual fit to the next frame, and coalescing bursts of notifications into the single
  // latest one, keeps the callback itself from doing synchronous work the browser can't settle in time.
  private readonly resizeObserver = new ResizeObserver(() => this.scheduleRefit());

  constructor() {
    effect((onCleanup) => {
      const sessionId = this.sessionId();
      this.attach(sessionId);
      onCleanup(() => this.detach(sessionId));
    });

    // A reconnect means the connection (and whatever we last saw) may be stale — clear and re-request
    // a fresh replay for whatever session is current right now, without re-running on every session switch.
    effect(() => {
      const reconnectCount = this.events.reconnectCount();
      if (reconnectCount === 0) return;
      untracked(() => {
        // clear() leaves a scrolled-up terminal held scrolled, so it would not follow the replay.
        this.terminal?.scrollToBottom();
        this.terminal?.clear();
        this.events.sendAttach(this.sessionId());
      });
    });

    // Blocks typing and pasting (xterm's own disableStdin) the instant the connection drops or the session
    // closes, so no keystroke typed meanwhile can ever be sent. Without scrollOnUserInput, an input method
    // composing in a closed terminal does not pull the scrollback down either.
    effect(() => {
      const isConnected = this.events.connected();
      const isClosed = this.isSessionClosed();
      if (!this.terminal) return;
      this.terminal.options.disableStdin = !isConnected || isClosed;
      this.terminal.options.scrollOnUserInput = !isClosed;
    });

    effect(() => {
      this.theme.theme();
      untracked(() => {
        if (this.terminal) this.terminal.options.theme = terminalThemeFromTokens();
      });
    });
  }

  private attach(sessionId: string): void {
    const isConnected = untracked(() => this.events.connected());
    const isClosed = untracked(() => this.isSessionClosed());
    const terminal = new Terminal({ cursorBlink: true, fontFamily: 'Menlo, monospace', fontSize: 13, scrollback: SCROLLBACK_ROWS, disableStdin: !isConnected || isClosed, scrollOnUserInput: !isClosed, theme: terminalThemeFromTokens() });
    terminal.loadAddon(this.fit);
    terminal.open(this.host().nativeElement);
    // Returning false makes xterm ignore the key, leaving the browser's default action.
    terminal.attachCustomKeyEventHandler((event) => {
      const isReadOnly = this.isSessionClosed() || !this.events.connected();
      if (isReadOnly && event.key === 'Tab') return false;
      if (!this.isSessionClosed()) return true;
      const scroll = this.scrollbackScrollOf(event);
      if (!scroll) return true;
      event.preventDefault();
      scroll(terminal);
      return false;
    });
    const writeReplay = sendTerminalInput(terminal, (data) => this.events.sendInput(sessionId, data));
    this.terminal = terminal;
    this.resizeObserver.observe(this.host().nativeElement);
    this.refit();

    // Subscribe before requesting attach: the daemon answers on the same ordered channel as live
    // output, and the events service gives no live output before the replay, so subscribing first
    // guarantees nothing is missed — no async gap where a session switch could interleave and leave
    // two subscriptions or write to a disposed terminal.
    this.outputSub = this.events.output(sessionId).subscribe(({ data, isReplay }) => {
      if (this.sessionId() !== sessionId) return;
      const followOutput = () => this.followOutputAgain(terminal);
      if (isReplay) writeReplay(data, followOutput);
      else terminal.write(data, followOutput);
    });
    this.events.sendAttach(sessionId);
  }

  private scrollbackScrollOf(event: KeyboardEvent): Scroll | undefined {
    const isShortcut = event.metaKey || event.ctrlKey || event.altKey;
    const isPlainKeyPress = event.type === 'keydown' && !isShortcut;
    return isPlainKeyPress ? SCROLLBACK_KEYS[event.key] : undefined;
  }

  private scheduleRefit(): void {
    if (this.pendingRefitFrame !== undefined) cancelAnimationFrame(this.pendingRefitFrame);
    this.pendingRefitFrame = requestAnimationFrame(() => {
      this.pendingRefitFrame = undefined;
      this.refit();
    });
  }

  private refit(): void {
    const terminal = this.terminal;
    if (!terminal) return;
    const { cols, rows } = terminal;
    const readingPosition = markReadingPosition(terminal, this.lastPositionRead);
    this.lastPositionRead?.marker.dispose();
    this.lastPositionRead = readingPosition;
    // A fit measures the cell on the columns the terminal has, so it can stop a column short: a second one settles it.
    // Two and no more, so that proposals which never agree cannot loop.
    this.fitKeepingMarkersOnTheirText(terminal);
    this.fitKeepingMarkersOnTheirText(terminal);
    const isResized = terminal.cols !== cols || terminal.rows !== rows;
    if (isResized) this.scheduleScrollRestore(terminal, readingPosition);
    this.events.sendResize(this.sessionId(), terminal.cols, terminal.rows);
  }

  /**
   * A re-wrap that overflows the scrollback leaves xterm's markers above their text. Markers stay on it when rows are
   * trimmed by lowering the scrollback, so a narrowing fit has room for every row it adds and the excess is trimmed after
   * it. Any other fit leaves the scrollback alone: changing it resets the program's scroll region and pending wrap.
   */
  private fitKeepingMarkersOnTheirText(terminal: Terminal): void {
    const fittedCols = this.fit.proposeDimensions()?.cols || terminal.cols;
    const isNarrowing = fittedCols < terminal.cols;
    if (!isNarrowing) {
      this.fit.fit();
      return;
    }
    const mostRowsPerRewrappedRow = Math.ceil(terminal.cols / fittedCols) + 1;
    terminal.options.scrollback = SCROLLBACK_ROWS * mostRowsPerRewrappedRow;
    this.fit.fit();
    terminal.options.scrollback = SCROLLBACK_ROWS;
  }

  /**
   * A resize moves a scrolled-up view by the rows it removes, and xterm can keep its scroll position where the view used
   * to be, so that the next scroll starts from there. Going to the top and back to the wanted line settles both. It
   * waits one frame: until xterm has measured the new size, it clamps the position to the old one.
   */
  private scheduleScrollRestore(terminal: Terminal, readingPosition: ReadingPosition | undefined): void {
    this.pendingRestoreFrame = requestAnimationFrame(() => {
      const line = lineToShowAfterResize(terminal, readingPosition);
      terminal.scrollLines(-terminal.buffer.active.length);
      terminal.scrollLines(line);
      const hasNoScrollback = terminal.buffer.active.baseY === 0;
      const wasScrolledUp = readingPosition !== undefined || this.isFollowLost;
      this.isFollowLost = hasNoScrollback && wasScrolledUp;
    });
  }

  /**
   * xterm follows new output again only once a scroll reaches the end, and there is nothing to scroll until output
   * recreates the scrollback. It waits one frame: until then xterm has not measured the new scroll height.
   */
  private followOutputAgain(terminal: Terminal): void {
    const hasScrollback = terminal.buffer.active.baseY > 0;
    if (!this.isFollowLost || !hasScrollback) return;
    this.isFollowLost = false;
    this.pendingFollowFrame = requestAnimationFrame(() => terminal.scrollToBottom());
  }

  private detach(sessionId: string): void {
    this.resizeObserver.disconnect();
    if (this.pendingRefitFrame !== undefined) cancelAnimationFrame(this.pendingRefitFrame);
    this.pendingRefitFrame = undefined;
    if (this.pendingRestoreFrame !== undefined) cancelAnimationFrame(this.pendingRestoreFrame);
    this.pendingRestoreFrame = undefined;
    if (this.pendingFollowFrame !== undefined) cancelAnimationFrame(this.pendingFollowFrame);
    this.pendingFollowFrame = undefined;
    this.isFollowLost = false;
    this.lastPositionRead = undefined;
    this.outputSub?.unsubscribe();
    this.events.dropQueuedSendsFor(sessionId);
    this.terminal?.dispose();
    this.terminal = undefined;
  }

  ngOnDestroy(): void { this.detach(this.sessionId()); }
}
