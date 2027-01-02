import { expect, test } from '@playwright/test';
import { holdRequests, interceptFromTheFirstLoad } from './support/inFlightFocus';

const ANY_REQUEST = { method: 'GET', path: /^\/api\// } as const;

test('holding a request is refused on a page that is not intercepted before it loads', async ({ page }) => {
  await expect(holdRequests(page, ANY_REQUEST)).rejects.toThrow('call interceptFromTheFirstLoad(page) before the page loads');
});

test('interception is refused on a page that has already loaded', async ({ page }) => {
  await page.goto('/');

  await expect(interceptFromTheFirstLoad(page)).rejects.toThrow('before the page loads');
});
