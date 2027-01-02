import { expect, test, type APIRequestContext, type Page, type Route, type TestInfo, type WebSocketRoute } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { DIAGNOSTICS_PATH } from '../../../../packages/shared/src/diagnostics';
import { describeDaemonIssues, describeUnreadableDaemonIssues } from '../../../../scripts/e2e/daemonIssuesReport';
import { E2E_API_ENV } from '../../../../scripts/e2e/e2ePorts';
import { readE2eAdminToken } from '../../../../scripts/e2e/e2eHome';

/**
 * Black-box helpers shared by the screen-family specs. They talk to the daemon the Playwright config boots with
 * OPENFLEET_E2E=1 (fake harness, `fake-output`, `fake-exit` and `fail-next-pulses` routes) on a per-run temp home.
 */
export const api = process.env[E2E_API_ENV]!;
const token = readE2eAdminToken();
export const adminHeaders = { 'content-type': 'application/json', authorization: `Bearer ${token}` };

/** The daemon outlives a spec file and refuses the name of an open session of the same project, so a parallel worker needs its own name. */
export const uniqueName = (prefix: string) => `${prefix} ${randomUUID().slice(0, 8)}`;

const HAS_UNIQUE_SUFFIX = / [0-9a-f]{8}$/;

/** The daemon holds one command policy for all specs: a spec that writes it declares this lock. */
export const COMMAND_POLICY_LOCK = 'command-policy';

const CORS_HEADERS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };

/** The right panel starts as a first launch finds it (closed) unless `rightPanel` stores 'open' or 'closed' as the user's choice. */
export async function signInAsAdmin(page: Page, { theme, rightPanel = 'unchosen' }: { theme?: 'light' | 'dark'; rightPanel?: 'open' | 'closed' | 'unchosen' } = {}): Promise<void> {
  refuseLateFirstRoute(page);
  page.context().on('page', refuseLateFirstRoute);
  await page.addInitScript(([adminToken, apiUrl, chosenTheme, rightPanelChoice]) => {
    localStorage.setItem('openfleet.adminToken', adminToken);
    localStorage.setItem('openfleet.apiUrl', apiUrl);
    if (rightPanelChoice !== 'unchosen') localStorage.setItem('openfleet.rightPanel.open', String(rightPanelChoice === 'open'));
    if (chosenTheme) localStorage.setItem('openfleet.theme', chosenTheme);
  }, [token, api, theme ?? '', rightPanel] as const);
}

const pagesRefusingALateFirstRoute = new WeakSet<Page>();

/**
 * Makes `page.route` throw when the page gets its first route after it loads: a request that follows such a route can
 * leave without reaching it. `unrouteAll` leaves the page with no route, so the next one counts as a first one.
 */
export function refuseLateFirstRoute(page: Page): void {
  if (pagesRefusingALateFirstRoute.has(page)) return;
  pagesRefusingALateFirstRoute.add(page);
  const route = page.route.bind(page);
  const unrouteAll = page.unrouteAll.bind(page);
  let hasRoute = false;
  page.route = (...args) => {
    const isLateFirstRoute = !hasRoute && page.url() !== 'about:blank';
    if (isLateFirstRoute) throw new Error('page.route: call interceptFromTheFirstLoad(page) before the page loads, or the requests that follow this first route can leave unseen');
    hasRoute = true;
    return route(...args);
  };
  page.unrouteAll = (...args) => {
    hasRoute = false;
    return unrouteAll(...args);
  };
}

/** A law of the manager, proposed by the manager and approved by the admin. */
export async function enactLaw(request: APIRequestContext, managerId: string, text: string): Promise<void> {
  await request.post(`${api}/api/managers/${managerId}/fake-propose-law`, { headers: adminHeaders, data: { text, incident: `Incident for ${text}` } });
  const pending = (await (await request.get(`${api}/api/governance/proposals`, { headers: adminHeaders })).json()) as { id: string; payload: { text: string } }[];
  const proposal = pending.find((candidate) => candidate.payload.text === text)!;
  await request.post(`${api}/api/governance/proposals/${proposal.id}/decide`, { headers: adminHeaders, data: { decision: 'approve' } });
}

