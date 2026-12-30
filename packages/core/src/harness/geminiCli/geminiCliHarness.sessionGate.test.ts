import { existsSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LONG_WALL_CLOCK_WAIT_MS } from '../../__testing__/wallClockWait.js';
import type { HarnessHandle } from '../harness.js';
import { GeminiCliHarness, type GeminiCliHarnessOptions } from './geminiCliHarness.js';
import { createFakeGemini, createTestWorkspace, isProcessAlive, launchFor, SESSION_ID, startHookServer, waitFor, type FakeGeminiTurn, type HookServer, type TestWorkspace } from './geminiCli.testkit.js';
import { prepareGeminiHome } from './geminiHome.js';

// Counts, without changing it, how many turns reached the gate: the direct signal that a turn is waiting there.
const gateEntries = vi.hoisted(() => ({ count: 0 }));
vi.mock('./geminiSessionGate.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./geminiSessionGate.js')>();
  return { ...original, acquireSessionGate: (input: Parameters<typeof original.acquireSessionGate>[0]) => { gateEntries.count += 1; return original.acquireSessionGate(input); } };
});

const SUBMIT = '\r';
const SHORT_GATE_BOUND_MS = 300;
const OTHER_SESSION_ID = '99999999-2222-4333-8444-555555555555';
const EXIT_WAIT_BOUND_MS = 5_000;
const BOUND_OF_AN_EXIT_THAT_NEVER_COMES_MS = 50;

/** Resolves once every exit promise settled, or once the bound elapsed: an exit that never comes must not hang the teardown. */
async function waitForEveryHandleToExit(exits: Promise<void>[], boundMs = EXIT_WAIT_BOUND_MS): Promise<void> {
  if (exits.length === 0) return;
  let boundTimer: NodeJS.Timeout | undefined;
  const bound = new Promise<void>((resolveBound) => { boundTimer = setTimeout(resolveBound, boundMs); });
  await Promise.race([Promise.all(exits), bound]);
  clearTimeout(boundTimer);
}

