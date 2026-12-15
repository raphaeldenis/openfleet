import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HarnessHandle } from '../harness.js';
import { createFakeGemini, createTestWorkspace, launchFor, startHookServer, waitFor, type HookServer, type TestWorkspace } from './geminiCli.testkit.js';

// The disk fails while the home of a turn is prepared: the close of the settings file fails, and from then on its removal fails too.
const disk = vi.hoisted(() => ({ closeOfTheSettingsFileFails: false, removalOfTheSettingsFileIsBlocked: false }));

vi.mock('node:fs', async (importOriginal) => {
  const actualFs = await importOriginal<typeof import('node:fs')>();
  return {
    ...actualFs,
    closeSync: (...args: Parameters<typeof actualFs.closeSync>) => {
      actualFs.closeSync(...args);
      if (!disk.closeOfTheSettingsFileFails) return;
      disk.removalOfTheSettingsFileIsBlocked = true;
      throw new Error('close failure after the settings file was written');
    },
    rmSync: (...args: Parameters<typeof actualFs.rmSync>) => {
      const isSettingsFile = String(args[0]).endsWith('settings.json');
      if (isSettingsFile && disk.removalOfTheSettingsFileIsBlocked) throw new Error('removal failure of the settings file');
      return actualFs.rmSync(...args);
    },
  };
});

const { GeminiCliHarness } = await import('./geminiCliHarness.js');

describe('GeminiCliHarness when the home of a turn fails to prepare and its settings file stays on disk', () => {
  let workspace: TestWorkspace;
  let hookServer: HookServer;
  let handle: HarnessHandle;
  let fakeGemini: ReturnType<typeof createFakeGemini>;

  beforeEach(async () => {
    disk.closeOfTheSettingsFileFails = true;
    disk.removalOfTheSettingsFileIsBlocked = false;
    workspace = createTestWorkspace();
    hookServer = await startHookServer();
    fakeGemini = createFakeGemini({ root: workspace.root, turns: [{ mode: 'success', response: 'back' }] });
    const harness = new GeminiCliHarness({ binaryPath: fakeGemini.binaryPath, sessionsRoot: workspace.sessionsRoot, loginRoot: workspace.loginRoot, userHome: workspace.userHome, systemPoliciesDirectory: workspace.absentSystemPoliciesDirectory });
    handle = harness.start(launchFor({ workspace, hookUrl: hookServer.url }));
  });

  afterEach(async () => {
    disk.closeOfTheSettingsFileFails = false;
    disk.removalOfTheSettingsFileIsBlocked = false;
    handle.kill({ force: true });
    await hookServer.close();
  });

  const stopMessages = () => hookServer.hooks.filter((hook) => hook.body['hook_event_name'] === 'Stop').map((hook) => String(hook.body['last_assistant_message']));
  const notificationMessages = () => hookServer.hooks.filter((hook) => hook.body['hook_event_name'] === 'Notification').map((hook) => String(hook.body['message']));
  const settingsFileOfTheSession = () => join(workspace.sessionsRoot, 'gemini', 'repository', 'sessions', '11111111-2222-4333-8444-555555555555', '.gemini', 'settings.json');

  async function sendMessageAndWaitForStops(body: string, expectedStops: number): Promise<void> {
    handle.typeMessage(body);
    handle.write('\r');
    await waitFor(() => stopMessages().length === expectedStops, `${expectedStops} Stop hook(s)`);
  }

  it('publishes the removal diagnostic, not only the generic preparation failure', async () => {
    await sendMessageAndWaitForStops('first', 1);

    expect(existsSync(settingsFileOfTheSession())).toBe(true);
    expect(stopMessages()[0]).toContain('settings_not_removed');
    expect(stopMessages()[0]).toContain('removal failure of the settings file');
    expect(notificationMessages().join('\n')).toContain('settings_not_removed');
  });

  it('refuses the next turn with a named error, without spawning, while the file remains', async () => {
    await sendMessageAndWaitForStops('first', 1);
    disk.closeOfTheSettingsFileFails = false;

    await sendMessageAndWaitForStops('second', 2);

    expect(stopMessages()[1]).toContain('settings_not_removed');
    expect(fakeGemini.calls()).toHaveLength(0);
  });

  it('runs a turn again once the file can be removed', async () => {
    await sendMessageAndWaitForStops('first', 1);
    disk.closeOfTheSettingsFileFails = false;
    disk.removalOfTheSettingsFileIsBlocked = false;

    await sendMessageAndWaitForStops('second', 2);

    expect(stopMessages()[1]).toBe('back');
    expect(fakeGemini.calls()).toHaveLength(1);
    expect(existsSync(settingsFileOfTheSession())).toBe(false);
  });
});
