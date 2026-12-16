import { execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { E2E_FLAG_ENV, E2E_FLAG_ON } from '@openfleet/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, type Config } from './config.js';
import { startDaemon, type Daemon } from './daemon.js';
import { openDatabase } from './db/database.js';
import { PortInUseError } from './errors/portInUseError.js';
import { createFakeGemini, SESSION_ID, waitFor } from './harness/geminiCli/geminiCli.testkit.js';
import { sessionHomeFor } from './harness/geminiCli/geminiHome.js';
import { SessionRepository } from './sessions/sessionRepository.js';
import { NEW_CONVERSATION_NOTICE, SessionService } from './sessions/sessionService.js';
import { createTempDirTracker } from './tempDirTracker.js';

const GIT_TIMEOUT_MS = 10_000;
const MAXIMUM_BOOT_ATTEMPTS = 3;
const ANSWER_TIMEOUT_MS = 20_000;
const OLD_TIMESTAMP = '2026-01-01T00:00:00.000Z';
const STORED_CONVERSATION_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const tempDirs = createTempDirTracker();
let daemon: Daemon | undefined;
afterEach(async () => { vi.restoreAllMocks(); await daemon?.close(); daemon = undefined; tempDirs.removeAll(); });

// The hook URL of a launch is built from the configured port, so the daemon needs a real one, not 0.
// A port released before the daemon binds it can be taken meanwhile: the boot is retried on another one.
async function startDaemonOnAFreePort(home: string): Promise<Config> {
  for (let attempt = 1; ; attempt += 1) {
    const config = loadConfig({ OPENFLEET_HOME: home, OPENFLEET_PORT: String(await aFreePort()), [E2E_FLAG_ENV]: E2E_FLAG_ON });
    try {
      daemon = await startDaemon(config);
      return config;
    } catch (error) {
      const isPortTaken = error instanceof PortInUseError;
      if (!isPortTaken || attempt === MAXIMUM_BOOT_ATTEMPTS) throw error;
    }
  }
}

async function aFreePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolveListening) => server.listen(0, '127.0.0.1', resolveListening));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolveClosed) => server.close(() => resolveClosed()));
  return port;
}

type PreviousRun = { isConversationSolicited: boolean; conversationSurvivesTheSweep?: boolean; isDirectoryALinkToTheRepository?: boolean };

