import { expect, test, type Page } from '@playwright/test';
import { signInAsAdmin, useFakeSessions } from './support/daemon';

const ONE_TERMINAL_CELL_PLUS_SCROLLBAR_PX = 24;
const WIDTH_TOLERANCE_PX = 2;
const PAGES_WITHOUT_SELECTION = ['/', '/inbox', '/notes', '/tables', '/project', '/settings', '/new'];
const MANAGER_SPEC = { pulseSeconds: 3600, childrenCap: 2, mission: 'Watch the fleet' };
const OPEN_STORAGE_KEY = 'openfleet.rightPanel.open';

const fakeSessions = useFakeSessions();

const rightPanel = (page: Page) => page.getByTestId('right-panel');
const railButton = (page: Page) => page.getByTestId('right-panel-rail');
const widthOf = (page: Page, testId: string) => page.getByTestId(testId).evaluate((element) => element.getBoundingClientRect().width);
const renderedScreenWidthOf = (page: Page) => page.locator('[data-testid="terminal"] .xterm-screen').evaluate((element) => element.getBoundingClientRect().width);
const storedOpenChoice = (page: Page) => page.evaluate((key) => localStorage.getItem(key), OPEN_STORAGE_KEY);

async function openAppAt(page: Page, url: string) {
  await page.goto(url);
  await expect(page.getByTestId('app-shell')).toBeVisible();
}

for (const rememberedState of ['open', 'closed'] as const) {
  test(`pages without a selected session or manager have no panel, no rail button and the full width, with the panel remembered ${rememberedState}`, async ({ page }) => {
    await page.setViewportSize({ width: 1500, height: 940 });
    await signInAsAdmin(page, { rightPanel: rememberedState });

    for (const url of PAGES_WITHOUT_SELECTION) {
      await openAppAt(page, url);

      await expect(rightPanel(page), url).toHaveCount(0);
      await expect(railButton(page), url).toHaveCount(0);
      await page.keyboard.press('Alt+Meta+B');
      await expect(rightPanel(page), url).toHaveCount(0);
      expect(await storedOpenChoice(page), url).toBe(rememberedState === 'open' ? 'true' : 'false');
      const widthLeftBySidebar = (await widthOf(page, 'app-shell')) - (await widthOf(page, 'app-nav'));
      expect(await widthOf(page, 'app-outlet'), url).toBeGreaterThanOrEqual(widthLeftBySidebar - WIDTH_TOLERANCE_PX);
    }
  });
}

test('a first launch shows the rail and no panel on a selected session and a selected manager, and the rail opens the panel', async ({ page, request }) => {
  await page.setViewportSize({ width: 1500, height: 940 });
  await signInAsAdmin(page, { rightPanel: 'unchosen' });
  const session = await fakeSessions.create(request, { name: 'Selected' });
  const manager = await fakeSessions.create(request, { name: 'Lead', manager: MANAGER_SPEC });

  for (const url of [`/session/${session.id}`, `/manager/${manager.id}`]) {
    await openAppAt(page, url);

    await expect(railButton(page), url).toBeVisible();
    await expect(rightPanel(page), url).toHaveCount(0);
    expect(await storedOpenChoice(page), url).toBeNull();
  }

  await railButton(page).click();

  await expect(rightPanel(page)).toBeVisible();
  expect(await storedOpenChoice(page)).toBe('true');
});

for (const chosenState of ['open', 'closed'] as const) {
  test(`a panel the user chose ${chosenState} on a session is absent on Notes with its choice unchanged, and comes back ${chosenState} on a session and after a reload`, async ({ page, request }) => {
    await page.setViewportSize({ width: 1500, height: 940 });
    await signInAsAdmin(page, { rightPanel: 'unchosen' });
    const first = await fakeSessions.create(request, { name: 'First' });
    const second = await fakeSessions.create(request, { name: 'Second' });
    await first.hooks.announceIdle();
    await second.hooks.announceIdle();
    const storedChoice = chosenState === 'open' ? 'true' : 'false';
    await openAppAt(page, `/session/${first.id}`);
    await railButton(page).click();
    if (chosenState === 'closed') await page.getByTestId('right-panel-collapse').click();
    const expectChosenStateOnASession = async (description: string) => {
      await expect(rightPanel(page), description).toHaveCount(chosenState === 'open' ? 1 : 0);
      await expect(railButton(page), description).toHaveCount(chosenState === 'open' ? 0 : 1);
      expect(await storedOpenChoice(page), description).toBe(storedChoice);
    };
    await expectChosenStateOnASession('after the click');

    await page.getByTestId('nav-notes').click();
    await expect(rightPanel(page)).toHaveCount(0);
    await expect(railButton(page)).toHaveCount(0);
    expect(await storedOpenChoice(page), 'on Notes').toBe(storedChoice);
    await page.getByTestId(`session-${second.id}`).click();
    await expectChosenStateOnASession('on another session');
    await page.getByTestId(`session-${first.id}`).click();
    await expectChosenStateOnASession('back on a session');
    await page.reload();

    await expect(page.getByTestId('app-shell')).toBeVisible();
    await expectChosenStateOnASession('after the reload');
  });
}

test('the panel leaves with the selection and returns with the open state and the tab it had', async ({ page, request }) => {
  await page.setViewportSize({ width: 1500, height: 940 });
  await signInAsAdmin(page, { rightPanel: 'open' });
  const session = await fakeSessions.create(request, { name: 'Round trip' });
  await session.hooks.announceIdle();
  await openAppAt(page, `/session/${session.id}`);
  await page.getByTestId('right-panel-tab-todos').click();

  await page.getByTestId('nav-notes').click();
  await expect(rightPanel(page)).toHaveCount(0);
  await page.getByTestId(`session-${session.id}`).click();

  await expect(rightPanel(page)).toBeVisible();
  await expect(page.getByTestId('right-panel-tab-todos')).toHaveAttribute('aria-selected', 'true');

  await page.getByTestId('right-panel-collapse').click();
  await page.getByTestId('nav-notes').click();
  await page.getByTestId(`session-${session.id}`).click();

  await expect(rightPanel(page)).toHaveCount(0);
  await expect(railButton(page)).toBeVisible();
});

test('the terminal refits when the panel appears with the selection and disappears with it', async ({ page, request }) => {
  await page.setViewportSize({ width: 1500, height: 940 });
  await signInAsAdmin(page, { rightPanel: 'open' });
  const session = await fakeSessions.create(request, { name: 'Refit on selection' });
  await session.hooks.announceIdle();
  const isRenderedScreenFillingHost = async () => (await widthOf(page, 'terminal')) - (await renderedScreenWidthOf(page)) <= ONE_TERMINAL_CELL_PLUS_SCROLLBAR_PX;
  await openAppAt(page, `/session/${session.id}`);
  await expect(page.locator('[data-testid="terminal"] .xterm-screen')).toBeVisible();
  await expect(rightPanel(page)).toBeVisible();
  await expect.poll(isRenderedScreenFillingHost).toBe(true);

  await page.getByTestId('nav-notes').click();
  await page.getByTestId(`session-${session.id}`).click();

  await expect(rightPanel(page)).toBeVisible();
  await expect(page.locator('[data-testid="terminal"] .xterm-screen')).toBeVisible();
  await expect.poll(isRenderedScreenFillingHost).toBe(true);
});
