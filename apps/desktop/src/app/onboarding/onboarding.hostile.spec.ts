import { render, screen, within } from '@testing-library/angular/zoneless';
import userEvent from '@testing-library/user-event';
import { TestBed } from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OnboardingComponent } from './onboarding.component';

// Hostile black-box QE suite for P2-U7: what a user sees and can do, never how the component is built.

const HEALTH_POLL_INTERVAL_MS = 2000;
const REPOSITORY_PATH = '/Users/me/repo';
const DAEMON_STEP_HEADING = 'Start the OpenFleet daemon';
const PROJECT_STEP_HEADING = 'Define the project';
const FIRST_SESSION_STEP_HEADING = 'Start your first session';
const PROJECT = { id: '3f2b8c1e-5d4a-4b6e-9a7c-1d2e3f4a5b6c', name: 'Fleet', docsFolderPath: null };

const daemonStepHeading = () => screen.getByRole('heading', { name: DAEMON_STEP_HEADING });
const projectStepHeading = () => screen.getByRole('heading', { name: PROJECT_STEP_HEADING });
const firstSessionStepHeading = () => screen.getByRole('heading', { name: FIRST_SESSION_STEP_HEADING });

function response({ status = 200, body = {} as unknown }: { status?: number; body?: unknown } = {}): Response {
  return { ok: status < 400, status, json: () => Promise.resolve(body) } as unknown as Response;
}

function responseWithNonJsonBody(): Response {
  return { ok: true, status: 200, json: () => Promise.reject(new SyntaxError('Unexpected token < in JSON')) } as unknown as Response;
}

function stubDaemon({ isUp = false } = {}) {
  const daemon = {
    answerHealth: (_init?: RequestInit): Promise<Response> => (isUp ? Promise.resolve(response({ body: { ok: true } })) : Promise.reject(new TypeError('Failed to fetch'))),
    answerListSessions: (): Promise<Response> => Promise.resolve(response({ body: [] })),
    answerCreateSession: (): Promise<Response> => Promise.resolve(response({ body: { id: 's-new' } })),
  };
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    if (url.endsWith('/health')) return daemon.answerHealth(init);
    if (url.endsWith('/api/sessions')) return init?.method === 'POST' ? daemon.answerCreateSession() : daemon.answerListSessions();
    if (new URL(url).pathname === '/api/settings/docs-root') return Promise.resolve(response({ body: { root: '/Users/me/Documents/OpenFleet', isDefault: true, proposedPath: '/Users/me/Documents/OpenFleet/Fleet' } }));
    if (new URL(url).pathname === '/api/projects') return Promise.resolve(response({ body: init?.method === 'POST' ? PROJECT : { items: [PROJECT], total: 1 } }));
    return Promise.reject(new Error(`unexpected request to ${url}`));
  });
  vi.stubGlobal('fetch', fetchMock);
  const healthRequestCount = () => fetchMock.mock.calls.filter(([url]) => url.endsWith('/health')).length;
  const createSessionRequests = () => fetchMock.mock.calls.filter(([url, init]) => url.endsWith('/api/sessions') && init?.method === 'POST').map(([, init]) => JSON.parse(init?.body as string));
  return { daemon, healthRequestCount, createSessionRequests };
}

type SessionRouteGuard = () => boolean;
const alwaysOpensSessions: SessionRouteGuard = () => true;

async function renderOnboarding({ canOpenSessions = alwaysOpensSessions } = {}) {
  const routes = [
    { path: 'session/:id', canActivate: [canOpenSessions], children: [] },
    { path: '**', children: [] },
  ];
  const view = await render(OnboardingComponent, { providers: [provideRouter(routes)] });
  return { ...view, router: TestBed.inject(Router) };
}

async function letTimePass(milliseconds: number, fixture: { whenStable: () => Promise<unknown> }): Promise<void> {
  await vi.advanceTimersByTimeAsync(milliseconds);
  await fixture.whenStable();
}

function newUser() {
  return userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
}

async function reachProjectStep({ canOpenSessions = alwaysOpensSessions } = {}) {
  const daemonStub = stubDaemon({ isUp: true });
  const view = await renderOnboarding({ canOpenSessions });
  await letTimePass(0, view.fixture);
  return { ...daemonStub, ...view };
}

async function reachFirstSessionStep({ repositoryPath = REPOSITORY_PATH, canOpenSessions = alwaysOpensSessions } = {}) {
  const view = await reachProjectStep({ canOpenSessions });
  const user = newUser();
  await user.type(screen.getByLabelText('Repository path'), repositoryPath);
  await createOnboardingProject(user);
  await user.click(screen.getByRole('button', { name: 'Continue' }));
  // The form of the step appears once the open sessions are listed, which the free session name is read from.
  await letTimePass(0, view.fixture);
  return { ...view, user };
}

