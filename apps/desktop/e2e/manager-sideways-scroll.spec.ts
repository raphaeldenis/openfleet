import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { proxyDaemonSocket, signInAsAdmin, uniqueName, useFakeSessions } from './support/daemon';

const fakeSessions = useFakeSessions();

const LONG_BLOCKER = 'The zorbulax signing mirror refuses every upload until somebody renews its quenthira certificate, and the only person who holds the renewal key is away, so the release stays blocked until the key is handed over or the mirror is told to trust the previous certificate for one more week of uploads.';
const SUB_PIXEL = 1;

async function openManagerWithChild(page: Page, request: APIRequestContext, { rightPanel, theme }: { rightPanel: 'open' | 'closed'; theme?: 'light' | 'dark' }) {
  await signInAsAdmin(page, { rightPanel, theme });
  const socket = await proxyDaemonSocket(page);
  const manager = await fakeSessions.create(request, { name: uniqueName('Lead'), manager: { pulseSeconds: 3600, childrenCap: 3, mission: 'Ship the base' } });
  const child = await fakeSessions.create(request, { name: uniqueName('Worker'), parentId: manager.id });
  await child.hooks.announceIdle();
  await page.goto(`/manager/${manager.id}`);
  const row = page.getByTestId(`manager-dashboard-child-${child.id}`);
  await expect(row.getByTestId('state-chip')).toBeVisible();
  await socket.pushToPage({ type: 'session.working_state', state: { sessionId: child.id, updatedAt: new Date().toISOString(), plan: [], todo: [], remaining: [], questionsForHuman: ['Which zorbulax channel?'], internalQuestions: [], blockers: [LONG_BLOCKER] } });
  await expect(row.getByText(LONG_BLOCKER)).toBeAttached();
  return { row };
}

/** Tabs through every control of the page and reports each one that a user cannot see whole, or that shifts the page. */
async function tabThroughThePage(page: Page): Promise<{ reached: string[]; problems: string[] }> {
  await page.locator('main.outlet').evaluate((outlet) => {
    outlet.tabIndex = -1;
    outlet.focus();
  });
  const reached: string[] = [];
  const problems: string[] = [];
  for (let press = 0; press < 100; press++) {
    await page.keyboard.press('Tab');
    const focused = await page.evaluate((tolerance) => {
      const outlet = document.querySelector('main.outlet')!;
      const element = document.activeElement as HTMLElement;
      if (!outlet.contains(element) || element === outlet) return null;
      const box = element.getBoundingClientRect();
      const frame = outlet.getBoundingClientRect();
      const name = (element.getAttribute('aria-label') || element.textContent || element.tagName).trim().slice(0, 40);
      const isWhole = box.left >= frame.left - tolerance && box.right <= frame.right + tolerance;
      return { name, isWhole, pageShift: outlet.scrollLeft };
    }, SUB_PIXEL);
    if (!focused) break;
    reached.push(focused.name);
    if (!focused.isWhole) problems.push(`cut off: ${focused.name}`);
    if (focused.pageShift !== 0) problems.push(`page shifted ${focused.pageShift}px at: ${focused.name}`);
  }
  return { reached, problems };
}

const pageWidths = (page: Page) => page.locator('main.outlet').evaluate((outlet) => ({ scrollWidth: outlet.scrollWidth, clientWidth: outlet.clientWidth }));

for (const viewport of [{ width: 1200, height: 800 }, { width: 1440, height: 900 }, { width: 1920, height: 900 }]) {
  for (const rightPanel of ['open', 'closed'] as const) {
    test(`at ${viewport.width} with the right panel ${rightPanel}, the manager page never scrolls sideways`, async ({ page, request }) => {
      await page.setViewportSize(viewport);
      await openManagerWithChild(page, request, { rightPanel });

      const { scrollWidth, clientWidth } = await pageWidths(page);
      console.log(`[measure] ${viewport.width} ${rightPanel}: page scrollWidth ${scrollWidth}, clientWidth ${clientWidth}`);
      expect.soft(scrollWidth, 'page width').toBeLessThanOrEqual(clientWidth);

      const { reached, problems } = await tabThroughThePage(page);
      expect(reached).toContain('Terminal');
      expect(problems).toEqual([]);
    });
  }
}

for (const theme of ['light', 'dark'] as const) {
  test(`in the ${theme} theme, a long blocker reads as a paragraph, not as a tall narrow column`, async ({ page, request }, testInfo) => {
    await page.setViewportSize({ width: 1200, height: 800 });
    const { row } = await openManagerWithChild(page, request, { rightPanel: 'open', theme });

    await row.getByRole('group', { name: /blocked:/ }).focus();
    await page.keyboard.press('Shift+Tab');
    await page.keyboard.press('Tab');

    const box = (await row.getByText(LONG_BLOCKER).boundingBox())!;
    console.log(`[measure] ${theme}: blocker ${Math.round(box.width)}px wide, ${Math.round(box.height)}px tall`);
    await page.screenshot({ path: testInfo.outputPath(`blocker-${theme}.png`) });
    expect(box.width, 'blocker width').toBeGreaterThanOrEqual(256);
    expect(box.height, 'blocker height').toBeLessThanOrEqual(160);
    await expect(row.getByText(LONG_BLOCKER)).toBeInViewport({ ratio: 0.99 });

    // The reader scrolls the table to its other end while the blocker is open.
    const table = row.locator('xpath=..');
    await table.evaluate((element) => (element.scrollLeft = element.scrollWidth));
    const scrolled = (await row.getByText(LONG_BLOCKER).boundingBox())!;
    const frame = (await table.boundingBox())!;
    expect(scrolled.x, 'left side after scrolling the table').toBeGreaterThanOrEqual(frame.x - SUB_PIXEL);
    expect(scrolled.x + scrolled.width, 'right side after scrolling the table').toBeLessThanOrEqual(frame.x + frame.width + SUB_PIXEL);
  });
}
