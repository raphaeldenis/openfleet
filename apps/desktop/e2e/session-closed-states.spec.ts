import { expect, test, type Page } from '@playwright/test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exitFakeCli, fulfillWithJson, interceptDaemonGet, sessionStateLabel, signInAsAdmin, useFakeSessions } from './support/daemon';

const fakeSessions = useFakeSessions();

const lifecycleStrip = (page: Page) => page.getByTestId('lifecycle-banner');
const closedCard = (page: Page) => page.getByTestId('session-closed-footer');

async function openSessionThatIsIdle(page: Page, session: { id: string; hooks: { announceIdle(): Promise<void> } }): Promise<void> {
  await signInAsAdmin(page, { rightPanel: 'open' });
  await session.hooks.announceIdle();
  await page.goto(`/session/${session.id}`);
  await expect(sessionStateLabel(page)).toHaveText('idle');
}

async function expectReopenFreshEnabled(page: Page): Promise<void> {
  await expect(closedCard(page).getByRole('button', { name: 'Reopen fresh' })).toBeEnabled();
}

test('an agent that exits with an error closes the session with the error strip, the exit code and both actions', async ({ page, request }) => {
  const session = await fakeSessions.create(request, { name: 'Crashed' });
  await openSessionThatIsIdle(page, session);

  await exitFakeCli(request, session.id, { code: 1 });

  await expect(sessionStateLabel(page)).toHaveText('closed · exit 1');
  await expect(page.getByTestId('session-details').getByTestId('state-chip')).toHaveAttribute('data-errblink', '1');
  await expect(page.getByTestId('session-exit-code')).toHaveText(/^exit 1 · \d{2}[:.]\d{2}$/);
  await expect(lifecycleStrip(page)).toHaveAttribute('data-variant', 'error');
  await expect(lifecycleStrip(page)).toHaveAttribute('role', 'alert');
  await expect(page.getByTestId('lifecycle-title')).toContainText('Agent process exited');
  await expect(page.getByTestId('lifecycle-message')).toHaveText('The agent process ended unexpectedly — reopen the session to resume the conversation.');
  await expect(page.getByTestId('lifecycle-copy-details')).toHaveText('Copy details');
  await expect(page.getByTestId('session-closed-title')).toContainText('Closed · exit 1');
  await expect(closedCard(page)).toHaveAttribute('data-variant', 'error');
  await expect(closedCard(page).getByRole('button', { name: /Resume in worktree/ })).toBeEnabled();
  await expectReopenFreshEnabled(page);
  await expect(page.getByTestId('composer-input')).toHaveCount(0);
});

test('Reopen fresh asks for confirmation, then starts the closed session again on a new conversation', async ({ page, request }) => {
  const session = await fakeSessions.create(request, { name: 'Start over' });
  await openSessionThatIsIdle(page, session);
  await exitFakeCli(request, session.id, { code: 0 });
  await expect(sessionStateLabel(page)).toHaveText('closed · exit 0');

  await closedCard(page).getByRole('button', { name: 'Reopen fresh' }).click();
  await expect(page.getByTestId('reopen-fresh-confirm-text')).toContainText('Start a new conversation? The previous one is not resumed.');
  await page.getByRole('button', { name: 'Start new conversation' }).click();

  await expect(sessionStateLabel(page)).not.toContainText('closed');
  await expect(closedCard(page)).toHaveCount(0);
});

const terminalInput = (page: Page) => page.getByRole('textbox', { name: 'Terminal input' });

/** Records every input frame the page sends to the agent. */
function recordAgentInput(page: Page): string[] {
  const inputs: string[] = [];
  page.on('websocket', (socket) => socket.on('framesent', ({ payload }) => {
    const frame = JSON.parse(String(payload)) as { type: string; data?: string };
    if (frame.type === 'input') inputs.push(frame.data!);
  }));
  return inputs;
}

