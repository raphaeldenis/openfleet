import { expect, test, type Page } from '@playwright/test';
import { signInAsAdmin } from './support/daemon';

const SETTINGS_SECTIONS = ['general', 'models', 'command-policy', 'daemon', 'diagnostics', 'about'];
const CONFIGURATIONS = [
  { width: 1200, height: 800, rootFontSize: '16px' },
  { width: 1200, height: 800, rootFontSize: '20px' },
  { width: 1440, height: 900, rootFontSize: '16px' },
  { width: 1440, height: 900, rootFontSize: '20px' },
];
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

for (const theme of THEMES) {
  for (const { width, height, rootFontSize } of CONFIGURATIONS) {
    test(`settings rows fold under their label and stay inside the content with the panel open, ${theme} theme, ${width}×${height}, ${rootFontSize} root font`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await signInAsAdmin(page, { theme, rightPanel: 'open' });

      for (const section of SETTINGS_SECTIONS) {
        await page.goto(`/settings?tab=${section}`);
        await expect(page.getByTestId('right-panel')).toBeVisible();
        await page.evaluate((fontSize) => { document.documentElement.style.fontSize = fontSize; }, rootFontSize);
        await expect(page.getByTestId('settings').locator('.content')).toBeVisible();

        await expect.poll(() => measureOverflow(page), section).toEqual({ scrollsHorizontally: false, overflowingChildren: [], hiddenControls: [] });
      }
    });
  }
}
