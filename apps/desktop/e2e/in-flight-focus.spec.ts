import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import type { EscalationView } from '../../../packages/shared/src/escalation';
import { adminHeaders, api, fulfillWithJson, interceptDaemonGet, proxyDaemonSocket, signInAsAdmin, uniqueName, useFakeSessions } from './support/daemon';
import { expectFocusKeptWhileInFlight, holdRequests, type HeldRequest } from './support/inFlightFocus';

/**
 * A button keeps the keyboard focus while its own request is in flight, and a second activation sends nothing.
 * Played in a real Chromium: jsdom does not move the focus off a disabled element.
 */

const fakeSessions = useFakeSessions();
const ANY_PULSE_SECONDS = 3600;

test.beforeEach(async ({ page }) => {
  await signInAsAdmin(page);
});

async function openInboxWithGate(page: Page, request: APIRequestContext) {
  const name = uniqueName('Gate');
  const session = await fakeSessions.create(request, { name });
  await session.hooks.announceIdle();
  await page.goto('/inbox');
  void session.hooks.requestPermission({ command: `echo ${name}` }).catch(() => undefined);
  return page.getByTestId('inbox-gate-card').filter({ hasText: name });
}

for (const decision of ['Approve', 'Deny']) {
  test(`inbox gate: ${decision}`, async ({ page, request }) => {
    const card = await openInboxWithGate(page, request);
    await expectFocusKeptWhileInFlight(page, card.getByRole('button', { name: decision }), { method: 'POST', path: /^\/api\/approvals\/[^/]+\/decide$/ });
  });

  test(`session gate card: ${decision}`, async ({ page, request }) => {
    const session = await fakeSessions.create(request, { name: uniqueName('Session gate') });
    await session.hooks.announceIdle();
    await page.goto(`/session/${session.id}`);
    void session.hooks.requestPermission({ command: 'echo gate' }).catch(() => undefined);
    const button = page.getByTestId('permission-gate-card').getByRole('button', { name: decision, exact: true });
    await expectFocusKeptWhileInFlight(page, button, { method: 'POST', path: /^\/api\/approvals\/[^/]+\/decide$/ });
  });
}

test('session: Interrupt', async ({ page, request }) => {
  const session = await fakeSessions.create(request, { name: uniqueName('Interrupted') });
  await session.hooks.announceIdle();
  await page.goto(`/session/${session.id}`);
  await session.hooks.startTurn();
  await expectFocusKeptWhileInFlight(page, page.getByTestId('session-interrupt').first(), { method: 'POST', path: /^\/api\/sessions\/[^/]+\/input$/ });
});

const escalationOf = (id: string, extra: Partial<EscalationView> = {}): EscalationView => ({
  id,
  managerId: 'manager-of-the-escalations',
  ticket: `TICKET-${id}`,
  status: 'pending',
  body: `Body of ${id}`,
  createdAt: '2026-01-01T10:00:00.000Z',
  questions: [{ questionId: `${id}-q1`, text: 'Question?', declaredClass: 'contract', effectiveClasses: ['contract'], status: 'pending_human' }],
  ...extra,
});

async function openInboxWithEscalation(page: Page, escalation: EscalationView) {
  const socket = await proxyDaemonSocket(page);
  await page.goto('/inbox');
  await socket.pushToPage({ type: 'escalation.raised', escalation });
  return page.locator(`[data-escalation-id="${escalation.id}"]`);
}

test('inbox escalation: Send answers', async ({ page }) => {
  const card = await openInboxWithEscalation(page, escalationOf('esc-send'));
  await card.getByRole('textbox').fill('yes');
  await expectFocusKeptWhileInFlight(page, card.getByTestId('escalation-submit'), { method: 'POST', path: /\/api\/escalations\/esc-send\/answer$/ });
});

test('inbox escalation: Retry hand-over', async ({ page }) => {
  const card = await openInboxWithEscalation(page, escalationOf('esc-retry', { handoverRefusal: { reason: 'refused', refusal: 'not listed' } } as Partial<EscalationView>));
  await expectFocusKeptWhileInFlight(page, card.getByRole('button', { name: /^Retry hand-over/ }), { method: 'POST', path: /\/api\/escalations\/esc-retry\/retry-handover$/ });
});

async function openInboxWithProposal(page: Page, request: APIRequestContext) {
  const law = uniqueName('Law');
  const manager = await fakeSessions.create(request, { name: uniqueName('Governor'), manager: { pulseSeconds: ANY_PULSE_SECONDS, childrenCap: 1, mission: 'Govern' } });
  await request.post(`${api}/api/managers/${manager.id}/fake-propose-law`, { headers: adminHeaders, data: { text: law, incident: `Incident ${law}` } });
  await page.goto('/inbox');
  return page.getByTestId('governance-card').filter({ hasText: law });
}