interface FakeSessionSpec { name: string; emoji?: string; directory?: string; model?: string; permissionMode?: string; projectId?: string; parentId?: string; manager?: { pulseSeconds: number; childrenCap: number; mission: string } }

/** Hooks of a fake session, played the way the Claude CLI would post them. */
export interface SessionHooks {
  announceIdle(): Promise<void>;
  startTurn(): Promise<void>;
  endTurn(): Promise<void>;
  /** Resolves with the behavior the human decided ('allow' | 'deny'), once the gate is decided. */
  requestPermission(toolInput: { command: string }): Promise<string>;
}

/** `name` is the one the daemon holds: the requested name, made unique unless it already is. */
export interface FakeSession { id: string; name: string; hooks: SessionHooks }

/** A hung daemon (the db_stuck case) must not hold every failed test for Playwright's default request timeout. */
const DIAGNOSTICS_TIMEOUT_MS = 2_000;

/** Attaches the degraded issues the daemon reports to a failed test, so a flake under load names the DegradedCode behind the shell's degraded strip. */
async function attachDaemonIssues(request: APIRequestContext, testInfo: TestInfo): Promise<void> {
  const issues = await request
    .get(`${api}${DIAGNOSTICS_PATH}`, { headers: adminHeaders, timeout: DIAGNOSTICS_TIMEOUT_MS })
    .then((response) => response.json())
    .then(describeDaemonIssues)
    .catch(describeUnreadableDaemonIssues);
  if (issues) await testInfo.attach('daemon-issues', { body: issues, contentType: 'text/plain' });
}

/** Creates fake-harness sessions and closes every one of them after each test. */
export function useFakeSessions() {
  const createdIds: string[] = [];

  test.afterEach(async ({ request }, testInfo) => {
    const hasFailed = testInfo.status !== testInfo.expectedStatus;
    try {
      if (hasFailed) await attachDaemonIssues(request, testInfo);
    } finally {
      for (const id of createdIds.splice(0)) await request.post(`${api}/api/sessions/${id}/close`, { headers: adminHeaders });
    }
  });

  return {
    async create(request: APIRequestContext, { name, emoji = '🧪', directory = '/tmp', model, permissionMode, projectId, manager, parentId }: FakeSessionSpec): Promise<FakeSession> {
      // A creation whose answer is lost leaves its session open, and the daemon refuses its name to the next test.
      const sessionName = HAS_UNIQUE_SUFFIX.test(name) ? name : uniqueName(name);
      const created = await request.post(`${api}/api/sessions`, { headers: adminHeaders, data: { directory, name: sessionName, emoji, harness: 'fake', ...(parentId ? { parentId, role: 'DEV' } : {}), ...(model ? { model } : {}), ...(permissionMode ? { permissionMode } : {}), ...(projectId ? { projectId } : {}), ...(manager ? { manager } : {}) } });
      expect(created.ok(), `the daemon creates the session "${sessionName}": ${created.status()} ${await created.text()}`).toBe(true);
      const { id } = await created.json();
      createdIds.push(id);
      const { hookToken } = await (await request.get(`${api}/api/sessions/${id}/tokens`, { headers: adminHeaders })).json();
      const postHook = (payload: Record<string, unknown>) => request.post(`${api}/hooks/${hookToken}`, { data: { session_id: 'x', ...payload } });
      const hooks: SessionHooks = {
        announceIdle: async () => { await postHook({ hook_event_name: 'SessionStart' }); },
        startTurn: async () => { await postHook({ hook_event_name: 'UserPromptSubmit' }); },
        // A SessionStart proves the CLI waits on its composer again; a bare Stop is answered with a block by the daemon's stop-refusal.
        endTurn: async () => { await postHook({ hook_event_name: 'SessionStart' }); },
        requestPermission: async (toolInput) => (await (await postHook({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: toolInput })).json()).hookSpecificOutput.decision.behavior,
      };
      return { id, name: sessionName, hooks };
    },
  };
}

/** Makes the fake CLI of a session exit by itself with `code`, as a crashed or a refused CLI would. */
export async function exitFakeCli(request: APIRequestContext, sessionId: string, exit: { code: number; conversationNotFound?: boolean }): Promise<void> {
  await request.post(`${api}/api/sessions/${sessionId}/fake-exit`, { headers: adminHeaders, data: exit });
}

