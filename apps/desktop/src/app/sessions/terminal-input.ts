import type { Terminal } from '@xterm/xterm';

type Listen = (listener: () => void) => void;
type WriteReplay = (data: string, written: () => void) => void;

/** Private to xterm: it fires right before onData for a human's keys, paste, composition and mouse, not for an answer. */
interface XtermInternals {
  _core?: { coreService?: { onUserInput?: Listen } };
}

const humanInputSignalOf = (terminal: Terminal): Listen | undefined => {
  const signal = (terminal as unknown as XtermInternals)._core?.coreService?.onUserInput;
  return typeof signal === 'function' ? signal : undefined;
};

/**
 * Sends what the terminal emits, except what it answers by itself while it writes a replay: a replay is history.
 * Returns the write of a replay. Without xterm's human input signal everything is sent, so that no key is lost.
 */
export function sendTerminalInput(terminal: Terminal, send: (data: string) => void): WriteReplay {
  const onHumanInput = humanInputSignalOf(terminal);
  let isWritingReplay = false;
  let isFromHuman = false;
  onHumanInput?.(() => { isFromHuman = true; });
  terminal.onData((data) => {
    const isAnswerToReplay = onHumanInput !== undefined && isWritingReplay && !isFromHuman;
    isFromHuman = false;
    if (!isAnswerToReplay) send(data);
  });
  // The writes are read in order, so these callbacks frame the replay and nothing written before or after it.
  return (data, written) => {
    terminal.write('', () => { isWritingReplay = true; });
    terminal.write(data, () => {
      isWritingReplay = false;
      written();
    });
  };
}
