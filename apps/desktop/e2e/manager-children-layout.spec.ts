import { expect, test, type Locator } from '@playwright/test';
import { adminHeaders, api, COMMAND_POLICY_LOCK, proxyDaemonSocket, signInAsAdmin, uniqueName, useFakeSessions, waitForManagerProfile } from './support/daemon';

const fakeSessions = useFakeSessions();

test.describe('manager children layout', { lock: COMMAND_POLICY_LOCK }, () => {
  // A child is unattended: by default the daemon refuses its permission dialogs instead of leaving it waiting.
  test.beforeEach(async ({ request }) => {
    await request.put(`${api}/api/command-policy`, { headers: adminHeaders, data: { version: 1, unattended: { askBecomesDeny: false } } });
  });
  test.afterEach(async ({ request }) => {
    await request.put(`${api}/api/command-policy`, { headers: adminHeaders, data: { version: 1 } });
  });
  const SUB_PIXEL = 1;

  const boxOf = async (locator: Locator) => (await locator.boundingBox())!;

  async function expectInside(inner: Locator, outer: Locator, what: string): Promise<void> {
    const innerBox = await boxOf(inner);
    const outerBox = await boxOf(outer);
    expect(innerBox.x, `${what}: left edge`).toBeGreaterThanOrEqual(outerBox.x - SUB_PIXEL);
    expect(innerBox.x + innerBox.width, `${what}: right edge`).toBeLessThanOrEqual(outerBox.x + outerBox.width + SUB_PIXEL);
    expect(innerBox.y, `${what}: top edge`).toBeGreaterThanOrEqual(outerBox.y - SUB_PIXEL);
    expect(innerBox.y + innerBox.height, `${what}: bottom edge`).toBeLessThanOrEqual(outerBox.y + outerBox.height + SUB_PIXEL);
  }

  for (const viewport of [{ width: 1440, height: 900 }, { width: 1280, height: 800 }]) {
    test(`with the right panel open at ${viewport.width}, a waiting child keeps its state on one line inside its chip`, async ({ page, request }) => {
      await page.setViewportSize(viewport);
      await signInAsAdmin(page, { rightPanel: 'open' });
      const manager = await fakeSessions.create(request, { name: uniqueName('Lead'), manager: { pulseSeconds: 3600, childrenCap: 3, mission: 'Ship the base' } });
      const child = await fakeSessions.create(request, { name: uniqueName('Worker'), parentId: manager.id });
      await child.hooks.announceIdle();
      const decision = child.hooks.requestPermission({ command: 'git push' });

      await page.goto(`/manager/${manager.id}`);
      await waitForManagerProfile(page);
      const row = page.getByTestId(`manager-dashboard-child-${child.id}`);
      const chip = row.getByTestId('state-chip');
      await expect(chip).toContainText('waiting permission');

      await expectInside(row.getByTestId('state-chip-label'), chip, 'state label in its chip');
      const cost = row.getByTitle('Cost tracking is not implemented yet');
      await cost.scrollIntoViewIfNeeded();
      await expect(cost).toBeInViewport({ ratio: 1 });
      await expectInside(row.getByText('(gated)'), row.getByTestId('child-pending-question'), 'gated marker in its cell');

      // Closing the sessions after the test releases the hook that waits for this decision.
      decision.catch(() => undefined);
    });
  }

  const LONG_COMMAND = 'git push --force-with-lease origin feature/a-very-long-branch-name-that-fills-the-cell-and-more && pnpm run release --filter @openfleet/desktop';
  const ESCALATION_ID = 'esc-children-layout';
  const ESCALATED_QUESTION = 'Which of the two release channels do we publish the desktop build to, and who signs it before it goes out?';

  // The escalation and the child's state are injected in the browser, so the real daemon flow of an escalation is not covered here.
  test('with the right panel open at 1200, a long command and an open escalation keep their markers in sight', async ({ page, request }) => {
    await page.setViewportSize({ width: 1200, height: 800 });
    await signInAsAdmin(page, { rightPanel: 'open' });
    const socket = await proxyDaemonSocket(page);
    const manager = await fakeSessions.create(request, { name: uniqueName('Lead'), manager: { pulseSeconds: 3600, childrenCap: 3, mission: 'Ship the base' } });
    const child = await fakeSessions.create(request, { name: uniqueName('Worker'), parentId: manager.id });
    await child.hooks.announceIdle();
    const decision = child.hooks.requestPermission({ command: LONG_COMMAND });

    await page.goto(`/manager/${manager.id}`);
    await waitForManagerProfile(page);
    const row = page.getByTestId(`manager-dashboard-child-${child.id}`);
    await expect(row.getByTestId('state-chip')).toContainText('waiting permission');
    const createdAt = new Date().toISOString();
    await socket.pushToPage({ type: 'escalation.raised', escalation: { id: ESCALATION_ID, managerId: manager.id, ticket: 'LAYOUT-1', status: 'pending', body: 'Release channel', createdAt, questions: [] } });
    await socket.pushToPage({ type: 'session.working_state', state: { sessionId: child.id, updatedAt: createdAt, plan: [], todo: [], remaining: [], questionsForHuman: [`[esc:${ESCALATION_ID}] ${ESCALATED_QUESTION}`], internalQuestions: [], blockers: [] } });

    const cell = row.getByTestId('child-pending-question');
    await expect(cell).toContainText('(in the Inbox)');
    // The table scrolls under the wheel, as for a user: scrollIntoView on a marker also scrolls the clamped box that hides it.
    await row.hover();
    await page.mouse.wheel(10_000, 0);
    // Exact: a substring match takes the whole cut line, whose own box is in view while the marker is not.
    for (const marker of ['(gated)', '(in the Inbox)']) await expect(cell.getByText(marker, { exact: true })).toBeInViewport({ ratio: 1 });

    // Closing the sessions after the test releases the hook that waits for this decision.
    decision.catch(() => undefined);
  });

  const LONG_QUESTION = 'Which of the two release channels do we publish the desktop build to, who signs it before it goes out, and does the older channel stay open for one more week?';

  /** Whether the element is the one a user sees at its own centre, not something painted over it. */
  const isOnTop = (locator: Locator) =>
    locator.evaluate((element) => {
      const box = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
    });

  /** How far a focus ring reaches outside the box it surrounds. */
  const FOCUS_RING_REACH = 4;

  const narrowPanelScreens = [{ width: 1440, height: 900 }, { width: 1200, height: 800 }].flatMap((viewport) => (['light', 'dark'] as const).map((theme) => ({ viewport, theme })));

  for (const { viewport, theme } of narrowPanelScreens) {
    test(`with the right panel open at ${viewport.width} in the ${theme} theme, the Name column stays in sight while the other columns are reached`, async ({ page, request }, testInfo) => {
      await page.setViewportSize(viewport);
      await signInAsAdmin(page, { rightPanel: 'open', theme });
      const socket = await proxyDaemonSocket(page);
      const manager = await fakeSessions.create(request, { name: uniqueName('Lead'), manager: { pulseSeconds: 3600, childrenCap: 3, mission: 'Ship the base' } });
      const childName = uniqueName('Worker');
      const child = await fakeSessions.create(request, { name: childName, parentId: manager.id });
      await child.hooks.announceIdle();

      await page.goto(`/manager/${manager.id}`);
      await waitForManagerProfile(page);
      const row = page.getByTestId(`manager-dashboard-child-${child.id}`);
      await expect(row.getByTestId('state-chip')).toBeVisible();
      await socket.pushToPage({ type: 'session.working_state', state: { sessionId: child.id, updatedAt: new Date().toISOString(), plan: [], todo: [], remaining: [], questionsForHuman: [LONG_QUESTION], internalQuestions: [], blockers: ['The signing key is missing'] } });
      const blocked = row.getByRole('group', { name: /blocked:/ });
      // The whole cell, empty part included: what hides a cell or a focus ring is the column, not the text in it.
      const nameCell = row.locator(':scope > *').first();
      await expect(nameCell).toContainText(childName);
      const nameHeader = page.getByText('Name', { exact: true });
      const cost = row.getByTitle('Cost tracking is not implemented yet');
      const question = row.getByRole('group', { name: LONG_QUESTION });

      const expectNameInSight = async (when: string) => {
        for (const cell of [nameHeader, nameCell]) {
          await expect(cell, when).toBeInViewport({ ratio: 1 });
          expect(await isOnTop(cell), `${when}: nothing covers the name column`).toBe(true);
        }
      };

      const expectRingClearOfName = async (focused: Locator, when: string) => {
        await expect(focused).toBeFocused();
        await expectNameInSight(when);
        const nameBox = await boxOf(nameCell);
        expect((await boxOf(focused)).x - FOCUS_RING_REACH, `${when}: the focus ring starts beside the name column`).toBeGreaterThanOrEqual(nameBox.x + nameBox.width - SUB_PIXEL);
      };

      /** The pixels of the Name column, from its header down to the child's cell. */
      const paintedNameColumn = async () => {
        // The table, not the name: scrolling a pinned cell into view would bring the table back to its start.
        const scroller = row.locator('xpath=..');
        await scroller.scrollIntoViewIfNeeded();
        const table = await boxOf(scroller);
        const header = await boxOf(nameHeader);
        const cell = await boxOf(nameCell);
        return page.screenshot({ clip: { x: table.x, y: header.y, width: cell.x + cell.width - table.x, height: cell.y + cell.height - header.y }, animations: 'disabled' });
      };

      const atRest = await paintedNameColumn();

      await question.focus();
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Tab');
      await expectRingClearOfName(question, 'with the long question focused');
      await page.screenshot({ path: testInfo.outputPath(`question-focused-${viewport.width}-${theme}.png`) });
      await question.blur();

      await row.hover();
      await page.mouse.wheel(10_000, 0);
      await expect(cost).toBeInViewport({ ratio: 1 });
      await expect(page.getByText('Cost', { exact: true })).toBeInViewport({ ratio: 1 });
      await expectNameInSight('with the table scrolled to its end');
      await page.mouse.move(0, 0);
      expect((await paintedNameColumn()).equals(atRest), 'nothing shows through the name column').toBe(true);
      await expect(cost, 'the table is still at its end').toBeInViewport({ ratio: 1 });
      await page.screenshot({ path: testInfo.outputPath(`scrolled-to-cost-${viewport.width}-${theme}.png`) });

      // Coming back by keyboard, from the far end of the table, to a cell that is scrolled out of sight.
      await question.focus();
      await page.keyboard.press('Shift+Tab');
      await expectRingClearOfName(blocked, 'with the blocked chip focused after scrolling');
    });
  }

  test('with the right panel open at 1440, every permission mode stays inside its card', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await signInAsAdmin(page, { rightPanel: 'open' });

    await page.goto('/new');
    const card = page.getByTestId('new-session-form').locator('fieldset');
    const modes = page.getByRole('radiogroup', { name: 'Permission mode' });
    await expect(modes).toBeVisible();

    for (const option of await modes.locator('label').all()) await expectInside(option, card, (await option.innerText()).split('\n')[0]);
  });
});