/** Boots a daemon over a Gemini session the previous run left, wired to a fake `gemini` that records its arguments. */
async function bootOverAGeminiSessionLeftByThePreviousRun({ isConversationSolicited, conversationSurvivesTheSweep = false, isDirectoryALinkToTheRepository = false }: PreviousRun) {
  const fakeGemini = createFakeGemini({ root: tempDirs.make('of-fake-gemini-'), turns: [{ mode: 'success', response: 'fake answer' }] });
  const repositoryDirectory = realpathSync(tempDirs.make('of-gemini-repository-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repositoryDirectory, timeout: GIT_TIMEOUT_MS, stdio: 'ignore' });
  git('init', '--quiet');
  git('remote', 'add', 'origin', 'git@example.test:acme/some-repository.git');
  const home = tempDirs.make('of-daemon-gemini-resume-');
  writeFileSync(join(home, 'config.json'), JSON.stringify({ geminiCli: { reservedRepositories: ['acme/some-repository.git'], binaryPath: fakeGemini.binaryPath } }));
  const config = loadConfig({ OPENFLEET_HOME: home, OPENFLEET_PORT: '0', [E2E_FLAG_ENV]: E2E_FLAG_ON });
  const sessionDirectory = isDirectoryALinkToTheRepository ? join(tempDirs.make('of-gemini-link-'), 'a-link-named-otherwise') : repositoryDirectory;
  if (isDirectoryALinkToTheRepository) symlinkSync(repositoryDirectory, sessionDirectory);
  const conversationsFolder = join(sessionHomeFor({ sessionsRoot: config.sessionsRoot, repositoryName: basename(repositoryDirectory), sessionId: SESSION_ID }), '.gemini', 'tmp');

  const db = openDatabase(config.dbPath);
  const sessionRepository = new SessionRepository(db);
  sessionRepository.insert({ id: SESSION_ID, name: 'gemini', emoji: '🤖', directory: sessionDirectory, worktree: null, model: null, parent_id: null, role: null, harness: 'gemini-cli',
    state: 'idle' as never, state_since: OLD_TIMESTAMP, hook_token: 'hook-token', mcp_token: 'mcp-token', permission_mode: null, branch: null, created_at: OLD_TIMESTAMP });
  sessionRepository.setDirectoryRealpath(SESSION_ID, repositoryDirectory);
  sessionRepository.setCliSessionId(SESSION_ID, STORED_CONVERSATION_ID);
  sessionRepository.setCurrentConversationPrompted(SESSION_ID, isConversationSolicited);
  db.close();
  const writeTheConversation = () => {
    mkdirSync(join(conversationsFolder, 'chats'), { recursive: true });
    writeFileSync(join(conversationsFolder, 'chats', 'conversation'), '');
  };
  writeTheConversation();

  if (conversationSurvivesTheSweep) {
    const resumeAll = SessionService.prototype.resumeAll;
    vi.spyOn(SessionService.prototype, 'resumeAll').mockImplementation(function (this: SessionService, ...args) { writeTheConversation(); return resumeAll.apply(this, args); });
  }
  const bootedConfig = await startDaemonOnAFreePort(home);
  return { config: bootedConfig, fakeGemini };
}

async function sendAMessageToTheSession({ adminToken }: Config): Promise<void> {
  await fetch(`${daemon!.server.url}/api/sessions/${SESSION_ID}/messages`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${adminToken}` }, body: JSON.stringify({ body: 'hello' }) });
}

async function firstTurnArguments(previousRun: PreviousRun): Promise<{ args: string[]; config: Config }> {
  const { config, fakeGemini } = await bootOverAGeminiSessionLeftByThePreviousRun(previousRun);
  await sendAMessageToTheSession(config);
  await waitFor(() => fakeGemini.calls().length > 0, 'the first Gemini turn');
  await waitForTheAnswerOfTheFirstTurn(config);
  return { args: fakeGemini.calls()[0]!.argv, config };
}

const outputOfTheSession = async (config: Config): Promise<string> => {
  const response = await fetch(`${daemon!.server.url}/api/sessions/${SESSION_ID}/output`, { headers: { authorization: `Bearer ${config.adminToken}` } });
  return ((await response.json()) as { output: string }).output;
};
// The answer reaches the output once the settings file of the turn is removed.
async function waitForTheAnswerOfTheFirstTurn(config: Config): Promise<void> {
  const deadline = Date.now() + ANSWER_TIMEOUT_MS;
  while (!(await outputOfTheSession(config)).includes('fake answer')) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the answer of the first turn');
    await new Promise((resolveTick) => setTimeout(resolveTick, 20));
  }
}
const valueAfter = (args: string[], flag: string): string | undefined => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);

describe('a Gemini session resumed by a daemon that restarted', () => {
  it('starts a fresh conversation and announces it when the conversation was lost and the session had been solicited', async () => {
    const recordConversationId = vi.spyOn(SessionRepository.prototype, 'setCliSessionId');

    const { args, config } = await firstTurnArguments({ isConversationSolicited: true });

    const freshConversationId = valueAfter(args, '--session-id');
    expect(freshConversationId).toMatch(UUID_PATTERN);
    expect(freshConversationId).not.toBe(STORED_CONVERSATION_ID);
    expect(args).not.toContain('--resume');
    expect(recordConversationId).toHaveBeenCalledWith(SESSION_ID, freshConversationId);
    expect(await outputOfTheSession(config)).toContain(NEW_CONVERSATION_NOTICE);
  });

  it('starts again under its own conversation id, without announcement, when the session had never been solicited', async () => {
    const { args, config } = await firstTurnArguments({ isConversationSolicited: false });

    expect(valueAfter(args, '--session-id')).toBe(STORED_CONVERSATION_ID);
    expect(args).not.toContain('--resume');
    expect(await outputOfTheSession(config)).not.toContain(NEW_CONVERSATION_NOTICE);
  });

  it('resumes the latest conversation when its folder is still there', async () => {
    const { args, config } = await firstTurnArguments({ isConversationSolicited: true, conversationSurvivesTheSweep: true });

    expect(valueAfter(args, '--resume')).toBe('latest');
    expect(args).not.toContain('--session-id');
    expect(await outputOfTheSession(config)).not.toContain(NEW_CONVERSATION_NOTICE);
  });

  it('resumes the latest conversation when the session directory is a link to the repository under another name', async () => {
    const { args } = await firstTurnArguments({ isConversationSolicited: true, conversationSurvivesTheSweep: true, isDirectoryALinkToTheRepository: true });

    expect(valueAfter(args, '--resume')).toBe('latest');
    expect(args).not.toContain('--session-id');
  });

  // Scope: the files under the daemon home (database aside) once the first turn has answered; the fake binary's own call records are elsewhere.
  it('leaves no file under the daemon home, the database aside, that holds the MCP token of the resumed session', async () => {
    const { config } = await firstTurnArguments({ isConversationSolicited: true });
    const mcpToken = (() => { const db = openDatabase(config.dbPath); try { return (db.prepare('SELECT mcp_token FROM sessions WHERE id = ?').get(SESSION_ID) as { mcp_token: string }).mcp_token; } finally { db.close(); } })();

    const filesUnder = (folder: string): string[] => readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? filesUnder(join(folder, entry.name)) : [join(folder, entry.name)]));
    const filesHoldingTheToken = filesUnder(config.home).filter((file) => !file.startsWith(config.dbPath) && readFileSync(file).includes(mcpToken));

    expect(filesHoldingTheToken).toEqual([]);
  });
});
