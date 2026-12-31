import type { APIRequestContext, Page } from '@playwright/test';
import { adminHeaders, api, fulfillWithJson, interceptDaemonGet, uniqueName } from './daemon';

export async function createProject(request: APIRequestContext) {
  const created = await request.post(`${api}/api/projects`, { headers: adminHeaders, data: { name: uniqueName('Project') } });
  return (await created.json()) as { id: string; name: string };
}

/** Creates a project and serves it as the only one, so the screens that pick the first project pick it. */
export async function serveOnlyNewProject(page: Page, request: APIRequestContext) {
  const project = await createProject(request);
  await interceptDaemonGet(page, '/api/projects', (route) => fulfillWithJson(route, 200, { items: [project], total: 1, limit: 200, offset: 0 }));
  return project;
}
