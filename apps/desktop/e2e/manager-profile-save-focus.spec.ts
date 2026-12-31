import { expect, test, type APIRequestContext, type Page, type Route } from '@playwright/test';
import { api, fulfillWithJson, signInAsAdmin, uniqueName, useFakeSessions } from './support/daemon';
import { tabTo } from './support/keyboard';

const fakeSessions = useFakeSessions();

const expertiseField = (page: Page) => page.getByRole('textbox', { name: 'Expertise' });
const saveButton = (page: Page) => page.getByRole('button', { name: 'Save' });
const changesCount = (page: Page) => page.getByTestId('manager-changes-count');

/** Opens a manager's profile and hands each of its saves to `answerSave`, counting what the page sends. */
async function openProfileToSave(page: Page, request: APIRequestContext, answerSave: (route: Route) => Promise<void>) {
  await signInAsAdmin(page);
  const manager = await fakeSessions.create(request, { name: uniqueName('Lead'), manager: { pulseSeconds: 3600, childrenCap: 2, mission: 'Ship the quenthira card' } });
  const sent = { saves: 0 };
  await page.route(
    (url) => url.origin === api && url.pathname === `/api/managers/${manager.id}`,
    async (route) => {
      if (route.request().method() !== 'PATCH') return route.fallback();
      sent.saves += 1;
      await answerSave(route);
    },
  );
  await page.goto(`/manager/${manager.id}`);
  await expertiseField(page).fill('Zorbulax releases');
  return sent;
}

const activations = {
  Enter: async (page: Page) => {
    await tabTo(page, saveButton(page));
    await page.keyboard.press('Enter');
  },
  click: async (page: Page) => {
    await saveButton(page).click();
  },
};

for (const [activation, activate] of Object.entries(activations)) {
  test(`focus stays on Save after the user saves by ${activation}`, async ({ page, request }) => {
    const sent = await openProfileToSave(page, request, (route) => route.continue());

    await activate(page);
    await expect(changesCount(page)).toHaveText('No changes');

    await expect(saveButton(page)).toBeFocused();
    await expect(saveButton(page)).toBeInViewport();
    await expect(saveButton(page)).toHaveAttribute('aria-disabled', 'true');
    expect(sent.saves).toBe(1);
  });
}

test('a second activation while the save runs sends nothing, and focus stays on Save', async ({ page, request }) => {
  let releaseSave = () => {};
  const saveReleased = new Promise<void>((resolve) => (releaseSave = resolve));
  const sent = await openProfileToSave(page, request, async (route) => {
    await saveReleased;
    await route.continue();
  });

  await activations.Enter(page);
  await expect(saveButton(page)).toHaveAttribute('aria-disabled', 'true');
  await expect(saveButton(page)).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Space');
  await saveButton(page).click({ force: true });
  releaseSave();

  await expect(changesCount(page)).toHaveText('No changes');
  await expect(saveButton(page)).toBeFocused();
  expect(sent.saves).toBe(1);
});

test('focus stays on Save when the save fails', async ({ page, request }) => {
  await openProfileToSave(page, request, (route) => fulfillWithJson(route, 500, { error: { code: 'internal_error', message: 'the quenthira store is unavailable' } }));

  await activations.Enter(page);
  await expect(page.getByRole('alert')).toBeVisible();

  await expect(saveButton(page)).not.toHaveAttribute('aria-disabled');
  await expect(saveButton(page)).toBeFocused();
});

test('focus stays in the field when the user saves a change by Enter from it', async ({ page, request }) => {
  const sent = await openProfileToSave(page, request, (route) => route.continue());
  const childrenCapField = page.getByRole('spinbutton', { name: 'Children cap' });
  await childrenCapField.fill('3');

  await childrenCapField.press('Enter');

  await expect(changesCount(page)).toHaveText('No changes');
  await expect(childrenCapField).toBeFocused();
  expect(sent.saves).toBe(1);
});

test('Enter in a field with nothing changed sends nothing', async ({ page, request }) => {
  const sent = await openProfileToSave(page, request, (route) => route.continue());
  await expertiseField(page).fill('');
  await expect(changesCount(page)).toHaveText('No changes');

  await page.getByRole('spinbutton', { name: 'Children cap' }).press('Enter');

  await expect(changesCount(page)).toHaveText('No changes');
  expect(sent.saves).toBe(0);
});
