import type { Locator, Page } from '@playwright/test';

/** The sidebar of the shared daemon lists the sessions of every parallel spec, so the target can sit far down the tab order. */
const MAX_TAB_PRESSES = 500;

/** The test id of the element holding the focus, or its tag name when it has none. */
export const focusedElement = (page: Page) =>
  page.evaluate(() => {
    const element = document.activeElement;
    return element?.getAttribute('data-testid') ?? element?.tagName ?? 'none';
  });

/** Presses Tab until `target` holds the focus, as a keyboard user reaches it. */
export async function tabTo(page: Page, target: Locator): Promise<void> {
  await target.waitFor();
  for (let press = 0; press < MAX_TAB_PRESSES; press++) {
    await page.keyboard.press('Tab');
    const isReached = await target.evaluate((element) => element === document.activeElement);
    if (isReached) return;
  }
  throw new Error(`Tab never reached ${target} in ${MAX_TAB_PRESSES} presses`);
}
