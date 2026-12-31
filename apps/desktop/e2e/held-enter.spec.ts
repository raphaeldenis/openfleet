import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { adminHeaders, api, fulfillWithJson, interceptDaemonGet, interceptDaemonPost, signInAsAdmin, uniqueName, useFakeSessions } from './support/daemon';

const fakeSessions = useFakeSessions();

test('a held Enter sends one pulse, and a second press sends another', async ({ page, request }) => {
  const manager = await fakeSessions.create(request, { name: uniqueName('Held'), manager: { pulseSeconds: 3600, childrenCap: 1, mission: 'Govern' } });
  let pulseCount = 0;
  await interceptDaemonPost(page, `/api/managers/${manager.id}/pulse`, (route) => {
    pulseCount += 1;
    return fulfillWithJson(route, 200, { pulsed: true });
  });
  await signInAsAdmin(page);
  await page.goto(`/manager/${manager.id}`);
  const pulseButton = page.getByRole('main').getByRole('button', { name: 'Pulse now' });
  await pulseButton.focus();

  await page.keyboard.down('Enter');
  await expect.poll(() => pulseCount).toBe(1);
  await expect(pulseButton).not.toHaveAttribute('aria-disabled', 'true');
  // Pressing a key that is already down is what the browser reports as its auto-repeat.
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');

  await expect(pulseButton).not.toHaveAttribute('aria-disabled', 'true');
  expect(pulseCount).toBe(1);

  await page.keyboard.press('Enter');

  await expect.poll(() => pulseCount).toBe(2);
});

async function serveOnlyNewProject(page: Page, request: APIRequestContext) {
  const project = await (await request.post(`${api}/api/projects`, { headers: adminHeaders, data: { name: uniqueName('Held') } })).json() as { id: string };
  await interceptDaemonGet(page, '/api/projects', (route) => fulfillWithJson(route, 200, { items: [project], total: 1, limit: 200, offset: 0 }));
  await signInAsAdmin(page);
  return project;
}

/** Sends the auto-repeat of an Enter that is still down, then releases it. */
async function holdOnAndRelease(page: Page) {
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
}

test('a held Enter on the Edit of a trigger opens the form without saving, so the trigger stays armed', async ({ page, request }) => {
  const project = await serveOnlyNewProject(page, request);
  const title = uniqueName('Armed');
  const created = await request.post(`${api}/api/triggers`, { headers: adminHeaders, data: { projectId: project.id, ownerManagerId: null, title } });
  expect(created.ok(), await created.text()).toBe(true);
  await interceptDaemonGet(page, '/api/triggers', async (route) => {
    const response = await route.fetch();
    const listed = await response.json() as object[];
    await route.fulfill({ response, json: listed.map((trigger) => ({ ...trigger, armedAt: '2026-01-01T10:00:00.000Z', approvedRev: 1 })) });
  });
  const savedRequests: string[] = [];
  page.on('request', (sent) => { if (sent.method() === 'PUT') savedRequests.push(sent.url()); });
  await page.goto('/triggers');
  await page.getByRole('button', { name: title }).click();
  const detail = page.getByTestId('trigger-detail');
  await detail.getByRole('button', { name: 'Edit', exact: true }).focus();

  await page.keyboard.down('Enter');
  const titleField = detail.getByLabel('Title', { exact: true });
  await expect(titleField).toBeFocused();
  await holdOnAndRelease(page);

  await expect(titleField).toBeFocused();
  await expect(detail.getByTestId('edit-saved-notice')).toHaveCount(0);
  expect(savedRequests).toEqual([]);
});

test('a held Enter on New playbook opens the form without creating a playbook', async ({ page, request }) => {
  await serveOnlyNewProject(page, request);
  let creationCount = 0;
  await interceptDaemonPost(page, '/api/playbooks', (route) => {
    creationCount += 1;
    return route.fallback();
  });
  await page.goto('/triggers');
  await page.getByRole('tab', { name: 'Playbooks' }).click();
  await page.getByRole('button', { name: 'New playbook' }).focus();

  await page.keyboard.down('Enter');
  const nameField = page.getByRole('form', { name: 'New playbook' }).getByLabel('Name');
  await expect(nameField).toBeFocused();
  await holdOnAndRelease(page);

  await expect(nameField).toBeFocused();
  expect(creationCount).toBe(0);
});

test('a held Enter in a single-line field submits once', async ({ page, request }) => {
  await serveOnlyNewProject(page, request);
  let creationCount = 0;
  await interceptDaemonPost(page, '/api/playbooks', (route) => {
    creationCount += 1;
    return fulfillWithJson(route, 500, { error: 'internal' });
  });
  await page.goto('/triggers');
  await page.getByRole('tab', { name: 'Playbooks' }).click();
  await page.getByRole('button', { name: 'New playbook' }).click();
  const form = page.getByRole('form', { name: 'New playbook' });
  await form.getByLabel('Name').focus();

  await page.keyboard.down('Enter');
  await expect(form.getByTestId('create-playbook-error')).toBeVisible();
  await holdOnAndRelease(page);

  await expect(form.getByTestId('create-playbook-error')).toBeVisible();
  expect(creationCount).toBe(1);
});

test('a held Enter keeps adding lines to a textarea', async ({ page }) => {
  await signInAsAdmin(page);
  await page.goto('/new');
  const prompt = page.getByTestId('new-session-prompt');
  await prompt.focus();

  await page.keyboard.down('Enter');
  await holdOnAndRelease(page);

  await expect(prompt).toHaveValue('\n\n\n');
});

test('a held Enter keeps stepping the children cap', async ({ page }) => {
  await signInAsAdmin(page);
  await page.goto('/new?mode=manager');
  const cap = page.getByTestId('manager-children-cap');
  await cap.fill('2');
  await page.getByRole('button', { name: 'Increase children cap' }).focus();

  await page.keyboard.down('Enter');
  await holdOnAndRelease(page);

  await expect(cap).toHaveValue('5');
});
