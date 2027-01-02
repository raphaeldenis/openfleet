import { expect, type Page } from '@playwright/test';

export const terminalRows = (page: Page) => page.locator('[data-testid="terminal"] .xterm-rows > div');
export const terminalScreen = (page: Page) => page.getByTestId('terminal');
export const terminalInput = (page: Page) => page.getByRole('textbox', { name: 'Terminal input' });

interface SentFrame { type: string; data?: string; cols?: number; rows?: number }

/** Calls `onFrame` with each frame the page sends on a socket it opens after this call. */
export function watchSentFrames(page: Page, onFrame: (frame: SentFrame) => void): void {
  page.on('websocket', (socket) => socket.on('framesent', ({ payload }) => onFrame(JSON.parse(String(payload)) as SentFrame)));
}

/** Records every input frame the page sends to the agent. Call it before opening the page. */
export function recordAgentInput(page: Page): string[] {
  const inputs: string[] = [];
  watchSentFrames(page, ({ type, data }) => {
    if (type === 'input') inputs.push(data!);
  });
  return inputs;
}

/**
 * Call it before opening the page. The function it returns says whether the daemon has answered the attach of `sessionId`:
 * output written from then on reaches the terminal live, not as part of its replay.
 */
export function watchReplay(page: Page, sessionId: string): () => boolean {
  let isReplayed = false;
  page.on('websocket', (socket) => socket.on('framereceived', ({ payload }) => {
    const frame = JSON.parse(String(payload)) as { type: string; sessionId?: string };
    if (frame.type === 'session.replay' && frame.sessionId === sessionId) isReplayed = true;
  }));
  return () => isReplayed;
}

// The scroll position follows a resize on the next animation frame, so keys pressed before it scroll from the old one.
export const waitForTwoFrames = (page: Page) =>
  page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

/**
 * Presses the scroll keys, then resolves once the terminal shows where all of them leave it. It draws a scroll on a later
 * frame, so a row read at once can be the one shown before the last keys.
 */
export async function pressAndWaitForDraw(page: Page, keys: string[]): Promise<void> {
  for (const key of keys) await page.keyboard.press(key);
  await waitForTwoFrames(page);
}

/** Resolves once the terminal has fewer than `previousRowCount` rows and its scroll position has followed. */
export async function waitForShrunkTerminal(page: Page, previousRowCount: number): Promise<void> {
  await expect.poll(() => terminalRows(page).count()).toBeLessThan(previousRowCount);
  await waitForTwoFrames(page);
}

/** Resolves once the terminal has more than `previousRowCount` rows and its scroll position has followed. */
export async function waitForGrownTerminal(page: Page, previousRowCount: number): Promise<void> {
  await expect.poll(() => terminalRows(page).count()).toBeGreaterThan(previousRowCount);
  await waitForTwoFrames(page);
}

/** Resolves once the terminal rows are no longer `previousWidth` wide and its scroll position has followed. */
export async function waitForRewrappedTerminal(page: Page, previousWidth: number): Promise<void> {
  await expect.poll(async () => (await terminalRows(page).first().boundingBox())!.width).not.toBe(previousWidth);
  await waitForTwoFrames(page);
}