const PROPOSAL_DECISION = { method: 'POST', path: /^\/api\/governance\/proposals\/[^/]+\/decide$/ } as const;

test('inbox governance: Approve', async ({ page, request }) => {
  const card = await openInboxWithProposal(page, request);
  await expectFocusKeptWhileInFlight(page, card.getByTestId('governance-approve'), PROPOSAL_DECISION);
});

test('inbox governance: Confirm denial', async ({ page, request }) => {
  const card = await openInboxWithProposal(page, request);
  await card.getByTestId('governance-deny').click();
  await page.getByRole('textbox').last().fill('no');
  await expectFocusKeptWhileInFlight(page, card.getByTestId('governance-confirm-deny'), PROPOSAL_DECISION);
});

async function createProject(request: APIRequestContext) {
  const created = await request.post(`${api}/api/projects`, { headers: adminHeaders, data: { name: uniqueName('Focus') } });
  return (await created.json()) as { id: string; name: string };
}

/** Creates a project and serves it as the only one, so the screens that pick the first project pick it. */
async function serveOnlyNewProject(page: Page, request: APIRequestContext) {
  const project = await createProject(request);
  await interceptDaemonGet(page, '/api/projects', (route) => fulfillWithJson(route, 200, { items: [project], total: 1, limit: 200, offset: 0 }));
  return project;
}

async function openNewTrigger(page: Page, request: APIRequestContext, { isArmed = false } = {}) {
  const project = await serveOnlyNewProject(page, request);
  const title = uniqueName('Trigger');
  const created = await request.post(`${api}/api/triggers`, { headers: adminHeaders, data: { projectId: project.id, ownerManagerId: null, title } });
  expect(created.ok(), await created.text()).toBe(true);
  if (isArmed) {
    await interceptDaemonGet(page, '/api/triggers', async (route) => {
      const response = await route.fetch();
      const listed = await response.json();
      await route.fulfill({ response, json: listed.map((trigger: object) => ({ ...trigger, armedAt: '2026-01-01T10:00:00.000Z', approvedRev: 1 })) });
    });
  }
  await page.goto('/triggers');
  await page.getByRole('button', { name: title }).click();
  return page.getByTestId('trigger-detail');
}

test('triggers: Arm', async ({ page, request }) => {
  const detail = await openNewTrigger(page, request);
  await expectFocusKeptWhileInFlight(page, detail.getByRole('button', { name: /^Arm revision/ }), { method: 'GET', path: /^\/api\/triggers\/[^/]+$/ });
});

test('triggers: Disarm', async ({ page, request }) => {
  const detail = await openNewTrigger(page, request, { isArmed: true });
  await expectFocusKeptWhileInFlight(page, detail.getByRole('button', { name: 'Disarm' }), { method: 'POST', path: /\/disarm$/ });
});

test('triggers: Save an edit', async ({ page, request }) => {
  const detail = await openNewTrigger(page, request);
  await detail.getByRole('button', { name: 'Edit' }).click();
  await expectFocusKeptWhileInFlight(page, detail.getByRole('button', { name: 'Save', exact: true }), { method: 'PUT', path: /^\/api\/triggers\/[^/]+$/ });
});

test('triggers: Create', async ({ page, request }) => {
  await serveOnlyNewProject(page, request);
  await page.goto('/triggers');
  await page.getByRole('button', { name: 'New trigger' }).click();
  const detail = page.getByTestId('trigger-detail');
  await detail.getByLabel('Title', { exact: true }).fill(uniqueName('Created'));
  await detail.getByLabel('Minutes').fill('10');
  await detail.getByLabel('Notification title').fill('Idle');
  await detail.getByLabel('Message').fill('A session sleeps.');
  await expectFocusKeptWhileInFlight(page, detail.getByRole('button', { name: 'Create', exact: true }), { method: 'POST', path: /^\/api\/triggers$/ });
});

test('triggers: a policy option', async ({ page, request }) => {
  const detail = await openNewTrigger(page, request);
  const otherOption = detail.getByRole('group').first().locator('button[aria-pressed="false"]').first();
  const optionName = (await otherOption.textContent())!.trim();
  const option = detail.getByRole('group').first().getByRole('button', { name: optionName, exact: true });
  await expectFocusKeptWhileInFlight(page, option, { method: 'PUT', path: /^\/api\/triggers\/[^/]+$/ });
});

