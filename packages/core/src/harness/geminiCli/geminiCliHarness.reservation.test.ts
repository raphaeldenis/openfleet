import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionSpec } from '@openfleet/shared';
import { createFakeGemini, createTestWorkspace, type TestWorkspace } from './geminiCli.testkit.js';
import { GeminiCliHarness } from './geminiCliHarness.js';

const GIT_SETUP_TIMEOUT_MS = 10_000;
const RESERVED_REPOSITORY = 'acme/reserved-app.git';
const RESERVED_ORIGIN = 'git@example.test:acme/reserved-app.git';
const OTHER_ORIGIN = 'git@example.test:acme/other-app.git';
const SLOW_GIT_SECONDS = 1;
const TICK_INTERVAL_MS = 20;
const MINIMUM_TICKS_WHILE_GIT_RUNS = 10;

afterEach(() => vi.unstubAllEnvs());

function repositoryWithOrigin({ workspace, origin }: { workspace: TestWorkspace; origin: string }): string {
  const run = (args: string[]) => execFileSync('git', args, { cwd: workspace.repositoryDirectory, timeout: GIT_SETUP_TIMEOUT_MS, stdio: 'ignore' });
  run(['init', '--quiet']);
  run(['remote', 'add', 'origin', origin]);
  return workspace.repositoryDirectory;
}

function harnessReserving({ workspace, reservedRepositories }: { workspace: TestWorkspace; reservedRepositories: string[] }): GeminiCliHarness {
  const { binaryPath } = createFakeGemini({ root: workspace.root, turns: [] });
  return new GeminiCliHarness({ binaryPath, sessionsRoot: workspace.sessionsRoot, userHome: workspace.userHome, systemPoliciesDirectory: workspace.absentSystemPoliciesDirectory, reservedRepositories });
}

function specIn(directory: string): SessionSpec {
  return { name: 'worker', emoji: '🤖', directory, harness: 'gemini-cli' };
}

/** A folder holding a `git` that runs `script` instead of the real one; the PATH of the test is that folder only. */
function putFakeGitOnPath({ workspace, script }: { workspace: TestWorkspace; script: string }): void {
  const fakeGitDirectory = join(workspace.root, 'fake-git-bin');
  mkdirSync(fakeGitDirectory);
  const fakeGit = join(fakeGitDirectory, 'git');
  writeFileSync(fakeGit, `#!/bin/sh\n${script}\n`);
  chmodSync(fakeGit, 0o755);
  vi.stubEnv('PATH', fakeGitDirectory);
}

describe('the repository reservation of the Gemini adapter', () => {
  it('refuses a directory whose origin is not reserved, without quoting the origin', async () => {
    const workspace = createTestWorkspace();
    const directory = repositoryWithOrigin({ workspace, origin: OTHER_ORIGIN });
    const harness = harnessReserving({ workspace, reservedRepositories: [RESERVED_REPOSITORY] });

    const refusal = await harness.refusalOf(specIn(directory));

    expect(refusal?.code).toBe('gemini_repo_not_reserved');
    expect(refusal?.message).not.toContain('other-app');
    expect(refusal?.message).not.toContain('example.test');
  });

  it('accepts a directory whose origin is reserved', async () => {
    const workspace = createTestWorkspace();
    const directory = repositoryWithOrigin({ workspace, origin: RESERVED_ORIGIN });
    const harness = harnessReserving({ workspace, reservedRepositories: [RESERVED_REPOSITORY] });

    const refusal = await harness.refusalOf(specIn(directory));

    expect(refusal).toBeUndefined();
  });

  it('refuses when the origin cannot be read: a folder that is not a repository, a repository without origin, a folder that does not exist', async () => {
    const workspace = createTestWorkspace();
    const harness = harnessReserving({ workspace, reservedRepositories: [RESERVED_REPOSITORY] });
    const folderThatIsNotARepository = workspace.repositoryDirectory;
    const repositoryWithoutOrigin = join(workspace.root, 'without-origin');
    mkdirSync(repositoryWithoutOrigin);
    execFileSync('git', ['init', '--quiet'], { cwd: repositoryWithoutOrigin, timeout: GIT_SETUP_TIMEOUT_MS, stdio: 'ignore' });
    const folderThatDoesNotExist = join(workspace.root, 'missing');

    const refusals = await Promise.all([folderThatIsNotARepository, repositoryWithoutOrigin, folderThatDoesNotExist].map((directory) => harness.refusalOf(specIn(directory))));

    expect(refusals.map((refusal) => refusal?.code)).toEqual(['gemini_repo_not_reserved', 'gemini_repo_not_reserved', 'gemini_repo_not_reserved']);
  });
});

describe('the Git read behind the reservation', () => {
  it('leaves the daemon serving other work while Git is slow', async () => {
    const workspace = createTestWorkspace();
    const directory = repositoryWithOrigin({ workspace, origin: RESERVED_ORIGIN });
    const harness = harnessReserving({ workspace, reservedRepositories: [RESERVED_REPOSITORY] });
    putFakeGitOnPath({ workspace, script: `/bin/sleep ${SLOW_GIT_SECONDS}\necho '${RESERVED_ORIGIN}'` });
    let ticks = 0;
    const ticker = setInterval(() => { ticks += 1; }, TICK_INTERVAL_MS);

    await harness.refusalOf(specIn(directory));
    clearInterval(ticker);

    expect(ticks).toBeGreaterThan(MINIMUM_TICKS_WHILE_GIT_RUNS);
  });

  it('refuses an origin report larger than the cap instead of reading it whole', async () => {
    const workspace = createTestWorkspace();
    const directory = repositoryWithOrigin({ workspace, origin: OTHER_ORIGIN });
    const harness = harnessReserving({ workspace, reservedRepositories: [RESERVED_REPOSITORY] });
    putFakeGitOnPath({ workspace, script: `echo '${RESERVED_ORIGIN}'\n/usr/bin/head -c 200000 /dev/zero | /usr/bin/tr '\\000' ' '` });

    const refusal = await harness.refusalOf(specIn(directory));

    expect(refusal?.code).toBe('gemini_repo_not_reserved');
  });

  it.each([
    { variable: 'GIT_DIR', value: (reservedRepository: string) => join(reservedRepository, '.git') },
    { variable: 'GIT_CONFIG_COUNT', value: () => '1' },
  ])('ignores $variable inherited from the daemon environment', async ({ variable, value }) => {
    const workspace = createTestWorkspace();
    const reservedRepository = join(workspace.root, 'reserved');
    mkdirSync(reservedRepository);
    execFileSync('git', ['init', '--quiet'], { cwd: reservedRepository, timeout: GIT_SETUP_TIMEOUT_MS, stdio: 'ignore' });
    execFileSync('git', ['remote', 'add', 'origin', RESERVED_ORIGIN], { cwd: reservedRepository, timeout: GIT_SETUP_TIMEOUT_MS, stdio: 'ignore' });
    const directory = repositoryWithOrigin({ workspace, origin: OTHER_ORIGIN });
    const harness = harnessReserving({ workspace, reservedRepositories: [RESERVED_REPOSITORY] });
    vi.stubEnv(variable, value(reservedRepository));
    vi.stubEnv('GIT_CONFIG_KEY_0', 'remote.origin.url');
    vi.stubEnv('GIT_CONFIG_VALUE_0', RESERVED_ORIGIN);

    const refusal = await harness.refusalOf(specIn(directory));

    expect(refusal?.code).toBe('gemini_repo_not_reserved');
  });
});
