import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { adminHeaders, api, interceptDaemonGet, proxyDaemonSocket,signInAsAdmin, uniqueName, useFakeSessions, waitForManagerProfile } from './support/daemon';
import { tabTo } from './support/keyboard';

const fakeSessions = useFakeSessions();
const QUESTION = 'Which zorbulax channel do we publish first?';

test.use({ viewport: { width: 1200, height: 900 } });

/** Opens a manager whose child waits on a question, with the profile answer held back until `answerProfile` is called. */
async function openWithLateProfile(page: Page, request: APIRequestContext) {
  await signInAsAdmin(page);
  const socket = await proxyDaemonSocket(page);
  const longMission = Array.from({ length: 12 }, (_, index) => `Step ${index + 1} of the quenthira launch.`).join('\n\n');
  const manager = await fakeSessions.create(request, { name: uniqueName('Lead'), manager: { pulseSeconds: 3600, childrenCap: 3, mission: longMission } });
  const name = uniqueName('Worker');
  const child = await fakeSessions.create(request, { name, parentId: manager.id });
  await child.hooks.announceIdle();

  let answerProfile = () => {};
  const isProfileReleased = new Promise<void>((resolve) => (answerProfile = resolve));
  await interceptDaemonGet(page, `/api/managers/${manager.id}`, async (route) => {
    await isProfileReleased;
    await route.continue();
  });

  await page.goto(`/manager/${manager.id}`);
  const row = page.getByTestId(`manager-dashboard-child-${child.id}`);
  await expect(row.getByTestId('state-chip')).toBeVisible();
  await socket.pushToPage({ type: 'session.working_state', state: { sessionId: child.id, updatedAt: new Date().toISOString(), plan: [], todo: [], remaining: [], questionsForHuman: [QUESTION], internalQuestions: [], blockers: [] } });
  const questionLine = row.getByRole('group', { name: `${name}: ${QUESTION}` });
  return { managerId: manager.id, questionLine, answerProfile };
}

/** Focuses the line in a window tall enough that nothing scrolls, and returns where the line sits. */
async function focusLineInATallWindow(page: Page, line: Locator) {
  await page.setViewportSize({ width: 1200, height: 2400 });
  await tabTo(page, line);
  return (await line.boundingBox())!;
}

test('a child line focused by keyboard stays in view when the profile answers late', async ({ page, request }) => {
  const { questionLine, answerProfile } = await openWithLateProfile(page, request);
  await tabTo(page, questionLine);
  await expect(questionLine).toBeInViewport({ ratio: 1 });

  answerProfile();
  await waitForManagerProfile(page);

  await expect(questionLine).toBeFocused();
  await expect(questionLine).toBeInViewport({ ratio: 1 });
});

test('a late profile does not pull the reader back to a focused line they scrolled away from', async ({ page, request }) => {
  const { questionLine, answerProfile } = await openWithLateProfile(page, request);
  await page.setViewportSize({ width: 1200, height: 400 });
  await tabTo(page, questionLine);
  const outlet = page.getByTestId('app-outlet');
  await outlet.evaluate((element) => (element.scrollTop = 0));
  await expect(questionLine).not.toBeInViewport();

  answerProfile();
  await waitForManagerProfile(page);

  expect(await outlet.evaluate((element) => element.scrollTop)).toBe(0);
  await expect(questionLine).not.toBeInViewport();
});

test('a focused child line stays in view when the manager rewrites its own profile and the profile grows', async ({ page, request }) => {
  const { managerId, questionLine, answerProfile } = await openWithLateProfile(page, request);
  answerProfile();
  await waitForManagerProfile(page);
  const lineBox = await focusLineInATallWindow(page, questionLine);
  await page.setViewportSize({ width: 1200, height: Math.ceil(lineBox.y + lineBox.height) + 20 });
  await expect(questionLine).toBeInViewport({ ratio: 1 });

  const pulseActions = Array.from({ length: 12 }, (_, index) => `Check the quenthira queue ${index + 1}`);
  await request.patch(`${api}/api/managers/${managerId}`, { headers: adminHeaders, data: { pulseActions } });
  await expect(page.getByRole('textbox', { name: 'Pulse action 12' })).toBeAttached();

  await expect(questionLine).toBeFocused();
  await expect(questionLine).toBeInViewport({ ratio: 1 });
});

test('a profile update that moves nothing leaves a half-hidden focused line where it is', async ({ page, request }) => {
  const { managerId, questionLine, answerProfile } = await openWithLateProfile(page, request);
  answerProfile();
  await waitForManagerProfile(page);
  const lineBox = await focusLineInATallWindow(page, questionLine);
  await page.setViewportSize({ width: 1200, height: Math.round(lineBox.y + lineBox.height / 2) });
  const outlet = page.getByTestId('app-outlet');
  const scrollBefore = await outlet.evaluate((element) => element.scrollTop);

  await request.patch(`${api}/api/managers/${managerId}`, { headers: adminHeaders, data: { expertise: 'Quenthira releases' } });
  await expect(page.getByRole('textbox', { name: 'Expertise' })).toHaveValue('Quenthira releases');

  expect(await outlet.evaluate((element) => element.scrollTop)).toBe(scrollBefore);
});
