import { describe, expect, expectTypeOf, it } from 'vitest';
import type { ErrorEnvelope } from './errors.js';
import { closeReasonOfExitCode } from './events.js';
import type { ManagerView } from './managers.js';
import type { ServerEvent } from './events.js';
import type { Session } from './session.js';
import type { SessionTodos, TodoSummary } from './todos.js';

// Type-only pins: these ServerEvent variants and the Session field they ride on have no
// runtime behaviour of their own in this task (nothing constructs or parses them yet), so a
// value-level test would be vacuous. expectTypeOf still fails a build if the shape drifts.
describe('ServerEvent', () => {
  it('carries the managers list on a snapshot', () => {
    expectTypeOf<Extract<ServerEvent, { type: 'snapshot' }>['managers']>().toEqualTypeOf<ManagerView[]>();
  });

  it('announces a session model change with its sessionId and the new model', () => {
    expectTypeOf<Extract<ServerEvent, { type: 'session.model_changed' }>>().toEqualTypeOf<{
      type: 'session.model_changed';
      sessionId: string;
      model: string;
    }>();
  });

  it('announces a manager being created with its ManagerView', () => {
    expectTypeOf<Extract<ServerEvent, { type: 'manager.created' }>['manager']>().toEqualTypeOf<ManagerView>();
  });

  it('announces a manager pulse with its ManagerView', () => {
    expectTypeOf<Extract<ServerEvent, { type: 'manager.pulsed' }>['manager']>().toEqualTypeOf<ManagerView>();
  });

  it('announces an error with an optional sessionId, an optional reply or broadcast scope and the ErrorEnvelope', () => {
    expectTypeOf<Extract<ServerEvent, { type: 'error' }>>().toEqualTypeOf<{ type: 'error'; sessionId?: string; scope?: 'reply' | 'broadcast'; error: ErrorEnvelope }>();
  });

  it('closes a session with an optional exitCode and an optional reason', () => {
    expectTypeOf<Extract<ServerEvent, { type: 'session.closed' }>>().toEqualTypeOf<{
      type: 'session.closed';
      sessionId: string;
      exitCode?: number;
      reason?: 'launch_failed' | 'resume_timeout' | 'conversation_not_found' | 'harness_exit' | 'closed_by_user' | 'daemon_shutdown';
    }>();
  });

  it('announces a session todo list change with the full SessionTodos', () => {
    expectTypeOf<Extract<ServerEvent, { type: 'session.todos' }>>().toEqualTypeOf<{ type: 'session.todos'; todos: SessionTodos }>();
  });

  it('carries optional todo summaries on a snapshot, absent when the daemon has no todo tracker', () => {
    expectTypeOf<Extract<ServerEvent, { type: 'snapshot' }>['todoSummaries']>().toEqualTypeOf<TodoSummary[] | undefined>();
  });

  it('announces an agent finishing with the session id only, and a session needing input with its kind, prompt key and tool name', () => {
    const finished: ServerEvent = { type: 'notification.trigger', category: 'agentFinished', sessionId: 's1' };
    const needsPermission: ServerEvent = { type: 'notification.trigger', category: 'needsInput', sessionId: 's1', kind: 'permission', promptKey: 's1@t', toolName: 'Bash' };
    const needsAnswer: ServerEvent = { type: 'notification.trigger', category: 'needsInput', sessionId: 's1', kind: 'input', promptKey: 's1@t' };

    expect([finished, needsPermission, needsAnswer].map((event) => event.type)).toEqual(['notification.trigger', 'notification.trigger', 'notification.trigger']);
  });

  it('announces a finished tool run with its tool_use_id and tool name, and a new question with its key and count', () => {
    const toolRan: ServerEvent = { type: 'notification.trigger', category: 'toolCompletion', sessionId: 's1', toolUseId: 'toolu_1', toolName: 'Bash' };
    const asked: ServerEvent = { type: 'notification.trigger', category: 'chatMessage', sessionId: 's1', questionKey: 's1@t', questionCount: 2 };

    expect([toolRan, asked].map((event) => event.type)).toEqual(['notification.trigger', 'notification.trigger']);
  });

  it('has no field to carry the text of a question nor the input of a tool run', () => {
    // @ts-expect-error a question announcement counts questions, never quotes one
    const quotingQuestion: ServerEvent = { type: 'notification.trigger', category: 'chatMessage', sessionId: 's1', questionKey: 'k', questionCount: 1, question: 'Which database?' };
    // @ts-expect-error a tool announcement names the tool, never its input
    const leakingTool: ServerEvent = { type: 'notification.trigger', category: 'toolCompletion', sessionId: 's1', toolUseId: 'u', toolName: 'Bash', toolInput: { command: 'rm' } };

    expect([quotingQuestion, leakingTool]).toHaveLength(2);
  });

  it('announces a fired notify trigger by its two ids, with no field for the title or the message of the trigger', () => {
    const notice: ServerEvent = { type: 'notification.trigger', category: 'triggerNotice', triggerId: 't1', fireId: 'f1' };
    // @ts-expect-error a trigger notice names the trigger, never quotes its title or message
    const quoting: ServerEvent = { type: 'notification.trigger', category: 'triggerNotice', triggerId: 't1', fireId: 'f1', title: 'Wake the lead' };

    expect([notice, quoting]).toHaveLength(2);
  });

  it('announces worktree growth by two counts and the repository name, with no field for a path or a branch', () => {
    const growth: ServerEvent = { type: 'notification.trigger', category: 'worktreeGrowth', removableCount: 5, limit: 5, repo: 'openfleet' };
    // @ts-expect-error a growth warning names the repository, never its path
    const leakingPath: ServerEvent = { type: 'notification.trigger', category: 'worktreeGrowth', removableCount: 5, limit: 5, repo: 'openfleet', repoPath: '/srv/openfleet' };
    // @ts-expect-error a growth warning counts worktrees, never names a branch
    const leakingBranch: ServerEvent = { type: 'notification.trigger', category: 'worktreeGrowth', removableCount: 5, limit: 5, repo: 'openfleet', branch: 'feat/one' };

    expect([growth, leakingPath, leakingBranch]).toHaveLength(3);
  });

  it('has no field to carry tool input or transcript text', () => {
    // @ts-expect-error a trigger names the tool, never its input
    const leaking: ServerEvent = { type: 'notification.trigger', category: 'needsInput', sessionId: 's1', kind: 'permission', promptKey: 'k', toolInput: { command: 'rm' } };

    expect(leaking.type).toBe('notification.trigger');
  });

  it('announces a session update (rename) with the full updated Session', () => {
    expectTypeOf<Extract<ServerEvent, { type: 'session.updated' }>['session']>().toEqualTypeOf<Session>();
  });
});

