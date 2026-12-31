import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { api, adminHeaders, enactLaw, signInAsAdmin, uniqueName, useFakeSessions } from './support/daemon';

const fakeSessions = useFakeSessions();
const ANY_PULSE_SECONDS = 3600;
const GOVERNOR = uniqueName('Governor');

test.beforeEach(async ({ page }) => {
  await signInAsAdmin(page);
});

async function createManager(request: APIRequestContext, name: string) {
  return fakeSessions.create(request, { name, emoji: '🧭', manager: { pulseSeconds: ANY_PULSE_SECONDS, childrenCap: 1, mission: 'Govern' } });
}

async function lawsOf(request: APIRequestContext, managerId: string) {
  const governance = await (await request.get(`${api}/api/managers/${managerId}/governance`, { headers: adminHeaders })).json() as { laws: { id: string; text: string; revision: number }[] };
  return governance.laws;
}

const openLaws = async (page: Page, managerId: string) => {
  await page.goto(`/manager/${managerId}`);
  return page.getByTestId('manager-governance-laws');
};

test('a human edits a law in place and the new text and revision show', async ({ page, request }) => {
  const manager = await createManager(request, GOVERNOR);
  await enactLaw(request, manager.id, 'Never deploy on Friday');
  const laws = await openLaws(page, manager.id);
  await expect(laws.getByText('Never deploy on Friday')).toBeVisible();

  await laws.getByRole('button', { name: 'Edit law: Never deploy on Friday' }).click();
  const field = laws.getByRole('textbox', { name: 'Law text' });
  await field.fill('Never deploy on Friday afternoon');
  await laws.getByRole('button', { name: 'Save law' }).click();

  await expect(laws.getByText('Never deploy on Friday afternoon')).toBeVisible();
  await expect(laws.getByText(/Revision 2/)).toBeVisible();
  await expect(field).toHaveCount(0);
});

test('a stale edit keeps the draft, and a second Enter leaves the newer law alone until the draft changes', async ({ page, request }) => {
  const manager = await createManager(request, GOVERNOR);
  await enactLaw(request, manager.id, 'Never deploy on Friday');
  const laws = await openLaws(page, manager.id);
  await laws.getByRole('button', { name: 'Edit law: Never deploy on Friday' }).click();
  const field = laws.getByRole('textbox', { name: 'Law text' });
  await field.fill('My own wording');
  const [law] = await lawsOf(request, manager.id);
  await request.patch(`${api}/api/governance/laws/${law!.id}`, { headers: adminHeaders, data: { text: 'Changed elsewhere', expectedRevision: 1 } });
  const save = laws.getByRole('button', { name: 'Save law' });
  const conflictSentence = laws.getByText('This law changed since you opened it. Change your draft to save over it.');

  await save.focus();
  await page.keyboard.press('Enter');
  await expect(laws.getByTestId('manager-law-current')).toContainText('Changed elsewhere');
  // The law can reload before the refusal arrives, while Save still ignores Enter because it is saving.
  await expect(conflictSentence).toBeVisible();
  await page.keyboard.press('Enter');

  await expect(save).toBeFocused();
  await expect(save).toHaveAttribute('aria-disabled', 'true');
  await expect(conflictSentence).toBeVisible();
  await expect(field).toHaveValue('My own wording');
  expect(await lawsOf(request, manager.id)).toMatchObject([{ text: 'Changed elsewhere' }]);

  await field.fill('My own wording, checked');
  await save.click();

  await expect(field).toHaveCount(0);
  expect(await lawsOf(request, manager.id)).toMatchObject([{ text: 'My own wording, checked' }]);
});

test('a human withdraws a law after a confirmation and it moves to the withdrawn laws', async ({ page, request }) => {
  const manager = await createManager(request, GOVERNOR);
  await enactLaw(request, manager.id, 'Never deploy on Friday');
  const laws = await openLaws(page, manager.id);

  await laws.getByRole('button', { name: 'Withdraw law: Never deploy on Friday' }).click();
  await expect(laws.getByRole('button', { name: 'Confirm withdrawal' })).toBeVisible();
  expect(await lawsOf(request, manager.id)).toMatchObject([{ revision: 1 }]);
  await laws.getByRole('button', { name: 'Confirm withdrawal' }).click();

  await expect(page.getByTestId('manager-governance-withdrawn-laws').getByText('Never deploy on Friday')).toBeVisible();
  await expect(laws.getByText('Never deploy on Friday')).toHaveCount(0);
});

test('the keyboard focus stays on the laws when a withdrawal is left and when it is confirmed', async ({ page, request }) => {
  const manager = await createManager(request, GOVERNOR);
  await enactLaw(request, manager.id, 'Never deploy on Friday');
  await enactLaw(request, manager.id, 'Always open a pull request');
  const laws = await openLaws(page, manager.id);
  const withdraw = laws.getByRole('button', { name: 'Withdraw law: Never deploy on Friday' });
  const cancel = laws.getByRole('button', { name: 'Cancel' });
  await withdraw.focus();

  await page.keyboard.press('Enter');
  await expect(cancel).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(withdraw).toBeFocused();

  await page.keyboard.press('Enter');
  await expect(cancel).toBeFocused();
  await laws.getByRole('button', { name: 'Confirm withdrawal' }).focus();
  await page.keyboard.press('Enter');

  await expect(laws.getByRole('button', { name: 'Withdraw law: Always open a pull request' })).toBeFocused();
});

test('a law changed through the API shows without a reload', async ({ page, request }) => {
  const manager = await createManager(request, GOVERNOR);
  await enactLaw(request, manager.id, 'Never deploy on Friday');
  const laws = await openLaws(page, manager.id);
  await expect(laws.getByText('Never deploy on Friday')).toBeVisible();
  const [law] = await lawsOf(request, manager.id);

  await request.patch(`${api}/api/governance/laws/${law!.id}`, { headers: adminHeaders, data: { text: 'Reworded elsewhere', expectedRevision: 1 } });

  await expect(laws.getByText('Reworded elsewhere')).toBeVisible();
});
