import { expect, test, type Page } from '@playwright/test';
import { adminHeaders, api, exitFakeCli, sessionStateLabel, signInAsAdmin, uniqueName, useFakeSessions } from './support/daemon';

const fakeSessions = useFakeSessions();

const SIDE_INSET_PX = 20;
const PANEL_GUTTER_PX = 8;
const TOLERANCE_PX = 1;
// Wider than any terminal, so its rows are full up to the last column.
const FULL_WIDTH_OUTPUT = `${'W'.repeat(600)}\r\n`.repeat(20);

const terminalPanel = (page: Page) => page.getByRole('group', { name: 'Terminal' });

async function panelGeometry(page: Page) {
  return terminalPanel(page).evaluate((panel) => {
    const box = panel.getBoundingClientRect();
    const around = panel.closest('of-session-view')!.getBoundingClientRect();
    const rows = panel.querySelector('.xterm-screen')!.getBoundingClientRect();
    return {
      leftGutter: box.left - around.left,
      rightGutter: around.right - box.right,
      leftInset: rows.left - box.left,
      rightInset: box.right - rows.right,
      aboveRows: rows.top - box.top,
      belowPanel: box.bottom - rows.bottom,
      isPageScrolling: document.documentElement.scrollWidth > document.documentElement.clientWidth || document.documentElement.scrollHeight > document.documentElement.clientHeight,
    };
  });
}

/** The painted pixel at the panel's top left corner, and the one at the middle of its top edge. */
async function topPixelsOf(page: Page): Promise<{ corner: Buffer; edge: Buffer }> {
  await page.mouse.move(0, 0);
  const box = (await terminalPanel(page).boundingBox())!;
  const pixelAt = (x: number) => page.screenshot({ clip: { x, y: box.y, width: 1, height: 1 } });
  return { corner: await pixelAt(box.x), edge: await pixelAt(box.x + box.width / 2) };
}

async function expectFramedTerminal(page: Page): Promise<void> {
  // Retried as a whole: the rows refit a frame after the panel changes size.
  await expect(async () => {
    const geometry = await panelGeometry(page);
    expect(Math.abs(geometry.leftInset - SIDE_INSET_PX)).toBeLessThanOrEqual(TOLERANCE_PX);
    expect(geometry.rightInset).toBeGreaterThanOrEqual(SIDE_INSET_PX - TOLERANCE_PX);
    expect(Math.abs(geometry.leftGutter - PANEL_GUTTER_PX)).toBeLessThanOrEqual(TOLERANCE_PX);
    expect(Math.abs(geometry.rightGutter - PANEL_GUTTER_PX)).toBeLessThanOrEqual(TOLERANCE_PX);
    expect(Math.abs(geometry.aboveRows)).toBeLessThanOrEqual(TOLERANCE_PX);
    expect(geometry.belowPanel).toBeGreaterThanOrEqual(0);
    expect(geometry.isPageScrolling).toBe(false);
  }).toPass({ timeout: 5000 });
  const { corner, edge } = await topPixelsOf(page);
  expect(corner.equals(edge)).toBe(false);
}

for (const theme of ['light', 'dark'] as const) {
  test(`${theme}: the terminal is a rounded panel with side room for its text, live and closed`, async ({ page, request }, testInfo) => {
    const session = await fakeSessions.create(request, { name: uniqueName('Framed') });
    await signInAsAdmin(page, { rightPanel: 'open', theme });
    await session.hooks.announceIdle();
    await page.goto(`/session/${session.id}`);
    await expect(sessionStateLabel(page)).toHaveText('idle');
    await request.post(`${api}/api/sessions/${session.id}/fake-output`, { headers: adminHeaders, data: { data: FULL_WIDTH_OUTPUT } });
    await expect(page.getByTestId('terminal')).toContainText('WWWW');

    await expectFramedTerminal(page);
    await page.screenshot({ path: testInfo.outputPath(`live-${theme}.png`) });

    await exitFakeCli(request, session.id, { code: 0 });
    await expect(sessionStateLabel(page)).toHaveText('closed · exit 0');

    await expectFramedTerminal(page);
    await page.screenshot({ path: testInfo.outputPath(`closed-${theme}.png`) });

    // Reaching the terminal with the keyboard must not scroll its rows out of the panel.
    await page.getByTestId('right-panel-session-toggle').focus();
    await page.keyboard.press('Tab');
    await expect(page.getByRole('textbox', { name: 'Terminal input' })).toBeFocused();
    await expectFramedTerminal(page);
  });
}
