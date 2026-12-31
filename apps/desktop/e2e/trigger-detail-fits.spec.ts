import { expect, test } from '@playwright/test';
import { adminHeaders, api, signInAsAdmin, uniqueName } from './support/daemon';
import { expectPaneWhole } from './support/fitting';
import { serveOnlyNewProject } from './support/projects';

for (const width of [1280, 1440]) {
  test(`the detail of a trigger is whole at ${width}px wide with the right panel open`, async ({ page, request }) => {
    await page.setViewportSize({ width, height: 800 });
    const project = await serveOnlyNewProject(page, request);
    const title = uniqueName(`Nightly review of release_${'candidate_'.repeat(8)}branch`);
    const created = await request.post(`${api}/api/triggers`, {
      headers: adminHeaders,
      data: {
        projectId: project.id,
        ownerManagerId: null,
        title,
        when: { source: 'cron', expression: '0 2 * * 1-5' },
        run: { kind: 'notify', title: 'Nightly review', message: `Read https://example.test/releases/${'candidate-'.repeat(12)}and report.` },
      },
    });
    expect(created.ok(), await created.text()).toBe(true);
    await signInAsAdmin(page, { rightPanel: 'open' });
    await page.goto('/triggers');
    await page.getByRole('button', { name: title }).click();
    const detail = page.getByTestId('trigger-detail');
    await expect(detail.getByTestId('review-digest')).toBeVisible();

    await expectPaneWhole(detail, { screenshotName: `trigger-detail-${width}.png` });
  });
}
