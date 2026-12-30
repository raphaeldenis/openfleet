import { expect, test, type Locator } from '@playwright/test';
import { adminHeaders, api, signInAsAdmin, uniqueName, useFakeSessions } from './support/daemon';

const fakeSessions = useFakeSessions();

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
    const row = page.getByTestId(`manager-dashboard-child-${child.id}`);
    const chip = row.getByTestId('state-chip');
    await expect(chip).toContainText('waiting permission');

    await expectInside(row.getByTestId('state-chip-label'), chip, 'state label in its chip');
    const cost = row.getByTitle('Cost tracking is not implemented yet');
    await cost.scrollIntoViewIfNeeded();
    await expect(cost).toBeInViewport({ ratio: 1 });
    await expectInside(row.getByText('Bash: git push (gated)'), row.getByTestId('child-pending-question'), 'gated call in its cell');

    // Closing the sessions after the test releases the hook that waits for this decision.
    decision.catch(() => undefined);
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
