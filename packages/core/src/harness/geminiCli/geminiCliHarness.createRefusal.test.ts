import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { OpenFleetError } from '@openfleet/shared';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../db/database.js';
import { EventBus } from '../../events/eventBus.js';
import { SessionService } from '../../sessions/sessionService.js';
import { createFakeGemini, createTestWorkspace } from './geminiCli.testkit.js';
import { GeminiCliHarness } from './geminiCliHarness.js';

const GIT_SETUP_TIMEOUT_MS = 10_000;
const START_SIGNAL_TIMEOUT_BEYOND_THESE_TESTS_MS = 600_000;

describe('creating a Gemini session in a repository that is not reserved', () => {
  it('throws gemini_repo_not_reserved, inserts no session, writes no file and never starts the binary', async () => {
    const workspace = createTestWorkspace();
    const fakeGemini = createFakeGemini({ root: workspace.root, turns: [{ mode: 'success' }] });
    const gitInRepository = (args: string[]) => execFileSync('git', args, { cwd: workspace.repositoryDirectory, timeout: GIT_SETUP_TIMEOUT_MS, stdio: 'ignore' });
    gitInRepository(['init', '--quiet']);
    gitInRepository(['remote', 'add', 'origin', 'git@example.test:acme/other-app.git']);
    const harness = new GeminiCliHarness({ binaryPath: fakeGemini.binaryPath, sessionsRoot: workspace.sessionsRoot, loginRoot: workspace.loginRoot, userHome: workspace.userHome, systemPoliciesDirectory: workspace.absentSystemPoliciesDirectory, reservedRepositories: ['acme/reserved-app.git'] });
    const service = new SessionService({ db: openDatabase(':memory:'), bus: new EventBus(), harnesses: [harness], baseUrl: 'http://127.0.0.1:0', worktreesRoot: `${workspace.root}/worktrees`, firstStartTimeoutMs: START_SIGNAL_TIMEOUT_BEYOND_THESE_TESTS_MS });

    const failure = await service.create({ name: 'worker', emoji: '🤖', directory: workspace.repositoryDirectory, harness: 'gemini-cli' }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(OpenFleetError);
    expect((failure as OpenFleetError).code).toBe('gemini_repo_not_reserved');
    expect(service.list()).toEqual([]);
    expect(readdirSync(workspace.sessionsRoot)).toEqual([]);
    expect(readdirSync(workspace.userHome)).toEqual([]);
    expect(fakeGemini.calls()).toEqual([]);
  });
});
