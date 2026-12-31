import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { adminHeaders, api, exitFakeCli, proxyDaemonSocket, sessionStateLabel, signInAsAdmin, uniqueName, useFakeSessions } from './support/daemon';
import { terminalRows, waitForNarrowedTerminal, waitForShrunkTerminal } from './support/terminal';

const fakeSessions = useFakeSessions();

// The strip another worker's daemon issue shows would resize the terminal at a moment this spec does not control.
test.beforeEach(async ({ page }) => {
  await proxyDaemonSocket(page, { withheldTypes: ['daemon.issues'] });
});

const LINES = 200;
// Each line fits on one row with the right panel closed and wraps with it open.
const numberedLines = Array.from({ length: LINES }, (_, index) => `${`line ${String(index + 1).padStart(3, '0')} `.padEnd(110, '.')}\r\n`).join('');
const terminalScreen = (page: Page) => page.getByTestId('terminal');
const lastLine = `line ${LINES}`;

async function openScrollbackSession(page: Page, request: APIRequestContext, { rightPanel }: { rightPanel: 'open' | 'closed' }) {
  await page.setViewportSize({ width: 1280, height: 720 });
  const session = await fakeSessions.create(request, { name: uniqueName('Stale scroll') });
  await signInAsAdmin(page, { rightPanel });
  await session.hooks.announceIdle();
  await page.goto(`/session/${session.id}`);
  await expect(page.getByRole('textbox', { name: 'Terminal input' })).toBeAttached();
  await request.post(`${api}/api/sessions/${session.id}/fake-output`, { headers: adminHeaders, data: { data: numberedLines } });
  await expect(terminalScreen(page)).toContainText(lastLine);
  return session;
}

async function wheel(page: Page, distance: number): Promise<void> {
  await terminalScreen(page).hover();
  await page.mouse.wheel(0, distance);
}

async function wheelUpAndBackDown(page: Page): Promise<void> {
  await wheel(page, -600);
  await expect(terminalScreen(page)).not.toContainText(lastLine);
  await wheel(page, 600);
  await expect(terminalScreen(page)).toContainText(lastLine);
}

async function expectPageUpThenPageDownToEndOnTheLastLine(page: Page): Promise<void> {
  await expect(terminalScreen(page)).toContainText(lastLine);
  await page.getByRole('textbox', { name: 'Terminal input' }).focus();
  // A live terminal sends PageUp to the agent; Shift+PageUp scrolls it, as it does a closed one.
  await page.keyboard.press('Shift+PageUp');
  await expect(terminalScreen(page)).not.toContainText(lastLine);
  await page.keyboard.press('Shift+PageDown');
  await expect(terminalScreen(page)).toContainText(lastLine);
}

test('PageDown reaches the last line of a terminal that was scrolled with the wheel before its session closed', async ({ page, request }) => {
  const session = await openScrollbackSession(page, request, { rightPanel: 'open' });
  await expect(sessionStateLabel(page)).toHaveText('idle');
  await wheelUpAndBackDown(page);
  const liveRowCount = await terminalRows(page).count();

  await exitFakeCli(request, session.id, { code: 0 });
  await waitForShrunkTerminal(page, liveRowCount);

  await expectPageUpThenPageDownToEndOnTheLastLine(page);
});

test('PageDown reaches the last line of a terminal scrolled with the wheel before the window shrank', async ({ page, request }) => {
  await openScrollbackSession(page, request, { rightPanel: 'closed' });
  await wheelUpAndBackDown(page);
  const tallRowCount = await terminalRows(page).count();

  await page.setViewportSize({ width: 1280, height: 480 });
  await waitForShrunkTerminal(page, tallRowCount);

  await expectPageUpThenPageDownToEndOnTheLastLine(page);
});

test('PageDown reaches the last line of a terminal scrolled with the wheel before the right panel opened', async ({ page, request }) => {
  await openScrollbackSession(page, request, { rightPanel: 'closed' });
  await wheelUpAndBackDown(page);
  const wideWidth = (await terminalRows(page).first().boundingBox())!.width;

  await page.getByTestId('right-panel-session-toggle').click();
  await waitForNarrowedTerminal(page, wideWidth);

  await expectPageUpThenPageDownToEndOnTheLastLine(page);
});

const firstLineOnScreen = async (page: Page) => Number((await terminalRows(page).first().innerText()).slice(5, 8));

async function openClosedSessionScrolledUp(page: Page, request: APIRequestContext): Promise<void> {
  const session = await openScrollbackSession(page, request, { rightPanel: 'closed' });
  const liveRowCount = await terminalRows(page).count();
  await exitFakeCli(request, session.id, { code: 0 });
  await waitForShrunkTerminal(page, liveRowCount);
  await wheel(page, -600);
  await expect(terminalScreen(page)).not.toContainText(lastLine);
}

test('a terminal scrolled up stays on the same line when the right panel opens', async ({ page, request }) => {
  await openClosedSessionScrolledUp(page, request);
  const readingAt = await firstLineOnScreen(page);
  const wideWidth = (await terminalRows(page).first().boundingBox())!.width;

  await page.getByTestId('right-panel-session-toggle').click();
  await waitForNarrowedTerminal(page, wideWidth);

  await expect.poll(() => firstLineOnScreen(page)).toBe(readingAt);
});

test('a terminal scrolled up stays on the same line when the window shrinks, and scrolls one line at a time', async ({ page, request }) => {
  await openClosedSessionScrolledUp(page, request);
  const readingAt = await firstLineOnScreen(page);
  const tallRowCount = await terminalRows(page).count();

  await page.setViewportSize({ width: 1280, height: 480 });
  await waitForShrunkTerminal(page, tallRowCount);

  await expect.poll(() => firstLineOnScreen(page)).toBe(readingAt);
  await page.getByRole('textbox', { name: 'Terminal input' }).focus();
  await page.keyboard.press('ArrowDown');
  await expect.poll(() => firstLineOnScreen(page)).toBe(readingAt + 1);
});
