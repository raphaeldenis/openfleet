import { expect, test } from '@playwright/test';
import { adminHeaders, api, fulfillWithJson, interceptDaemonGet, signInAsAdmin, uniqueName } from './support/daemon';

const UNBROKEN_VALUE = `release_${'candidate_'.repeat(8)}report`;

test('the detail of a playbook is whole at 1280px wide with the right panel open', async ({ page, request }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const project = await (await request.post(`${api}/api/projects`, { headers: adminHeaders, data: { name: uniqueName('Fits') } })).json();
  await interceptDaemonGet(page, '/api/projects', (route) => fulfillWithJson(route, 200, { items: [project], total: 1, limit: 200, offset: 0 }));
  const name = uniqueName(UNBROKEN_VALUE);
  const created = await request.post(`${api}/api/playbooks`, {
    headers: adminHeaders,
    data: { projectId: project.id, name, cells: [{ id: 'approve', kind: 'manual', label: UNBROKEN_VALUE, prompt: 'Approve the release.' }] },
  });
  expect(created.ok(), await created.text()).toBe(true);
  await signInAsAdmin(page, { rightPanel: 'open' });
  await page.goto('/triggers');
  await page.getByRole('tab', { name: 'Playbooks' }).click();
  await page.getByRole('button', { name }).click();
  const detail = page.getByTestId('playbook-detail');
  await expect(detail.getByRole('heading', { name: 'Versions' })).toBeVisible();

  const clippedTexts = await detail.evaluate((pane) => {
    const panelLeft = pane.ownerDocument.querySelector('[data-testid="right-panel"]')!.getBoundingClientRect().left;
    const visibleRight = Math.min(pane.getBoundingClientRect().right, panelLeft);
    return Array.from(pane.querySelectorAll('h2, h3, h4, p, span, button, code, li'))
      .filter((element) => element.getBoundingClientRect().right > visibleRight + 0.5)
      .map((element) => element.textContent!.trim().slice(0, 40));
  });
  await page.screenshot({ path: test.info().outputPath('playbook-detail-1280.png') });
  expect(clippedTexts).toEqual([]);
  expect(await detail.evaluate((pane) => pane.scrollWidth - pane.clientWidth)).toBe(0);
});
