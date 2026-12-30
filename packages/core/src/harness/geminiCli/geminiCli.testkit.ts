import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach } from 'vitest';
import { LONG_WALL_CLOCK_WAIT_MS } from '../../__testing__/wallClockWait.js';
import type { HarnessLaunch } from '../harness.js';

const FAKE_GEMINI_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-gemini.mjs');
const FAKE_GEMINI_WRAPPER = join(dirname(FAKE_GEMINI_SCRIPT), 'fake-gemini-wrapper.sh');
const POLL_INTERVAL_MS = 10;

export interface FakeGeminiTurn {
  mode: 'success' | 'slow' | 'quota' | 'garbage' | 'crash' | 'child' | 'hang' | 'hang-ignoring-sigint' | 'hang-ignoring-signals' | 'leader-exits-child-holds-pipes';
  response?: string;
  /** The raw text a `crash` writes on standard error, for a test that needs a particular layout. */
  stderr?: string;
  delayMs?: number;
}

export interface FakeGeminiCall {
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  stdin: string;
  pid: number;
  startedAtMs: number;
  endedAtMs?: number;
  childPid?: number;
  settingsText: string | null;
  policyText: string | null;
}

export interface FakeGemini {
  binaryPath: string;
  calls(): FakeGeminiCall[];
}

export interface TestWorkspace {
  root: string;
  sessionsRoot: string;
  loginRoot: string;
  userHome: string;
  repositoryDirectory: string;
  /** A system policy folder that does not exist: the tests never read the real one. */
  absentSystemPoliciesDirectory: string;
}

const createdRoots: string[] = [];

// A test may leave a folder read-only to provoke a failure, and a fake token in a file: both go when the test ends.
afterEach(() => {
  createdRoots.splice(0).forEach((root) => {
    makeEveryFolderWritable(root);
    rmSync(root, { recursive: true, force: true });
  });
});

function makeEveryFolderWritable(path: string): void {
  chmodSync(path, 0o700);
  const entries = readdirSync(path, { withFileTypes: true });
  entries.filter((entry) => entry.isDirectory()).forEach((entry) => makeEveryFolderWritable(join(path, entry.name)));
}

/** A throwaway folder tree under the operating system temporary folder: sessions root, user home and a repository. It is removed after each test. */
export function createTestWorkspace(): TestWorkspace {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gemini-l4-')));
  createdRoots.push(root);
  const workspace = { root, sessionsRoot: join(root, 'sessions'), loginRoot: join(root, 'gemini-login'), userHome: join(root, 'user'), repositoryDirectory: join(root, 'repository'), absentSystemPoliciesDirectory: join(root, 'no-system-policies') };
  [workspace.sessionsRoot, workspace.userHome, workspace.repositoryDirectory].forEach((directory) => mkdirSync(directory, { recursive: true }));
  return workspace;
}

/** Writes a wrapper that runs the fake Gemini script with the scripted turns, and returns the path of the wrapper. */
export function createFakeGemini({ root, turns }: { root: string; turns: FakeGeminiTurn[] }): FakeGemini {
  const fakeDirectory = mkdtempSync(join(root, 'fake-gemini-'));
  writeFileSync(join(fakeDirectory, 'scenario.json'), JSON.stringify({ turns }));
  const binaryPath = join(fakeDirectory, 'gemini');
  writeFileSync(join(fakeDirectory, 'launch.sh'), `FAKE_GEMINI_DIR='${fakeDirectory}' exec '${process.execPath}' '${FAKE_GEMINI_SCRIPT}' "$@"\n`);
  symlinkSync(FAKE_GEMINI_WRAPPER, binaryPath);
  const callsDirectory = join(fakeDirectory, 'calls');
  const calls = (): FakeGeminiCall[] => {
    const fileNames = safeReaddir(callsDirectory).sort((a, b) => parseInt(a, 10) - parseInt(b, 10));
    return fileNames.map((fileName) => JSON.parse(readFileSync(join(callsDirectory, fileName), 'utf8')) as FakeGeminiCall);
  };
  return { binaryPath, calls };
}

function safeReaddir(directory: string): string[] {
  try {
    return readdirSync(directory);
  } catch {
    return [];
  }
}

export interface ReceivedHook {
  path: string;
  body: Record<string, unknown>;
}

export interface HookServer {
  url: string;
  hooks: ReceivedHook[];
  eventNames(): string[];
  close(): Promise<void>;
}

/** A local HTTP server that records the hooks the harness posts, as the daemon's hook server would receive them. */
export async function startHookServer(): Promise<HookServer> {
  const hooks: ReceivedHook[] = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const isCompleteJson = body.trim().startsWith('{') && body.trim().endsWith('}');
      if (isCompleteJson) hooks.push({ path: request.url ?? '', body: JSON.parse(body) as Record<string, unknown> });
      response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
  });
  await new Promise<void>((resolveListening) => server.listen(0, '127.0.0.1', resolveListening));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}/hooks/hook-token`,
    hooks,
    eventNames: () => hooks.map((hook) => String(hook.body['hook_event_name'])),
    close: () => new Promise<void>((resolveClosed) => { server.closeIdleConnections(); server.close(() => resolveClosed()); }),
  };
}

export const SESSION_ID = '11111111-2222-4333-8444-555555555555';

export function launchFor({ workspace, hookUrl, overrides = {} }: { workspace: TestWorkspace; hookUrl: string; overrides?: Partial<HarnessLaunch> }): HarnessLaunch {
  return {
    sessionId: SESSION_ID,
    directory: workspace.repositoryDirectory,
    hookUrl,
    mcpUrl: 'http://127.0.0.1:9/mcp',
    mcpToken: 'mcp-token-canary',
    displayName: 'gemini test',
    ...overrides,
  };
}

export async function waitFor(condition: () => boolean, description: string, timeoutMs = LONG_WALL_CLOCK_WAIT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${description}`);
    await new Promise((resolveTick) => setTimeout(resolveTick, POLL_INTERVAL_MS));
  }
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The text of every regular file under a folder, to look for a secret a turn left behind. */
export function textOfEveryFileUnder(root: string): { path: string; text: string }[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    if (entry.isDirectory()) return textOfEveryFileUnder(path);
    return entry.isFile() ? [{ path, text: readFileSync(path, 'utf8') }] : [];
  });
}
