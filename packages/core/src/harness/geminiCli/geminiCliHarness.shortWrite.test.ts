import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HarnessHandle } from '../harness.js';
import { createFakeGemini, createTestWorkspace, launchFor, startHookServer, waitFor, type HookServer, type TestWorkspace } from './geminiCli.testkit.js';

// The test injects a disk that accepts the settings JSON up to just before its last characters (the token is already written), fails, and refuses to unlink the file. A real partial write may stop earlier, before the token.
const disk = vi.hoisted(() => ({ writeIsShortAndFails: false, unlinkOfTheSettingsFileIsBlocked: false }));

vi.mock('node:fs', async (importOriginal) => {
  const actualFs = await importOriginal<typeof import('node:fs')>();
  return {
    ...actualFs,
    writeFileSync: (...args: Parameters<typeof actualFs.writeFileSync>) => {
      const [target, content] = args;
      const isSettingsDescriptorWrite = disk.writeIsShortAndFails && typeof target === 'number' && typeof content === 'string';
      if (!isSettingsDescriptorWrite) return actualFs.writeFileSync(...args);
      const withoutTheEndOfTheJson = content.slice(0, -3);
      actualFs.writeFileSync(target, withoutTheEndOfTheJson);
      disk.unlinkOfTheSettingsFileIsBlocked = true;
      throw new Error('short write: the disk refused the end of the settings file');
    },
    rmSync: (...args: Parameters<typeof actualFs.rmSync>) => {
      const isSettingsFile = String(args[0]).endsWith('settings.json');
      if (isSettingsFile && disk.unlinkOfTheSettingsFileIsBlocked) throw new Error('unlink failure of the settings file');
      return actualFs.rmSync(...args);
    },
  };
});

const { GeminiCliHarness } = await import('./geminiCliHarness.js');

describe('GeminiCliHarness when the settings file is partly written after the token and cannot be unlinked', () => {
  let workspace: TestWorkspace;
  let hookServer: HookServer;
  let handle: HarnessHandle;
  let fakeGemini: ReturnType<typeof createFakeGemini>;

  beforeEach(async () => {
    disk.writeIsShortAndFails = true;
    disk.unlinkOfTheSettingsFileIsBlocked = false;
    workspace = createTestWorkspace();
    hookServer = await startHookServer();
    fakeGemini = createFakeGemini({ root: workspace.root, turns: [{ mode: 'success', response: 'back' }] });
    const harness = new GeminiCliHarness({ binaryPath: fakeGemini.binaryPath, sessionsRoot: workspace.sessionsRoot, loginRoot: workspace.loginRoot, userHome: workspace.userHome, systemPoliciesDirectory: workspace.absentSystemPoliciesDirectory });
    handle = harness.start(launchFor({ workspace, hookUrl: hookServer.url }));
  });

  afterEach(async () => {
    disk.writeIsShortAndFails = false;
    disk.unlinkOfTheSettingsFileIsBlocked = false;
    handle.kill({ force: true });
    await hookServer.close();
  });

  const stopMessages = () => hookServer.hooks.filter((hook) => hook.body['hook_event_name'] === 'Stop').map((hook) => String(hook.body['last_assistant_message']));
  const settingsFileOfTheSession = () => join(workspace.sessionsRoot, 'gemini', 'repository', 'sessions', '11111111-2222-4333-8444-555555555555', '.gemini', 'settings.json');

  async function sendMessageAndWaitForStops(body: string, expectedStops: number): Promise<void> {
    handle.typeMessage(body);
    handle.write('\r');
    await waitFor(() => stopMessages().length === expectedStops, `${expectedStops} Stop hook(s)`);
  }

  it('reports the file that stays on disk and holds the start of the token', async () => {
    await sendMessageAndWaitForStops('first', 1);

    expect(stopMessages()[0]).toContain('settings_not_removed');
    expect(readFileSync(settingsFileOfTheSession(), 'utf8')).toContain('Bearer');
  });

  it('keeps refusing the next turn, without spawning, while the partly written file still cannot be unlinked', async () => {
    await sendMessageAndWaitForStops('first', 1);
    disk.writeIsShortAndFails = false;

    await sendMessageAndWaitForStops('second', 2);

    expect(stopMessages()[1]).toContain('settings_not_removed');
    expect(fakeGemini.calls()).toHaveLength(0);
    expect(existsSync(settingsFileOfTheSession())).toBe(true);
  });

  it('unlinks the partly written file and runs the next turn once the unlink works', async () => {
    await sendMessageAndWaitForStops('first', 1);
    disk.writeIsShortAndFails = false;
    disk.unlinkOfTheSettingsFileIsBlocked = false;

    await sendMessageAndWaitForStops('second', 2);

    expect(stopMessages()[1]).toBe('back');
    expect(fakeGemini.calls()).toHaveLength(1);
    expect(existsSync(settingsFileOfTheSession())).toBe(false);
  });
});
