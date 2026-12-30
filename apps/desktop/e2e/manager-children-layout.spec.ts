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
