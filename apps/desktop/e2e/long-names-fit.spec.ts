import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { adminHeaders, api, fulfillWithJson, interceptDaemonGet, signInAsAdmin, uniqueName, useFakeSessions } from './support/daemon';

const fakeSessions = useFakeSessions();
const UNBROKEN_NAME = `release_${'candidate_'.repeat(12)}`;

async function createProjectAlone(page: Page, request: APIRequestContext) {
  const project = await (await request.post(`${api}/api/projects`, { headers: adminHeaders, data: { name: uniqueName('Fits') } })).json();
  await interceptDaemonGet(page, '/api/projects', (route) => fulfillWithJson(route, 200, { items: [project], total: 1, limit: 200, offset: 0 }));
  return project as { id: string };
}

async function createPlaybook(request: APIRequestContext, projectId: string, name: string) {
  const created = await request.post(`${api}/api/playbooks`, {
    headers: adminHeaders,
    data: { projectId, name, cells: [{ id: 'approve', kind: 'manual', label: 'Approve', prompt: 'Approve the release.' }] },
  });
  expect(created.ok(), await created.text()).toBe(true);
  return (await created.json()) as { id: string };
}

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
});

test('a playbook with a very long name stays on one truncated line of the list', async ({ page, request }) => {
  const project = await createProjectAlone(page, request);
  const longName = uniqueName(UNBROKEN_NAME);
  const shortName = uniqueName('Short');
  await createPlaybook(request, project.id, longName);
  await createPlaybook(request, project.id, shortName);
  await signInAsAdmin(page);
  await page.goto('/triggers');
  await page.getByRole('tab', { name: 'Playbooks' }).click();

  const list = page.getByRole('navigation', { name: 'Playbooks' });
  const longRow = list.getByRole('button', { name: longName });
  const shortRow = list.getByRole('button', { name: shortName });
  await expect(longRow).toBeVisible();

  await page.screenshot({ path: test.info().outputPath('playbook-list-1280.png') });
  expect(await list.evaluate((element) => element.scrollWidth - element.clientWidth)).toBe(0);
  expect((await longRow.boundingBox())!.height).toBe((await shortRow.boundingBox())!.height);
});

test('the edit form of a trigger stays inside its pane when names are very long', async ({ page, request }) => {
  const project = await createProjectAlone(page, request);
  const playbook = await createPlaybook(request, project.id, uniqueName(UNBROKEN_NAME));
  const managerName = uniqueName(UNBROKEN_NAME);
  const manager = await fakeSessions.create(request, { name: managerName, projectId: project.id, manager: { pulseSeconds: 3600, childrenCap: 1, mission: 'Govern' } });
  const title = uniqueName('Nightly release');
  const created = await request.post(`${api}/api/triggers`, {
    headers: adminHeaders,
    data: { projectId: project.id, ownerManagerId: manager.id, title, when: { source: 'cron', expression: '0 2 * * 1-5' }, run: { kind: 'run_playbook', playbookId: playbook.id } },
  });
  expect(created.ok(), await created.text()).toBe(true);
  await signInAsAdmin(page, { rightPanel: 'open' });
  await page.goto('/triggers');
  await page.getByRole('button', { name: title }).click();
  const detail = page.getByTestId('trigger-detail');
  await detail.getByRole('button', { name: 'Edit', exact: true }).click();
  const form = page.getByRole('form', { name: 'Edit trigger' });
  await expect(form.getByRole('combobox', { name: 'Playbook' })).toBeVisible();
  await expect(form.getByRole('combobox', { name: 'Owner' })).toContainText(managerName);

  const overflowingFields = await detail.evaluate((pane) => {
    const panelLeft = pane.ownerDocument.querySelector('[data-testid="right-panel"]')!.getBoundingClientRect().left;
    const visibleRight = Math.min(pane.getBoundingClientRect().right, panelLeft);
    return Array.from(pane.querySelectorAll('select, input, textarea, fieldset'))
      .filter((element) => element.getBoundingClientRect().right > visibleRight + 0.5)
      .map((element) => element.closest('label')?.firstChild?.textContent?.trim() ?? element.tagName);
  });
  await page.screenshot({ path: test.info().outputPath('trigger-edit-1280.png') });
  expect(overflowingFields).toEqual([]);
  expect(await detail.evaluate((pane) => pane.scrollWidth - pane.clientWidth)).toBe(0);
});