describe('Onboarding — hostile black-box suite', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  describe('daemon polling', () => {
    it('a fleet listing that fails is read as a first run, so the user continues with the project step', async () => {
      const { daemon } = stubDaemon({ isUp: true });
      daemon.answerListSessions = () => Promise.resolve(response({ status: 500, body: { error: 'internal' } }));
      const { fixture } = await renderOnboarding();

      await letTimePass(0, fixture);

      expect(projectStepHeading()).toBeInTheDocument();
    });

    it.each([
      ['null', null],
      ['an object', { error: 'unexpected' }],
    ])('a fleet listing answering 200 with %s instead of a list is read as a first run, so the user continues with the project step', async (_bodyName, body) => {
      const { daemon } = stubDaemon({ isUp: true });
      daemon.answerListSessions = () => Promise.resolve(response({ body }));
      const { fixture } = await renderOnboarding();

      await letTimePass(0, fixture);

      expect(projectStepHeading()).toBeInTheDocument();
    });

    it('a /health request that hangs is not stacked with a new /health request every 2 seconds', async () => {
      const { daemon, healthRequestCount } = stubDaemon();
      daemon.answerHealth = () => new Promise<Response>(() => undefined);
      const { fixture } = await renderOnboarding();

      await letTimePass(HEALTH_POLL_INTERVAL_MS * 2, fixture);

      expect(healthRequestCount()).toBe(1);
    });

    it('a /health that never answers is aborted after 5 seconds and checked again', async () => {
      const { daemon, healthRequestCount } = stubDaemon();
      const healthSignals: AbortSignal[] = [];
      daemon.answerHealth = (init) => {
        healthSignals.push(init?.signal as AbortSignal);
        return new Promise<Response>(() => undefined);
      };
      const { fixture } = await renderOnboarding();

      await letTimePass(4999, fixture);
      expect(healthSignals[0]?.aborted).toBe(false);
      await letTimePass(1 + HEALTH_POLL_INTERVAL_MS, fixture);

      expect(healthSignals[0]?.aborted).toBe(true);
      expect(healthRequestCount()).toBe(2);
      expect(daemonStepHeading()).toBeInTheDocument();
    });

    it('user starting the daemon after a few failed checks is moved on to the project step', async () => {
      const { daemon } = stubDaemon();
      const { fixture } = await renderOnboarding();
      await letTimePass(HEALTH_POLL_INTERVAL_MS * 2, fixture);
      expect(daemonStepHeading()).toBeInTheDocument();

      daemon.answerHealth = () => Promise.resolve(response({ body: { ok: true } }));
      await letTimePass(HEALTH_POLL_INTERVAL_MS, fixture);

      expect(projectStepHeading()).toBeInTheDocument();
    });

    it('user with the daemon already up is taken to the project step at once, without waiting for a poll tick', async () => {
      stubDaemon({ isUp: true });
      const { fixture } = await renderOnboarding();

      await letTimePass(0, fixture);

      expect(projectStepHeading()).toBeInTheDocument();
    });

    it('a /health answering 503 keeps the user on the daemon step', async () => {
      const { daemon } = stubDaemon();
      daemon.answerHealth = () => Promise.resolve(response({ status: 503, body: { error: 'starting' } }));
      const { fixture } = await renderOnboarding();

      await letTimePass(HEALTH_POLL_INTERVAL_MS * 2, fixture);

      expect(daemonStepHeading()).toBeInTheDocument();
    });

    it('a 200 that is not JSON (some other service on the port) keeps the user on the daemon step', async () => {
      const { daemon } = stubDaemon();
      daemon.answerHealth = () => Promise.resolve(responseWithNonJsonBody());
      const { fixture } = await renderOnboarding();

      await letTimePass(HEALTH_POLL_INTERVAL_MS * 2, fixture);

      expect(daemonStepHeading()).toBeInTheDocument();
    });

    it('a 200 whose body says {ok: false} keeps the user on the daemon step', async () => {
      const { daemon } = stubDaemon();
      daemon.answerHealth = () => Promise.resolve(response({ body: { ok: false } }));
      const { fixture } = await renderOnboarding();

      await letTimePass(HEALTH_POLL_INTERVAL_MS, fixture);

      expect(daemonStepHeading()).toBeInTheDocument();
    });

    it('user leaving onboarding and coming back gets one poll every 2 seconds, not one per visit', async () => {
      const { healthRequestCount } = stubDaemon();
      const firstVisit = await renderOnboarding();
      firstVisit.fixture.destroy();

      const secondVisit = TestBed.createComponent(OnboardingComponent);
      secondVisit.detectChanges();
      const requestsOnSecondArrival = healthRequestCount();
      await letTimePass(HEALTH_POLL_INTERVAL_MS * 2, secondVisit);

      expect(healthRequestCount()).toBe(requestsOnSecondArrival + 2);
    });
  });

  describe('copy command', () => {
    async function clickCopyCommandWhenClipboardIs(clipboard: 'refusing' | 'missing') {
      stubDaemon();
      const user = newUser();
      await renderOnboarding();
      const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
      if (clipboard === 'refusing') vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValue(new DOMException('denied', 'NotAllowedError'));
      if (clipboard === 'missing') Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
      try {
        await user.click(screen.getByRole('button', { name: 'Copy command' }));
      } finally {
        if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
      }
    }

    it('user whose clipboard write is refused is not told the command was copied, and can still read it', async () => {
      await clickCopyCommandWhenClipboardIs('refusing');

      expect(screen.queryByRole('button', { name: 'Copied' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Copy command' })).toBeInTheDocument();
      expect(screen.getByText('$ pnpm dev:core')).toBeInTheDocument();
    });

    it('user with no clipboard API is not told the command was copied, and can still read it', async () => {
      await clickCopyCommandWhenClipboardIs('missing');

      expect(screen.queryByRole('button', { name: 'Copied' })).toBeNull();
      expect(screen.getByText('$ pnpm dev:core')).toBeInTheDocument();
    });

    it.each(['refusing', 'missing'] as const)('user whose clipboard is %s is told to copy the command by hand', async (clipboard) => {
      await clickCopyCommandWhenClipboardIs(clipboard);

      expect(screen.getByRole('status')).toHaveTextContent('Couldn’t copy — select the command and copy it by hand');
    });
  });

  describe('stepper', () => {
    it('the stepper is a labelled list, so a screen reader announces "Setup steps, list, 6 items"', async () => {
      stubDaemon();
      await renderOnboarding();

      const stepper = screen.getByRole('list', { name: 'Setup steps' });

      expect(within(stepper).getAllByRole('listitem')).toHaveLength(6);
    });

    it('exactly one step is current at any time, and it follows the user from Daemon to Project', async () => {
      const { daemon } = stubDaemon();
      const { fixture } = await renderOnboarding();
      const currentSteps = () => screen.getAllByRole('listitem').filter((step) => step.getAttribute('aria-current') === 'step');
      expect(currentSteps().map((step) => step.textContent)).toEqual([expect.stringContaining('Daemon')]);

      daemon.answerHealth = () => Promise.resolve(response({ body: { ok: true } }));
      await letTimePass(HEALTH_POLL_INTERVAL_MS, fixture);

      expect(currentSteps().map((step) => step.textContent)).toEqual([expect.stringContaining('Project')]);
    });

    it('keyboard user tabs from "Skip to app" to "Copy command" and never lands on a step of the stepper, and clicking a later-phase step goes nowhere', async () => {
      stubDaemon();
      const user = newUser();
      await renderOnboarding();
      const stepper = screen.getByRole('list', { name: 'Setup steps' });

      const tabStops: Element[] = [];
      for (let pressCount = 0; pressCount < 6; pressCount++) {
        await user.tab();
        tabStops.push(document.activeElement as Element);
      }
      await user.click(screen.getByText('Playbooks'));

      expect(tabStops[0]).toBe(screen.getByRole('link', { name: /Skip to app/ }));
      expect(tabStops[1]).toBe(screen.getByRole('button', { name: 'Copy command' }));
      expect(tabStops.some((stop) => stepper.contains(stop))).toBe(false);
      expect(daemonStepHeading()).toBeInTheDocument();
    });

    it('screen reader user is told the Daemon step is done once the user is on the Project step', async () => {
      await reachProjectStep();

      const daemonStep = screen.getAllByRole('listitem').find((step) => step.textContent?.includes('Daemon'));

      expect(daemonStep).toHaveTextContent(/done|complete/i);
    });

    it('the first-session step has a single top-level heading', async () => {
      await reachFirstSessionStep();

      expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    });
  });

  describe('project step', () => {
    it('user pressing Enter in the repository path field moves on to the first-session step', async () => {
      const { user } = await reachProjectStepAndType();

      await user.keyboard('{Enter}');

      expect(firstSessionStepHeading()).toBeInTheDocument();
    });

    it('user pressing Enter with an empty repository path stays on the project step', async () => {
      await reachProjectStep();
      const user = newUser();

      await user.click(screen.getByLabelText('Repository path'));
      await user.keyboard('{Enter}');

      expect(projectStepHeading()).toBeInTheDocument();
    });

    it('a repository path made only of spaces cannot be continued, by button or by Enter', async () => {
      await reachProjectStep();
      const user = newUser();

      await user.type(screen.getByLabelText('Repository path'), '    {Enter}');

      expect(screen.getByRole('button', { name: 'Continue' })).toBeDisabled();
      expect(projectStepHeading()).toBeInTheDocument();
    });

    it('user on the first-session step can go back to the project step and finds the path they typed', async () => {
      const { user } = await reachFirstSessionStep();

      await user.click(screen.getByRole('button', { name: 'Back' }));

      expect(projectStepHeading()).toBeInTheDocument();
      expect(screen.getByLabelText('Repository path')).toHaveValue(REPOSITORY_PATH);
    });
  });

  describe('first-session step', () => {
    it('user gets exactly the documented payload: trimmed path, default identity, default model, and the seeded prompt', async () => {
      const { createSessionRequests, user } = await reachFirstSessionStep({ repositoryPath: `  ${REPOSITORY_PATH}  ` });

      await user.click(screen.getByRole('button', { name: 'Create session' }));

      await vi.waitFor(() => expect(createSessionRequests()).toHaveLength(1));
      const [payload] = createSessionRequests();
      expect(payload).toEqual({
        directory: REPOSITORY_PATH,
        name: 'First session',
        emoji: '🤖',
        model: 'sonnet',
        harness: 'claude-cli',
        projectId: PROJECT.id,
        seededPrompt: expect.stringMatching(/do not modify/i),
      });
    });

    it('the form offers no Session/Manager choice, since onboarding creates a session', async () => {
      await reachFirstSessionStep();

      expect(screen.queryByRole('button', { name: 'Manager' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Session' })).toBeNull();
    });

    it('the form has no Cancel link and no title of its own, since Skip to app covers leaving and the step owns the heading', async () => {
      await reachFirstSessionStep();

      expect(screen.queryByRole('link', { name: 'Cancel' })).toBeNull();
      expect(screen.queryByText('New session')).toBeNull();
    });

    it('user arriving with ?mode=manager in the URL still creates a session with the seeded prompt, and the URL is left untouched', async () => {
      const daemonStub = stubDaemon({ isUp: true });
      const { fixture, router } = await renderOnboarding();
      await router.navigateByUrl('/onboarding?mode=manager');
      await letTimePass(0, fixture);
      const user = newUser();
      await user.type(screen.getByLabelText('Repository path'), REPOSITORY_PATH);
      await createOnboardingProject(user);
      await user.click(screen.getByRole('button', { name: 'Continue' }));
      await letTimePass(0, fixture);
      expect(router.url).toBe('/onboarding?mode=manager');

      await user.click(screen.getByRole('button', { name: 'Create session' }));

      await vi.waitFor(() => expect(daemonStub.createSessionRequests()).toHaveLength(1));
      expect(daemonStub.createSessionRequests()[0]).toHaveProperty('seededPrompt', expect.stringMatching(/do not modify/i));
    });

    it('user can overwrite the pre-filled directory and name, and the payload follows what they typed', async () => {
      const { createSessionRequests, user } = await reachFirstSessionStep();

      await user.clear(screen.getByLabelText('Directory'));
      await user.type(screen.getByLabelText('Directory'), '/Users/me/other-worktree');
      await user.clear(screen.getByLabelText('Name'));
      await user.type(screen.getByLabelText('Name'), 'Gimli');
      await user.click(screen.getByRole('button', { name: 'Create session' }));

      await vi.waitFor(() => expect(createSessionRequests()).toHaveLength(1));
      expect(createSessionRequests()[0]).toEqual(expect.objectContaining({ directory: '/Users/me/other-worktree', name: 'Gimli' }));
    });

    it('user who empties the pre-filled name gets an inline error and nothing is sent', async () => {
      const { createSessionRequests, user } = await reachFirstSessionStep();

      await user.clear(screen.getByLabelText('Name'));
      await user.click(screen.getByRole('button', { name: 'Create session' }));

      expect(screen.getByRole('alert')).toHaveTextContent('Name is required');
      expect(createSessionRequests()).toHaveLength(0);
    });

    it('user whose directory the daemon refuses sees the error, stays on the step, and a retry succeeds and navigates', async () => {
      const { daemon, createSessionRequests, router, user } = await reachFirstSessionStep();
      const urlBeforeSubmit = router.url;
      daemon.answerCreateSession = () => Promise.resolve(response({ status: 400, body: { error: 'invalid_body' } }));

      await user.click(screen.getByRole('button', { name: 'Create session' }));

      expect(await screen.findByRole('alert')).toHaveTextContent('The daemon rejected these values');
      expect(router.url).toBe(urlBeforeSubmit);
      daemon.answerCreateSession = () => Promise.resolve(response({ body: { id: 's-retry' } }));
      await user.click(screen.getByRole('button', { name: 'Create session' }));
      await vi.waitFor(() => expect(router.url).toBe('/session/s-retry'));
      expect(createSessionRequests()).toHaveLength(2);
    });

    it('user whose daemon has gone away meanwhile is told to check the connection', async () => {
      const { daemon, user } = await reachFirstSessionStep();
      daemon.answerCreateSession = () => Promise.reject(new TypeError('Failed to fetch'));

      await user.click(screen.getByRole('button', { name: 'Create session' }));

      expect(await screen.findByRole('alert')).toHaveTextContent(/check your connection/i);
    });

    it('user pressing Back while the first session is being created stays on the step, and only one session is created', async () => {
      const { daemon, createSessionRequests, router, user } = await reachFirstSessionStep();
      let answerCreateSession!: (answer: Response) => void;
      daemon.answerCreateSession = () => new Promise<Response>((resolve) => (answerCreateSession = resolve));
      await user.click(screen.getByRole('button', { name: 'Create session' }));
      await vi.waitFor(() => expect(createSessionRequests()).toHaveLength(1));

      await user.click(screen.getByRole('button', { name: 'Back' }));

      expect(firstSessionStepHeading()).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Back' })).toHaveAttribute('aria-disabled', 'true');
      answerCreateSession(response({ body: { id: 's-new' } }));
      await vi.waitFor(() => expect(router.url).toBe('/session/s-new'));
      expect(createSessionRequests()).toHaveLength(1);
    });

    it('user whose created session could not be opened goes Back then Continue, and Create opens that same session instead of creating a second one', async () => {
      let isOpeningSessionsAllowed = false;
      const { createSessionRequests, router, user } = await reachFirstSessionStep({ canOpenSessions: () => isOpeningSessionsAllowed });
      await user.click(screen.getByRole('button', { name: 'Create session' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('created but could not be opened');

      await user.click(screen.getByRole('button', { name: 'Back' }));
      await user.click(screen.getByRole('button', { name: 'Continue' }));
      isOpeningSessionsAllowed = true;
      await user.click(screen.getByRole('button', { name: 'Create session' }));

      await vi.waitFor(() => expect(router.url).toBe('/session/s-new'));
      expect(createSessionRequests()).toHaveLength(1);
    });

    it('user whose created session could not be opened, then edits the path on the project step, gets a new session for the edited form', async () => {
      const { createSessionRequests, user } = await reachFirstSessionStep({ canOpenSessions: () => false });
      await user.click(screen.getByRole('button', { name: 'Create session' }));
      expect(await screen.findByRole('alert')).toHaveTextContent('created but could not be opened');

      await user.click(screen.getByRole('button', { name: 'Back' }));
      await user.type(screen.getByLabelText('Repository path'), '-other');
      await user.click(screen.getByRole('button', { name: 'Continue' }));
      await user.click(screen.getByRole('button', { name: 'Create session' }));

      await vi.waitFor(() => expect(createSessionRequests()).toHaveLength(2));
      expect(createSessionRequests()[1]).toHaveProperty('directory', `${REPOSITORY_PATH}-other`);
    });

    it('user is shown the seeded prompt before it is sent on their behalf', async () => {
      await reachFirstSessionStep();

      expect(screen.getByText(/Read the README/i)).toBeInTheDocument();
    });
  });
});

async function reachProjectStepAndType() {
  const view = await reachProjectStep();
  const user = newUser();
  await createOnboardingProject(user);
  await user.type(screen.getByLabelText('Repository path'), REPOSITORY_PATH);
  return { ...view, user };
}

async function createOnboardingProject(user: ReturnType<typeof newUser>): Promise<void> {
  await user.type(screen.getByLabelText('Name'), PROJECT.name);
  await user.click(screen.getByRole('button', { name: 'Create project' }));
  await screen.findByText(PROJECT.name, { exact: true });
}
