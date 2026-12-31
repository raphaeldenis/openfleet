import { expect, test } from '@playwright/test';
import { resolveTokenColor } from './support/colors';
import { signInAsAdmin, uniqueName, useFakeSessions } from './support/daemon';

const fakeSessions = useFakeSessions();

test('a manager card draws its buttons compact and marks a failed pause with a cross', async ({ page, request }) => {
  await signInAsAdmin(page);
  const { id } = await fakeSessions.create(request, { name: uniqueName('Lead'), manager: { pulseSeconds: 3600, childrenCap: 2, mission: 'Ship' } });
  await page.route(`**/api/managers/${id}`, (route) => (route.request().method() === 'PATCH' ? route.abort() : route.continue()));
  await page.goto('/settings');
  const card = page.getByTestId(`manager-${id}-card`);

  for (const testId of [`manager-${id}-pulse`, `manager-${id}-pause`]) {
    await expect(card.getByTestId(testId)).toHaveCSS('height', '24px');
    await expect(card.getByTestId(testId)).toHaveCSS('font-size', '11px');
  }

  await card.getByTestId(`manager-${id}-pause`).click();

  const failure = card.getByRole('alert');
  await expect(failure).toContainText('✕');
  await expect(failure.getByText('The pulses were not changed')).toHaveCSS('color', await resolveTokenColor(page, '--fg'));
  await expect(failure.getByText('✕')).toHaveCSS('color', await resolveTokenColor(page, '--state-error'));
  await failure.screenshot({ path: test.info().outputPath('card-pause-failure.png') });
  await card.screenshot({ path: test.info().outputPath('card.png') });
});
