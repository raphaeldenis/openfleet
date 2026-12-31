import { expect, test, type Locator, type Page } from '@playwright/test';
import { measureContrastRatio, resolveTokenColor } from './support/colors';
import { adminHeaders, api, signInAsAdmin, uniqueName } from './support/daemon';

const MINIMUM_TEXT_CONTRAST = 4.5;

const plainButtons: ReadonlyArray<{ screen: string; path: string; button: (page: Page) => Locator }> = [
  { screen: 'Audit', path: '/audit', button: (page) => page.getByRole('button', { name: 'Export CSV' }) },
  { screen: 'Toolkit', path: '/toolkit', button: (page) => page.getByRole('button', { name: 'View calls →' }).first() },
  { screen: 'Triggers', path: '/triggers', button: (page) => page.getByRole('button', { name: 'New trigger' }) },
];

for (const theme of ['light', 'dark'] as const) {
  for (const { screen, path, button } of plainButtons) {
    test(`a ${screen} button with no variant takes the colours of the ${theme} theme`, async ({ page, request }) => {
      await request.post(`${api}/api/projects`, { headers: adminHeaders, data: { name: uniqueName('Buttons') } });
      await signInAsAdmin(page, { theme });
      await page.goto(path);
      const plainButton = button(page);
      await expect(plainButton).toBeVisible();

      await expect(plainButton).toHaveCSS('background-color', await resolveTokenColor(page, '--panel'));
      await expect(plainButton).toHaveCSS('color', await resolveTokenColor(page, '--fg'));
      await plainButton.evaluate((element) => element.setAttribute('data-measured', ''));
      expect(await measureContrastRatio(page, '[data-measured]')).toBeGreaterThanOrEqual(MINIMUM_TEXT_CONTRAST);
    });
  }
}
