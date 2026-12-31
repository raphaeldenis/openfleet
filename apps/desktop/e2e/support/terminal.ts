import { expect, type Page } from '@playwright/test';

export const terminalRows = (page: Page) => page.locator('[data-testid="terminal"] .xterm-rows > div');

// The scroll position follows a resize on the next animation frame, so keys pressed before it scroll from the old one.
const waitForTwoFrames = (page: Page) =>
  page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));

/** Resolves once the terminal has fewer than `previousRowCount` rows and its scroll position has followed. */
export async function waitForShrunkTerminal(page: Page, previousRowCount: number): Promise<void> {
  await expect.poll(() => terminalRows(page).count()).toBeLessThan(previousRowCount);
  await waitForTwoFrames(page);
}

/** Resolves once the terminal rows are narrower than `previousWidth` and its scroll position has followed. */
export async function waitForNarrowedTerminal(page: Page, previousWidth: number): Promise<void> {
  await expect.poll(async () => (await terminalRows(page).first().boundingBox())!.width).toBeLessThan(previousWidth);
  await waitForTwoFrames(page);
}