describe('the session.closed event', () => {
  type SessionClosed = Extract<ServerEvent, { type: 'session.closed' }>;

  it('types the shape of an older daemon (sentinel exit code, no reason), the shape of a current one (reason, no exit code) and a real exit', () => {
    const olderDaemon: SessionClosed = { type: 'session.closed', sessionId: 's1', exitCode: -2 };
    const currentDaemonWithoutProcessExit: SessionClosed = { type: 'session.closed', sessionId: 's1', reason: 'launch_failed' };
    const currentDaemonWithProcessExit: SessionClosed = { type: 'session.closed', sessionId: 's1', exitCode: 1, reason: 'harness_exit' };

    expectTypeOf([olderDaemon, currentDaemonWithoutProcessExit, currentDaemonWithProcessExit]).toEqualTypeOf<SessionClosed[]>();
    expectTypeOf<SessionClosed['exitCode']>().toEqualTypeOf<number | undefined>();
  });
});

describe('closeReasonOfExitCode (legacy fallback for daemons that encode the reason as -1 / -2)', () => {
  it('recomputes the reasons the -1 and -2 exit code convention encodes', () => {
    expect(closeReasonOfExitCode(-1)).toBe('resume_timeout');
    expect(closeReasonOfExitCode(-2)).toBe('launch_failed');
  });

  it('leaves every other exit code without a reason: the process exit and the user close are indistinguishable there', () => {
    expect([undefined, 0, 1, 137].map(closeReasonOfExitCode)).toEqual([undefined, undefined, undefined, undefined]);
  });
});

describe('Session', () => {
  it('exposes an optional permissionMode typed as one of the six documented CLI modes', () => {
    expectTypeOf<Session['permissionMode']>().toEqualTypeOf<
      'manual' | 'acceptEdits' | 'plan' | 'auto' | 'bypassPermissions' | 'dontAsk' | undefined
    >();
  });

  it('exposes an optional branch, the worktree branch it was created on', () => {
    expectTypeOf<Session['branch']>().toEqualTypeOf<string | undefined>();
  });
});
