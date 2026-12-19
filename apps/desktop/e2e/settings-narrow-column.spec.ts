import { expect, test, type Page } from '@playwright/test';
import { signInAsAdmin } from './support/daemon';

const SETTINGS_SECTIONS = ['general', 'models', 'command-policy', 'daemon', 'diagnostics', 'about'];
/** The shell is never narrower than 1200 px, so the narrow column of 450 px is forced by an injected style. */
const CONFIGURATIONS = [
  { width: 1200, height: 800, rootFontSize: '16px' },
  { width: 1200, height: 800, rootFontSize: '20px' },
  { width: 1440, height: 900, rootFontSize: '16px' },
  { width: 1440, height: 900, rootFontSize: '20px' },
];
const NARROW_COLUMN_PX = 450;
const NARROW_COLUMN_MAX_PX = 460;
const HOLD_NARROW_COLUMN_CSS = `[data-testid="settings"] .content { flex: none !important; width: ${NARROW_COLUMN_PX}px !important; }`;
const THEMES = ['light', 'dark'] as const;
const SUBPIXEL_TOLERANCE = 1;

interface Overflow { scrollsHorizontally: boolean; overflowingChildren: string[]; hiddenControls: string[] }

const measureOverflow = (page: Page): Promise<Overflow> =>
  page.evaluate((tolerance) => {
    const content = document.querySelector('[data-testid="settings"] .content') as HTMLElement;
    const contentRight = content.getBoundingClientRect().right;
    const allElements = Array.from(content.querySelectorAll('*')) as HTMLElement[];
    const isRendered = (element: HTMLElement) => element.getClientRects().length > 0;
    const insideOwnScroller = (element: HTMLElement) =>
      !!element.parentElement?.closest('[class*="scroll"], .table-card, pre, code, input, textarea');
    const overflowingChildren = allElements
      .filter(isRendered)
      .filter((element) => !insideOwnScroller(element))
      .filter((element) => element.getBoundingClientRect().right > contentRight + tolerance)
      .map((element) => `${element.tagName.toLowerCase()}.${element.className}`);
    const insideOwnHorizontalScroller = (element: HTMLElement) => {
      for (let ancestor = element.parentElement; ancestor && ancestor !== content; ancestor = ancestor.parentElement) {
        if (getComputedStyle(ancestor).overflowX === 'auto') return true;
      }
      return false;
    };
    const hiddenControls = (Array.from(content.querySelectorAll('button, input')) as HTMLElement[])
      .filter(isRendered)
      .filter((control) => !insideOwnHorizontalScroller(control))
      .filter((control) => control.getBoundingClientRect().right > window.innerWidth)
      .map((control) => control.textContent?.trim() || control.getAttribute('data-testid') || control.tagName);
    return {
      scrollsHorizontally: content.scrollWidth > content.clientWidth + tolerance || document.documentElement.scrollWidth > document.documentElement.clientWidth,
      overflowingChildren,
      hiddenControls,
    };
  }, SUBPIXEL_TOLERANCE);

interface Scenario { theme: 'light' | 'dark'; width: number; height: number; rootFontSize: string; forceNarrowColumn: boolean }

async function expectNoOverflowInEverySection(page: Page, { theme, width, height, rootFontSize, forceNarrowColumn }: Scenario) {
  await page.setViewportSize({ width, height });
  await signInAsAdmin(page, { theme });

  for (const section of SETTINGS_SECTIONS) {
    await page.goto(`/settings?tab=${section}`);
    if (forceNarrowColumn) await page.addStyleTag({ content: HOLD_NARROW_COLUMN_CSS });
    await page.evaluate((fontSize) => { document.documentElement.style.fontSize = fontSize; }, rootFontSize);
    const content = page.getByTestId('settings').locator('.content');
    await expect(content).toBeVisible();
    await expect(page.getByTestId('right-panel')).toHaveCount(0);
    if (forceNarrowColumn) expect((await content.boundingBox())!.width, section).toBeLessThanOrEqual(NARROW_COLUMN_MAX_PX);

    await expect.poll(() => measureOverflow(page), section).toEqual({ scrollsHorizontally: false, overflowingChildren: [], hiddenControls: [] });
  }
}

for (const theme of THEMES) {
  for (const { width, height, rootFontSize } of CONFIGURATIONS) {
    const scenario = { theme, width, height, rootFontSize };
    const description = `${theme} theme, ${width}×${height}, ${rootFontSize} root font`;

    test(`settings rows stay inside the content with no right panel, ${description}`, async ({ page }) => {
      await expectNoOverflowInEverySection(page, { ...scenario, forceNarrowColumn: false });
    });

    test(`settings rows fold when the content column is forced to ${NARROW_COLUMN_PX}px by an injected style, ${description}`, async ({ page }) => {
      await expectNoOverflowInEverySection(page, { ...scenario, forceNarrowColumn: true });
    });
  }
}
