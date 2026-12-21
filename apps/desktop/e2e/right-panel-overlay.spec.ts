import { expect, test, type Page } from '@playwright/test';
import { signInAsAdmin, useFakeSessions } from './support/daemon';

const WIDTH_TOLERANCE_PX = 2;
const OPEN_STORAGE_KEY = 'openfleet.rightPanel.open';
const WIDE_PAGES = ['/audit', '/notes', '/settings'];

const fakeSessions = useFakeSessions();

const widthOf = (page: Page, testId: string) => page.getByTestId(testId).evaluate((element) => element.getBoundingClientRect().width);
const storedOpenChoice = (page: Page) => page.evaluate((key) => localStorage.getItem(key), OPEN_STORAGE_KEY);
const setRootFontSize = (page: Page, fontSize: string) => page.evaluate((size) => { document.documentElement.style.fontSize = size; }, fontSize);

async function openAppAt(page: Page, url: string, { rootFontSize }: { rootFontSize: string }) {
  await page.goto(url);
  await expect(page.getByTestId('app-shell')).toBeVisible();
  await setRootFontSize(page, rootFontSize);
}

async function widthLeftBesidePanelAndSidebar(page: Page) {
  const viewportWidth = await page.evaluate(() => window.innerWidth);
  return viewportWidth - (await widthOf(page, 'app-nav')) - (await widthOf(page, 'right-panel'));
}

const NARROW_SHELL = { viewport: { width: 1200, height: 800 }, description: '1200×800' };

for (const rootFontSize of ['16px', '20px']) {
  for (const pagePath of WIDE_PAGES) {
    test(`on ${pagePath} at ${NARROW_SHELL.description} with a ${rootFontSize} root font, the open panel floats over the page: the page keeps the whole width and the collapse button closes it`, async ({ page }) => {
      await page.setViewportSize(NARROW_SHELL.viewport);
      await signInAsAdmin(page, { rightPanel: 'open' });
      await openAppAt(page, pagePath, { rootFontSize });
      await expect(page.getByTestId('right-panel')).toBeVisible();

      const viewportWidth = NARROW_SHELL.viewport.width;
      const widthLeftBySidebar = viewportWidth - (await widthOf(page, 'app-nav'));
      expect(await widthOf(page, 'app-outlet')).toBeGreaterThanOrEqual(widthLeftBySidebar - WIDTH_TOLERANCE_PX);
      const collapse = page.getByTestId('right-panel-collapse');
      await expect(collapse).toBeVisible();
      const isCollapseOnTop = await collapse.evaluate((button) => {
        const { left, top, width, height } = button.getBoundingClientRect();
        return document.elementFromPoint(left + width / 2, top + height / 2) === button;
      });
      expect(isCollapseOnTop).toBe(true);

      await collapse.click();

      await expect(page.getByTestId('right-panel')).toHaveCount(0);
      expect(await storedOpenChoice(page)).toBe('false');
    });
  }
}

test('on a session at 1200×800 with a 20px root font, the open panel stays beside the terminal and never floats over it', async ({ page, request }) => {
  await page.setViewportSize(NARROW_SHELL.viewport);
  await signInAsAdmin(page, { rightPanel: 'open' });
  const session = await fakeSessions.create(request, { name: 'Beside the terminal' });
  await session.hooks.announceIdle();
  await openAppAt(page, `/session/${session.id}`, { rootFontSize: '20px' });
  await expect(page.getByTestId('right-panel')).toBeVisible();

  const widthLeftOfPanel = await widthLeftBesidePanelAndSidebar(page);

  expect(Math.abs((await widthOf(page, 'app-outlet')) - widthLeftOfPanel)).toBeLessThanOrEqual(WIDTH_TOLERANCE_PX);
});
