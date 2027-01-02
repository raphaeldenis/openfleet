import { expect, test } from '@playwright/test';
import { adminHeaders, api } from './support/daemon';

/**
 * The daemon answers the CORS preflight of the app itself, played in a real Chromium. A route on the page makes
 * Playwright answer the preflight in its place, so this spec refuses every route.
 */

const DAEMON_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

test.beforeEach(({ page, context }) => {
  const refuseRoute = () => {
    throw new Error('daemon-cors-preflight.spec.ts takes no route: Playwright would answer the preflight in place of the daemon');
  };
  page.route = refuseRoute;
  context.route = refuseRoute;
});

/** Every header the app sends to the daemon. */
const APP_HEADERS = { ...adminHeaders, 'content-type': 'application/json', 'x-human-proof': 'probe' };

test('the daemon lets the app send every method with its headers', async ({ page }) => {
  await page.goto('/');

  const statuses = await page.evaluate(
    ({ url, headers, methods }) => Promise.all(methods.map(async (method) => (await fetch(url, { method, headers })).status)),
    { url: `${api}/api/cors-preflight-probe`, headers: APP_HEADERS, methods: DAEMON_METHODS },
  );

  expect(statuses).toEqual(DAEMON_METHODS.map(() => 404));
});
