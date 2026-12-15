import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HarnessHandle } from '../harness.js';
import { GeminiCliHarness } from './geminiCliHarness.js';
import {
  createFakeGemini, createTestWorkspace, launchFor, startHookServer, waitFor,
  type FakeGeminiTurn, type HookServer, type TestWorkspace,
} from './geminiCli.testkit.js';

const SUBMIT = '\r';
const ESCAPE = '\u001b';

describe('GeminiCliHarness lifecycle, observed through the hook server and a fake gemini binary', () => {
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

  function startHarness(turns: FakeGeminiTurn[]) {
    const fakeGemini = createFakeGemini({ root: workspace.root, turns });
    const harness = new GeminiCliHarness({ binaryPath: fakeGemini.binaryPath, sessionsRoot: workspace.sessionsRoot, loginRoot: workspace.loginRoot, userHome: workspace.userHome, systemPoliciesDirectory: workspace.absentSystemPoliciesDirectory });
    const handle = harness.start(launchFor({ workspace, hookUrl: hookServer.url }));
    handles.push(handle);
    const output: string[] = [];
    const exits: number[] = [];
    handle.onData((data) => output.push(data));
    handle.onExit((code) => exits.push(code));
    return { handle, fakeGemini, output, exits };
  }

  function sendMessage(handle: HarnessHandle, body: string): void {
    handle.typeMessage(body);
    handle.write(SUBMIT);
  }

  it('reports SessionStart, UserPromptSubmit then Stop when the fake binary exits 0, and shows the answer', async () => {
    const { handle, output } = startHarness([{ mode: 'success', response: 'the answer' }]);

    sendMessage(handle, 'what is in the repository?');
    await waitFor(() => hookServer.eventNames().includes('Stop'), 'the Stop hook');

    expect(hookServer.eventNames()).toEqual(['SessionStart', 'UserPromptSubmit', 'Stop']);
    const userPromptSubmit = hookServer.hooks[1]!.body;
    const stop = hookServer.hooks[2]!.body;
    expect(userPromptSubmit['prompt']).toBe('what is in the repository?');
    expect(stop['last_assistant_message']).toBe('the answer');
    expect(output.join('')).toContain('the answer');
  });

  it('does not report an exit when a turn ends, and answers a second message with another turn', async () => {
    const { handle, exits } = startHarness([{ mode: 'success', response: 'first' }, { mode: 'success', response: 'second' }]);

    sendMessage(handle, 'one');
    await waitFor(() => hookServer.eventNames().filter((name) => name === 'Stop').length === 1, 'the first Stop');
    expect(exits).toEqual([]);
    expect(handle.probeProcess?.()).toBe('alive');

    sendMessage(handle, 'two');
    await waitFor(() => hookServer.eventNames().filter((name) => name === 'Stop').length === 2, 'the second Stop');
    expect(exits).toEqual([]);
  });

  it('sends the message body on stdin and never in argv', async () => {
    const { handle, fakeGemini } = startHarness([{ mode: 'success' }]);

    sendMessage(handle, 'secret-looking body --yolo');
    await waitFor(() => hookServer.eventNames().includes('Stop'), 'the Stop hook');

    const [call] = fakeGemini.calls();
    expect(call!.stdin).toBe('secret-looking body --yolo');
    expect(call!.argv.join(' ')).not.toContain('secret-looking body');
  });

  it('interrupts the running turn with SIGINT on Escape, then reports Stop', async () => {
    const { handle, fakeGemini, exits } = startHarness([{ mode: 'hang' }]);
    sendMessage(handle, 'long task');
    await waitFor(() => fakeGemini.calls().length === 1, 'the fake binary to start');

    handle.write(ESCAPE);
    await waitFor(() => hookServer.eventNames().includes('Stop'), 'the Stop hook after the interrupt');

    expect(hookServer.eventNames()).toEqual(['SessionStart', 'UserPromptSubmit', 'Stop']);
    expect(exits).toEqual([]);
  });

  it('reports SessionEnd then exits when killed', async () => {
    const { handle, fakeGemini, exits } = startHarness([{ mode: 'hang' }]);
    sendMessage(handle, 'long task');
    await waitFor(() => fakeGemini.calls().length === 1, 'the fake binary to start');

    handle.kill();
    await waitFor(() => exits.length === 1, 'the exit');

    expect(hookServer.eventNames()).toContain('SessionEnd');
    expect(hookServer.eventNames().at(-1)).toBe('SessionEnd');
    expect(exits).toEqual([143]);
    expect(handle.probeProcess?.()).toBe('exited');
  });
});
