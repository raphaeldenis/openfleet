import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HarnessHandle } from '../harness.js';
import { GeminiCliHarness, type GeminiCliHarnessOptions } from './geminiCliHarness.js';
import { createFakeGemini, createTestWorkspace, isProcessAlive, launchFor, startHookServer, waitFor, type FakeGemini, type HookServer, type TestWorkspace } from './geminiCli.testkit.js';

// The time limit must outlast the start of the fake binary and of its grandchild on a loaded machine, or no grandchild exists to check.
const TIME_LIMIT_LONGER_THAN_A_LOADED_START_MS = 3000;

describe('GeminiCliHarness leaves no process behind, grandchildren of the binary included', () => {
  let workspace: TestWorkspace;
  let hookServer: HookServer;
  let handles: HarnessHandle[];
  let fakeGeminis: FakeGemini[];

  beforeEach(async () => {
    workspace = createTestWorkspace();
    hookServer = await startHookServer();
    handles = [];
    fakeGeminis = [];
  });

  afterEach(async () => {
    handles.forEach((handle) => handle.kill({ force: true }));
    fakeGeminis.flatMap((fake) => fake.calls()).flatMap((call) => [call.pid, call.childPid]).forEach(killIfAlive);
    await hookServer.close();
  });

  function killIfAlive(pid: number | undefined): void {
    if (pid !== undefined && isProcessAlive(pid)) process.kill(pid, 'SIGKILL');
  }

  // The harness exit event does not guarantee that the descendants are gone:
  // they receive SIGKILL when the leader exits and disappear shortly after.
  async function waitForTheBinaryAndItsGrandchildToBeGone(pid: number, childPid: number): Promise<void> {
    await waitFor(() => !isProcessAlive(pid) && !isProcessAlive(childPid), 'the binary and its grandchild to be gone');
  }

  async function startATurnWithAGrandchild(harnessOverrides: Partial<GeminiCliHarnessOptions> = {}) {
    const fakeGemini = createFakeGemini({ root: workspace.root, turns: [{ mode: 'child' }] });
    fakeGeminis.push(fakeGemini);
    const harness = new GeminiCliHarness({ binaryPath: fakeGemini.binaryPath, sessionsRoot: workspace.sessionsRoot, loginRoot: workspace.loginRoot, userHome: workspace.userHome, systemPoliciesDirectory: workspace.absentSystemPoliciesDirectory, ...harnessOverrides });
    const handle = harness.start(launchFor({ workspace, hookUrl: hookServer.url }));
    handles.push(handle);
    const exits: number[] = [];
    handle.onExit((code) => exits.push(code));
    handle.typeMessage('long task');
    handle.write('\r');
    await waitFor(() => fakeGemini.calls()[0]?.childPid !== undefined, 'the grandchild to start');
    const { pid, childPid } = fakeGemini.calls()[0]!;
    expect([isProcessAlive(pid), isProcessAlive(childPid!)]).toEqual([true, true]);
    return { handle, exits, pid, childPid: childPid! };
  }

  it('stops the binary and its grandchild on an interrupt', async () => {
    const { handle, pid, childPid } = await startATurnWithAGrandchild();

    handle.write('\u001b');
    await waitFor(() => hookServer.eventNames().includes('Stop'), 'the Stop hook');

    await waitForTheBinaryAndItsGrandchildToBeGone(pid, childPid);
    expect([isProcessAlive(pid), isProcessAlive(childPid)]).toEqual([false, false]);
  });

  it('stops the binary and its grandchild on kill()', async () => {
    const { handle, exits, pid, childPid } = await startATurnWithAGrandchild();

    handle.kill();
    await waitFor(() => exits.length === 1, 'the exit');

    await waitForTheBinaryAndItsGrandchildToBeGone(pid, childPid);
    expect([isProcessAlive(pid), isProcessAlive(childPid)]).toEqual([false, false]);
  });

  it('honors kill({ force: true }) requested after a soft kill() on a binary that ignores SIGINT and SIGTERM', async () => {
    const fakeGemini = createFakeGemini({ root: workspace.root, turns: [{ mode: 'hang-ignoring-signals' }] });
    fakeGeminis.push(fakeGemini);
    const harness = new GeminiCliHarness({ binaryPath: fakeGemini.binaryPath, sessionsRoot: workspace.sessionsRoot, loginRoot: workspace.loginRoot, userHome: workspace.userHome, systemPoliciesDirectory: workspace.absentSystemPoliciesDirectory });
    const handle = harness.start(launchFor({ workspace, hookUrl: hookServer.url }));
    handles.push(handle);
    const exits: number[] = [];
    handle.onExit((code) => exits.push(code));
    handle.typeMessage('long task');
    handle.write('\r');
    await waitFor(() => fakeGemini.calls().length === 1, 'the fake binary to start');

    handle.kill();
    handle.kill({ force: true });

    const SHORTER_THAN_THE_SOFT_GRACE_MS = 1500;
    await waitFor(() => exits.length === 1, 'the exit', SHORTER_THAN_THE_SOFT_GRACE_MS);
    expect(isProcessAlive(fakeGemini.calls()[0]!.pid)).toBe(false);
  });

  it('stops the binary and its grandchild when the turn exceeds its time limit', async () => {
    const { pid, childPid } = await startATurnWithAGrandchild({ turnTimeoutMs: TIME_LIMIT_LONGER_THAN_A_LOADED_START_MS });

    await waitFor(() => hookServer.eventNames().includes('Stop'), 'the Stop hook');

    await waitForTheBinaryAndItsGrandchildToBeGone(pid, childPid);
    expect([isProcessAlive(pid), isProcessAlive(childPid)]).toEqual([false, false]);
  });
});
