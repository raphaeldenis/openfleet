import { expect, test, type Locator } from '@playwright/test';
import { proxyDaemonSocket, signInAsAdmin, uniqueName, useFakeSessions } from './support/daemon';
import { tabTo } from './support/keyboard';

const fakeSessions = useFakeSessions();

const QUESTION = 'Which of the two zorbulax release channels do we publish the quenthira desktop build to, who signs it before it goes out, and do we keep the older channel open for the people who have not moved yet or do we close it on the same day?';
const BLOCKER = 'The zorbulax signing mirror refuses every upload until somebody renews its quenthira certificate';
/** Scroll offsets are whole pixels, so a fraction of a pixel can stay past an edge. */
const WHOLLY_IN_VIEW = 0.99;

const linesAreCut = (text: Locator) => text.evaluate((element) => element.scrollHeight > element.clientHeight);
const widthOf = async (locator: Locator) => (await locator.boundingBox())!.width;

// The child's state is injected in the browser: the layout and the keyboard are what this covers.
for (const width of [1200, 1440, 1920]) {
  test(`at ${width}, the keyboard reveals a long question and a blocker, and leaving them restores the table`, async ({ page, request }) => {
    await page.setViewportSize({ width, height: 900 });
    await signInAsAdmin(page, { rightPanel: 'open' });
    const socket = await proxyDaemonSocket(page);
    const manager = await fakeSessions.create(request, { name: uniqueName('Lead'), manager: { pulseSeconds: 3600, childrenCap: 3, mission: 'Ship the base' } });
    const child = await fakeSessions.create(request, { name: uniqueName('Worker'), parentId: manager.id });
    await child.hooks.announceIdle();

    await page.goto(`/manager/${manager.id}`);
    const row = page.getByTestId(`manager-dashboard-child-${child.id}`);
    await expect(row.getByTestId('state-chip')).toBeVisible();
    await socket.pushToPage({ type: 'session.working_state', state: { sessionId: child.id, updatedAt: new Date().toISOString(), plan: [], todo: [], remaining: [], questionsForHuman: [QUESTION], internalQuestions: [], blockers: [BLOCKER] } });

    const question = row.getByText(QUESTION);
    const blocker = row.getByText(BLOCKER);
    await expect(question).toBeVisible();
    expect(await linesAreCut(question), 'question cut before focus').toBe(true);
    expect(await widthOf(blocker), 'blocker out of sight before focus').toBeLessThanOrEqual(1);
    const restingHeight = (await row.boundingBox())!.height;

    await tabTo(page, row.getByRole('group', { name: `blocked: ${BLOCKER}` }));
    expect(await widthOf(blocker), 'blocker in sight on focus').toBeGreaterThan(1);
    await expect(blocker).toBeInViewport({ ratio: WHOLLY_IN_VIEW });
    expect(await linesAreCut(blocker), 'blocker whole on focus').toBe(false);

    await tabTo(page, row.getByRole('group', { name: QUESTION }));
    expect(await linesAreCut(question), 'question whole on focus').toBe(false);
    await expect(question).toBeInViewport({ ratio: WHOLLY_IN_VIEW });
    const questionBox = (await question.boundingBox())!;
    const cellBox = (await row.getByTestId('child-pending-question').boundingBox())!;
    expect(questionBox.x + questionBox.width).toBeLessThanOrEqual(cellBox.x + cellBox.width + 1);

    await page.keyboard.press('Tab');
    expect(await linesAreCut(question), 'question cut again after focus leaves').toBe(true);
    expect((await row.boundingBox())!.height).toBe(restingHeight);
  });
}
