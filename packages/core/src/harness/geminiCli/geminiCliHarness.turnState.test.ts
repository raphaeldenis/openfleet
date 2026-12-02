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
    const harness = new GeminiCliHarness({ binaryPath: fakeGemini.binaryPath, sessionsRoot: workspace.sessionsRoot, userHome: workspace.userHome, systemPoliciesDirectory: workspace.absentSystemPoliciesDirectory, ...harnessOverrides });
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
