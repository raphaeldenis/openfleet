import { expect, test } from '@playwright/test';
import { signInAsAdmin, uniqueName, useFakeSessions } from './support/daemon';

const fakeSessions = useFakeSessions();
const VIEWPORT = { width: 1200, height: 900 };

for (const theme of ['light', 'dark'] as const) {
  test.describe(`${theme} theme`, () => {
    test.use({ viewport: VIEWPORT });

    test(`design QA: pulse, children cap and model share one row and the live dashboard stays above the fold at 1200 (${theme})`, async ({ page, request }, testInfo) => {
      await signInAsAdmin(page, { theme });
      const manager = await fakeSessions.create(request, { name: uniqueName('Lead'), manager: { pulseSeconds: 3600, childrenCap: 2, mission: 'Ship the base' } });

      await page.goto(`/manager/${manager.id}`);
      const row = page.getByRole('group', { name: 'Pulse, children cap and model' });
      await expect(row).toBeVisible();

      const tops = await Promise.all(
        [row.getByRole('spinbutton', { name: 'Pulse cadence' }), row.getByRole('spinbutton', { name: 'Children cap' }), row.getByRole('combobox', { name: 'Requested model' })].map(
          async (control) => Math.round((await control.boundingBox())!.y),
        ),
      );
      expect(new Set(tops).size).toBe(1);

      const liveControls = page.getByTestId('manager-dashboard-live');
      const middles = await Promise.all(
        ['manager-dashboard-cap', 'manager-dashboard-countdown', 'manager-dashboard-pause', 'manager-dashboard-pulse', 'manager-dashboard-terminal', 'manager-dashboard-write-handoff'].map(async (testId) => {
          const box = (await liveControls.getByTestId(testId).boundingBox())!;
          return box.y + box.height / 2;
        }),
      );
      const rowSpread = Math.max(...middles) - Math.min(...middles);
      expect(rowSpread, 'the live controls stay on one row').toBeLessThan(24);

      const stripBoxStyle = await liveControls.evaluate((element) => {
        const { borderTopWidth, borderBottomWidth, borderLeftWidth, borderTopLeftRadius, backgroundColor } = getComputedStyle(element);
        return { borderTopWidth, borderBottomWidth, borderLeftWidth, borderTopLeftRadius, backgroundColor };
      });
      expect(stripBoxStyle, 'the live controls read as part of the header, not as a box').toEqual({
        borderTopWidth: '0px', borderBottomWidth: '0px', borderLeftWidth: '0px', borderTopLeftRadius: '0px', backgroundColor: 'rgba(0, 0, 0, 0)',
      });
      const headerLeft = (await page.getByTestId('manager-dashboard').boundingBox())!.x;
      const firstControlLeft = (await liveControls.getByText('manager', { exact: true }).boundingBox())!.x;
      expect(firstControlLeft).toBe(headerLeft);

      const pulseNow = await page.getByTestId('manager-dashboard-pulse').boundingBox();
      expect(pulseNow!.y + pulseNow!.height).toBeLessThanOrEqual(VIEWPORT.height);
      const childrenCard = await page.getByRole('heading', { name: 'Children' }).or(page.getByText('Children', { exact: true }).first()).first().boundingBox();
      expect(childrenCard!.y).toBeLessThanOrEqual(VIEWPORT.height);
      await page.screenshot({ path: testInfo.outputPath(`manager-profile-layout-${theme}.png`) });
    });

    test(`design QA: an unknown manager says Manager not found and the right panel does not ask to select a session (${theme})`, async ({ page }) => {
      await signInAsAdmin(page, { theme });

      await page.goto('/manager/does-not-exist');

      await expect(page.getByText('Manager not found')).toBeVisible();
      await expect(page.getByText('Select a session or a manager to see its details.')).toHaveCount(0);
    });
  });
}
