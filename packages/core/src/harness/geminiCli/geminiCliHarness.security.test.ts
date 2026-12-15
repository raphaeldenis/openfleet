import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HarnessHandle, HarnessLaunch } from '../harness.js';
import { GeminiCliHarness, type GeminiCliHarnessOptions } from './geminiCliHarness.js';
import {
  createFakeGemini, createTestWorkspace, launchFor, startHookServer, textOfEveryFileUnder, waitFor,
  type FakeGeminiTurn, type HookServer, type TestWorkspace,
} from './geminiCli.testkit.js';
import { prepareGeminiHome, sessionHomeFor } from './geminiHome.js';

const DAEMON_CANARY_NAME = 'OPENFLEET_DAEMON_CANARY';
const DAEMON_CANARY_VALUE = 'daemon-canary-value';
const TOKEN_CANARY = 'mcp-token-canary';

describe('GeminiCliHarness launch safety, observed through a fake gemini binary', () => {
  let workspace: TestWorkspace;
  let hookServer: HookServer;
  let handles: HarnessHandle[];

  beforeEach(async () => {
    workspace = createTestWorkspace();
    hookServer = await startHookServer();
    handles = [];
    process.env[DAEMON_CANARY_NAME] = DAEMON_CANARY_VALUE;
  });

  afterEach(async () => {
    delete process.env[DAEMON_CANARY_NAME];
    handles.forEach((handle) => handle.kill({ force: true }));
    await hookServer.close();
  });

  function startHarness({ turns, launchOverrides, harnessOverrides }: { turns: FakeGeminiTurn[]; launchOverrides?: Partial<HarnessLaunch>; harnessOverrides?: Partial<GeminiCliHarnessOptions> }) {
    const fakeGemini = createFakeGemini({ root: workspace.root, turns });
    const harness = new GeminiCliHarness({ binaryPath: fakeGemini.binaryPath, sessionsRoot: workspace.sessionsRoot, loginRoot: workspace.loginRoot, userHome: workspace.userHome, systemPoliciesDirectory: workspace.absentSystemPoliciesDirectory, ...harnessOverrides });
    const handle = harness.start(launchFor({ workspace, hookUrl: hookServer.url, overrides: launchOverrides }));
    handles.push(handle);
    return { handle, fakeGemini };
  }

  async function sendMessageAndWaitForStop(handle: HarnessHandle, body = 'hello'): Promise<void> {
    handle.typeMessage(body);
    handle.write('\r');
    await waitFor(() => hookServer.eventNames().includes('Stop'), 'the Stop hook');
  }

  it('launches the process in a folder of the launcher that is neither the repository, inside it, nor one of its parents', async () => {
    const { handle, fakeGemini } = startHarness({ turns: [{ mode: 'success' }] });

    await sendMessageAndWaitForStop(handle);

    const { cwd } = fakeGemini.calls()[0]!;
    const isRepository = relative(workspace.repositoryDirectory, cwd) === '';
    const isInsideRepository = !relative(workspace.repositoryDirectory, cwd).startsWith('..');
    const isParentOfRepository = !relative(cwd, workspace.repositoryDirectory).startsWith('..');
    expect({ isRepository, isInsideRepository, isParentOfRepository }).toEqual({ isRepository: false, isInsideRepository: false, isParentOfRepository: false });
    expect(cwd.startsWith(workspace.sessionsRoot)).toBe(true);
  });

  it('refuses a launch folder that would be a parent of the repository, without spawning', async () => {
    const sessionHome = sessionHomeFor({ sessionsRoot: workspace.sessionsRoot, repositoryName: 'repo', sessionId: '11111111-2222-4333-8444-555555555555' });
    const repositoryInsideTheLaunchFolder = `${sessionHome}/workspace/repo`;
    const { handle, fakeGemini } = startHarness({ turns: [{ mode: 'success' }], launchOverrides: { directory: repositoryInsideTheLaunchFolder } });

    await sendMessageAndWaitForStop(handle);

    expect(fakeGemini.calls()).toEqual([]);
    expect(hookServer.hooks.at(-1)!.body['last_assistant_message']).toContain('launch folder');
  });

  it('gives the repository to the CLI only through --include-directories', async () => {
    const { handle, fakeGemini } = startHarness({ turns: [{ mode: 'success' }] });

    await sendMessageAndWaitForStop(handle);

    const { argv } = fakeGemini.calls()[0]!;
    const optionIndex = argv.indexOf('--include-directories');
    expect(optionIndex).toBeGreaterThan(-1);
    expect(argv[optionIndex + 1]).toBe(workspace.repositoryDirectory);
  });

  it('passes only the allow-listed environment and keeps the daemon canary and the MCP token out of argv and environment', async () => {
    const { handle, fakeGemini } = startHarness({ turns: [{ mode: 'success' }] });

    await sendMessageAndWaitForStop(handle);

    const { argv, env, settingsText } = fakeGemini.calls()[0]!;
    // The test wrapper is a /bin/sh script: the shell adds these three variables to what it passes on.
    const variablesAddedByTheTestWrapper = ['PWD', 'SHLVL', '__CF_USER_TEXT_ENCODING'];
    const passedByTheHarness = Object.keys(env).filter((name) => !variablesAddedByTheTestWrapper.includes(name));
    expect(passedByTheHarness.sort()).toEqual(['GEMINI_CLI_HOME', 'GEMINI_CLI_TRUST_WORKSPACE', 'GEMINI_FORCE_FILE_STORAGE', 'GEMINI_TELEMETRY_ENABLED', 'HOME', 'PATH']);
    expect(JSON.stringify(env)).not.toContain(DAEMON_CANARY_VALUE);
    expect(JSON.stringify(env)).not.toContain(TOKEN_CANARY);
    expect(argv.join(' ')).not.toContain(TOKEN_CANARY);
    expect(settingsText).toContain(TOKEN_CANARY);
  });

  it('leaves the MCP token in no file once the turn is over', async () => {
    const { handle } = startHarness({ turns: [{ mode: 'success' }] });

    await sendMessageAndWaitForStop(handle);

    const filesHoldingTheToken = textOfEveryFileUnder(workspace.sessionsRoot).filter(({ text }) => text.includes(TOKEN_CANARY));
    expect(filesHoldingTheToken).toEqual([]);
  });

  describe('the effective admin policy', () => {
    function startWithPolicy(rewritePolicy: (policyPath: string) => void) {
      return startHarness({
        turns: [{ mode: 'success' }],
        harnessOverrides: {
          prepareHome: (input) => {
            const prepared = prepareGeminiHome(input);
            rewritePolicy(prepared.adminPolicyPath);
            return prepared;
          },
        },
      });
    }

    it('fails the turn without spawning when the policy file does not deny run_shell_command', async () => {
      const { handle, fakeGemini } = startWithPolicy((policyPath) => writeFileSync(policyPath, '[[rule]]\ntoolName = "read_file"\ndecision = "allow"\npriority = 999\n'));

      await sendMessageAndWaitForStop(handle);

      expect(fakeGemini.calls()).toEqual([]);
      expect(String(hookServer.hooks.at(-1)!.body['last_assistant_message'])).toContain('admin policy');
    });

    it('fails the turn without spawning when the policy file is not readable', async () => {
      const { handle, fakeGemini } = startWithPolicy((policyPath) => chmodSync(policyPath, 0o000));

      await sendMessageAndWaitForStop(handle);

      expect(fakeGemini.calls()).toEqual([]);
      expect(String(hookServer.hooks.at(-1)!.body['last_assistant_message'])).toContain('admin policy');
    });

    it('spawns when the policy file denies run_shell_command', async () => {
      const { handle, fakeGemini } = startWithPolicy((policyPath) => readFileSync(policyPath, 'utf8'));

      await sendMessageAndWaitForStop(handle);

      expect(fakeGemini.calls()).toHaveLength(1);
    });
  });

  describe('the model', () => {
    it.each(['gemini-9-unknown', '-x', '--yolo', 'pro --yolo'])('refuses the identifier %j at start, before any file or process', (model) => {
      expect(() => startHarness({ turns: [{ mode: 'success' }], launchOverrides: { model } })).toThrow(/model/);
    });

    it.each(['pro', 'gemini-3.1-pro-preview'])('passes the approved identifier %j to -m', async (model) => {
      const { handle, fakeGemini } = startHarness({ turns: [{ mode: 'success' }], launchOverrides: { model } });

      await sendMessageAndWaitForStop(handle);

      const { argv } = fakeGemini.calls()[0]!;
      expect(argv[argv.indexOf('-m') + 1]).toBe(model);
    });
  });
});
