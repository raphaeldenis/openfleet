import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { adminHeaders, api, exitFakeCli, proxyDaemonSocket, sessionStateLabel, signInAsAdmin, uniqueName, useFakeSessions } from './support/daemon';
import { terminalRows, waitForGrownTerminal, waitForRewrappedTerminal, waitForShrunkTerminal, waitForTwoFrames } from './support/terminal';

const fakeSessions = useFakeSessions();

// The strip another worker's daemon issue shows would resize the terminal at a moment this spec does not control.
test.beforeEach(async ({ page }) => {
  await proxyDaemonSocket(page, { withheldTypes: ['daemon.issues'] });
});

const LINES = 200;
const lineNumber = (index: number) => String(index + 1).padStart(3, '0');
// Each line fits on one row with the right panel closed and wraps with it open, where its number ends the second row.
const numberedLines = Array.from({ length: LINES }, (_, index) => `${`line ${lineNumber(index)} `.padEnd(102, '.')} end ${lineNumber(index)}\r\n`).join('');
const terminalScreen = (page: Page) => page.getByTestId('terminal');
const lastLine = `line ${LINES}`;
const rightPanelToggle = (page: Page) => page.getByTestId('right-panel-session-toggle');
const firstRowText = async (page: Page) => (await terminalRows(page).first().innerText()).trim();
const rowWidth = async (page: Page) => (await terminalRows(page).first().boundingBox())!.width;

async function openScrollbackSession(page: Page, request: APIRequestContext, { rightPanel, output = numberedLines }: { rightPanel: 'open' | 'closed'; output?: string }) {
  await page.setViewportSize({ width: 1280, height: 720 });
  const session = await fakeSessions.create(request, { name: uniqueName('Stale scroll') });
  await signInAsAdmin(page, { rightPanel });
  await session.hooks.announceIdle();
  await page.goto(`/session/${session.id}`);
  await expect(page.getByRole('textbox', { name: 'Terminal input' })).toBeAttached();
  await writeOutput(request, session.id, output);
  await expect(terminalScreen(page)).toContainText(lastLine);
  return session;
}

