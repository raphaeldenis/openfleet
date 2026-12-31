import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HarnessHandle } from '../harness.js';
import { createFakeGemini, createTestWorkspace, launchFor, SESSION_ID, startHookServer, waitFor, type FakeGeminiTurn, type HookServer, type TestWorkspace } from './geminiCli.testkit.js';

// The volume turns read-only after the settings file is written: its removal fails until the volume recovers.
const disk = vi.hoisted(() => ({ fstatFails: false, removalOfTheSettingsFileIsBlocked: false }));

vi.mock('node:fs', async (importOriginal) => {
  const actualFs = await importOriginal<typeof import('node:fs')>();
  return {
    ...actualFs,
    fstatSync: (...args: Parameters<typeof actualFs.fstatSync>) => {
      if (!disk.fstatFails) return actualFs.fstatSync(...args);
      disk.removalOfTheSettingsFileIsBlocked = true;
      throw new Error('fstat failure of the settings file');
    },
    rmSync: (...args: Parameters<typeof actualFs.rmSync>) => {
      const isSettingsFile = String(args[0]).endsWith('settings.json');
      if (isSettingsFile && disk.removalOfTheSettingsFileIsBlocked) throw new Error('removal failure of the settings file');
      return actualFs.rmSync(...args);
    },
  };
});

const { GeminiCliHarness } = await import('./geminiCliHarness.js');
const { countTrackedSettingsPaths, prepareGeminiHome } = await import('./geminiHome.js');

describe('GeminiCliHarness closing a handle whose settings file could not be removed', () => {
  let workspace: TestWorkspace;
  let hookServer: HookServer;
  let handle: HarnessHandle;
  let fakeGemini: ReturnType<typeof createFakeGemini>;
  let hasExited: boolean;
  let trackedBefore: number;

  beforeEach(async () => {
    disk.fstatFails = false;
    disk.removalOfTheSettingsFileIsBlocked = false;
    trackedBefore = countTrackedSettingsPaths();
    workspace = createTestWorkspace();
    hookServer = await startHookServer();
    startHandle({ mode: 'success', response: 'answer' });
  });

  function startHandle(turn: FakeGeminiTurn): void {
    fakeGemini = createFakeGemini({ root: workspace.root, turns: [turn] });
    // The volume turns read-only once the home of the turn is written.
    const prepareHomeThenBlockRemoval: typeof prepareGeminiHome = (input) => {
      const prepared = prepareGeminiHome(input);
      disk.removalOfTheSettingsFileIsBlocked = true;
      return prepared;
    };
    const harness = new GeminiCliHarness({ binaryPath: fakeGemini.binaryPath, sessionsRoot: workspace.sessionsRoot, loginRoot: workspace.loginRoot, userHome: workspace.userHome, systemPoliciesDirectory: workspace.absentSystemPoliciesDirectory, prepareHome: prepareHomeThenBlockRemoval });
    handle = harness.start(launchFor({ workspace, hookUrl: hookServer.url }));
    hasExited = false;
    handle.onExit(() => { hasExited = true; });
  }

  afterEach(async () => {
    disk.fstatFails = false;
    disk.removalOfTheSettingsFileIsBlocked = false;
    handle.kill({ force: true });
    await hookServer.close();
  });

  const messagesOf = (eventName: string, field: string) => hookServer.hooks.filter((hook) => hook.body['hook_event_name'] === eventName).map((hook) => String(hook.body[field]));
  const settingsFileOfTheSession = () => join(workspace.sessionsRoot, 'gemini', 'repository', 'sessions', SESSION_ID, '.gemini', 'settings.json');

  async function sendMessageAndWaitForTheStop(body: string): Promise<void> {
    handle.typeMessage(body);
    handle.write('\r');
    await waitFor(() => messagesOf('Stop', 'last_assistant_message').length === 1, 'the Stop hook');
  }

  async function closeTheHandle(): Promise<void> {
    handle.kill();
    await waitFor(() => hasExited, 'the exit of the handle');
  }

  it('removes the file and forgets the turn once the volume accepts the removal again', async () => {
    await sendMessageAndWaitForTheStop('first');
    disk.removalOfTheSettingsFileIsBlocked = false;

    await closeTheHandle();

    expect(existsSync(settingsFileOfTheSession())).toBe(false);
    expect(countTrackedSettingsPaths()).toBe(trackedBefore);
  });

  it('forgets the turn and says the file stays when the removal fails for good', async () => {
    await sendMessageAndWaitForTheStop('first');

    await closeTheHandle();

    expect(existsSync(settingsFileOfTheSession())).toBe(true);
    const eventsAfterTheStop = hookServer.eventNames().slice(hookServer.eventNames().indexOf('Stop') + 1);
    expect(eventsAfterTheStop).toEqual(['Notification', 'SessionEnd']);
    expect(messagesOf('Notification', 'message').at(-1)).toContain('settings_not_removed');
    expect(countTrackedSettingsPaths()).toBe(trackedBefore);
  });

  it('says the file stays only once when the handle closes during the turn', async () => {
    handle.kill({ force: true });
    await waitFor(() => hasExited, 'the exit of the unused handle');
    hookServer.hooks.length = 0;
    startHandle({ mode: 'hang' });
    handle.typeMessage('first');
    handle.write('\r');
    await waitFor(() => fakeGemini.calls().length === 1, 'the running turn');

    await closeTheHandle();

    const removalNotifications = messagesOf('Notification', 'message').filter((message) => message.includes('settings_not_removed'));
    expect(removalNotifications).toHaveLength(1);
    expect(countTrackedSettingsPaths()).toBe(trackedBefore);
  });

  it('forgets the turn when neither the identity of the file can be read nor the file removed', async () => {
    disk.fstatFails = true;

    await sendMessageAndWaitForTheStop('first');

    expect(messagesOf('Stop', 'last_assistant_message')[0]).toContain('could not be prepared cleanly');
    expect(countTrackedSettingsPaths()).toBe(trackedBefore);
  });
});
