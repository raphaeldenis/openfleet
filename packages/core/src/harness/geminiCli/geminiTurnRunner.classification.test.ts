import { beforeEach, describe, expect, it } from 'vitest';
import { createFakeGemini, createTestWorkspace, type FakeGeminiTurn, type TestWorkspace } from './geminiCli.testkit.js';
import { runGeminiTurn, type GeminiTurnOutcome } from './geminiTurnRunner.js';

describe('runGeminiTurn classification of how a turn ended', () => {
  let workspace: TestWorkspace;

  beforeEach(() => {
    workspace = createTestWorkspace();
  });

  async function outcomeOf(turn: FakeGeminiTurn): Promise<GeminiTurnOutcome> {
    const fake = createFakeGemini({ root: workspace.root, turns: [turn] });
    const run = runGeminiTurn({ binaryPath: fake.binaryPath, args: [], environment: { PATH: process.env.PATH ?? '' }, cwd: workspace.root, stdin: 'hello', timeoutMs: 20_000 });
    return run.outcome;
  }

  it('answers with a valid response that talks about a 429 and a quota', async () => {
    const outcome = await outcomeOf({ mode: 'success', response: 'HTTP 429 means the quota is exhausted; RESOURCE_EXHAUSTED is the status.' });

    expect(outcome).toEqual({ kind: 'answered', response: 'HTTP 429 means the quota is exhausted; RESOURCE_EXHAUSTED is the status.' });
  });

  it('classifies a structured 429 error of the CLI as quota, with the error message of the CLI', async () => {
    const outcome = await outcomeOf({ mode: 'quota', response: 'Too many requests for this user' });

    expect(outcome).toMatchObject({ kind: 'quota' });
    expect((outcome as { message: string }).message).toContain('Too many requests for this user');
  });

  it('classifies a crash whose plain-text stderr merely mentions the word quota as failed, not quota', async () => {
    const outcome = await outcomeOf({ mode: 'crash', response: 'cannot open the quota report file' });

    expect(outcome).toMatchObject({ kind: 'failed' });
  });
});