/** Answers the CORS preflight itself and hands every GET of `pathname` to `respond`; any other request goes to the real daemon. */
export async function interceptDaemonGet(page: Page, pathname: string, respond: (route: Route) => Promise<void>): Promise<void> {
  refuseLateFirstRoute(page);
  const isRequestedPath = (url: URL) => url.origin === api && url.pathname === pathname;
  await page.route(isRequestedPath, async (route) => {
    const method = route.request().method();
    if (method === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS_HEADERS });
    if (method === 'GET') return respond(route);
    return route.fallback();
  });
}

/** Answers the CORS preflight itself and hands every POST of `pathname` to `respond`; any other request goes to the real daemon. */
export async function interceptDaemonPost(page: Page, pathname: string, respond: (route: Route) => Promise<void>): Promise<void> {
  refuseLateFirstRoute(page);
  const isRequestedPath = (url: URL) => url.origin === api && url.pathname === pathname;
  await page.route(isRequestedPath, async (route) => {
    const method = route.request().method();
    if (method === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS_HEADERS });
    if (method === 'POST') return respond(route);
    return route.fallback();
  });
}

export const fulfillWithJson = (route: Route, status: number, body: unknown) =>
  route.fulfill({ status, headers: CORS_HEADERS, contentType: 'application/json', body: JSON.stringify(body) });

/**
 * Lets the real daemon serve the socket and gives the spec a way to push frames into the page once the daemon's snapshot has been delivered.
 * A frame of a `withheldTypes` type never reaches the page, whether the daemon sends it or the spec pushes it.
 */
export async function proxyDaemonSocket(page: Page, { withheldTypes = [] }: { withheldTypes?: string[] } = {}): Promise<{ pushToPage: (frame: Record<string, unknown>) => Promise<void>; closePageSocket: () => Promise<void> }> {
  let currentSocket: { route: WebSocketRoute; snapshotDelivered: Promise<void> } | undefined;
  const typeOf = (message: string | Buffer) => (typeof message === 'string' ? (JSON.parse(message) as { type?: string }).type : undefined);
  const deliver = (route: WebSocketRoute, message: string | Buffer) => {
    const isWithheld = withheldTypes.includes(typeOf(message) ?? '');
    if (!isWithheld) route.send(message);
  };
  await page.routeWebSocket(/\/ws\?ticket=/, (route) => {
    const daemonSocket = route.connectToServer();
    const snapshotDelivered = new Promise<void>((resolve, reject) => {
      route.onClose(() => reject(new Error('the page socket closed before the daemon snapshot was delivered')));
      daemonSocket.onMessage((message) => {
        deliver(route, message);
        if (typeOf(message) === 'snapshot') resolve();
      });
    });
    snapshotDelivered.catch(() => {});
    currentSocket = { route, snapshotDelivered };
  });
  return {
    async pushToPage(frame) {
      await expect.poll(() => currentSocket, { message: 'the page opened its socket' }).toBeDefined();
      await currentSocket!.snapshotDelivered;
      deliver(currentSocket!.route, JSON.stringify(frame));
    },
    async closePageSocket() {
      await expect.poll(() => currentSocket, { message: 'the page opened its socket' }).toBeDefined();
      await currentSocket!.snapshotDelivered;
      await currentSocket!.route.close();
    },
  };
}

/** The manager screen's profile arrives on its own request and pushes down what follows it: tab or measure only once it shows. */
export const waitForManagerProfile = (page: Page) => expect(page.getByRole('region', { name: 'Profile', exact: true })).toBeVisible();

/** The state label of the open session in the right panel's Session tab; the sidebar lists one chip per session, so the page-wide test id is ambiguous. */
export const sessionStateLabel = (page: Page) => page.getByTestId('session-details').getByTestId('state-chip-label');

/** Size of an element as a user sees it: height and font size in px. */
export async function sizeOf(locator: ReturnType<Page['getByTestId']>): Promise<{ height: number; fontSize: number }> {
  return locator.evaluate((element) => ({ height: element.getBoundingClientRect().height, fontSize: parseFloat(getComputedStyle(element).fontSize) }));
}
