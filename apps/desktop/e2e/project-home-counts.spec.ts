import { expect, test, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { adminHeaders, api, signInAsAdmin } from './support/daemon';
import { holdRequests, interceptFromTheFirstLoad } from './support/inFlightFocus';

const TOTALS_REQUEST_PATHS = [/^\/api\/notes$/, /^\/api\/data-stores$/, /^\/api\/projects\/[^/]+\/handoffs$/];

/** The distance from the top of the count tiles to the top of the card that follows them. */
async function offsetOfWhatFollowsTheCounts(page: Page): Promise<number> {
  const countsBox = (await page.getByRole('group', { name: 'Counts' }).boundingBox())!;
  const nextCardBox = (await page.getByRole('region', { name: 'Docs folder' }).boundingBox())!;
  return nextCardBox.y - countsBox.y;
}

test('what follows the count tiles of the project home stays in place when the totals arrive', async ({ page, request }) => {
  await signInAsAdmin(page);
  const project = await (await request.post(`${api}/api/projects`, { headers: adminHeaders, data: { name: `Counts ${randomUUID().slice(0, 8)}` } })).json();
  await interceptFromTheFirstLoad(page);
  const holds = await Promise.all(TOTALS_REQUEST_PATHS.map((path) => holdRequests(page, { method: 'GET', path })));

  await page.goto(`/project/${project.id}`);

  const tiles = page.getByRole('group', { name: 'Counts' }).getByRole('link');
  await expect(tiles).toHaveText(['Notes…', 'Tables…', 'Handoffs…']);
  const offsetWhileLoading = await offsetOfWhatFollowsTheCounts(page);

  holds.forEach((hold) => hold.release());

  await expect(tiles).toHaveText(['Notes0', 'Tables0', 'Handoffs0']);
  expect(await offsetOfWhatFollowsTheCounts(page)).toBe(offsetWhileLoading);});
