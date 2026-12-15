import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HarnessHandle } from '../harness.js';
import { GeminiCliHarness } from './geminiCliHarness.js';
import { createFakeGemini, createTestWorkspace, launchFor, startHookServer, waitFor, type HookServer, type TestWorkspace } from './geminiCli.testkit.js';
import { defaultSystemPoliciesDirectory } from './geminiPolicyCheck.js';

// The CLI ignores every --admin-policy path when its system policy folder holds a .toml file
// (chunk-4UW3VJTT.js l.385947-385988 of the pinned 0.71.1 bundle): the tests use a folder of their own, never the real one.
describe('GeminiCliHarness and the system policy folder of the CLI', () => {
  let workspace: TestWorkspace;
  let hookServer: HookServer;
  let handles: HarnessHandle[];
  let systemPoliciesDirectory: string;

  beforeEach(async () => {
    workspace = createTestWorkspace();
    hookServer = await startHookServer();
    handles = [];
    systemPoliciesDirectory = join(workspace.root, 'system-policies');
  });

  afterEach(async () => {
    handles.forEach((handle) => handle.kill({ force: true }));
    await hookServer.close();
  });

  async function runOneTurn() {
    const fakeGemini = createFakeGemini({ root: workspace.root, turns: [{ mode: 'success' }] });
    const harness = new GeminiCliHarness({ binaryPath: fakeGemini.binaryPath, sessionsRoot: workspace.sessionsRoot, loginRoot: workspace.loginRoot, userHome: workspace.userHome, systemPoliciesDirectory });
    const handle = harness.start(launchFor({ workspace, hookUrl: hookServer.url }));
    handles.push(handle);
    handle.typeMessage('hello');
    handle.write('\r');
    await waitFor(() => hookServer.eventNames().includes('Stop'), 'the Stop hook');
    const stopMessage = String(hookServer.hooks.at(-1)!.body['last_assistant_message']);
    return { fakeGemini, stopMessage };
  }

  it('fails the turn without spawning when the folder holds a .toml file, and says --admin-policy would be ignored', async () => {
    mkdirSync(systemPoliciesDirectory);
    writeFileSync(join(systemPoliciesDirectory, 'company.toml'), '[[rule]]\n');

    const { fakeGemini, stopMessage } = await runOneTurn();

    expect(fakeGemini.calls()).toEqual([]);
    expect(stopMessage).toContain('--admin-policy would be ignored');
  });

  it('fails the turn without spawning when the folder cannot be listed', async () => {
    mkdirSync(systemPoliciesDirectory);
    chmodSync(systemPoliciesDirectory, 0o000);

    const { fakeGemini, stopMessage } = await runOneTurn();

    chmodSync(systemPoliciesDirectory, 0o700);
    expect(fakeGemini.calls()).toEqual([]);
    expect(stopMessage).toContain('system policy folder');
  });

  it('spawns when the folder is absent', async () => {
    const { fakeGemini } = await runOneTurn();

    expect(fakeGemini.calls()).toHaveLength(1);
  });

  it('spawns when the folder is empty or holds no .toml file', async () => {
    mkdirSync(systemPoliciesDirectory);
    writeFileSync(join(systemPoliciesDirectory, 'notes.txt'), 'not a policy');

    const { fakeGemini } = await runOneTurn();

    expect(fakeGemini.calls()).toHaveLength(1);
  });

  it('names the folder the CLI reads on each platform', () => {
    expect(defaultSystemPoliciesDirectory('darwin')).toBe('/Library/Application Support/GeminiCli/policies');
    expect(defaultSystemPoliciesDirectory('linux')).toBe('/etc/gemini-cli/policies');
    expect(defaultSystemPoliciesDirectory('win32')).toBe('C:\\ProgramData\\gemini-cli\\policies');
  });
});
