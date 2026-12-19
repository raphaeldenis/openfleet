import { expect, test, type Locator, type Page } from '@playwright/test';
import { signInAsAdmin, useFakeSessions } from './support/daemon';

const ROOT_FONT_SIZE = '20px';
const VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 1280, height: 800 },
];
const THEMES = ['light', 'dark'] as const;

const fakeSessions = useFakeSessions();

const documentScrollsHorizontally = (page: Page) =>
  page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);

async function expectFullyInsideViewport(page: Page, element: Locator, description: string) {
  const box = await element.boundingBox();
  const viewport = page.viewportSize();
  if (!box || !viewport) throw new Error(`${description} has no bounding box`);
  expect(box.x, `${description} left edge`).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width, `${description} right edge`).toBeLessThanOrEqual(viewport.width);
}

const PAGES_WITHOUT_SELECTION = ['/inbox', '/notes', '/tables', '/project', '/settings'];
const NARROW_VIEWPORT = { width: 1200, height: 800 };

for (const theme of THEMES) {
  for (const rememberedState of ['open', 'closed'] as const) {
    test(`pages without a selection stay inside the viewport with the panel ${rememberedState} and a ${ROOT_FONT_SIZE} root font, ${theme} theme, ${NARROW_VIEWPORT.width}×${NARROW_VIEWPORT.height}`, async ({ page }) => {
      await page.setViewportSize(NARROW_VIEWPORT);
      await signInAsAdmin(page, { theme, rightPanel: rememberedState });
      const panelChrome = page.getByTestId(rememberedState === 'open' ? 'right-panel' : 'right-panel-rail');

      for (const url of PAGES_WITHOUT_SELECTION) {
        await page.goto(url);
        await expect(panelChrome, url).toBeVisible();
        await page.evaluate((fontSize) => { document.documentElement.style.fontSize = fontSize; }, ROOT_FONT_SIZE);

        await expect.poll(() => documentScrollsHorizontally(page), url).toBe(false);
        await expectFullyInsideViewport(page, panelChrome, `${url} panel chrome`);
      }
    });
  }
}

for (const viewport of VIEWPORTS) {
  for (const theme of THEMES) {
    test(`the open right panel and its tabs stay inside the viewport with a ${ROOT_FONT_SIZE} root font, ${theme} theme, ${viewport.width}×${viewport.height}`, async ({ page, request }) => {
      await page.setViewportSize(viewport);
      await signInAsAdmin(page, { theme, rightPanel: 'open' });
      const session = await fakeSessions.create(request, { name: 'Large root font' });
      await session.hooks.announceIdle();
      await page.goto(`/session/${session.id}`);
      await expect(page.getByTestId('right-panel')).toBeVisible();

      await page.evaluate((fontSize) => { document.documentElement.style.fontSize = fontSize; }, ROOT_FONT_SIZE);

      await expect.poll(() => documentScrollsHorizontally(page)).toBe(false);
      await expectFullyInsideViewport(page, page.getByTestId('right-panel'), 'right panel');
      await expectFullyInsideViewport(page, page.getByTestId('right-panel').locator('.tabs'), 'tabs header');
    });
  }
}
