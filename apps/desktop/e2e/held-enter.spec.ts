import { expect, test, type Page } from '@playwright/test';
import { adminHeaders, api, fulfillWithJson, interceptDaemonGet, interceptDaemonPost, signInAsAdmin, uniqueName, useFakeSessions } from './support/daemon';
import { serveOnlyNewProject } from './support/projects';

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

/** Sends the auto-repeat of an Enter that is still down, then releases it. */
async function holdOnAndRelease(page: Page) {
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');
}

test('a held Enter on the Edit of a trigger opens the form without saving, so the trigger stays armed', async ({ page, request }) => {
  const project = await serveOnlyNewProject(page, request);
  await signInAsAdmin(page);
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
  await signInAsAdmin(page);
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
  await signInAsAdmin(page);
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

test('a held Enter on the Edit of a table cell opens the editor without adding lines to the draft', async ({ page }) => {
  await signInAsAdmin(page);
  const project = { id: 'held-project', name: 'Held', directory: '/tmp', createdAt: '2026-10-06T08:00:00Z' };
  const store = { id: 'held-store', projectId: project.id, displayName: 'Held', createdAt: project.createdAt, updatedAt: project.createdAt };
  const columns = [{ id: 'details', storeId: store.id, displayName: 'Details', columnType: 'text', format: 'longText', sortOrder: 0, options: null }];
  const row = { id: 'held-row', storeId: store.id, createdAt: store.createdAt, updatedAt: store.updatedAt, data: { details: 'Original' } };
  const paged = (items: unknown[]) => ({ items, total: items.length, limit: 1000, offset: 0 });
  await interceptDaemonGet(page, '/api/projects', (route) => fulfillWithJson(route, 200, paged([project])));
  await interceptDaemonGet(page, '/api/data-stores', (route) => fulfillWithJson(route, 200, paged([store])));
  await interceptDaemonGet(page, `/api/data-stores/${store.id}`, (route) => fulfillWithJson(route, 200, { ...store, columns }));
  await interceptDaemonGet(page, `/api/data-stores/${store.id}/rows`, (route) => fulfillWithJson(route, 200, paged([row])));
  await interceptDaemonGet(page, `/api/data-stores/${store.id}/views`, (route) => fulfillWithJson(route, 200, { items: [] }));
  await interceptDaemonGet(page, `/api/data-stores/${store.id}/rows/${row.id}/changes`, (route) => fulfillWithJson(route, 200, paged([])));
  await page.goto(`/tables?projectId=${project.id}`);
  await page.getByTestId(`grid-row-${row.id}`).focus();
  await page.keyboard.press('Enter');
  await page.getByRole('region', { name: 'Row details' }).getByRole('button', { name: 'Edit Details' }).focus();

  await page.keyboard.down('Enter');
  const draft = page.getByRole('dialog', { name: /Edit Details/ }).getByLabel('Details', { exact: true });
  await expect(draft).toBeFocused();
  await expect(draft).toHaveValue('Original');
  await holdOnAndRelease(page);

  await expect(draft).toHaveValue('Original');

  await page.keyboard.press('Enter');

  await expect(draft).toHaveValue(/\n/);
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