async function expectTerminalKeepsTabForTheAgent(page: Page, agentInput: string[]): Promise<void> {
  agentInput.length = 0;
  await terminalInput(page).focus();

  await page.keyboard.press('Tab');
  await page.keyboard.press('Shift+Tab');

  await expect(terminalInput(page)).toBeFocused();
  await expect.poll(() => agentInput).toEqual(['\t', '\x1b[Z']);
}

async function expectTabMovesPastTheTerminal(page: Page): Promise<void> {
  await terminalInput(page).focus();
  await page.keyboard.press('Tab');
  await expect(closedCard(page).getByRole('button', { name: /Resume in worktree/ })).toBeFocused();

  await terminalInput(page).focus();
  await page.keyboard.press('Shift+Tab');
  await expect(page.getByTestId('right-panel-session-toggle')).toBeFocused();
}

test('the terminal keeps Tab for a live agent and lets it through once the session is closed, without reload', async ({ page, request }) => {
  const agentInput = recordAgentInput(page);
  const session = await fakeSessions.create(request, { name: 'Tab through' });
  await openSessionThatIsIdle(page, session);
  await expectTerminalKeepsTabForTheAgent(page, agentInput);

  await exitFakeCli(request, session.id, { code: 0 });
  await expect(sessionStateLabel(page)).toHaveText('closed · exit 0');
  await expectTabMovesPastTheTerminal(page);

  await closedCard(page).getByRole('button', { name: /Resume in worktree/ }).click();
  await expect(closedCard(page)).toHaveCount(0);
  await expectTerminalKeepsTabForTheAgent(page, agentInput);
});

test('a session that ends cleanly closes with a neutral card, no strip and the worktree note', async ({ page, request }) => {
  const session = await fakeSessions.create(request, { name: 'Finished' });
  await openSessionThatIsIdle(page, session);

  await exitFakeCli(request, session.id, { code: 0 });

  await expect(sessionStateLabel(page)).toHaveText('closed · exit 0');
  await expect(page.getByTestId('session-details').getByTestId('state-chip')).not.toHaveAttribute('data-errblink', '1');
  await expect(page.getByTestId('session-closed-title')).toContainText('Closed · exit 0');
  await expect(closedCard(page)).toContainText('Worktree kept · transcript is read-only.');
  await expect(closedCard(page)).toHaveAttribute('data-variant', 'neutral');
  await expect(lifecycleStrip(page)).toHaveCount(0);
  await expect(closedCard(page).getByRole('button', { name: /Resume in worktree/ })).toBeEnabled();
  await expectReopenFreshEnabled(page);
});

test('a session that closes without ever recording a state says so and logs no console error', async ({ page, request }) => {
  const consoleErrors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(`${message.text()} ${message.location().url}`);
  });
  const stateRequests: string[] = [];
  page.on('request', (sent) => {
    if (sent.url().endsWith('/working-state')) stateRequests.push(sent.url());
  });
  const session = await fakeSessions.create(request, { name: 'Said nothing' });
  await openSessionThatIsIdle(page, session);
  await expect(page.getByTestId('state-panel-none')).toHaveText('No state recorded yet');

  await exitFakeCli(request, session.id, { code: 0 });

  await expect(page.getByTestId('state-panel-none')).toHaveText('No state was recorded before this session closed.');
  await page.waitForLoadState('networkidle');
  expect(stateRequests).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('a session that closes while its State card shows a live state keeps showing it', async ({ page, request }) => {
  const session = await fakeSessions.create(request, { name: 'Spoke before closing' });
  const liveState = { sessionId: session.id, updatedAt: new Date().toISOString(), plan: ['Ship the card layout'], todo: [], remaining: [], questionsForHuman: [], internalQuestions: [], blockers: [] };
  // Writing a state takes the session's MCP token, which the daemon does not hand out, so the live feed is played here.
  let announceState = () => {};
  await page.routeWebSocket(/\/ws\?/, (socket) => {
    socket.connectToServer();
    announceState = () => socket.send(JSON.stringify({ type: 'session.working_state', state: liveState }));
  });
  await interceptDaemonGet(page, `/api/sessions/${session.id}/working-state`, (route) => fulfillWithJson(route, 200, liveState));
  await openSessionThatIsIdle(page, session);
  const stateCard = page.getByTestId('state-panel');
  announceState();
  await expect(stateCard.getByTestId('state-section-plan')).toContainText('Ship the card layout');

  await exitFakeCli(request, session.id, { code: 0 });

  await expect(stateCard.getByTestId('state-panel-updated')).toHaveText(/^last state · read-only · \d{2}[:.]\d{2}$/);
  await expect(stateCard.getByTestId('state-section-plan')).toContainText('Ship the card layout');
});

