import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeGemini, createTestWorkspace, type FakeGeminiTurn, type TestWorkspace } from './geminiCli.testkit.js';
import { runGeminiTurn, type GeminiTurnOutcome } from './geminiTurnRunner.js';

/** Two streams, a few whole-stream reads and the answer: the cap of objects tried per stream stays well under this. */
const MAX_PARSE_CALLS_FOR_ONE_TURN = 300;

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

  describe('the error document of the CLI, printed indented over several lines', () => {
    const indented = (error: Record<string, unknown>) => JSON.stringify({ error }, null, 2);

    it('is found next to a diagnostic line of the CLI', async () => {
      const stderr = `Error when talking to Gemini API\n${indented({ code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Too many requests for this user' })}\nSee the log file for details\n`;

      const outcome = await outcomeOf({ mode: 'crash', stderr });

      expect(outcome).toMatchObject({ kind: 'quota' });
      expect((outcome as { message: string }).message).toContain('Too many requests for this user');
    });

    it('is looked at as a whole stream when it is alone', async () => {
      const outcome = await outcomeOf({ mode: 'crash', stderr: indented({ code: 429, message: 'Slow down' }) });

      expect(outcome).toMatchObject({ kind: 'quota' });
    });

    it('is found after another error document that is not a quota error', async () => {
      const stderr = `${indented({ code: 500, message: 'internal error' })}\nretrying\n${indented({ code: 429, message: 'Slow down' })}\n`;

      const outcome = await outcomeOf({ mode: 'crash', stderr });

      expect(outcome).toMatchObject({ kind: 'quota' });
    });

    it('is classified on the whole message, before the diagnostic is cut', async () => {
      const longMessageThatNamesTheQuotaLate = `${'x'.repeat(400)} you exceeded your current quota`;

      const outcome = await outcomeOf({ mode: 'crash', stderr: indented({ code: 500, message: longMessageThatNamesTheQuotaLate }) });

      expect(outcome).toMatchObject({ kind: 'quota' });
      expect((outcome as { message: string }).message.length).toBeLessThan(400);
    });

    it('keeps a braces-and-quotes diagnostic that is not an error document as a plain failure', async () => {
      const outcome = await outcomeOf({ mode: 'crash', stderr: 'config {"a": "quota"} unreadable' });

      expect(outcome).toMatchObject({ kind: 'failed' });
    });
  });

  describe('a stream that is expensive to scan for error documents', () => {
    const quotaDocument = JSON.stringify({ error: { code: 429, message: 'Slow down' } }, null, 2);

    it('finds the quota error that follows 200000 unclosed opening braces, in a time the test limit bounds', async () => {
      const stderr = `${'{'.repeat(200_000)}\n${quotaDocument}\n`;

      const outcome = await outcomeOf({ mode: 'crash', stderr });

      expect(outcome).toMatchObject({ kind: 'quota' });
    });

    it('tries a bounded number of objects of a stream, the last ones first', async () => {
      const manySmallObjects = '{"n":1}\n'.repeat(5000);
      const parseCalls = vi.spyOn(JSON, 'parse');
      let outcome: GeminiTurnOutcome;
      let parseCallCount: number;
      try {
        outcome = await outcomeOf({ mode: 'crash', stderr: `${manySmallObjects}${quotaDocument}\n` });
      } finally {
        parseCallCount = parseCalls.mock.calls.length;
        parseCalls.mockRestore();
      }

      expect(outcome).toMatchObject({ kind: 'quota' });
      expect(parseCallCount).toBeGreaterThan(0);
      expect(parseCallCount).toBeLessThanOrEqual(MAX_PARSE_CALLS_FOR_ONE_TURN);
    });
  });

  it('classifies a crash whose plain-text stderr merely mentions the word quota as failed, not quota', async () => {
    const outcome = await outcomeOf({ mode: 'crash', response: 'cannot open the quota report file' });

    expect(outcome).toMatchObject({ kind: 'failed' });
  });
});
