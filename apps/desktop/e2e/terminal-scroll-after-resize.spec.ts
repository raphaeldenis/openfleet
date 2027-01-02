import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { adminHeaders, api, exitFakeCli, proxyDaemonSocket, sessionStateLabel, signInAsAdmin, uniqueName, useFakeSessions } from './support/daemon';
import { pressAndWaitForDraw, terminalInput, terminalRows, terminalScreen, waitForGrownTerminal, waitForRewrappedTerminal, waitForShrunkTerminal, waitForTwoFrames, watchReplay, watchSentFrames } from './support/terminal';

const fakeSessions = useFakeSessions();

// The strip another worker's daemon issue shows would resize the terminal at a moment this spec does not control.
test.beforeEach(async ({ page }) => {
  await proxyDaemonSocket(page, { withheldTypes: ['daemon.issues'] });
});

const LINES = 200;
const lineNumber = (index: number) => String(index + 1).padStart(3, '0');
// Each line fits on one row with the right panel closed and wraps with it open, where its number ends the second row.
const numberedLines = Array.from({ length: LINES }, (_, index) => `${`line ${lineNumber(index)} `.padEnd(102, '.')} end ${lineNumber(index)}\r\n`).join('');
const lastLine = `line ${LINES}`;
const rightPanelToggle = (page: Page) => page.getByTestId('right-panel-session-toggle');
const firstRowText = async (page: Page) => (await terminalRows(page).first().innerText()).trim();
const rowWidth = async (page: Page) => (await terminalRows(page).first().boundingBox())!.width;