test('a closed session keeps showing its last state, read-only, in the State card', async ({ page, request }) => {
  const session = await fakeSessions.create(request, { name: 'Left a state' });
  const lastState = { sessionId: session.id, updatedAt: new Date().toISOString(), plan: ['Ship the card layout'], todo: [], remaining: [], questionsForHuman: [], internalQuestions: [], blockers: [] };
  await page.route(`**/api/sessions/${session.id}/working-state`, (route) => route.fulfill({ json: lastState }));
  await signInAsAdmin(page, { rightPanel: 'open' });
  await exitFakeCli(request, session.id, { code: 0 });

  await page.goto(`/session/${session.id}`);

  const stateCard = page.getByTestId('state-panel');
  await expect(stateCard.getByTestId('state-panel-updated')).toHaveText(/^last state · read-only · \d{2}[:.]\d{2}$/);
  await expect(stateCard.getByTestId('state-section-plan')).toContainText('Ship the card layout');
  await expect(stateCard).not.toContainText('State not shown');
});

test('a refused resume closes the session as conversation not found, explains it once and offers no resume', async ({ page, request }) => {
  const session = await fakeSessions.create(request, { name: 'Lost transcript' });
  await openSessionThatIsIdle(page, session);

  await exitFakeCli(request, session.id, { code: 1, conversationNotFound: true });

  await expect(sessionStateLabel(page)).toHaveText('closed · exit 1');
  await expect(lifecycleStrip(page)).toHaveAttribute('data-variant', 'error');
  await expect(page.getByTestId('lifecycle-title')).toContainText('Conversation not found');
  await expect(page.getByTestId('lifecycle-message')).toHaveText('The transcript for this session is gone; start a new session from its handoff.');
  await expect(page.getByTestId('lifecycle-copy-details')).toBeVisible();
  await expect(page.getByTestId('session-closed-title')).toHaveText(/Not running/);
  await expect(closedCard(page)).not.toContainText('Worktree kept');
  await expect(closedCard(page).getByRole('button', { name: /Resume in worktree/ })).toHaveCount(0);
  await expectReopenFreshEnabled(page);
});

test('a resume the daemon refuses shows the Resume failed strip and keeps the resume action', async ({ page, request }) => {
  const directory = mkdtempSync(join(tmpdir(), 'of-e2e-closed-'));
  try {
    const session = await fakeSessions.create(request, { name: 'Vanished directory', directory });
    await openSessionThatIsIdle(page, session);
    await exitFakeCli(request, session.id, { code: 0 });
    await expect(sessionStateLabel(page)).toHaveText('closed · exit 0');
    rmSync(directory, { recursive: true, force: true });

    await closedCard(page).getByRole('button', { name: /Resume in worktree/ }).click();

    await expect(lifecycleStrip(page)).toHaveAttribute('role', 'alert');
    await expect(page.getByTestId('lifecycle-title')).toContainText('Resume failed');
    await expect(page.getByTestId('lifecycle-message')).toContainText('directory no longer exists');
    await expect(page.getByTestId('session-closed-title')).toHaveText(/Not running/);
    await expect(closedCard(page)).toHaveAttribute('data-variant', 'error');
    await expect(closedCard(page).getByRole('button', { name: /Resume in worktree/ })).toBeEnabled();
    await expect(sessionStateLabel(page)).toHaveText('closed · exit 0');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