describe('GeminiCliHarness turns of one session home, observed through a fake gemini binary', () => {
  let workspace: TestWorkspace;
  let hookServer: HookServer;
  let handles: HarnessHandle[];
  let exits: Promise<void>[];

  beforeEach(async () => {
    workspace = createTestWorkspace();
    hookServer = await startHookServer();
    handles = [];
    exits = [];
    gateEntries.count = 0;
  });

  afterEach(async () => {
    handles.forEach((handle) => handle.kill({ force: true }));
    await waitForEveryHandleToExit(exits);
    await hookServer.close();
  });

  function startHarness({ turns, harnessOverrides = {} }: { turns: FakeGeminiTurn[]; harnessOverrides?: Partial<GeminiCliHarnessOptions> }) {
    const fakeGemini = createFakeGemini({ root: workspace.root, turns });
    const harness = new GeminiCliHarness({ binaryPath: fakeGemini.binaryPath, sessionsRoot: workspace.sessionsRoot, loginRoot: workspace.loginRoot, userHome: workspace.userHome, systemPoliciesDirectory: workspace.absentSystemPoliciesDirectory, ...harnessOverrides });
    const startHandle = (sessionId = SESSION_ID) => {
      const handle = harness.start(launchFor({ workspace, hookUrl: hookServer.url, overrides: { sessionId } }));
      handles.push(handle);
      const exitTimesMs: number[] = [];
      handle.onExit(() => exitTimesMs.push(Date.now()));
      exits.push(new Promise<void>((resolveExit) => handle.onExit(() => resolveExit())));
      return { handle, exitTimesMs };
    };
    return { startHandle, fakeGemini };
  }

  const stopMessages = () => hookServer.hooks.filter((hook) => hook.body['hook_event_name'] === 'Stop').map((hook) => String(hook.body['last_assistant_message']));

  function submit(handle: HarnessHandle, body: string): void {
    handle.typeMessage(body);
    handle.write(SUBMIT);
  }

  describe('a second handle on a session whose first handle is closing', () => {
    it('launches its turn only after the first handle exited, so its settings are never removed under it', async () => {
      const preparedHomes: ReturnType<typeof prepareGeminiHome>[] = [];
      const seenAtSecondPreparation: { firstProcessAlive: boolean; firstSettingsStillOnDisk: boolean }[] = [];
      const { startHandle, fakeGemini } = startHarness({
        turns: [{ mode: 'hang-ignoring-signals' }, { mode: 'success', response: 'second answer' }],
        harnessOverrides: {
          prepareHome: (input) => {
            const isSecondPreparation = preparedHomes.length === 1;
            if (isSecondPreparation) seenAtSecondPreparation.push({ firstProcessAlive: isProcessAlive(fakeGemini.calls()[0]!.pid), firstSettingsStillOnDisk: existsSync(preparedHomes[0]!.settingsPath) });
            const prepared = prepareGeminiHome(input);
            preparedHomes.push(prepared);
            return prepared;
          },
        },
      });
      const first = startHandle();
      submit(first.handle, 'first');
      await waitFor(() => fakeGemini.calls().length === 1, 'the first turn to spawn');
      first.handle.kill();
      const second = startHandle();

      submit(second.handle, 'second');
      await waitFor(() => stopMessages().length === 1, 'the Stop of the second handle');

      expect(seenAtSecondPreparation).toEqual([{ firstProcessAlive: false, firstSettingsStillOnDisk: false }]);
      expect(stopMessages()).toEqual(['second answer']);
    });

    it('refuses the turn of the second handle, named and without a spawn, once the wait exceeds the bound, then runs the next one', async () => {
      const { startHandle, fakeGemini } = startHarness({
        turns: [{ mode: 'hang-ignoring-signals' }, { mode: 'success', response: 'second answer' }],
        harnessOverrides: { sessionGateMaxWaitMs: SHORT_GATE_BOUND_MS },
      });
      const first = startHandle();
      submit(first.handle, 'first');
      await waitFor(() => fakeGemini.calls().length === 1, 'the first turn to spawn');
      first.handle.kill();
      const second = startHandle();

      const submittedAtMs = Date.now();
      submit(second.handle, 'second');
      await waitFor(() => stopMessages().length === 1, 'the refusal of the second turn', LONG_WALL_CLOCK_WAIT_MS);
      const waitedMs = Date.now() - submittedAtMs;
      const firstProcessWasStillRunning = isProcessAlive(fakeGemini.calls()[0]!.pid);

      expect(waitedMs).toBeGreaterThanOrEqual(SHORT_GATE_BOUND_MS);
      expect(firstProcessWasStillRunning).toBe(true);
      expect(stopMessages()[0]).toContain('session_turn_still_running');
      expect(fakeGemini.calls()).toHaveLength(1);

      await waitFor(() => first.exitTimesMs.length === 1, 'the first handle to exit');
      submit(second.handle, 'again');
      await waitFor(() => stopMessages().length === 2, 'the Stop of the retried turn');

      expect(stopMessages()[1]).toBe('second answer');
      expect(fakeGemini.calls()).toHaveLength(2);
    });

    it('exits without a spawn when it is closed while it waits, and leaves the session free for a third handle', async () => {
      const { startHandle, fakeGemini } = startHarness({ turns: [{ mode: 'hang' }, { mode: 'success', response: 'third answer' }] });
      const first = startHandle();
      submit(first.handle, 'first');
      await waitFor(() => fakeGemini.calls().length === 1, 'the first turn to spawn');
      const second = startHandle();
      submit(second.handle, 'second');
      await waitFor(() => gateEntries.count === 2, 'the second turn to wait at the gate');

      second.handle.kill();
      await waitFor(() => second.exitTimesMs.length === 1, 'the exit of the second handle');
      expect(fakeGemini.calls()).toHaveLength(1);

      first.handle.kill({ force: true });
      const third = startHandle();
      submit(third.handle, 'third');
      await waitFor(() => stopMessages().length === 1, 'the Stop of the third handle');

      expect(stopMessages()).toEqual(['third answer']);
      expect(fakeGemini.calls()).toHaveLength(2);
    });
  });

  describe('the teardown of a test', () => {
    it('has delivered the SessionEnd of a force-killed handle once it waited for every exit, so the hook server closes on a quiet harness', async () => {
      const { startHandle, fakeGemini } = startHarness({ turns: [{ mode: 'hang' }] });
      const { handle } = startHandle();
      submit(handle, 'first');
      await waitFor(() => fakeGemini.calls().length === 1, 'the turn to spawn');

      handle.kill({ force: true });
      await waitForEveryHandleToExit(exits);

      expect(hookServer.eventNames()).toContain('SessionEnd');
    });

    it('returns at the bound when an exit never comes', async () => {
      const neverExits = new Promise<void>(() => {});

      const waited = waitForEveryHandleToExit([neverExits], BOUND_OF_AN_EXIT_THAT_NEVER_COMES_MS);

      await expect(waited).resolves.toBeUndefined();
    });

    it('returns at once when every handle already exited', async () => {
      const alreadyExited = Promise.resolve();

      await expect(waitForEveryHandleToExit([alreadyExited, alreadyExited])).resolves.toBeUndefined();
    });
  });

  it('releases the session home when the preparation of a turn throws, so the other handle still runs', async () => {
    let preparations = 0;
    const { startHandle, fakeGemini } = startHarness({
      turns: [{ mode: 'success', response: 'survivor answer' }],
      harnessOverrides: { prepareHome: (input) => { preparations += 1; if (preparations === 1) throw new Error('the home is not safe'); return prepareGeminiHome(input); } },
    });
    const first = startHandle();
    const second = startHandle();

    submit(first.handle, 'first');
    submit(second.handle, 'second');
    await waitFor(() => stopMessages().length === 2, 'both Stop hooks');

    expect([...stopMessages()].sort()).toEqual(['[openfleet] the home is not safe', 'survivor answer']);
    expect(fakeGemini.calls()).toHaveLength(1);
  });

  it('does not serialise two different sessions', async () => {
    const firstHarness = startHarness({ turns: [{ mode: 'slow', delayMs: 5_000 }] });
    const secondHarness = startHarness({ turns: [{ mode: 'slow', delayMs: 5_000 }] });
    const first = firstHarness.startHandle(SESSION_ID);
    const second = secondHarness.startHandle(OTHER_SESSION_ID);

    submit(first.handle, 'first');
    submit(second.handle, 'second');
    await waitFor(() => stopMessages().length === 2, 'both Stop hooks');

    const [one] = firstHarness.fakeGemini.calls();
    const [other] = secondHarness.fakeGemini.calls();
    expect(one!.startedAtMs).toBeLessThan(other!.endedAtMs!);
    expect(other!.startedAtMs).toBeLessThan(one!.endedAtMs!);
  });

  // Characterisation: these hold with the gate, and are the observable cases of the race the gate removes.
  describe('characterisation: the cleanup of an earlier turn and the turn of a later handle', () => {
    function startWithPreparedHomes(turns: FakeGeminiTurn[]) {
      const preparedHomes: ReturnType<typeof prepareGeminiHome>[] = [];
      const started = startHarness({ turns, harnessOverrides: { prepareHome: (input) => { const prepared = prepareGeminiHome(input); preparedHomes.push(prepared); return prepared; } } });
      return { ...started, preparedHomes };
    }

    it('keeps the settings file in place at the spawn of a turn prepared while an earlier turn ends', async () => {
      const { startHandle, fakeGemini } = startWithPreparedHomes([{ mode: 'slow', delayMs: 300 }, { mode: 'success' }]);
      const first = startHandle();
      submit(first.handle, 'first');
      await waitFor(() => fakeGemini.calls().length === 1, 'the first turn to spawn');
      const second = startHandle();

      submit(second.handle, 'second');
      await waitFor(() => stopMessages().length === 2, 'both Stop hooks');

      expect(fakeGemini.calls()[1]!.settingsText).toContain('mcp-token-canary');
    });

    it('keeps the settings file in place during the whole turn of the later handle', async () => {
      const { startHandle, fakeGemini, preparedHomes } = startWithPreparedHomes([{ mode: 'slow', delayMs: 300 }, { mode: 'hang' }]);
      const first = startHandle();
      submit(first.handle, 'first');
      await waitFor(() => fakeGemini.calls().length === 1, 'the first turn to spawn');
      const second = startHandle();
      submit(second.handle, 'second');
      await waitFor(() => stopMessages().length === 1 && fakeGemini.calls().length === 2, 'the first turn to end and the second, still running, to spawn');

      expect(existsSync(preparedHomes[0]!.settingsPath)).toBe(true);

      second.handle.kill({ force: true });
    });
  });
});