async function openScrollbackSession(page: Page, request: APIRequestContext, { rightPanel, output = numberedLines }: { rightPanel: 'open' | 'closed'; output?: string }) {
  await page.setViewportSize({ width: 1280, height: 720 });
  const session = await fakeSessions.create(request, { name: uniqueName('Stale scroll') });
  await signInAsAdmin(page, { rightPanel });
  await session.hooks.announceIdle();
  const isReplayed = watchReplay(page, session.id);
  await page.goto(`/session/${session.id}`);
  await expect(terminalInput(page)).toBeAttached();
  await expect.poll(isReplayed).toBe(true);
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
  await terminalInput(page).focus();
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
  await terminalInput(page).focus();
  await expect.poll(async () => {
    const startsALine = (await firstRowText(page)).startsWith('line ');
    if (startsALine) await pressAndWaitForDraw(page, ['ArrowUp']);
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
  await terminalInput(page).focus();
  await pressAndWaitForDraw(page, ['PageUp', 'PageUp', 'PageUp']);
  await expect.poll(async () => Number((await firstRowText(page)).match(/\d{3}/)?.[0])).toBeLessThan(140);
  await scrollToAContinuationRow(page);
  const readingLine = (await firstRowText(page)).slice(-3);
  const narrowWidth = await rowWidth(page);

  await rightPanelToggle(page).click();
  await waitForRewrappedTerminal(page, narrowWidth);

  await expect.poll(() => firstRowText(page)).toContain(`line ${readingLine} `);
});

test('a terminal scrolled to another line between two resizes keeps that line first on screen', async ({ page, request }) => {
  await openClosedSessionScrolledUp(page, request, { rightPanel: 'open' });
  await scrollToAContinuationRow(page);
  const narrowWidth = await rowWidth(page);
  await rightPanelToggle(page).click();
  await waitForRewrappedTerminal(page, narrowWidth);
  const lineBeforeScrolling = await firstRowText(page);
  await terminalInput(page).focus();
  await page.keyboard.press('ArrowUp');
  await expect.poll(() => firstRowText(page)).not.toBe(lineBeforeScrolling);
  const lineBeingRead = (await firstRowText(page)).slice(0, 'line 000'.length);

  const wideWidth = await rowWidth(page);
  await rightPanelToggle(page).click();
  await waitForRewrappedTerminal(page, wideWidth);

  await expect.poll(() => firstRowText(page)).toMatch(new RegExp(`^${lineBeingRead}`));
});

test('a terminal read deep inside a line longer than the screen keeps that text on screen as the right panel closes and opens', async ({ page, request }) => {
  const longLine = Array.from({ length: 2000 }, (_, index) => `s${String(index).padStart(4, '0')} `).join('');
  const session = await openScrollbackSession(page, request, { rightPanel: 'open', output: `${longLine}\r\n${numberedLines}` });
  const liveRowCount = await terminalRows(page).count();
  await exitFakeCli(request, session.id, { code: 0 });
  await waitForShrunkTerminal(page, liveRowCount);
  await terminalInput(page).focus();
  await expect.poll(async () => {
    await pressAndWaitForDraw(page, ['PageUp']);
    return terminalScreen(page).innerText();
  }, { intervals: [50] }).toContain('s0000');
  await pressAndWaitForDraw(page, ['PageDown', 'PageDown', 'PageDown']);

  const rowReadWithThePanelOpen = await firstRowText(page);
  const readingText = rowReadWithThePanelOpen.match(/s\d{4}/)?.[0] ?? '';
  expect(Number(readingText.slice(1)), `deep in the long line: ${rowReadWithThePanelOpen}`).toBeGreaterThan(1000);
  const narrowWidth = await rowWidth(page);
  await rightPanelToggle(page).click();
  await waitForRewrappedTerminal(page, narrowWidth);
  await expect(terminalScreen(page), 'after the panel closes').toContainText(readingText);

  const wideWidth = await rowWidth(page);
  await rightPanelToggle(page).click();
  await waitForRewrappedTerminal(page, wideWidth);
  await expect.poll(() => firstRowText(page), 'after the panel opens again').toBe(rowReadWithThePanelOpen);
});

test('a terminal read deep inside a long line shows the same row after the window narrows and widens back several times', async ({ page, request }) => {
  const longLine = Array.from({ length: 2000 }, (_, index) => `s${String(index).padStart(4, '0')} `).join('');
  await openScrollbackSession(page, request, { rightPanel: 'closed', output: `${longLine}\r\n${numberedLines}` });
  await terminalInput(page).focus();
  await expect.poll(async () => {
    await pressAndWaitForDraw(page, ['Shift+PageUp']);
    return terminalScreen(page).innerText();
  }, { intervals: [50] }).toContain('s0000');
  await page.keyboard.press('Shift+PageDown');
  await expect(terminalScreen(page)).not.toContainText('s0000');
  const readingAt = await firstRowText(page);

  for (let roundTrip = 0; roundTrip < 3; roundTrip++) {
    for (const width of [1270, 1280]) {
      const previousWidth = await rowWidth(page);
      await page.setViewportSize({ width, height: 720 });
      await waitForRewrappedTerminal(page, previousWidth);
    }
  }

  await expect.poll(() => firstRowText(page)).toBe(readingAt);
});

for (const { height, action } of [
  { height: 480, action: 'shrinks' },
  { height: 1300, action: 'grows' },
]) {
  test(`a terminal following its output still follows new output after the window ${action}`, async ({ page, request }) => {
    const session = await openScrollbackSession(page, request, { rightPanel: 'closed' });
    const rowCount = await terminalRows(page).count();
    await page.setViewportSize({ width: 1280, height });
    await (height < 720 ? waitForShrunkTerminal : waitForGrownTerminal)(page, rowCount);

    await writeOutput(request, session.id, `${'more\r\n'.repeat(100)}newest output`);

    await expect(terminalScreen(page)).toContainText('newest output');
  });
}

test('a terminal scrolled up follows the output again after a reconnect', async ({ page, request }) => {
  const daemonSocket = await proxyDaemonSocket(page, { withheldTypes: ['daemon.issues'] });
  await openScrollbackSession(page, request, { rightPanel: 'closed' });
  await wheel(page, -600);
  await expect(terminalScreen(page)).not.toContainText(lastLine);

  await daemonSocket.closePageSocket();
  const reconnectingNote = page.getByTestId('terminal-readonly');
  await expect(reconnectingNote).toBeVisible();
  await expect(reconnectingNote).toBeHidden();

  await expect(terminalScreen(page)).toContainText(lastLine);
});

test('a terminal read from the middle of a wrapped line shows the same row when the window shrinks', async ({ page, request }) => {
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
  await terminalInput(page).focus();
  await page.keyboard.press('ArrowDown');
  await expect.poll(firstLine).toBe(readingAt + 1);
});

// More one-row lines than the 5000 rows of scrollback hold: with the panel open, each one takes two rows.
const fullScrollbackLines = Array.from({ length: 6000 }, (_, index) => String(index + 1).padStart(4, '0'))
  .map((number) => `${`line ${number} `.padEnd(102, '.')} end ${number}\r\n`)
  .join('');

for (const { panel, action } of [
  { panel: 'closed', action: 'opens' },
  { panel: 'open', action: 'closes' },
] as const) {
  test(`a terminal with a full scrollback stays on the line being read when the right panel ${action}`, async ({ page, request }) => {
    await openScrollbackSession(page, request, { rightPanel: panel, output: `${fullScrollbackLines}${lastLine}` });
    await terminalInput(page).focus();
    for (const key of ['Shift+PageUp', 'Shift+PageUp']) await page.keyboard.press(key);
    await expect(terminalScreen(page)).not.toContainText(lastLine);
    await waitForTwoFrames(page);
    // Every row of a line, first or wrapped, carries its number.
    const lineBeingRead = async () => (await firstRowText(page)).match(/\d{4}/)?.[0];
    const readingAt = await lineBeingRead();
    expect(readingAt).toBeDefined();
    const previousWidth = await rowWidth(page);

    await rightPanelToggle(page).click();
    await waitForRewrappedTerminal(page, previousWidth);

    await expect.poll(lineBeingRead).toBe(readingAt);
  });
}

/** The sizes the page reports to the daemon, one per refit, the latest last. Call it before opening the page. */
function watchTerminalSizes(page: Page): { cols: number; rows: number }[] {
  const sizes: { cols: number; rows: number }[] = [];
  watchSentFrames(page, ({ type, cols, rows }) => {
    if (type === 'resize') sizes.push({ cols: cols!, rows: rows! });
  });
  return sizes;
}

test('a terminal whose line being read starts above the kept scrollback shows the oldest kept line', async ({ page, request }) => {
  const sizes = watchTerminalSizes(page);
  const session = await openScrollbackSession(page, request, { rightPanel: 'open' });
  const narrow = sizes.at(-1)!;
  const narrowWidth = await rowWidth(page);
  await rightPanelToggle(page).click();
  await waitForRewrappedTerminal(page, narrowWidth);
  const wide = sizes.at(-1)!;

  // A full scrollback whose oldest line takes 100 rows, and loses fewer of them than a page when the panel opens.
  const longLineRows = 100;
  const longLineLength = wide.cols * longLineRows;
  const longLine = Array.from({ length: Math.ceil(longLineLength / 6) }, (_, index) => `s${String(index).padStart(4, '0')} `).join('').slice(0, longLineLength);
  const rowsAddedByNarrowing = Math.ceil(longLineLength / narrow.cols) - longLineRows;
  const trimmedRows = wide.rows - 10;
  const freeRows = rowsAddedByNarrowing - trimmedRows;
  expect(freeRows).toBeGreaterThanOrEqual(0);
  const shortLineCount = 5000 + wide.rows - longLineRows - freeRows;
  const shortLines = 'row\r\n'.repeat(shortLineCount - 1);
  await writeOutput(request, session.id, `\x1bc${longLine}\r\n${shortLines}${lastLine}`);
  // The last line is on screen before this write too: the rows are what only the new output holds.
  await expect(terminalScreen(page)).toContainText('row');
  await expect(terminalScreen(page)).toContainText(lastLine);

  await terminalInput(page).focus();
  const pageUpToTheTop = async () => {
    for (let rowsAbove = 5000; rowsAbove > 0; rowsAbove -= wide.rows - 1) await page.keyboard.press('Shift+PageUp');
    await waitForTwoFrames(page);
  };
  await pageUpToTheTop();
  await expect(terminalScreen(page)).toContainText('s0000');
  await page.keyboard.press('Shift+PageDown');
  await expect(terminalScreen(page)).not.toContainText('s0000');
  const readingText = (await firstRowText(page)).match(/s\d{4}/)![0];

  const wideWidth = await rowWidth(page);
  await rightPanelToggle(page).click();
  await waitForRewrappedTerminal(page, wideWidth);
  await expect(terminalScreen(page)).toContainText(readingText);
  const shownFirst = await firstRowText(page);

  await terminalInput(page).focus();
  await pageUpToTheTop();
  expect(await firstRowText(page), 'nothing older to scroll to').toBe(shownFirst);
});

test('a scroll region set by the program survives a refit that keeps the terminal size', async ({ page, request }) => {
  const sizes = watchTerminalSizes(page);
  const session = await openScrollbackSession(page, request, { rightPanel: 'closed' });
  // A cleared screen with a footer on row 8, then rows 1 to 5 as the scroll region, the cursor on its last row.
  await writeOutput(request, session.id, '\x1b[2J\x1b[8;1Hfooter\x1b[1;5r\x1b[5;1Hready');
  await expect(terminalScreen(page)).toContainText('ready');
  const size = sizes.at(-1)!;
  const refitCount = sizes.length;

  await page.setViewportSize({ width: 1281, height: 720 });
  await expect.poll(() => sizes.length).toBeGreaterThan(refitCount);
  expect(sizes.at(-1)).toEqual(size);
  await writeOutput(request, session.id, '\r\na\r\nb\r\nc\r\nend of region');

  await expect(terminalScreen(page)).toContainText('end of region');
  await expect(terminalRows(page).nth(7)).toContainText('footer');
});

test('a terminal scrolled up follows new output again after the window grows until nothing is left to scroll', async ({ page, request }) => {
  // More rows than the terminal shows at 720px high, fewer than at 1300px.
  const output = `${'row\r\n'.repeat(50)}${lastLine}`;
  const session = await openScrollbackSession(page, request, { rightPanel: 'closed', output });
  await wheel(page, -100);
  await expect(terminalScreen(page)).not.toContainText(lastLine);
  const shortRowCount = await terminalRows(page).count();
  await page.setViewportSize({ width: 1280, height: 1300 });
  await waitForGrownTerminal(page, shortRowCount);
  await expect(terminalScreen(page)).toContainText(lastLine);
  // A further resize that still leaves nothing to scroll.
  const grownRowCount = await terminalRows(page).count();
  await page.setViewportSize({ width: 1280, height: 1400 });
  await waitForGrownTerminal(page, grownRowCount);

  await writeOutput(request, session.id, `${'\r\nmore'.repeat(100)}\r\nfirst batch end`);

  await expect(terminalScreen(page)).toContainText('first batch end');
});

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
