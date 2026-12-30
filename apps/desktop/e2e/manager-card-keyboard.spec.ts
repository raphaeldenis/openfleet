import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { measureContrastRatio, resolveTokenColor } from './support/colors';
import { adminHeaders, api, signInAsAdmin, uniqueName, useFakeSessions } from './support/daemon';
import { tabTo } from './support/keyboard';

const fakeSessions = useFakeSessions();

async function managerWithAPinnedMissionNote(request: APIRequestContext): Promise<{ managerId: string; projectName: string }> {
  const projectName = uniqueName('Focus ring');
  const project = await (await request.post(`${api}/api/projects`, { headers: adminHeaders, data: { name: projectName } })).json();
  const manager = await fakeSessions.create(request, { name: uniqueName('Lead'), projectId: project.id, manager: { pulseSeconds: 3600, childrenCap: 2, mission: 'Keep the fleet tidy' } });
  const note = await (await request.post(`${api}/api/notes`, { headers: adminHeaders, data: { projectId: project.id, title: 'Mission', bodyMd: 'Ship it' } })).json();
  const linked = await request.patch(`${api}/api/managers/${manager.id}`, { headers: adminHeaders, data: { missionNoteId: note.id, pinMissionNote: true } });
  expect(linked.ok()).toBe(true);
  return { managerId: manager.id, projectName };
}

/** Settings holds no terminal, which would keep the Tab key to itself. */
async function openSidebarWithAManager(page: Page, request: APIRequestContext) {
  await signInAsAdmin(page);
  const { managerId, projectName } = await managerWithAPinnedMissionNote(request);
  await page.goto('/settings');
  const sidebar = page.getByTestId('app-nav');
  return {
    missionNoteLink: sidebar.getByTestId(`manager-${managerId}-mission-note-link`),
    pinnedBadge: sidebar.getByTestId(`manager-${managerId}-mission-note-pinned`),
    projectLink: sidebar.getByRole('link', { name: `⌂ ${projectName}` }),
    missionNoteLinkSelector: `[data-testid="app-nav"] [data-testid="manager-${managerId}-mission-note-link"]`,
  };
}

const RINGED_LINKS = [
  { linkName: 'mission note link of a manager card', link: 'missionNoteLink' },
  { linkName: 'project link of the sidebar', link: 'projectLink' },
] as const;

for (const { linkName, link } of RINGED_LINKS) {
  test(`the ${linkName} shows a 2px accent ring at 2px offset when the user tabs to it`, async ({ page, request }) => {
    const target = (await openSidebarWithAManager(page, request))[link];

    await tabTo(page, target);

    await expect(target).toHaveCSS('outline-style', 'solid');
    await expect(target).toHaveCSS('outline-width', '2px');
    await expect(target).toHaveCSS('outline-offset', '2px');
    await expect(target).toHaveCSS('outline-color', await resolveTokenColor(page, '--accent'));
  });

  test(`the ${linkName} shows no ring when the user clicks it`, async ({ page, request }) => {
    const target = (await openSidebarWithAManager(page, request))[link];

    await target.click();

    await expect(target).toBeFocused();
    await expect(target).toHaveCSS('outline-style', 'none');
  });
}

test('the "pinned" badge of a manager card is drawn with a thin rounded border', async ({ page, request }) => {
  const { pinnedBadge } = await openSidebarWithAManager(page, request);

  await expect(pinnedBadge).toHaveCSS('border-style', 'solid');
  await expect(pinnedBadge).toHaveCSS('border-width', '1px');
  await expect(pinnedBadge).toHaveCSS('border-color', await resolveTokenColor(page, '--line-2'));
  await expect(pinnedBadge).toHaveCSS('border-radius', '4px');
});

test('a manager card link reads with more contrast on the sidebar than the plain accent colour', async ({ page, request }) => {
  const { missionNoteLink, missionNoteLinkSelector } = await openSidebarWithAManager(page, request);
  await expect(missionNoteLink).toBeVisible();

  const linkContrast = await measureContrastRatio(page, missionNoteLinkSelector);
  const accentContrast = await measureContrastRatio(page, missionNoteLinkSelector, { textColor: await resolveTokenColor(page, '--accent') });

  expect(linkContrast).toBeGreaterThan(accentContrast + 0.3);
});