async function openPlaybook(page: Page, request: APIRequestContext, { inputs = [] as object[], olderRevision = false } = {}) {
  const project = await serveOnlyNewProject(page, request);
  const name = uniqueName('Playbook');
  const created = await request.post(`${api}/api/playbooks`, { headers: adminHeaders, data: { projectId: project.id, name } });
  expect(created.ok(), await created.text()).toBe(true);
  const { id } = await created.json();
  if (inputs.length > 0) {
    await interceptDaemonGet(page, '/api/playbooks', async (route) => {
      const response = await route.fetch();
      const listed = await response.json();
      await route.fulfill({ response, json: listed.map((playbook: object) => ({ ...playbook, inputs })) });
    });
  }
  if (olderRevision) {
    await interceptDaemonGet(page, `/api/playbooks/${id}/versions`, async (route) => {
      const response = await route.fetch();
      const listed = await response.json();
      await route.fulfill({ response, json: { ...listed, versions: [{ rev: 1, source: 'edit', cellCount: 0 }], currentContentRev: 2 } });
    });
  }
  await page.goto('/triggers');
  await page.getByRole('tab', { name: 'Playbooks' }).click();
  await page.getByRole('button', { name }).click();
  return page.getByTestId('playbook-detail');
}

const PLAYBOOK_RUN = { method: 'POST', path: /^\/api\/playbooks\/[^/]+\/(run|runs)$/ } as const;

test('playbooks: Run', async ({ page, request }) => {
  const detail = await openPlaybook(page, request);
  await expectFocusKeptWhileInFlight(page, detail.getByRole('button', { name: 'Run', exact: true }), PLAYBOOK_RUN);
});

test('playbooks: Start run', async ({ page, request }) => {
  const detail = await openPlaybook(page, request, { inputs: [{ name: 'target', type: 'string', required: false }] });
  await detail.getByRole('button', { name: 'Run', exact: true }).click();
  await expectFocusKeptWhileInFlight(page, detail.getByRole('button', { name: 'Start run' }), PLAYBOOK_RUN);
});

test('playbooks: Create', async ({ page, request }) => {
  await serveOnlyNewProject(page, request);
  await page.goto('/triggers');
  await page.getByRole('tab', { name: 'Playbooks' }).click();
  await page.getByRole('button', { name: 'New playbook' }).click();
  await expectFocusKeptWhileInFlight(page, page.getByRole('form', { name: 'New playbook' }).getByRole('button', { name: 'Create' }), { method: 'POST', path: /^\/api\/playbooks$/ });
});

test('playbooks: Restore', async ({ page, request }) => {
  const detail = await openPlaybook(page, request, { olderRevision: true });
  await expectFocusKeptWhileInFlight(page, detail.getByRole('button', { name: /^Restore revision/ }), { method: 'POST', path: /restore/ });
});

test('project settings: an escalation class checkbox', async ({ page, request }) => {
  const project = await createProject(request);
  await page.goto(`/project/${project.id}`);
  const checkbox = page.getByRole('region', { name: 'Escalation policy' }).locator('input[type="checkbox"]:enabled').first();
  const fieldId = await checkbox.getAttribute('id');
  await expectFocusKeptWhileInFlight(page, page.locator(`[id="${fieldId}"]`), { method: 'PATCH', path: /^\/api\/projects\/[^/]+$/ }, 'Space');
});

/** How far the tick of a box stands out from its fill, as painted: the contrast between the lightest and darkest pixel inside its border. */
async function measurePaintedTickContrast(page: Page, box: Locator): Promise<number> {
  const picture = (await box.screenshot()).toString('base64');
  return page.evaluate(async (encodedPicture) => {
    const image = new Image();
    image.src = `data:image/png;base64,${encodedPicture}`;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext('2d')!;
    context.drawImage(image, 0, 0);
    const borderWidth = Math.ceil(image.width / 5);
    const { data } = context.getImageData(borderWidth, borderWidth, image.width - 2 * borderWidth, image.height - 2 * borderWidth);
    const linear = (channel: number) => (channel / 255 <= 0.03928 ? channel / 255 / 12.92 : ((channel / 255 + 0.055) / 1.055) ** 2.4);
    const luminances: number[] = [];
    for (let i = 0; i < data.length; i += 4) luminances.push(0.2126 * linear(data[i]) + 0.7152 * linear(data[i + 1]) + 0.0722 * linear(data[i + 2]));
    return (Math.max(...luminances) + 0.05) / (Math.min(...luminances) + 0.05);
  }, picture);
}

/** The contrast the browser's own disabled box gives its tick in the light theme. */
const LOCKED_TICK_MINIMUM_CONTRAST = 1.3;

