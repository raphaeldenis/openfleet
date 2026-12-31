import { expect, type APIRequestContext, type Page } from '@playwright/test';
import { exitFakeCli, sessionStateLabel, signInAsAdmin, uniqueName, type useFakeSessions } from './daemon';

export interface ClosedSessionToOpen {
  fakeSessions: ReturnType<typeof useFakeSessions>;
  namePrefix: string;
  route?: 'session' | 'manager';
  directory?: string;
  manager?: { pulseSeconds: number; childrenCap: number; mission: string };
}

/** Opens a session on screen with the right panel open, then lets its CLI exit cleanly. Returns its name. */
export async function openClosedSession(page: Page, request: APIRequestContext, { fakeSessions, namePrefix, route = 'session', directory, manager }: ClosedSessionToOpen): Promise<string> {
  const name = uniqueName(namePrefix);
  const session = await fakeSessions.create(request, { name, directory, manager });
  await signInAsAdmin(page, { rightPanel: 'open' });
  await session.hooks.announceIdle();
  await page.goto(`/${route}/${session.id}`);
  await expect(sessionStateLabel(page)).toHaveText('idle');
  await exitFakeCli(request, session.id, { code: 0 });
  await expect(sessionStateLabel(page)).toHaveText('closed · exit 0');
  return name;
}
