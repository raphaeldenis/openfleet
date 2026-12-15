import { rmSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HarnessHandle } from '../harness.js';
import { GeminiCliHarness, type GeminiCliHarnessOptions } from './geminiCliHarness.js';
import { createFakeGemini, createTestWorkspace, launchFor, startHookServer, waitFor, type HookServer, type TestWorkspace } from './geminiCli.testkit.js';
import { prepareGeminiHome } from './geminiHome.js';

describe('GeminiCliHarness launch check of the settings file', () => {
  let workspace: TestWorkspace;
  let hookServer: HookServer;
  let handle: HarnessHandle | undefined;

  beforeEach(async () => {
    workspace = createTestWorkspace();
    hookServer = await startHookServer();
  });

  afterEach(async () => {
    handle?.kill({ force: true });
    await hookServer.close();
  });

  async function runOneTurnAfterPreparation({ afterPreparation }: { afterPreparation: (settingsPath: string) => void }) {
    const prepareHome: GeminiCliHarnessOptions['prepareHome'] = (input) => {
      const prepared = prepareGeminiHome(input);
      afterPreparation(prepared.settingsPath);
      return prepared;
    };
    const fakeGemini = createFakeGemini({ root: workspace.root, turns: [{ mode: 'success', response: 'an answer' }] });
    const harness = new GeminiCliHarness({ binaryPath: fakeGemini.binaryPath, sessionsRoot: workspace.sessionsRoot, loginRoot: workspace.loginRoot, userHome: workspace.userHome, systemPoliciesDirectory: workspace.absentSystemPoliciesDirectory, prepareHome });
    handle = harness.start(launchFor({ workspace, hookUrl: hookServer.url }));
    handle.typeMessage('hello');
    handle.write('\r');
    await waitFor(() => stopMessages().length === 1, 'the Stop hook');
    return { fakeGemini };
  }

  const stopMessages = () => hookServer.hooks.filter((hook) => hook.body['hook_event_name'] === 'Stop').map((hook) => String(hook.body['last_assistant_message']));

  it('refuses the turn with a named error, without spawning, when the settings file was deleted after the preparation', async () => {
    const { fakeGemini } = await runOneTurnAfterPreparation({ afterPreparation: (settingsPath) => rmSync(settingsPath) });

    expect(stopMessages()[0]).toContain('is not the one this turn prepared');
    expect(fakeGemini.calls()).toEqual([]);
  });

  it('refuses the turn with a named error, without spawning, when the settings file was replaced by another file', async () => {
    const { fakeGemini } = await runOneTurnAfterPreparation({ afterPreparation: (settingsPath) => { rmSync(settingsPath); writeFileSync(settingsPath, '{}'); } });

    expect(stopMessages()[0]).toContain('is not the one this turn prepared');
    expect(fakeGemini.calls()).toEqual([]);
  });

  it('spawns gemini when the settings file is the one the turn prepared', async () => {
    const { fakeGemini } = await runOneTurnAfterPreparation({ afterPreparation: () => {} });

    expect(stopMessages()[0]).toContain('an answer');
    expect(fakeGemini.calls()).toHaveLength(1);
  });
});
