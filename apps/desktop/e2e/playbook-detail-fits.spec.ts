import { expect, test } from '@playwright/test';
import { adminHeaders, api, signInAsAdmin, uniqueName } from './support/daemon';
import { expectPaneWhole } from './support/fitting';
import { serveOnlyNewProject } from './support/projects';

const UNBROKEN_VALUE = `release_${'candidate_'.repeat(8)}report`;

test('the detail of a playbook is whole at 1280px wide with the right panel open', async ({ page, request }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const project = await serveOnlyNewProject(page, request);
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

  await expectPaneWhole(detail, { screenshotName: 'playbook-detail-1280.png' });
});