async function writeOutput(request: APIRequestContext, sessionId: string, data: string): Promise<void> {
  await request.post(`${api}/api/sessions/${sessionId}/fake-output`, { headers: adminHeaders, data: { data } });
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

async function openClosedSessionScrolledUp(page: Page, request: APIRequestContext, { rightPanel }: { rightPanel: 'open' | 'closed' }): Promise<void> {
  const session = await openScrollbackSession(page, request, { rightPanel });
  const liveRowCount = await terminalRows(page).count();
  await exitFakeCli(request, session.id, { code: 0 });
  await waitForShrunkTerminal(page, liveRowCount);
  await wheel(page, -600);
  await expect(terminalScreen(page)).not.toContainText(lastLine);
}

/** Scrolls up, one row at a time, to a view that starts on the second row of a wrapped line. */
async function scrollToAContinuationRow(page: Page): Promise<void> {
  await page.getByRole('textbox', { name: 'Terminal input' }).focus();
  await expect.poll(async () => {
    const startsALine = (await firstRowText(page)).startsWith('line ');
    if (startsALine) await page.keyboard.press('ArrowUp');
    return startsALine;
  }).toBe(false);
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

test('a terminal scrolled up stays on the same line when the right panel opens', async ({ page, request }) => {
  await openClosedSessionScrolledUp(page, request, { rightPanel: 'closed' });
  const readingAt = await firstRowText(page);
  const wideWidth = await rowWidth(page);

  await rightPanelToggle(page).click();
  await waitForRewrappedTerminal(page, wideWidth);

  await expect.poll(() => firstRowText(page)).toContain(readingAt.slice(0, 'line 000'.length));
});

test('a terminal read from the middle of a wrapped line stays on that line when the right panel closes', async ({ page, request }) => {
  await openClosedSessionScrolledUp(page, request, { rightPanel: 'open' });
  // Far enough from the end for the line read to be the first one of the wider terminal too.
  await page.getByRole('textbox', { name: 'Terminal input' }).focus();
  for (const key of ['PageUp', 'PageUp', 'PageUp']) await page.keyboard.press(key);
  await expect.poll(async () => Number((await firstRowText(page)).match(/\d{3}/)?.[0])).toBeLessThan(140);
  await scrollToAContinuationRow(page);
  const readingLine = (await firstRowText(page)).slice(-3);
  const narrowWidth = await rowWidth(page);

  await rightPanelToggle(page).click();
  await waitForRewrappedTerminal(page, narrowWidth);

  await expect.poll(() => firstRowText(page)).toContain(`line ${readingLine} `);
});

test('a terminal read deep inside a line longer than the screen keeps that text on screen as the right panel closes and opens', async ({ page, request }) => {
  const longLine = Array.from({ length: 2000 }, (_, index) => `s${String(index).padStart(4, '0')} `).join('');
  const session = await openScrollbackSession(page, request, { rightPanel: 'open', output: `${longLine}\r\n${numberedLines}` });
  const liveRowCount = await terminalRows(page).count();
  await exitFakeCli(request, session.id, { code: 0 });
  await waitForShrunkTerminal(page, liveRowCount);
  await page.getByRole('textbox', { name: 'Terminal input' }).focus();
  await expect.poll(async () => {
    await page.keyboard.press('PageUp');
    return terminalScreen(page).innerText();
  }, { intervals: [50] }).toContain('s0000');
  for (const key of ['PageDown', 'PageDown', 'PageDown']) await page.keyboard.press(key);
  const textBeingRead = async () => (await firstRowText(page)).match(/s\d{4} /)![0].trim();
  await expect.poll(async () => Number((await textBeingRead()).slice(1))).toBeGreaterThan(1000);

  for (const action of ['close', 'open']) {
    const readingText = await textBeingRead();
    const previousWidth = await rowWidth(page);
    await rightPanelToggle(page).click();
    await waitForRewrappedTerminal(page, previousWidth);
    await expect(terminalScreen(page), `after the panel ${action}s`).toContainText(readingText);
  }
});

test('a terminal read from the middle of a wrapped line shows the same row when the window shrinks',async ({ page, request }) => {
  await openClosedSessionScrolledUp(page, request, { rightPanel: 'open' });
  await scrollToAContinuationRow(page);
  const readingAt = await firstRowText(page);
  const tallRowCount = await terminalRows(page).count();

  await page.setViewportSize({ width: 1280, height: 480 });
  await waitForShrunkTerminal(page, tallRowCount);

  await expect.poll(() => firstRowText(page)).toBe(readingAt);
});

test('a terminal scrolled up stays on the same line when the window shrinks, and scrolls one line at a time', async ({ page, request }) => {
  await openClosedSessionScrolledUp(page, request, { rightPanel: 'closed' });
  const readingAt = Number((await firstRowText(page)).slice(5, 8));
  const firstLine = async () => Number((await firstRowText(page)).slice(5, 8));
  const tallRowCount = await terminalRows(page).count();

  await page.setViewportSize({ width: 1280, height: 480 });
  await waitForShrunkTerminal(page, tallRowCount);

  await expect.poll(firstLine).toBe(readingAt);
  await page.getByRole('textbox', { name: 'Terminal input' }).focus();
  await page.keyboard.press('ArrowDown');
  await expect.poll(firstLine).toBe(readingAt + 1);
});

// More one-row lines than the 5000 rows of scrollback hold: with the panel open, each one takes two rows.
const fullScrollbackLines = Array.from({ length: 6000 }, (_, index) => `${`line ${String(index + 1).padStart(4, '0')} `.padEnd(102, '.')} end\r\n`).join('');

for (const { panel, action } of [
  { panel: 'closed', action: 'opens' },
  { panel: 'open', action: 'closes' },
] as const) {
  test(`a terminal with a full scrollback stays on the line being read when the right panel ${action}`, async ({ page, request }) => {
    await openScrollbackSession(page, request, { rightPanel: panel, output: `${fullScrollbackLines}${lastLine}` });
    await page.getByRole('textbox', { name: 'Terminal input' }).focus();
    for (const key of ['Shift+PageUp', 'Shift+PageUp']) await page.keyboard.press(key);
    await expect(terminalScreen(page)).not.toContainText(lastLine);
    await waitForTwoFrames(page);
    const lineBeingRead = async () => (await firstRowText(page)).match(/line \d{4}/)?.[0];
    // From a row that starts a line, so the same number names it at both widths.
    await expect.poll(lineBeingRead).toBeDefined();
    const readingAt = await lineBeingRead();
    const previousWidth = await rowWidth(page);

    await rightPanelToggle(page).click();
    await waitForRewrappedTerminal(page, previousWidth);

    await expect.poll(lineBeingRead).toBe(readingAt);
  });
}

test('a terminal scrolled up does not follow new output after the window grows past the line being read', async ({ page, request }) => {
  const received: string[] = [];
  page.on('websocket', (socket) => socket.on('framereceived', ({ payload }) => received.push(String(payload))));
  const session = await openScrollbackSession(page, request, { rightPanel: 'closed' });
  await wheel(page, -100);
  await expect(terminalScreen(page)).not.toContainText(lastLine);
  const shortRowCount = await terminalRows(page).count();
  await page.setViewportSize({ width: 1280, height: 1300 });
  await waitForGrownTerminal(page, shortRowCount);
  const readingAt = await firstRowText(page);

  await writeOutput(request, session.id, 'more output\r\n'.repeat(5));
  await expect.poll(() => received.some((frame) => frame.includes('more output'))).toBe(true);
  await waitForTwoFrames(page);

  expect(await firstRowText(page)).toBe(readingAt);
});
