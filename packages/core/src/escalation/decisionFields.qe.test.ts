import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { DEFAULT_ESCALATION_POLICY, type EscalationView } from '@openfleet/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LONG_WALL_CLOCK_WAIT_MS } from '../__testing__/wallClockWait.js';
import { loadConfig } from '../config.js';
import { startDaemon } from '../daemon.js';
import { openDatabase } from '../db/database.js';
import { ProjectRepository } from '../projects/projectRepository.js';
import { createTempDirTracker } from '../tempDirTracker.js';
import { completeHumanQuestion } from './humanQuestion.testkit.js';

const PROJECT_ID = randomUUID();
const TICKET = 'CCM-123';
const ZERO_WIDTH_SPACE = String.fromCharCode(0x200b);

type Daemon = Awaited<ReturnType<typeof startDaemon>>;
type Json = Record<string, unknown>;

let daemon: Daemon;
let adminToken: string;
let worktreesRoot: string;
let clients: Client[];
const directories = createTempDirTracker();

const rawText = (result: unknown): string => (result as { content: { text: string }[] }).content[0]!.text;
const parsed = (result: unknown) => JSON.parse(rawText(result));
const tokenOf = (sessionId: string) => (daemon.db.prepare('SELECT mcp_token FROM sessions WHERE id = ?').get(sessionId) as { mcp_token: string }).mcp_token;

