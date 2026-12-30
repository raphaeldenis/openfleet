import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HarnessHandle } from '../harness.js';
import { GeminiCliHarness, type GeminiCliHarnessOptions } from './geminiCliHarness.js';
import { createFakeGemini, createTestWorkspace, isProcessAlive, launchFor, startHookServer, waitFor, type FakeGemini, type HookServer, type TestWorkspace } from './geminiCli.testkit.js';

// Only identifies the timer of the turn time limit: the test expires it by hand, so no real duration races the start of the processes.
const TURN_TIME_LIMIT_MS = 123_456;

/** Holds back the timer armed for the turn time limit and returns the function that expires it; every other timer stays real. */
function holdTheTurnTimeLimit(): () => void {
  const realSetTimeout = globalThis.setTimeout;
  let expire: (() => void) | undefined;
  vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: () => void, delayMs?: number) => {
    if (delayMs !== TURN_TIME_LIMIT_MS) return realSetTimeout(callback, delayMs);
    expire = callback;
    return realSetTimeout(() => undefined, 0);
  }) as typeof setTimeout);
  return () => {
    expect(expire).toBeDefined();
    expire!();
  };
}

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
    vi.restoreAllMocks();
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
    const exceedTheTurnTimeLimit = holdTheTurnTimeLimit();
    const { pid, childPid } = await startATurnWithAGrandchild({ turnTimeoutMs: TURN_TIME_LIMIT_MS });

    exceedTheTurnTimeLimit();
    await waitFor(() => hookServer.eventNames().includes('Stop'), 'the Stop hook');

    await waitForTheBinaryAndItsGrandchildToBeGone(pid, childPid);
    expect([isProcessAlive(pid), isProcessAlive(childPid)]).toEqual([false, false]);
  });
});
