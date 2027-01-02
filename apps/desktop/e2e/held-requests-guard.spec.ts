import { expect, test, type Page } from '@playwright/test';
import { interceptDaemonPost, signInAsAdmin } from './support/daemon';
import { holdRequests, interceptFromTheFirstLoad } from './support/inFlightFocus';

const ANY_REQUEST = { method: 'GET', path: /^\/api\// } as const;
const REFUSAL = 'before the page loads';

const interceptAnyPost = (page: Page) => interceptDaemonPost(page, '/api/sessions', (route) => route.fallback());

test.beforeEach(async ({ page }) => {
  await signInAsAdmin(page);
});

test('holding a request is refused on a page that is not intercepted before it loads', async ({ page }) => {
  await expect(holdRequests(page, ANY_REQUEST)).rejects.toThrow('call interceptFromTheFirstLoad(page) before the page loads');
});

test('interception is refused on a page that has already loaded', async ({ page }) => {
  await page.goto('/');

  await expect(interceptFromTheFirstLoad(page)).rejects.toThrow(REFUSAL);
});

test('a first route set after the page loads is refused', async ({ page }) => {
  await page.goto('/');

  expect(() => page.route('**/*', (route) => route.fallback())).toThrow(REFUSAL);
});

test('a page opened later in the context refuses a late first route too', async ({ context }) => {
  const otherPage = await context.newPage();
  await otherPage.goto('/');

  expect(() => otherPage.route('**/*', (route) => route.fallback())).toThrow(REFUSAL);
});

test('a page intercepted from its first load takes later routes until unrouteAll', async ({ page }) => {
  await interceptFromTheFirstLoad(page);
  await page.goto('/');
  await interceptAnyPost(page);

  await page.unrouteAll();

  await expect(holdRequests(page, ANY_REQUEST)).rejects.toThrow(REFUSAL);
});
