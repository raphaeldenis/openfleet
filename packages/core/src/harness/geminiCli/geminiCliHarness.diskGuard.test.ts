import { OpenFleetError } from '@openfleet/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HarnessHandle } from '../harness.js';
import { GeminiCliHarness } from './geminiCliHarness.js';
import { createFakeGemini, createTestWorkspace, launchFor, startHookServer, textOfEveryFileUnder, waitFor, type HookServer, type TestWorkspace } from './geminiCli.testkit.js';

describe('GeminiCliHarness turns under the disk guard', () => {
  let workspace: TestWorkspace;
  let hookServer: HookServer;
  let handles: HarnessHandle[];
  const disk = { isLow: false };

  beforeEach(async () => {
    workspace = createTestWorkspace();
    hookServer = await startHookServer();
    handles = [];
    disk.isLow = false;
  });

  afterEach(async () => {
    handles.forEach((handle) => handle.kill({ force: true }));
    await hookServer.close();
  });

  function startHarness() {
    const fakeGemini = createFakeGemini({ root: workspace.root, turns: [{ mode: 'success', response: 'done' }, { mode: 'success', response: 'again' }] });
    const assertEnoughDiskSpace = () => {
      if (disk.isLow) throw new OpenFleetError('disk_space_low', 'Disk space low: 19 GiB free, the threshold is 20 GiB.');
    };
    const harness = new GeminiCliHarness({ binaryPath: fakeGemini.binaryPath, sessionsRoot: workspace.sessionsRoot, userHome: workspace.userHome, systemPoliciesDirectory: workspace.absentSystemPoliciesDirectory, assertEnoughDiskSpace });
    const handle = harness.start(launchFor({ workspace, hookUrl: hookServer.url }));
    handles.push(handle);
    return { handle, fakeGemini };
  }

  const send = (handle: HarnessHandle, body: string): void => { handle.typeMessage(body); handle.write('\r'); };
  const stopCount = () => hookServer.eventNames().filter((name) => name === 'Stop').length;
  const lastStopMessage = () => String(hookServer.hooks.filter((hook) => hook.body['hook_event_name'] === 'Stop').at(-1)!.body['last_assistant_message']);

  it('starts no process and writes no home when the space is low at the turn, and tells the sender to resend', async () => {
    const { handle, fakeGemini } = startHarness();
    disk.isLow = true;

    send(handle, 'first prompt');
    await waitFor(() => stopCount() === 1, 'the Stop of the refused turn');

    expect(fakeGemini.calls()).toHaveLength(0);
    expect(textOfEveryFileUnder(workspace.sessionsRoot)).toEqual([]);
    expect(lastStopMessage()).toContain('Disk space low: 19 GiB free, the threshold is 20 GiB.');
    expect(lastStopMessage()).toContain('send the message again');
  });

  it('runs the next turn once the space is back', async () => {
    const { handle, fakeGemini } = startHarness();
    disk.isLow = true;
    send(handle, 'first prompt');
    await waitFor(() => stopCount() === 1, 'the refused turn');
    disk.isLow = false;

    send(handle, 'first prompt again');
    await waitFor(() => stopCount() === 2, 'the second turn');

    expect(fakeGemini.calls().map((call) => call.stdin)).toEqual(['first prompt again']);
  });

  it('refuses a later turn too, not only the first', async () => {
    const { handle, fakeGemini } = startHarness();
    send(handle, 'one');
    await waitFor(() => stopCount() === 1, 'the first turn');
    disk.isLow = true;

    send(handle, 'two');
    await waitFor(() => stopCount() === 2, 'the refused second turn');

    expect(fakeGemini.calls()).toHaveLength(1);
  });
});
