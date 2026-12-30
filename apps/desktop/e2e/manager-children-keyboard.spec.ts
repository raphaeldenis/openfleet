import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { proxyDaemonSocket, signInAsAdmin, uniqueName, useFakeSessions } from './support/daemon';
import { tabTo } from './support/keyboard';

const fakeSessions = useFakeSessions();

const QUESTION = 'Which of the two zorbulax release channels do we publish the quenthira desktop build to, who signs it before it goes out, and do we keep the older channel open for the people who have not moved yet or do we close it on the same day?';
const BLOCKER = 'The zorbulax signing mirror refuses every upload until somebody renews its quenthira certificate';
/** Scroll offsets are whole pixels, so a fraction of a pixel can stay past an edge. */
const WHOLLY_IN_VIEW = 0.99;

const linesAreCut = (text: Locator) => text.evaluate((element) => element.scrollHeight > element.clientHeight);
const widthOf = async (locator: Locator) => (await locator.boundingBox())!.width;

/** How far a focus ring reaches outside its box: outline offset plus width. */
const FOCUS_RING_PX = 4;

// The child's state is injected in the browser: the layout, the mouse and the keyboard are what this covers.
async function openWaitingChild(page: Page, request: APIRequestContext, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await signInAsAdmin(page, { rightPanel: 'open' });
  const socket = await proxyDaemonSocket(page);
  const manager = await fakeSessions.create(request, { name: uniqueName('Lead'), manager: { pulseSeconds: 3600, childrenCap: 3, mission: 'Ship the base' } });
  const name = uniqueName('Worker');
  const child = await fakeSessions.create(request, { name, parentId: manager.id });
  await child.hooks.announceIdle();

  await page.goto(`/manager/${manager.id}`);
  const row = page.getByTestId(`manager-dashboard-child-${child.id}`);
  await expect(row.getByTestId('state-chip')).toBeVisible();
  await socket.pushToPage({ type: 'session.working_state', state: { sessionId: child.id, updatedAt: new Date().toISOString(), plan: [], todo: [], remaining: [], questionsForHuman: [QUESTION], internalQuestions: [], blockers: [BLOCKER] } });
  await expect(row.getByText(QUESTION)).toBeVisible();
  return { row, name };
}

async function expectBetweenSides(inner: Locator, outer: Locator, { margin, what }: { margin: number; what: string }): Promise<void> {
  const innerBox = (await inner.boundingBox())!;
  const outerBox = (await outer.boundingBox())!;
  expect(innerBox.x - margin, `${what}: left side`).toBeGreaterThanOrEqual(outerBox.x - 1);
  expect(innerBox.x + innerBox.width + margin, `${what}: right side`).toBeLessThanOrEqual(outerBox.x + outerBox.width + 1);
}

test('a click or a returning window leaves a cut question where the reader put it', async ({ page, request }) => {
  const { row, name } = await openWaitingChild(page, request, 1440);
  const line = row.getByRole('group', { name: `${name}: ${QUESTION}` });
  const offsets = () => line.evaluate((element) => ({ table: element.closest('.table')!.scrollLeft, page: document.querySelector('main.outlet')!.scrollTop }));
  // Half of the line below the window, and its right part past the table's edge.
  const cutByTheWindow = () => line.evaluate((element) => {
    const box = element.getBoundingClientRect();
    document.querySelector('main.outlet')!.scrollTop -= innerHeight - box.height / 2 - box.top;
  });
  await cutByTheWindow();
  const before = await offsets();
  const box = (await line.boundingBox())!;

  await page.mouse.click(box.x + 10, box.y + 8);
  await expect(line).toBeFocused();
  expect(await offsets(), 'offsets after a click').toEqual(before);

  // A window that is shown again fires `focus` anew on the element that holds it.
  await line.dispatchEvent('focus');
  expect(await offsets(), 'offsets after the window returns').toEqual(before);

  // Any reading key makes the browser show keyboard focus on a line that the mouse focused.
  await page.keyboard.press('PageUp');
  let lastSeen = '';
  await expect.poll(async () => {
    const seen = JSON.stringify(await offsets());
    const isStill = seen === lastSeen;
    lastSeen = seen;
    return isStill;
  }, { message: 'the page stops scrolling', intervals: [200] }).toBe(true);
  await cutByTheWindow();
  const beforeReturn = await offsets();
  await line.dispatchEvent('focus');
  expect(await offsets(), 'offsets after a reading key and the window returns').toEqual(beforeReturn);
});

for (const width of [1200, 1440, 1920]) {
  test(`at ${width}, the keyboard reveals a long question and a blocker, and leaving them restores the table`, async ({ page, request }) => {
    const { row, name } = await openWaitingChild(page, request, width);
    const table = row.locator('xpath=..');

    const question = row.getByText(QUESTION);
    const blocker = row.getByText(BLOCKER);
    await expect(question).toBeVisible();
    expect(await linesAreCut(question), 'question cut before focus').toBe(true);
    expect(await widthOf(blocker), 'blocker out of sight before focus').toBeLessThanOrEqual(1);
    const restingHeight = (await row.boundingBox())!.height;
    const restingTurnCellWidth = await widthOf(row.getByTestId('child-last-turn'));

    const blockedMark = row.getByRole('group', { name: `${name}, blocked: ${BLOCKER}` });
    await tabTo(page, blockedMark);
    expect(await widthOf(blocker), 'blocker in sight on focus').toBeGreaterThan(1);
    await expect(blocker).toBeInViewport({ ratio: WHOLLY_IN_VIEW });
    expect(await linesAreCut(blocker), 'blocker whole on focus').toBe(false);
    // A flex cell widens to fit a text that does not wrap, so the text stays inside it: the width is what gives it away.
    expect(await widthOf(row.getByTestId('child-last-turn')), 'the blocker does not widen its column').toBe(restingTurnCellWidth);
    await expectBetweenSides(blocker, row.getByTestId('child-last-turn'), { margin: 0, what: 'blocker in its cell' });
    await expectBetweenSides(blockedMark, table, { margin: FOCUS_RING_PX, what: 'ring of the blocked mark in the table' });

    const questionLine = row.getByRole('group', { name: `${name}: ${QUESTION}` });
    await tabTo(page, questionLine);
    await expectBetweenSides(questionLine, table, { margin: FOCUS_RING_PX, what: 'ring of the question in the table' });
    expect(await linesAreCut(question), 'question whole on focus').toBe(false);
    await expect(question).toBeInViewport({ ratio: WHOLLY_IN_VIEW });
    const questionBox = (await question.boundingBox())!;
    const cellBox = (await row.getByTestId('child-pending-question').boundingBox())!;
    expect(questionBox.x + questionBox.width).toBeLessThanOrEqual(cellBox.x + cellBox.width + 1);

    await page.keyboard.press('Tab');
    expect(await linesAreCut(question), 'question cut again after focus leaves').toBe(true);
    expect((await row.boundingBox())!.height).toBe(restingHeight);

    await table.evaluate((element) => (element.scrollLeft = 0));
    await page.keyboard.press('Shift+Tab');
    await expect(questionLine).toBeFocused();
    await expectBetweenSides(questionLine, table, { margin: FOCUS_RING_PX, what: 'ring of the question reached backwards' });
  });
}
