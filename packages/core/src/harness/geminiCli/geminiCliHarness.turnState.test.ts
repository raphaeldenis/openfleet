import { chmodSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HarnessHandle } from '../harness.js';
import { GeminiCliHarness, type GeminiCliHarnessOptions } from './geminiCliHarness.js';
import { createFakeGemini, createTestWorkspace, launchFor, startHookServer, waitFor, type FakeGeminiTurn, type HookServer, type TestWorkspace } from './geminiCli.testkit.js';
import { prepareGeminiHome } from './geminiHome.js';

describe('GeminiCliHarness state kept between turns and cleanup failures', () => {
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

  function startHarness({ turns, harnessOverrides }: { turns: FakeGeminiTurn[]; harnessOverrides: Partial<GeminiCliHarnessOptions> }) {
    const fakeGemini = createFakeGemini({ root: workspace.root, turns });
    const harness = new GeminiCliHarness({ binaryPath: fakeGemini.binaryPath, sessionsRoot: workspace.sessionsRoot, loginRoot: workspace.loginRoot, userHome: workspace.userHome, systemPoliciesDirectory: workspace.absentSystemPoliciesDirectory, ...harnessOverrides });
    const handle = harness.start(launchFor({ workspace, hookUrl: hookServer.url }));
    handles.push(handle);
    return { handle, fakeGemini };
  }

  const stopMessages = () => hookServer.hooks.filter((hook) => hook.body['hook_event_name'] === 'Stop').map((hook) => String(hook.body['last_assistant_message']));

  async function sendMessageAndWaitForStops(handle: HarnessHandle, body: string, expectedStops: number): Promise<void> {
    handle.typeMessage(body);
    handle.write('\r');
    await waitFor(() => stopMessages().length === expectedStops, `${expectedStops} Stop hook(s)`);
  }

  it('reports a settings file that could not be removed in the outcome of the turn instead of publishing the answer', async () => {
    const { handle } = startHarness({
      turns: [{ mode: 'success', response: 'a good answer' }],
      harnessOverrides: { prepareHome: (input) => { const prepared = prepareGeminiHome(input); chmodSync(prepared.geminiDir, 0o500); return prepared; } },
    });

    await sendMessageAndWaitForStops(handle, 'hello', 1);

    expect(stopMessages()[0]).toContain('could not be removed');
    expect(stopMessages()[0]).not.toContain('a good answer');
    expect(hookServer.eventNames()).toContain('Notification');
  });

  describe('while the settings file of a previous turn could not be removed', () => {
    function unremovableOnTheFirstPreparation() {
      const preparedHomes: ReturnType<typeof prepareGeminiHome>[] = [];
      const prepareHome: GeminiCliHarnessOptions['prepareHome'] = (input) => {
        const prepared = prepareGeminiHome(input);
        preparedHomes.push(prepared);
        if (preparedHomes.length === 1) chmodSync(prepared.geminiDir, 0o500);
        return prepared;
      };
      return { prepareHome, firstGeminiDir: () => preparedHomes[0]!.geminiDir };
    }

    it('refuses the next turn with a named error, without spawning', async () => {
      const { prepareHome } = unremovableOnTheFirstPreparation();
      const { handle, fakeGemini } = startHarness({ turns: [{ mode: 'success' }], harnessOverrides: { prepareHome } });
      await sendMessageAndWaitForStops(handle, 'first', 1);

      await sendMessageAndWaitForStops(handle, 'second', 2);

      expect(stopMessages()[1]).toContain('settings_not_removed');
      expect(fakeGemini.calls()).toHaveLength(1);
    });

    it('runs the next turn again once the file can be removed', async () => {
      const { prepareHome, firstGeminiDir } = unremovableOnTheFirstPreparation();
      const { handle, fakeGemini } = startHarness({ turns: [{ mode: 'success', response: 'back' }], harnessOverrides: { prepareHome } });
      await sendMessageAndWaitForStops(handle, 'first', 1);
      chmodSync(firstGeminiDir(), 0o700);

      await sendMessageAndWaitForStops(handle, 'second', 2);

      expect(stopMessages()[1]).toBe('back');
      expect(fakeGemini.calls()).toHaveLength(2);
    });

    it('keeps the diagnostic on the kill() path: a Notification precedes the SessionEnd', async () => {
      const { prepareHome } = unremovableOnTheFirstPreparation();
      const { handle, fakeGemini } = startHarness({ turns: [{ mode: 'hang' }], harnessOverrides: { prepareHome } });
      const exits: number[] = [];
      handle.onExit((code) => exits.push(code));
      handle.typeMessage('long task');
      handle.write('\r');
      await waitFor(() => fakeGemini.calls().length === 1, 'the fake binary to start');

      handle.kill();
      await waitFor(() => exits.length === 1, 'the exit');

      const notifications = hookServer.hooks.filter((hook) => hook.body['hook_event_name'] === 'Notification');
      expect(String(notifications[0]?.body['message'])).toContain('could not be removed');
      expect(hookServer.eventNames().at(-1)).toBe('SessionEnd');
      expect(hookServer.eventNames().indexOf('Notification')).toBeLessThan(hookServer.eventNames().indexOf('SessionEnd'));
    });
  });

  it('starts the conversation, not a resume, on the first turn that spawns after a first turn refused before any spawn', async () => {
    let preparations = 0;
    const { handle, fakeGemini } = startHarness({
      turns: [{ mode: 'success' }],
      harnessOverrides: { prepareHome: (input) => { preparations += 1; if (preparations === 1) throw new Error('the home is not safe yet'); return prepareGeminiHome(input); } },
    });

    await sendMessageAndWaitForStops(handle, 'first', 1);
    await sendMessageAndWaitForStops(handle, 'second', 2);

    const { argv } = fakeGemini.calls()[0]!;
    expect(argv).toContain('--session-id');
    expect(argv).not.toContain('--resume');
  });

  it('resumes the conversation on the turn after one that really ran', async () => {
    const { handle, fakeGemini } = startHarness({ turns: [{ mode: 'success' }], harnessOverrides: {} });

    await sendMessageAndWaitForStops(handle, 'first', 1);
    await sendMessageAndWaitForStops(handle, 'second', 2);

    expect(fakeGemini.calls().map((call) => call.argv.includes('--resume'))).toEqual([false, true]);
  });
});
