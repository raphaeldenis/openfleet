import { expect, type Page } from '@playwright/test';

export const terminalRows = (page: Page) => page.locator('[data-testid="terminal"] .xterm-rows > div');

/**
 * Resolves once the terminal has fewer than `previousRowCount` rows and its scroll position has followed. The position
 * follows on the animation frame after the rows go, so keys pressed before it scroll from the old position.
 */
export async function waitForShrunkTerminal(page: Page, previousRowCount: number): Promise<void> {
  await expect.poll(() => terminalRows(page).count()).toBeLessThan(previousRowCount);
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}
