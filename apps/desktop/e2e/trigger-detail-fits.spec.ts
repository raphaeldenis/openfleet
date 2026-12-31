import { expect, test } from '@playwright/test';
import { adminHeaders, api, fulfillWithJson, interceptDaemonGet, signInAsAdmin, uniqueName } from './support/daemon';

for (const width of [1280, 1440]) {
  test(`the detail of a trigger is whole at ${width}px wide with the right panel open`, async ({ page, request }) => {
    await page.setViewportSize({ width, height: 800 });
    const project = await (await request.post(`${api}/api/projects`, { headers: adminHeaders, data: { name: uniqueName('Fits') } })).json();
    await interceptDaemonGet(page, '/api/projects', (route) => fulfillWithJson(route, 200, { items: [project], total: 1, limit: 200, offset: 0 }));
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

    const clippedTexts = await detail.evaluate((pane) => {
      const paneBox = pane.getBoundingClientRect();
      const visibleRight = Math.min(paneBox.right, pane.ownerDocument.querySelector('[data-testid="right-panel"]')!.getBoundingClientRect().left);
      return Array.from(pane.querySelectorAll('h2, h3, p, dt, dd, button, code, li'))
        .filter((element) => element.getBoundingClientRect().right > visibleRight + 0.5)
        .map((element) => element.textContent!.trim().slice(0, 40));
    });
    await page.screenshot({ path: test.info().outputPath(`trigger-detail-${width}.png`) });
    expect(clippedTexts).toEqual([]);
    expect(await detail.evaluate((pane) => pane.scrollWidth - pane.clientWidth)).toBe(0);
  });
}
