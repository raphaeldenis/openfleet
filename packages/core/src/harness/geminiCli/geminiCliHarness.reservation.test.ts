import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createFakeGemini, createTestWorkspace, type TestWorkspace } from './geminiCli.testkit.js';
import { GeminiCliHarness } from './geminiCliHarness.js';

const GIT_SETUP_TIMEOUT_MS = 10_000;
const RESERVED_REPOSITORY = 'acme/reserved-app.git';
const RESERVED_ORIGIN = 'git@example.test:acme/reserved-app.git';
const OTHER_ORIGIN = 'git@example.test:acme/other-app.git';

function repositoryWithOrigin({ workspace, origin }: { workspace: TestWorkspace; origin: string }): string {
  const run = (args: string[]) => execFileSync('git', args, { cwd: workspace.repositoryDirectory, timeout: GIT_SETUP_TIMEOUT_MS, stdio: 'ignore' });
  run(['init', '--quiet']);
  run(['remote', 'add', 'origin', origin]);
  return workspace.repositoryDirectory;
}

function harnessReserving({ workspace, reservedRepositories }: { workspace: TestWorkspace; reservedRepositories: string[] }): GeminiCliHarness {
  const { binaryPath } = createFakeGemini({ root: workspace.root, turns: [] });
  return new GeminiCliHarness({ binaryPath, sessionsRoot: workspace.sessionsRoot, loginRoot: workspace.loginRoot, userHome: workspace.userHome, systemPoliciesDirectory: workspace.absentSystemPoliciesDirectory, reservedRepositories });
}

describe('the repository reservation of the Gemini adapter', () => {
  it('refuses a directory whose origin is not reserved, without quoting the origin', () => {
    const workspace = createTestWorkspace();
    const directory = repositoryWithOrigin({ workspace, origin: OTHER_ORIGIN });
    const harness = harnessReserving({ workspace, reservedRepositories: [RESERVED_REPOSITORY] });

    const refusal = harness.refusalOf({ directory });

    expect(refusal?.code).toBe('gemini_repo_not_reserved');
    expect(refusal?.message).not.toContain('other-app');
    expect(refusal?.message).not.toContain('example.test');
  });

  it('accepts a directory whose origin is reserved', () => {
    const workspace = createTestWorkspace();
    const directory = repositoryWithOrigin({ workspace, origin: RESERVED_ORIGIN });
    const harness = harnessReserving({ workspace, reservedRepositories: [RESERVED_REPOSITORY] });

    expect(harness.refusalOf({ directory })).toBeUndefined();
  });

  it('refuses when the origin cannot be read: a folder that is not a repository, a repository without origin, a folder that does not exist', () => {
    const workspace = createTestWorkspace();
    const harness = harnessReserving({ workspace, reservedRepositories: [RESERVED_REPOSITORY] });
    const repositoryWithoutOrigin = join(workspace.root, 'without-origin');
    mkdirSync(repositoryWithoutOrigin);
    execFileSync('git', ['init', '--quiet'], { cwd: repositoryWithoutOrigin, timeout: GIT_SETUP_TIMEOUT_MS, stdio: 'ignore' });
    const directories = [workspace.repositoryDirectory, repositoryWithoutOrigin, join(workspace.root, 'missing')];

    const refusals = directories.map((directory) => harness.refusalOf({ directory }));

    expect(refusals.map((refusal) => refusal?.code)).toEqual(['gemini_repo_not_reserved', 'gemini_repo_not_reserved', 'gemini_repo_not_reserved']);
  });

  it('judges the origin declared in the repository, whatever the environment of the daemon says', () => {
    const workspace = createTestWorkspace();
    const directory = repositoryWithOrigin({ workspace, origin: OTHER_ORIGIN });
    const harness = harnessReserving({ workspace, reservedRepositories: [RESERVED_REPOSITORY] });
    const previous = { dir: process.env['GIT_DIR'], count: process.env['GIT_CONFIG_COUNT'], key: process.env['GIT_CONFIG_KEY_0'], value: process.env['GIT_CONFIG_VALUE_0'] };
    Object.assign(process.env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'remote.origin.url', GIT_CONFIG_VALUE_0: RESERVED_ORIGIN });

    try {
      expect(harness.refusalOf({ directory })?.code).toBe('gemini_repo_not_reserved');
    } finally {
      for (const [name, value] of [['GIT_DIR', previous.dir], ['GIT_CONFIG_COUNT', previous.count], ['GIT_CONFIG_KEY_0', previous.key], ['GIT_CONFIG_VALUE_0', previous.value]] as const) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    }
  });
});
