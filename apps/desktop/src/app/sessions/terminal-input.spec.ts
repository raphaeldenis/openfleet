import { Terminal } from '@xterm/xterm';
import { describe, expect, it, vi } from 'vitest';
import { sendTerminalInput } from './terminal-input';

const DEVICE_ATTRIBUTES_REQUEST = '\x1b[c';

describe('sendTerminalInput without the human input signal of xterm', () => {
  it('sends keys and answers alike, replay included, so that no key is lost', async () => {
    // Arrange
    const real = new Terminal();
    const withoutInternals = { onData: real.onData, write: real.write.bind(real) } as unknown as Terminal;
    const send = vi.fn();
    const writeReplay = sendTerminalInput(withoutInternals, send);

    // Act
    await new Promise<void>((resolve) => writeReplay(DEVICE_ATTRIBUTES_REQUEST, resolve));
    real.input('y');

    // Assert
    expect(send.mock.calls).toEqual([['\x1b[?1;2c'], ['y']]);
  });
});