test('project settings: a busy and a locked escalation box both refuse, and the locked tick stays visible', async ({ page, request }) => {
  const project = await createProject(request);
  await signInAsAdmin(page, { theme: 'light' });
  await page.goto(`/project/${project.id}`);
  const policy = page.getByRole('region', { name: 'Escalation policy' });
  const lockedBox = policy.getByRole('checkbox', { name: 'contract' });
  const busyBox = policy.getByRole('checkbox', { name: 'deployment' });

  await lockedBox.click({ force: true });
  await expect(lockedBox).toBeChecked();
  await expect(lockedBox).toHaveCSS('cursor', 'not-allowed');
  expect(await measurePaintedTickContrast(page, lockedBox)).toBeGreaterThanOrEqual(LOCKED_TICK_MINIMUM_CONTRAST);

  const held = await holdRequests(page, { method: 'PATCH', path: /^\/api\/projects\/[^/]+$/ });
  try {
    await policy.getByRole('checkbox', { name: 'spend' }).click();
    await expect(busyBox).toHaveAttribute('aria-disabled', 'true');
    const wasChecked = await busyBox.isChecked();
    await busyBox.click({ force: true });
    await expect(busyBox).toBeChecked({ checked: wasChecked });
    await expect(busyBox).toHaveCSS('cursor', 'not-allowed');
  } finally {
    held.release();
  }
});

test('settings diagnostics: Copy', async ({ page }) => {
  await page.goto('/settings');
  await page.getByRole('tab', { name: 'Diagnostics' }).click();
  await expectFocusKeptWhileInFlight(page, page.getByTestId('diagnostics-copy-references'), { method: 'GET', path: /^\/api\/diagnostics$/ });
});

test('settings command policy: Try it', async ({ page }) => {
  await page.goto('/settings');
  await page.getByRole('tab', { name: 'Command policy' }).click();
  await page.getByTestId('policy-try-command').fill('ls');
  await expectFocusKeptWhileInFlight(page, page.getByTestId('policy-try-button'), { method: 'POST', path: /^\/api\/command-policy\/.+/ });
});

/** Activates `option` of the open popover and holds the save: the focus is back on the trigger and stays there. */
async function expectTriggerKeepsFocusWhileSaving(page: Page, { trigger, option, request }: { trigger: Locator; option: Locator; request: HeldRequest }) {
  await trigger.focus();
  await page.keyboard.press('Enter');
  await option.focus();
  const held = await holdRequests(page, request);
  try {
    await page.keyboard.press('Enter');
    await expect.poll(held.count).toBe(1);
    await expect(trigger).toBeDisabled();
    await expect(trigger).toBeFocused();
  } finally {
    held.release();
  }
}

test('settings models: a model choice', async ({ page }) => {
  await page.goto('/settings');
  await page.getByRole('tab', { name: 'Models' }).click();
  const trigger = page.locator('[data-testid^="model-trigger-"]').first();
  await expectTriggerKeepsFocusWhileSaving(page, { trigger, option: page.locator('[role="option"][aria-selected="false"]').first(), request: { method: 'PUT', path: /^\/api\/models$/ } });
});

for (const picker of [
  { name: 'model', trigger: 'model-trigger', option: '[role="option"][aria-selected="false"]', path: /^\/api\/sessions\/[^/]+\/model$/ },
  { name: 'permission mode', trigger: 'permission-mode-trigger', option: '[role="option"][aria-selected="false"]', path: /^\/api\/sessions\/[^/]+\/permission-mode$/ },
]) {
  test(`session: the ${picker.name} picker`, async ({ page, request }) => {
    await signInAsAdmin(page, { rightPanel: 'open' });
    const session = await fakeSessions.create(request, { name: uniqueName('Picker') });
    await session.hooks.announceIdle();
    await page.goto(`/session/${session.id}`);
    await expectTriggerKeepsFocusWhileSaving(page, { trigger: page.getByTestId(picker.trigger), option: page.locator(picker.option).first(), request: { method: 'POST', path: picker.path } });
  });
}

const activityRow =(id: number) => ({ id, at: '2026-01-01T10:00:00.000Z', actorKind: 'agent', actorLabel: 'Agent', source: 'mcp', action: `action_${id}`, outcome: 'ok' });

/** Serves one page of the activity log that announces a next one, whatever the daemon holds. */
const serveOneActivityPageWithMore = (page: Page) => interceptDaemonGet(page, '/api/activity', (route) => fulfillWithJson(route, 200, { items: [activityRow(1)], nextCursor: 'next' }));

const ACTIVITY_READ = { method: 'GET', path: /^\/api\/activity$/ } as const;

test('toolkit: Load more', async ({ page }) => {
  await serveOneActivityPageWithMore(page);
  await page.goto('/toolkit');
  await page.getByRole('tab', { name: 'Activity' }).click();
  await expectFocusKeptWhileInFlight(page, page.getByRole('button', { name: 'Load more' }), ACTIVITY_READ);
});

for (const name of ['Export CSV', 'Export JSON', 'Load more']) {
  test(`audit: ${name}`, async ({ page }) => {
    await serveOneActivityPageWithMore(page);
    await page.goto('/audit');
    await expectFocusKeptWhileInFlight(page, page.getByRole('button', { name }), ACTIVITY_READ);
  });
}
