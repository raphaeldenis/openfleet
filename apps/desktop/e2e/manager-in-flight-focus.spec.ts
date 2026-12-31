import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { adminHeaders, api, exitFakeCli, interceptDaemonGet, sessionStateLabel,signInAsAdmin, uniqueName, useFakeSessions } from './support/daemon';
import { expectFocusKeptWhileInFlight } from './support/inFlightFocus';

/** The manager screens: a button keeps the keyboard focus while its own request is in flight, and sends one request. */

const fakeSessions = useFakeSessions();
const ANY_PULSE_SECONDS = 3600;

const PAUSE_REQUEST = { method: 'PATCH', path: /^\/api\/managers\/[^/]+$/ } as const;
const PULSE_REQUEST = { method: 'POST', path: /^\/api\/managers\/[^/]+\/pulse$/ } as const;
const REOPEN_REQUEST = { method: 'POST', path: /^\/api\/sessions\/[^/]+\/reopen$/ } as const;

async function openManager(page: Page, request: APIRequestContext) {
  await signInAsAdmin(page, { rightPanel: 'open' });
  const manager = await fakeSessions.create(request, { name: uniqueName('Lead'), manager: { pulseSeconds: ANY_PULSE_SECONDS, childrenCap: 1, mission: 'Ship' } });
  await manager.hooks.announceIdle();
  await page.goto(`/manager/${manager.id}`);
  await expect(sessionStateLabel(page)).toHaveText('idle');
  return manager;
}

test('manager profile: Reload profile, then the focus lands on the expertise field', async ({ page, request }) => {
  const manager = await openManager(page, request);
  const expertise = page.getByRole('textbox', { name: 'Expertise' });
  await expertise.fill('Typed by the user');
  await request.patch(`${api}/api/managers/${manager.id}`, { headers: adminHeaders, data: { expertise: 'Written by the manager' } });
  const reload = page.getByRole('button', { name: 'Reload profile' });

  await expectFocusKeptWhileInFlight(page, reload, { method: 'GET', path: /^\/api\/managers\/[^/]+$/ });

  await expect(reload).toHaveCount(0);
  await expect(expertise).toBeFocused();
});

test('manager profile: the expertise field stays on screen when the reloaded profile grows above it', async ({ page, request }) => {
  const manager = await openManager(page, request);
  // The desktop webview may not anchor the scroll, where Chromium does and hides a lost keep-in-view.
  await page.addStyleTag({ content: '* { overflow-anchor: none !important; }' });
  const expertise = page.getByRole('textbox', { name: 'Expertise' });
  await expertise.fill('Typed by the user');
  await request.patch(`${api}/api/managers/${manager.id}`, { headers: adminHeaders, data: { expertise: 'Written by the manager' } });
  const reload = page.getByRole('button', { name: 'Reload profile' });
  await reload.focus();
  const longMission = Array.from({ length: 40 }, (_, index) => `Step ${index + 1} of the launch.`).join('\n\n');
  await interceptDaemonGet(page, `/api/managers/${manager.id}`, async (route) => {
    const response = await route.fetch();
    const profile = await response.json();
    await route.fulfill({ response, json: { ...profile, manager: { ...profile.manager, missionText: longMission } } });
  });

  await page.keyboard.press('Enter');

  await expect(page.getByText('Step 40 of the launch.').first()).toBeAttached();
  await expect(reload).toHaveCount(0);
  await expect(expertise).toBeFocused();
  await expect(expertise).toBeInViewport();
});

for (const [control, held] of [['pause', PAUSE_REQUEST], ['pulse', PULSE_REQUEST]] as const) {
  test(`manager dashboard: ${control}`, async ({ page, request }) => {
    await openManager(page, request);
    await expectFocusKeptWhileInFlight(page, page.getByTestId(`manager-dashboard-${control}`), held);
  });

  test(`manager card: ${control}`, async ({ page, request }) => {
    const manager = await openManager(page, request);
    await expectFocusKeptWhileInFlight(page, page.getByTestId(`manager-${manager.id}-${control}`), held);
  });
}

for (const control of ['reopen', 'resume']) {
  test(`manager dashboard: ${control}`, async ({ page, request }) => {
    const manager = await openManager(page, request);
    await exitFakeCli(request, manager.id, { code: 0 });
    await expect(sessionStateLabel(page)).toContainText('closed');
    await expectFocusKeptWhileInFlight(page, page.getByTestId(`manager-dashboard-${control}`), REOPEN_REQUEST);
  });
}

async function openManagerWithLaw(page: Page, request: APIRequestContext) {
  const law = uniqueName('Law');
  const manager = await openManager(page, request);
  await request.post(`${api}/api/managers/${manager.id}/fake-propose-law`, { headers: adminHeaders, data: { text: law, incident: `Incident for ${law}` } });
  const pending = (await (await request.get(`${api}/api/governance/proposals`, { headers: adminHeaders })).json()) as { id: string; payload: { text: string } }[];
  const proposal = pending.find((candidate) => candidate.payload.text === law)!;
  await request.post(`${api}/api/governance/proposals/${proposal.id}/decide`, { headers: adminHeaders, data: { decision: 'approve' } });
  await page.reload();
  return { law, laws: page.getByTestId('manager-governance-laws') };
}

test('manager laws: Save law', async ({ page, request }) => {
  const { law, laws } = await openManagerWithLaw(page, request);
  await laws.getByRole('button', { name: `Edit law: ${law}` }).click();
  await laws.getByRole('textbox', { name: 'Law text' }).fill(`${law} reworded`);
  await expectFocusKeptWhileInFlight(page, laws.getByRole('button', { name: 'Save law' }), { method: 'PATCH', path: /^\/api\/governance\/laws\/[^/]+$/ });
});

test('manager laws: Confirm withdrawal', async ({ page, request }) => {
  const { law, laws } = await openManagerWithLaw(page, request);
  await laws.getByRole('button', { name: `Withdraw law: ${law}` }).click();
  await expectFocusKeptWhileInFlight(page, laws.getByRole('button', { name: 'Confirm withdrawal' }), { method: 'POST', path: /^\/api\/governance\/laws\/[^/]+\/withdraw$/ });
});
