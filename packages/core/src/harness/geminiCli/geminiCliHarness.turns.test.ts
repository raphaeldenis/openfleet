import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HarnessHandle, HarnessLaunch } from '../harness.js';
import { GeminiCliHarness, type GeminiCliHarnessOptions } from './geminiCliHarness.js';
import {
  createFakeGemini, createTestWorkspace, launchFor, startHookServer, textOfEveryFileUnder, waitFor,
  type FakeGeminiTurn, type HookServer, type TestWorkspace,
} from './geminiCli.testkit.js';
import { prepareGeminiHome } from './geminiHome.js';

const TOKEN_CANARY = 'mcp-token-canary';
const NO_RETRY_OBSERVATION_MS = 400;

describe('GeminiCliHarness turns: order, token lifetime and error classification, through a fake gemini binary', () => {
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

  function startHarness({ turns, harnessOverrides, launchOverrides }: { turns: FakeGeminiTurn[]; harnessOverrides?: Partial<GeminiCliHarnessOptions>; launchOverrides?: Partial<HarnessLaunch> }) {
    const fakeGemini = createFakeGemini({ root: workspace.root, turns });
    const harness = new GeminiCliHarness({ binaryPath: fakeGemini.binaryPath, sessionsRoot: workspace.sessionsRoot, loginRoot: workspace.loginRoot, userHome: workspace.userHome, systemPoliciesDirectory: workspace.absentSystemPoliciesDirectory, ...harnessOverrides });
    const handle = harness.start(launchFor({ workspace, hookUrl: hookServer.url, overrides: launchOverrides }));
    handles.push(handle);
    const exits: number[] = [];
    handle.onExit((code) => exits.push(code));
    return { handle, fakeGemini, exits };
  }

  function sendMessage(handle: HarnessHandle, body: string): void {
    handle.typeMessage(body);
    handle.write('\r');
  }

  const countOf = (eventName: string) => hookServer.eventNames().filter((name) => name === eventName).length;
  const filesHoldingTheToken = () => textOfEveryFileUnder(workspace.sessionsRoot).filter(({ text }) => text.includes(TOKEN_CANARY)).map(({ path }) => path);
  const lastStopMessage = () => String(hookServer.hooks.filter((hook) => hook.body['hook_event_name'] === 'Stop').at(-1)!.body['last_assistant_message']);

  describe('two messages sent while a turn runs', () => {
    it('starts the second turn only after the Stop of the first', async () => {
      const { handle, fakeGemini } = startHarness({ turns: [{ mode: 'slow', delayMs: 500, response: 'first' }, { mode: 'success', response: 'second' }] });

      sendMessage(handle, 'one');
      sendMessage(handle, 'two');
      await waitFor(() => countOf('Stop') === 2, 'both Stop hooks');

      expect(hookServer.eventNames()).toEqual(['SessionStart', 'UserPromptSubmit', 'Stop', 'UserPromptSubmit', 'Stop']);
      const [first, second] = fakeGemini.calls();
      expect(second!.startedAtMs).toBeGreaterThanOrEqual(first!.endedAtMs!);
      expect([first!.stdin, second!.stdin]).toEqual(['one', 'two']);
      expect(hookServer.hooks.map((hook) => hook.body['last_assistant_message']).filter(Boolean)).toEqual(['first', 'second']);
    });
  });

  describe('the MCP token file', () => {
    it.each<[string, FakeGeminiTurn, string]>([
      ['a successful turn', { mode: 'success', response: 'the answer' }, 'the answer'],
      ['a crash of the binary', { mode: 'crash' }, 'exited with code 1'],
      ['a quota error', { mode: 'quota' }, 'quota is exhausted'],
      ['an unreadable output', { mode: 'garbage' }, 'not the expected JSON'],
    ])('is written before, and removed after, %s', async (_label, turn, expectedStopMessage) => {
      const { handle, fakeGemini } = startHarness({ turns: [turn] });

      sendMessage(handle, 'hello');
      await waitFor(() => countOf('Stop') === 1, 'the Stop hook');

      expect(fakeGemini.calls()[0]!.settingsText).toContain(TOKEN_CANARY);
      expect(lastStopMessage()).toContain(expectedStopMessage);
      expect(filesHoldingTheToken()).toEqual([]);
    });

    it('holds the token while the turn runs and is removed after an interrupt', async () => {
      const { handle, fakeGemini } = startHarness({ turns: [{ mode: 'hang' }] });
      sendMessage(handle, 'long task');
      await waitFor(() => fakeGemini.calls().length === 1, 'the fake binary to start');
      expect(filesHoldingTheToken()).toHaveLength(1);

      handle.write('\u001b');
      await waitFor(() => countOf('Stop') === 1, 'the Stop hook');

      expect(filesHoldingTheToken()).toEqual([]);
    });

    it('is removed after kill()', async () => {
      const { handle, fakeGemini, exits } = startHarness({ turns: [{ mode: 'hang' }] });
      sendMessage(handle, 'long task');
      await waitFor(() => fakeGemini.calls().length === 1, 'the fake binary to start');

      handle.kill();
      await waitFor(() => exits.length === 1, 'the exit');

      expect(filesHoldingTheToken()).toEqual([]);
    });

    it('is removed when the process cannot be started', async () => {
      const unstartableBinaryPath = '/nonexistent/\u0000/gemini';
      const { handle } = startHarness({ turns: [{ mode: 'success' }], harnessOverrides: { binaryPath: unstartableBinaryPath } });

      sendMessage(handle, 'hello');
      await waitFor(() => countOf('Stop') === 1, 'the Stop hook');

      expect(filesHoldingTheToken()).toEqual([]);
      expect(lastStopMessage()).toContain('[openfleet]');
    });

    it('is removed when the effective policy check refuses the turn', async () => {
      const { handle, fakeGemini } = startHarness({
        turns: [{ mode: 'success' }],
        harnessOverrides: { prepareHome: (input) => { const prepared = prepareGeminiHome(input); return { ...prepared, adminPolicyPath: '/nonexistent/policy.toml' }; } },
      });

      sendMessage(handle, 'hello');
      await waitFor(() => countOf('Stop') === 1, 'the Stop hook');

      expect(fakeGemini.calls()).toEqual([]);
      expect(filesHoldingTheToken()).toEqual([]);
    });

    it('is never written when the home preparation fails', async () => {
      const { handle, fakeGemini } = startHarness({
        turns: [{ mode: 'success' }],
        harnessOverrides: { prepareHome: () => { throw new Error('the home is not safe'); } },
      });

      sendMessage(handle, 'hello');
      await waitFor(() => countOf('Stop') === 1, 'the Stop hook');

      expect(fakeGemini.calls()).toEqual([]);
      expect(filesHoldingTheToken()).toEqual([]);
      expect(lastStopMessage()).toContain('the home is not safe');
    });
  });

  describe('how a turn that did not answer ends', () => {
    it('reports a quota error as a Notification then a Stop that carries the cause, without any retry and without an exit', async () => {
      const { handle, fakeGemini, exits } = startHarness({ turns: [{ mode: 'quota' }, { mode: 'success' }] });

      sendMessage(handle, 'hello');
      await waitFor(() => countOf('Stop') === 1, 'the Stop hook');
      await new Promise((resolveWait) => setTimeout(resolveWait, NO_RETRY_OBSERVATION_MS));

      expect(hookServer.eventNames()).toEqual(['SessionStart', 'UserPromptSubmit', 'Notification', 'Stop']);
      expect(lastStopMessage()).toContain('quota');
      expect(fakeGemini.calls()).toHaveLength(1);
      expect(exits).toEqual([]);
    });

    it('reports an unreadable output with its cause', async () => {
      const { handle } = startHarness({ turns: [{ mode: 'garbage' }] });

      sendMessage(handle, 'hello');
      await waitFor(() => countOf('Stop') === 1, 'the Stop hook');

      expect(lastStopMessage()).toContain('not the expected JSON');
    });

    it('reports a crash with the exit code', async () => {
      const { handle, exits } = startHarness({ turns: [{ mode: 'crash' }] });

      sendMessage(handle, 'hello');
      await waitFor(() => countOf('Stop') === 1, 'the Stop hook');

      expect(lastStopMessage()).toContain('exited with code 1');
      expect(exits).toEqual([]);
    });

    it('stops a turn that exceeds its time limit and reports it', async () => {
      const { handle } = startHarness({ turns: [{ mode: 'hang' }], harnessOverrides: { turnTimeoutMs: 300 } });

      sendMessage(handle, 'hello');
      await waitFor(() => countOf('Stop') === 1, 'the Stop hook');

      expect(lastStopMessage()).toContain('time limit');
    });

    it('answers the next message after a failed turn', async () => {
      const { handle } = startHarness({ turns: [{ mode: 'crash' }, { mode: 'success', response: 'recovered' }] });

      sendMessage(handle, 'one');
      await waitFor(() => countOf('Stop') === 1, 'the first Stop');
      sendMessage(handle, 'two');
      await waitFor(() => countOf('Stop') === 2, 'the second Stop');

      expect(lastStopMessage()).toBe('recovered');
    });
  });
});
