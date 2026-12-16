import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createFakeGemini, createTestWorkspace, SESSION_ID } from './geminiCli.testkit.js';
import { GeminiCliHarness } from './geminiCliHarness.js';
import { sessionHomeFor } from './geminiHome.js';

const REPOSITORY_NAME = 'repository';
const OTHER_SESSION_ID = '99999999-8888-4777-8666-555555555555';

function harnessOverAWorkspace() {
  const workspace = createTestWorkspace();
  const fakeGemini = createFakeGemini({ root: workspace.root, turns: [{ mode: 'success' }] });
  const harness = new GeminiCliHarness({ binaryPath: fakeGemini.binaryPath, sessionsRoot: workspace.sessionsRoot, loginRoot: workspace.loginRoot, userHome: workspace.userHome, systemPoliciesDirectory: workspace.absentSystemPoliciesDirectory });
  const conversationsFolderOf = (sessionId: string) => join(sessionHomeFor({ sessionsRoot: workspace.sessionsRoot, repositoryName: REPOSITORY_NAME, sessionId }), '.gemini', 'tmp');
  const presenceOf = (sessionId: string) => harness.conversationExists({ sessionId, directory: join(workspace.root, REPOSITORY_NAME) });
  return { conversationsFolderOf, presenceOf };
}

describe('whether a Gemini conversation exists for a session', () => {
  it('is missing when the conversations folder of the session home is gone', () => {
    const { presenceOf } = harnessOverAWorkspace();

    expect(presenceOf(SESSION_ID)).toBe('missing');
  });

  it('is missing when the conversations folder is empty', () => {
    const { conversationsFolderOf, presenceOf } = harnessOverAWorkspace();
    mkdirSync(conversationsFolderOf(SESSION_ID), { recursive: true });

    expect(presenceOf(SESSION_ID)).toBe('missing');
  });

  it('is present when the conversations folder holds a file', () => {
    const { conversationsFolderOf, presenceOf } = harnessOverAWorkspace();
    mkdirSync(conversationsFolderOf(SESSION_ID), { recursive: true });
    writeFileSync(join(conversationsFolderOf(SESSION_ID), 'chat'), '');

    expect(presenceOf(SESSION_ID)).toBe('present');
  });

  it('looks in the home of the session it is asked about', () => {
    const { conversationsFolderOf, presenceOf } = harnessOverAWorkspace();
    mkdirSync(conversationsFolderOf(OTHER_SESSION_ID), { recursive: true });
    writeFileSync(join(conversationsFolderOf(OTHER_SESSION_ID), 'chat'), '');

    expect(presenceOf(SESSION_ID)).toBe('missing');
    expect(presenceOf(OTHER_SESSION_ID)).toBe('present');
  });

  it('cannot tell when the conversations folder is not a folder', () => {
    const { conversationsFolderOf, presenceOf } = harnessOverAWorkspace();
    mkdirSync(dirname(conversationsFolderOf(SESSION_ID)), { recursive: true });
    writeFileSync(conversationsFolderOf(SESSION_ID), '');

    expect(presenceOf(SESSION_ID)).toBe('unknown');
  });
});
