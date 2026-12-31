import { expect, test } from '@playwright/test';
import { fulfillWithJson, interceptDaemonPost, signInAsAdmin, uniqueName, useFakeSessions } from './support/daemon';

const fakeSessions = useFakeSessions();

test('a held Enter sends one pulse, and a second press sends another', async ({ page, request }) => {
  const manager = await fakeSessions.create(request, { name: uniqueName('Held'), manager: { pulseSeconds: 3600, childrenCap: 1, mission: 'Govern' } });
  let pulseCount = 0;
  await interceptDaemonPost(page, `/api/managers/${manager.id}/pulse`, (route) => {
    pulseCount += 1;
    return fulfillWithJson(route, 200, { pulsed: true });
  });
  await signInAsAdmin(page);
  await page.goto(`/manager/${manager.id}`);
  const pulseButton = page.getByRole('main').getByRole('button', { name: 'Pulse now' });
  await pulseButton.focus();

  await page.keyboard.down('Enter');
  await expect.poll(() => pulseCount).toBe(1);
  await expect(pulseButton).not.toHaveAttribute('aria-disabled', 'true');
  // Pressing a key that is already down is what the browser reports as its auto-repeat.
  await page.keyboard.down('Enter');
  await page.keyboard.down('Enter');
  await page.keyboard.up('Enter');

  await expect(pulseButton).not.toHaveAttribute('aria-disabled', 'true');
  expect(pulseCount).toBe(1);

  await page.keyboard.press('Enter');

  await expect.poll(() => pulseCount).toBe(2);
});
