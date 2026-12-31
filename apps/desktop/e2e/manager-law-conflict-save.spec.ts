import { expect, test, type APIRequestContext } from '@playwright/test';
import { api, adminHeaders, signInAsAdmin, uniqueName, useFakeSessions } from './support/daemon';

const fakeSessions = useFakeSessions();
const ANY_PULSE_SECONDS = 3600;
const GOVERNOR = uniqueName('Governor');
// Proposals are shared by the whole daemon and picked by text, so no other spec may propose this one.
const LAW_TEXT = uniqueName('Never release on a holiday');

test.beforeEach(async ({ page }) => {
  await signInAsAdmin(page);
});

async function createManagerWithLaw(request: APIRequestContext, text: string) {
  const manager = await fakeSessions.create(request, { name: GOVERNOR, emoji: '🧭', manager: { pulseSeconds: ANY_PULSE_SECONDS, childrenCap: 1, mission: 'Govern' } });
  await request.post(`${api}/api/managers/${manager.id}/fake-propose-law`, { headers: adminHeaders, data: { text, incident: `Incident for ${text}` } });
  const pending = await (await request.get(`${api}/api/governance/proposals`, { headers: adminHeaders })).json() as { id: string; payload: { text: string } }[];
  const proposal = pending.find((candidate) => candidate.payload.text === text)!;
  await request.post(`${api}/api/governance/proposals/${proposal.id}/decide`, { headers: adminHeaders, data: { decision: 'approve' } });
  return manager;
}

async function lawOf(request: APIRequestContext, managerId: string) {
  const governance = await (await request.get(`${api}/api/managers/${managerId}/governance`, { headers: adminHeaders })).json() as { laws: { id: string; text: string; revision: number }[] };
  return governance.laws[0]!;
}

test('a second Enter after a conflict leaves the newer law alone until the draft changes', async ({ page, request }) => {
  const manager = await createManagerWithLaw(request, LAW_TEXT);
  await page.goto(`/manager/${manager.id}`);
  const laws = page.getByTestId('manager-governance-laws');
  await laws.getByRole('button', { name: `Edit law: ${LAW_TEXT}` }).click();
  const field = laws.getByRole('textbox', { name: 'Law text' });
  await field.fill('My own wording');
  const law = await lawOf(request, manager.id);
  await request.patch(`${api}/api/governance/laws/${law.id}`, { headers: adminHeaders, data: { text: 'Changed elsewhere', expectedRevision: law.revision } });
  const save = laws.getByRole('button', { name: 'Save law' });
  await save.focus();
  await page.keyboard.press('Enter');
  await expect(laws.getByTestId('manager-law-current')).toContainText('Changed elsewhere');

  await page.keyboard.press('Enter');

  await expect(save).toBeFocused();
  await expect(save).toHaveAttribute('aria-disabled', 'true');
  await expect(laws.getByText('This law changed since you opened it. Change your draft to save over it.')).toBeVisible();
  expect(await lawOf(request, manager.id)).toMatchObject({ text: 'Changed elsewhere' });

  await field.fill('My own wording, checked');
  await save.click();

  await expect(field).toHaveCount(0);
  expect(await lawOf(request, manager.id)).toMatchObject({ text: 'My own wording, checked' });
});
