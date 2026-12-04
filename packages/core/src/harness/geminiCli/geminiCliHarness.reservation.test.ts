import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SessionSpec } from '@openfleet/shared';
import { createFakeGemini, createTestWorkspace, type TestWorkspace } from './geminiCli.testkit.js';
import { GeminiCliHarness } from './geminiCliHarness.js';

const GIT_SETUP_TIMEOUT_MS = 10_000;
const RESERVED_REPOSITORY = 'acme/reserved-app.git';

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

describe('the repository reservation of the Gemini adapter', () => {
  it('refuses a directory whose origin is not reserved, without quoting the origin', () => {
    const workspace = createTestWorkspace();
    const directory = repositoryWithOrigin({ workspace, origin: 'git@example.test:acme/other-app.git' });
    const harness = harnessReserving({ workspace, reservedRepositories: [RESERVED_REPOSITORY] });

    const refusal = harness.refusalOf(specIn(directory));

    expect(refusal?.code).toBe('gemini_repo_not_reserved');
    expect(refusal?.message).not.toContain('other-app');
    expect(refusal?.message).not.toContain('example.test');
  });

  it.each([
    { description: 'an ssh origin', origin: 'git@example.test:acme/reserved-app.git' },
    { description: 'an https origin', origin: 'https://example.test/acme/reserved-app.git' },
  ])('accepts $description whose last segment is the reserved repository', ({ origin }) => {
    const workspace = createTestWorkspace();
    const directory = repositoryWithOrigin({ workspace, origin });
    const harness = harnessReserving({ workspace, reservedRepositories: [RESERVED_REPOSITORY] });

    const refusal = harness.refusalOf(specIn(directory));

    expect(refusal).toBeUndefined();
  });

  it('refuses when the origin cannot be read: a folder that is not a repository, a repository without origin, a folder that does not exist', () => {
    const workspace = createTestWorkspace();
    const harness = harnessReserving({ workspace, reservedRepositories: [RESERVED_REPOSITORY] });
    const folderThatIsNotARepository = workspace.repositoryDirectory;
    const repositoryWithoutOrigin = join(workspace.root, 'without-origin');
    mkdirSync(repositoryWithoutOrigin);
    execFileSync('git', ['init', '--quiet'], { cwd: repositoryWithoutOrigin, timeout: GIT_SETUP_TIMEOUT_MS, stdio: 'ignore' });
    const folderThatDoesNotExist = join(workspace.root, 'missing');

    const refusals = [folderThatIsNotARepository, repositoryWithoutOrigin, folderThatDoesNotExist].map((directory) => harness.refusalOf(specIn(directory)));

    expect(refusals.map((refusal) => refusal?.code)).toEqual(['gemini_repo_not_reserved', 'gemini_repo_not_reserved', 'gemini_repo_not_reserved']);
  });

  it('refuses an origin whose name only ends with the reserved name', () => {
    const workspace = createTestWorkspace();
    const directory = repositoryWithOrigin({ workspace, origin: 'git@example.test:acme/not-reserved-app.git' });
    const harness = harnessReserving({ workspace, reservedRepositories: [RESERVED_REPOSITORY] });

    const refusal = harness.refusalOf(specIn(directory));

    expect(refusal?.code).toBe('gemini_repo_not_reserved');
  });
});
