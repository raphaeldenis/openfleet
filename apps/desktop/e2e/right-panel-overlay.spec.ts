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

const ROOT_REM_BOUNDARY_CASES = [
  { width: 1300, rootFontSize: '16px', floats: false, description: '81.25 rem wide' },
  { width: 1300, rootFontSize: '20px', floats: true, description: '65 rem wide, which a media query in rem would call 81.25 rem' },
  { width: 1500, rootFontSize: '20px', floats: true, description: '75 rem wide' },
  { width: 1700, rootFontSize: '20px', floats: false, description: '85 rem wide' },
  { width: 1280, rootFontSize: '16px', floats: false, description: 'exactly 80 rem wide' },
  { width: 1279, rootFontSize: '16px', floats: true, description: 'just under 80 rem wide' },
  { width: 1600, rootFontSize: '20px', floats: false, description: 'exactly 80 rem wide' },
  { width: 1599, rootFontSize: '20px', floats: true, description: 'just under 80 rem wide' },
];

for (const { width, rootFontSize, floats, description } of ROOT_REM_BOUNDARY_CASES) {
  test(`on /audit at ${width}px with a ${rootFontSize} root font (${description}), the open panel ${floats ? 'floats over the page' : 'sits beside the page'}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await signInAsAdmin(page, { rightPanel: 'open' });
    await openAppAt(page, '/audit', { rootFontSize });
    await expect(page.getByTestId('right-panel')).toBeVisible();

    const widthLeftBySidebar = width - (await widthOf(page, 'app-nav'));
    const expectedPageWidth = floats ? widthLeftBySidebar : widthLeftBySidebar - (await widthOf(page, 'right-panel'));

    expect(Math.abs((await widthOf(page, 'app-outlet')) - expectedPageWidth)).toBeLessThanOrEqual(WIDTH_TOLERANCE_PX);
  });
}

test('on Notes with the panel floating, Escape pressed outside the panel leaves it open, while Escape inside it and the shortcut close it', async ({ page }) => {
  await page.setViewportSize(NARROW_SHELL.viewport);
  await signInAsAdmin(page, { rightPanel: 'open' });
  await openAppAt(page, '/notes', { rootFontSize: '20px' });
  const rightPanel = page.getByTestId('right-panel');
  await expect(rightPanel).toBeVisible();

  await page.getByTestId('notes-project-select').focus();
  await page.keyboard.press('Escape');
  await expect(rightPanel).toBeVisible();

  await page.keyboard.press('Alt+Meta+B');
  await expect(rightPanel).toHaveCount(0);
  await page.keyboard.press('Alt+Meta+B');
  await expect(rightPanel).toBeVisible();

  await page.getByTestId('right-panel-tab-todos').focus();
  await page.keyboard.press('Escape');
  await expect(rightPanel).toHaveCount(0);
  expect(await storedOpenChoice(page)).toBe('false');
});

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
