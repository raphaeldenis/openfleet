import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createFakeGemini, createTestWorkspace, isProcessAlive, waitFor, type FakeGemini, type FakeGeminiTurn, type TestWorkspace } from './geminiCli.testkit.js';
import { runGeminiTurn, type GeminiTurnInput, type GeminiTurnOutcome } from './geminiTurnRunner.js';

const OBSERVATION_AFTER_THE_OUTCOME_MS = 150;
const SHORT_GRACE_BEFORE_SIGKILL_MS = 100;

describe('runGeminiTurn, observed through a fake gemini binary', () => {
  let workspace: TestWorkspace;
  let uncaughtErrors: Error[];
  let startedPids: number[];
  const recordUncaughtError = (error: Error) => { uncaughtErrors.push(error); };

  beforeEach(() => {
    workspace = createTestWorkspace();
    uncaughtErrors = [];
    startedPids = [];
    process.on('uncaughtException', recordUncaughtError);
  });

  afterEach(() => {
    process.off('uncaughtException', recordUncaughtError);
    startedPids.filter(isProcessAlive).forEach((pid) => process.kill(pid, 'SIGKILL'));
  });

  function inputFor(binaryPath: string, overrides: Partial<GeminiTurnInput> = {}): GeminiTurnInput {
    return { binaryPath, args: [], environment: { PATH: process.env.PATH ?? '' }, cwd: workspace.root, stdin: 'hello', timeoutMs: 20_000, ...overrides };
  }

  function fakeWith(turns: FakeGeminiTurn[]): FakeGemini {
    const fake = createFakeGemini({ root: workspace.root, turns });
    return fake;
  }

  async function waitUntilStarted(fake: FakeGemini): Promise<number> {
    await waitFor(() => fake.calls().length === 1, 'the fake binary to start');
    const { pid } = fake.calls()[0]!;
    startedPids.push(pid);
    return pid;
  }

  async function outcomeThenLetLateCallbacksRun(outcome: Promise<GeminiTurnOutcome>): Promise<GeminiTurnOutcome> {
    const settled = await outcome;
    await new Promise((resolveWait) => setTimeout(resolveWait, OBSERVATION_AFTER_THE_OUTCOME_MS));
    return settled;
  }

  describe('a binary that cannot be started', () => {
    it('reports a missing binary as not_started and throws nothing outside the promise', async () => {
      const missingBinary = join(workspace.root, 'no-such-gemini');

      const outcome = await outcomeThenLetLateCallbacksRun(runGeminiTurn(inputFor(missingBinary)).outcome);

      expect(outcome.kind).toBe('not_started');
      expect(uncaughtErrors).toEqual([]);
    });

    it('reports a binary without the execute permission as not_started and throws nothing outside the promise', async () => {
      const notExecutable = join(workspace.root, 'gemini-not-executable');
      writeFileSync(notExecutable, '#!/bin/sh\nexit 0\n');
      chmodSync(notExecutable, 0o644);

      const outcome = await outcomeThenLetLateCallbacksRun(runGeminiTurn(inputFor(notExecutable)).outcome);

      expect(outcome.kind).toBe('not_started');
      expect(uncaughtErrors).toEqual([]);
    });
  });

  describe('a signal that cannot be delivered', () => {
    it('ends the turn as failed, with the signal error in the message, instead of throwing', async () => {
      const fake = fakeWith([{ mode: 'hang' }]);
      const refuseEverySignal = () => { throw Object.assign(new Error('operation not permitted'), { code: 'EINVAL' }); };
      const run = runGeminiTurn(inputFor(fake.binaryPath, { signalProcessGroup: refuseEverySignal }));
      await waitUntilStarted(fake);

      expect(() => run.interrupt()).not.toThrow();
      const outcome = await outcomeThenLetLateCallbacksRun(run.outcome);

      expect(outcome).toMatchObject({ kind: 'failed' });
      expect((outcome as { message: string }).message).toContain('EINVAL');
      expect(uncaughtErrors).toEqual([]);
    });

    it('does not swallow EPERM while the process group still holds a live process', async () => {
      const fake = fakeWith([{ mode: 'hang' }]);
      const refuseWithPermissionError = () => { throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' }); };
      const run = runGeminiTurn(inputFor(fake.binaryPath, { signalProcessGroup: refuseWithPermissionError }));
      await waitUntilStarted(fake);

      run.interrupt();
      const outcome = await outcomeThenLetLateCallbacksRun(run.outcome);

      expect(outcome).toMatchObject({ kind: 'failed' });
      expect((outcome as { message: string }).message).toContain('EPERM');
    });
  });

  describe('stopping a process that ignores the soft signals', () => {
    it('sends one SIGKILL escalation however many soft stops were requested, then the final sweep of the group', async () => {
      const fake = fakeWith([{ mode: 'hang-ignoring-signals' }]);
      const signalsSent: string[] = [];
      const recordThenSend = (processGroupId: number, signal: NodeJS.Signals) => { signalsSent.push(signal); process.kill(-processGroupId, signal); };
      const run = runGeminiTurn(inputFor(fake.binaryPath, { signalProcessGroup: recordThenSend, graceBeforeSigkillMs: SHORT_GRACE_BEFORE_SIGKILL_MS }));
      await waitUntilStarted(fake);

      run.interrupt();
      run.interrupt();
      run.kill({ force: false });
      await outcomeThenLetLateCallbacksRun(run.outcome);

      expect(signalsSent).toEqual(['SIGINT', 'SIGINT', 'SIGTERM', 'SIGKILL', 'SIGKILL']);
    });

    it('honors a forced kill requested after a soft stop, at once and without waiting for the grace delay', async () => {
      const fake = fakeWith([{ mode: 'hang-ignoring-signals' }]);
      const signalsSent: string[] = [];
      const recordThenSend = (processGroupId: number, signal: NodeJS.Signals) => { signalsSent.push(signal); process.kill(-processGroupId, signal); };
      const run = runGeminiTurn(inputFor(fake.binaryPath, { signalProcessGroup: recordThenSend, graceBeforeSigkillMs: 60_000 }));
      await waitUntilStarted(fake);

      run.kill({ force: false });
      run.kill({ force: true });
      const outcome = await outcomeThenLetLateCallbacksRun(run.outcome);

      expect(signalsSent.slice(0, 2)).toEqual(['SIGTERM', 'SIGKILL']);
      expect(outcome.kind).toBe('killed');
    });
  });
});
