import { chmodSync, lstatSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HarnessHandle } from '../harness.js';
import { GeminiCliHarness } from './geminiCliHarness.js';
import { createFakeGemini, createTestWorkspace, launchFor, SESSION_ID, startHookServer, waitFor, type HookServer, type TestWorkspace } from './geminiCli.testkit.js';
import { sessionHomeFor } from './geminiHome.js';

describe('GeminiCliHarness refuses a launch folder it does not fully control, before any spawn', () => {
  let workspace: TestWorkspace;
  let hookServer: HookServer;
  let handles: HarnessHandle[];

  beforeEach(async () => {
    workspace = createTestWorkspace();
    hookServer = await startHookServer();
    handles = [];
  });

  afterEach(async () => {
    handles.forEach((handle) => handle.kill({ force: true }));
    await hookServer.close();
  });

  const launchFolder = () => join(sessionHomeFor({ sessionsRoot: workspace.sessionsRoot, repositoryName: 'repository', sessionId: SESSION_ID }), 'workspace');

  async function runOneTurn() {
    const fakeGemini = createFakeGemini({ root: workspace.root, turns: [{ mode: 'success' }] });
    const harness = new GeminiCliHarness({ binaryPath: fakeGemini.binaryPath, sessionsRoot: workspace.sessionsRoot, loginRoot: workspace.loginRoot, userHome: workspace.userHome, systemPoliciesDirectory: workspace.absentSystemPoliciesDirectory });
    const handle = harness.start(launchFor({ workspace, hookUrl: hookServer.url }));
    handles.push(handle);
    handle.typeMessage('hello');
    handle.write('\r');
    await waitFor(() => hookServer.eventNames().includes('Stop'), 'the Stop hook');
    const stopMessage = String(hookServer.hooks.filter((hook) => hook.body['hook_event_name'] === 'Stop').at(-1)!.body['last_assistant_message']);
    return { calls: fakeGemini.calls(), stopMessage };
  }

  function createPrivateLaunchFolder(): string {
    mkdirSync(launchFolder(), { recursive: true, mode: 0o700 });
    chmodSync(launchFolder(), 0o700);
    return launchFolder();
  }

  describe('a launch folder that already exists', () => {
    it('refuses a symbolic link, even to a folder far from the repository', async () => {
      const elsewhere = join(workspace.root, 'elsewhere');
      mkdirSync(elsewhere);
      mkdirSync(join(launchFolder(), '..'), { recursive: true });
      symlinkSync(elsewhere, launchFolder());

      const { calls, stopMessage } = await runOneTurn();

      expect(calls).toEqual([]);
      expect(stopMessage).toContain('symbolic link');
    });

    it('refuses a plain file', async () => {
      mkdirSync(join(launchFolder(), '..'), { recursive: true });
      writeFileSync(launchFolder(), 'not a folder');

      const { calls, stopMessage } = await runOneTurn();

      expect(calls).toEqual([]);
      expect(stopMessage).toContain('not a folder');
    });

    it('refuses a folder other users can enter', async () => {
      createPrivateLaunchFolder();
      chmodSync(launchFolder(), 0o755);

      const { calls, stopMessage } = await runOneTurn();

      expect(calls).toEqual([]);
      expect(stopMessage).toContain('private');
    });

    it.each(['.gemini', '.env', 'notes.txt'])('refuses a folder that holds %s', async (entryName) => {
      createPrivateLaunchFolder();
      writeFileSync(join(launchFolder(), entryName), 'planted');

      const { calls, stopMessage } = await runOneTurn();

      expect(calls).toEqual([]);
      expect(stopMessage).toContain(entryName);
    });

    it('starts the process in an empty private folder', async () => {
      createPrivateLaunchFolder();

      const { calls } = await runOneTurn();

      expect(calls.map((call) => call.cwd)).toEqual([launchFolder()]);
    });
  });

  it('creates the launch folder private (0700) when it is absent', async () => {
    const { calls } = await runOneTurn();

    expect(calls).toHaveLength(1);
    expect(lstatSync(launchFolder()).mode & 0o777).toBe(0o700);
  });

  describe('an ancestor of the launch folder that holds an environment file', () => {
    it.each(['.env', join('.gemini', '.env')])('refuses the turn when a common ancestor holds %s, without reading it', async (relativePath) => {
      const environmentFile = join(workspace.root, relativePath);
      mkdirSync(join(environmentFile, '..'), { recursive: true });
      writeFileSync(environmentFile, 'GOOGLE_CLOUD_PROJECT=planted');

      const { calls, stopMessage } = await runOneTurn();

      expect(calls).toEqual([]);
      expect(stopMessage).toContain(relativePath);
    });
  });
});
