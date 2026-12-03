import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

  describe('an EPERM answer whose cause cannot be established', () => {
    const refuseWithPermissionError = () => { throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' }); };

    it('is a signal failure, never an empty group, when the process table cannot be observed', async () => {
      const fake = fakeWith([{ mode: 'success' }]);
      const run = runGeminiTurn(inputFor(fake.binaryPath, { signalProcessGroup: refuseWithPermissionError, observeProcessGroup: () => 'indeterminate' }));

      const outcome = await outcomeThenLetLateCallbacksRun(run.outcome);

      expect(outcome).toMatchObject({ kind: 'failed' });
      expect((outcome as { message: string }).message).toContain('EPERM');
    });

    it('is ignored when the process table shows the group is empty', async () => {
      const fake = fakeWith([{ mode: 'success', response: 'fine' }]);
      const run = runGeminiTurn(inputFor(fake.binaryPath, { signalProcessGroup: refuseWithPermissionError, observeProcessGroup: () => 'empty' }));

      const outcome = await outcomeThenLetLateCallbacksRun(run.outcome);

      expect(outcome).toEqual({ kind: 'answered', response: 'fine' });
    });

    it('does not make the runner kill the pid of a leader that already exited', async () => {
      const fake = fakeWith([{ mode: 'success' }]);
      const killsOfALeaderPid: number[] = [];
      const originalKill = process.kill.bind(process);
      const spy = vi.spyOn(process, 'kill').mockImplementation(((pid: number, signal?: string | number) => {
        if (pid > 0 && signal === 'SIGKILL') killsOfALeaderPid.push(pid);
        return originalKill(pid, signal as NodeJS.Signals);
      }) as typeof process.kill);
      try {
        const refuseEverySignal = () => { throw Object.assign(new Error('invalid'), { code: 'EINVAL' }); };
        const run = runGeminiTurn(inputFor(fake.binaryPath, { signalProcessGroup: refuseEverySignal }));
        await outcomeThenLetLateCallbacksRun(run.outcome);
      } finally {
        spy.mockRestore();
      }

      expect(killsOfALeaderPid).toEqual([]);
    });
  });

  describe('a leader that exited while a descendant keeps the output open', () => {
    it('settles the turn as failed with the diagnostic after a bounded wait when the group cannot be signalled', async () => {
      const fake = fakeWith([{ mode: 'leader-exits-child-holds-pipes' }]);
      const refuseEverySignal = () => { throw Object.assign(new Error('invalid'), { code: 'EINVAL' }); };
      const run = runGeminiTurn(inputFor(fake.binaryPath, { signalProcessGroup: refuseEverySignal, closeWaitAfterLeaderExitMs: 300 }));

      const outcome = await Promise.race([run.outcome, new Promise<'still waiting'>((resolveWait) => setTimeout(() => resolveWait('still waiting'), 5000))]);
      const { childPid } = fake.calls()[0]!;
      if (childPid !== undefined) startedPids.push(childPid);

      expect(outcome).toMatchObject({ kind: 'failed' });
      expect((outcome as { message: string }).message).toContain('descendant');
      expect((outcome as { message: string }).message).toContain('EINVAL');
    });
  });

  describe('a leader that cannot be stopped at all', () => {
    it('settles the turn as failed after a bounded wait when neither the group nor the leader can be signalled', async () => {
      const fake = fakeWith([{ mode: 'hang-ignoring-signals' }]);
      const refuseEverySignal = () => { throw Object.assign(new Error('refused'), { code: 'EINVAL' }); };
      const run = runGeminiTurn(inputFor(fake.binaryPath, {
        signalProcessGroup: refuseEverySignal, signalLeader: refuseEverySignal,
        graceBeforeSigkillMs: 50, closeWaitAfterLeaderExitMs: 100,
      }));
      const leaderPid = await waitUntilStarted(fake);

      run.kill({ force: false });
      const outcome = await Promise.race([run.outcome, new Promise<'still waiting'>((resolveWait) => setTimeout(() => resolveWait('still waiting'), 5000))]);

      expect(isProcessAlive(leaderPid)).toBe(true);
      expect(outcome).toMatchObject({ kind: 'failed' });
      expect((outcome as { message: string }).message).toContain('could not be terminated');
      expect((outcome as { message: string }).message).toContain('EINVAL');
    });
  });

  describe('a turn that has settled', () => {
    it('ignores a late interrupt and a late kill', async () => {
      const fake = fakeWith([{ mode: 'success' }]);
      const signalsSent: string[] = [];
      const recordThenSend = (processGroupId: number, signal: NodeJS.Signals) => { signalsSent.push(signal); try { process.kill(-processGroupId, signal); } catch { /* the group is gone */ } };
      const run = runGeminiTurn(inputFor(fake.binaryPath, { signalProcessGroup: recordThenSend }));
      await outcomeThenLetLateCallbacksRun(run.outcome);
      const signalsBeforeTheLateCalls = [...signalsSent];

      run.interrupt();
      run.kill({ force: false });
      run.kill({ force: true });

      expect(signalsSent).toEqual(signalsBeforeTheLateCalls);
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