const adminApi = (path: string, options: RequestInit = {}) => fetch(`${daemon.server.url}${path}`, {
  ...options, headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}`, ...options.headers },
});

async function connect(sessionId: string): Promise<Client> {
  const client = new Client({ name: 'decision-fields-qe', version: '1' });
  clients.push(client);
  await client.connect(new StreamableHTTPClientTransport(new URL(`${daemon.server.url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${tokenOf(sessionId)}` } } }));
  return client;
}

async function spawn(parent: Client, extra: Json = {}): Promise<{ id: string; client: Client }> {
  const directory = join(worktreesRoot, `child-${randomUUID()}`);
  mkdirSync(directory);
  const created = parsed(await parent.callTool({ name: 'create_session', arguments: { directory, name: `Spawned ${randomUUID()}`, allow_duplicate: true, model: 'sonnet', ...extra } }));
  return { id: created.id as string, client: await connect(created.id) };
}

async function aNote(title: string): Promise<{ id: string }> {
  const response = await adminApi('/api/notes', { method: 'POST', body: JSON.stringify({ projectId: PROJECT_ID, title, bodyMd: `# ${title}\n\n## Plan\n\nthe plan` }) });
  const created = (await response.json()) as { id?: string; data?: { id: string } };
  return { id: created.id ?? created.data!.id };
}

async function bootManager() {
  const root = await adminApi('/api/sessions', { method: 'POST', body: JSON.stringify({ directory: worktreesRoot, name: `Root ${randomUUID()}`, harness: 'fake', emoji: '🤖', projectId: PROJECT_ID }) });
  const rootClient = await connect(((await root.json()) as { id: string }).id);
  const manager = await spawn(rootClient, { manager: { children_cap: 3, mission: 'Ship', pulse_seconds: 3600 } });
  await manager.client.callTool({ name: 'get_manager_base', arguments: {} });
  const planNote = await aNote('Plan');
  const submit = (questions: unknown[]) => manager.client.callTool({ name: 'submit_plan_questions', arguments: { ticket: TICKET, plan_note_id: planNote.id, questions } });
  return { manager, submit };
}

const technical = (id: string) => ({ id, text: `how to name the helper ${id}`, class: 'technical' });
const bareContractQuestion = (id: string) => ({ id, text: 'may we bump the contract_version?', class: 'contract' });

const storedQuestionCount = () => (daemon.db.prepare('SELECT COUNT(*) AS count FROM plan_questions').get() as { count: number }).count;
const storedEscalationCount = () => (daemon.db.prepare('SELECT COUNT(*) AS count FROM escalations').get() as { count: number }).count;
const arbiterIds = () => (daemon.db.prepare("SELECT id FROM sessions WHERE role = 'arbiter'").all() as { id: string }[]).map(({ id }) => id);
const questionsForHumanOf = (managerId: string): string[] => {
  const row = daemon.db.prepare('SELECT sections_json FROM session_working_states WHERE session_id = ?').get(managerId) as { sections_json: string } | undefined;
  return row ? (JSON.parse(row.sections_json) as { questionsForHuman: string[] }).questionsForHuman : [];
};
const pendingEscalations = async () => (await (await adminApi('/api/escalations')).json()) as EscalationView[];
const pendingQuestions = async () => (await pendingEscalations()).flatMap(({ questions }) => questions);
const limitArbiterRunsToOne = () => daemon.db.prepare('UPDATE projects SET escalation_policy_json = ? WHERE id = ?')
  .run(JSON.stringify({ ...DEFAULT_ESCALATION_POLICY, maxArbiterRunsPerTicket: 1 }), PROJECT_ID);

const expectNothingStored = (managerId: string) => {
  expect(storedQuestionCount()).toBe(0);
  expect(storedEscalationCount()).toBe(0);
  expect(questionsForHumanOf(managerId)).toEqual([]);
};

beforeEach(async () => {
  clients = [];
  const home = directories.make('decision-fields-qe-');
  const config = loadConfig({ OPENFLEET_HOME: home, OPENFLEET_PORT: '0', OPENFLEET_E2E: '1' });
  adminToken = config.adminToken;
  worktreesRoot = config.worktreesRoot;
  mkdirSync(worktreesRoot, { recursive: true });
  const seedDb = openDatabase(config.dbPath);
  new ProjectRepository(seedDb).insert({ id: PROJECT_ID, name: 'Fleet', docsFolderPath: null, createdAt: 't0' });
  seedDb.close();
  daemon = await startDaemon(config, { claudeConfigPath: join(home, 'harness-config.json'), power: { api: { acquire: () => ({ release: () => {} }) } }, arbiter: { schedule: () => () => {} } });
});

afterEach(async () => {
  for (const client of clients) await client.close();
  await daemon.close();
  daemon.db.close();
  directories.removeAll();
});

describe('QE — a question for the human carries the six decision fields', () => {
  it('refuses a contract question without the fields, naming its id and each missing field, and stores nothing', async () => {
    const { manager, submit } = await bootManager();

    const result = await submit([bareContractQuestion('q1')]);

    expect(result.isError).toBe(true);
    expect(rawText(result)).toMatch(/^error invalid_body: /);
    for (const named of ['q1', 'context', 'why_now', 'options', 'recommendation', 'expected_answer']) expect(rawText(result)).toContain(named);
    expectNothingStored(manager.id);
  });

  it('refuses the whole batch when one human question is incomplete, and launches no arbiter', async () => {
    const { manager, submit } = await bootManager();

    const result = await submit([completeHumanQuestion('q1'), bareContractQuestion('q2'), technical('q3')]);

    expect(result.isError).toBe(true);
    expect(rawText(result)).toContain('q2');
    expectNothingStored(manager.id);
    expect(arbiterIds()).toEqual([]);
  });

  it('accepts a complete question and serves its three new fields', async () => {
    const { submit } = await bootManager();

    const result = await submit([completeHumanQuestion('q1')]);

    expect(result.isError).toBeFalsy();
    expect(await pendingQuestions()).toEqual([expect.objectContaining({
      context: 'The export job writes one file per team.', whyNow: 'The next slice needs the file name.', expectedAnswer: 'one of the two options',
    })]);
  });

  it('accepts a technical question without the fields and sends it to the arbiter', async () => {
    const { submit } = await bootManager();

    const result = await submit([technical('q1')]);

    expect(result.isError).toBeFalsy();
    expect(parsed(result)).toMatchObject({ arbiter: { status: 'pending', question_ids: ['q1'] }, human: null });
  });

  it('creates the escalation, without the fields, when the arbiter hands an incomplete question to the human', async () => {
    const { submit } = await bootManager();
    const { batch_id: batchId } = parsed(await submit([technical('q1')]));
    await vi.waitFor(() => expect(arbiterIds()).toHaveLength(1), { timeout: LONG_WALL_CLOCK_WAIT_MS });
    const arbiter = await connect(arbiterIds()[0]!);

    await arbiter.callTool({ name: 'report_arbiter_opinion', arguments: {
      batch_id: batchId, criteria: { opinion: 'not_asked', reasons: [] },
      decisions: [{ question_id: 'q1', verdict: 'needs_human', decision: 'only a human can weigh this', rationale: 'it changes who pays' }],
    } });

    const [question] = await pendingQuestions();
    expect(question).toMatchObject({ questionId: 'q1', status: 'pending_human' });
    expect(question).not.toHaveProperty('context');
    expect(question).not.toHaveProperty('whyNow');
    expect(question).not.toHaveProperty('expectedAnswer');
  });

  it('accepts the call and escalates without the fields when the arbiter quota of the ticket is spent', async () => {
    limitArbiterRunsToOne();
    const { submit } = await bootManager();
    await submit([technical('q1')]);
    await vi.waitFor(() => expect(arbiterIds()).toHaveLength(1), { timeout: LONG_WALL_CLOCK_WAIT_MS });

    const result = await submit([technical('q2')]);

    expect(result.isError).toBeFalsy();
    expect(parsed(result).arbiter).toEqual({ status: 'escalated', reason: 'arbiter_quota', question_ids: ['q2'] });
    const [question] = await pendingQuestions();
    expect(question).not.toHaveProperty('context');
  });

  it('refuses a bare question of an unknown class, and stores nothing', async () => {
    const { manager, submit } = await bootManager();

    const result = await submit([{ id: 'q1', text: 'tabs or spaces', class: 'banana' }]);

    expect(rawText(result)).toMatch(/^error invalid_body: .*q1: missing or empty context/s);
    expectNothingStored(manager.id);
  });

  it('refuses a bare second reopen, which goes to the human, and stores nothing more', async () => {
    const { submit } = await bootManager();
    const evidence = { claim: 'the other helper is faster', status: 'proven', command: 'pnpm bench', output: 'old: 3ms new: 1ms' };
    const decideNextBatch = async (question: Json, arbiterRun: number) => {
      const { batch_id: batchId } = parsed(await submit([question]));
      await vi.waitFor(() => expect(arbiterIds()).toHaveLength(arbiterRun), { timeout: LONG_WALL_CLOCK_WAIT_MS });
      const arbiter = await connect(arbiterIds().at(-1)!);
      await arbiter.callTool({ name: 'report_arbiter_opinion', arguments: {
        batch_id: batchId, criteria: { opinion: 'not_asked', reasons: [] },
        decisions: [{ question_id: question.id, verdict: 'decided', decision: 'use the plain name', rationale: 'it reads best' }],
      } });
    };
    await decideNextBatch(technical('q1'), 1);
    await decideNextBatch({ ...technical('n1'), reopens: 'q1', resolution: evidence }, 2);

    const result = await submit([{ ...technical('n2'), reopens: 'n1', resolution: evidence }]);

    expect(rawText(result)).toMatch(/^error invalid_body: .*n2: missing or empty context/s);
    expect(storedQuestionCount()).toBe(2);
    expect(storedEscalationCount()).toBe(0);
  });

  it('removes a rewritten line behind the prefix of the escalation when a human answers it', async () => {
    const { manager, submit } = await bootManager();
    await submit([completeHumanQuestion('q1')]);
    const [daemonItem] = questionsForHumanOf(manager.id);
    await manager.client.callTool({ name: 'update_working_state', arguments: {
      plan: [], todo: [], remaining: [], internal_questions: [], blockers: [], questions_for_human: [`${daemonItem!}. Or shall I drop it?`],
    } });
    const [escalation] = await pendingEscalations();

    const response = await adminApi(`/api/escalations/${escalation!.id}/answer`, { method: 'POST', body: JSON.stringify({ answers: [{ question_id: 'q1', answer: 'one file per team' }] }) });

    expect(response.status).toBe(200);
    expect(questionsForHumanOf(manager.id)).toEqual([]);
  });

  it.each([0xfe00, 0xfe0f, 0x034f, 0x180b, 0xe0100, 0x17b4])('refuses fields and an option made only of the undisplayed character %i', async (codePoint) => {
    const { manager, submit } = await bootManager();
    const blank = String.fromCodePoint(codePoint);

    const result = await submit([completeHumanQuestion('q1', {
      text: blank, context: blank, why_now: blank, options: ['ship', blank], recommendation: blank, expected_answer: blank,
    })]);

    expect(rawText(result)).toContain('q1: missing or empty text, context, why_now, options (2 to 4, distinct and not empty), recommendation, expected_answer');
    expectNothingStored(manager.id);
  });

  it('refuses a field made of one ANSI sequence, which shows nothing once cleaned', async () => {
    const { manager, submit } = await bootManager();
    const ansiSequence = `${String.fromCharCode(0x1b)}[31m`;

    const result = await submit([completeHumanQuestion('q1', { context: ansiSequence })]);

    expect(rawText(result)).toContain('q1: missing or empty context');
    expectNothingStored(manager.id);
  });

  it('accepts values of a single visible character', async () => {
    const { submit } = await bootManager();

    const result = await submit([completeHumanQuestion('q1', {
      text: '?', context: 'a', why_now: 'b', options: ['c', 'd'], recommendation: 'c', expected_answer: 'e',
    })]);

    expect(result.isError).toBeFalsy();
    expect(await pendingQuestions()).toHaveLength(1);
  });

  it.each([
    ['text', ZERO_WIDTH_SPACE],
    ['context', '   '],
    ['why_now', ZERO_WIDTH_SPACE],
    ['expected_answer', ` ${ZERO_WIDTH_SPACE} `],
    ['recommendation', ZERO_WIDTH_SPACE],
  ])('refuses a %s that is empty once cleaned', async (field, blank) => {
    const { manager, submit } = await bootManager();

    const result = await submit([completeHumanQuestion('q1', { [field]: blank })]);

    expect(rawText(result)).toMatch(new RegExp(`^error invalid_body: .*missing or empty .*${field}`, 's'));
    expect(rawText(result)).not.toContain('Unrecognized');
    expectNothingStored(manager.id);
  });

  it.each([
    ['a single option', ['ship']],
    ['two identical options', ['ship', 'ship ']],
    ['an option that is empty once cleaned', ['ship', ZERO_WIDTH_SPACE]],
  ])('refuses %s', async (_label, options) => {
    const { manager, submit } = await bootManager();

    const result = await submit([completeHumanQuestion('q1', { options })]);

    expect(rawText(result)).toMatch(/^error invalid_body: .*options/s);
    expectNothingStored(manager.id);
  });

  it.each(['context', 'why_now', 'expected_answer'])('masks a secret written in %s', async (field) => {
    const { submit } = await bootManager();
    const fakeToken = ['gh', 'p_'].join('') + 'abcdefghijklmnopqrstuvwxyz0123456789';

    const result = await submit([completeHumanQuestion('q1', { [field]: `use ${fakeToken} here` })]);

    expect(result.isError).toBeFalsy();
    expect(await pendingQuestions()).toHaveLength(1);
    expect(JSON.stringify(await pendingEscalations())).not.toContain(fakeToken);
  });

  it.each(['context', 'why_now', 'expected_answer'])('routes a technical question to the human when only %s mentions a migration', async (field) => {
    const { submit } = await bootManager();

    const result = await submit([completeHumanQuestion('q1', { class: 'technical', text: 'how to name the file?', [field]: 'this needs a migration' })]);

    expect(result.isError).toBeFalsy();
    expect(parsed(result).human).toMatchObject({ question_ids: ['q1'] });
  });
});
