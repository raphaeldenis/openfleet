import { MANAGER_ROLE, OpenFleetError, type Session, type WorktreeRefusalReason } from '@openfleet/shared';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { isPartialRemoval, isUnknownStateRefusal } from '../git/worktreeInventory.js';
import { isUnfinishedAdd, sameGitRepository, WorktreeError } from '../git/worktrees.js';
import type { WorktreeService } from '../worktrees/worktreeService.js';
import { ok, refuse } from './toolResults.js';

export interface RegisterWorktreeToolsDeps {
  worktrees: WorktreeService;
  caller: Session;
}

const LEAVE_IT_TO_A_HUMAN = 'Do not commit, remove or change anything there. Leave it and tell a human.';

type AgentRefusalReason = WorktreeRefusalReason | 'project_unverified';

/** The hint an agent reads for each refusal reason; undefined keeps the hint of the error. */
const AGENT_HINT_BY_REASON: Record<AgentRefusalReason, string | undefined> = {
  main: 'This is the main checkout of the repository: leave it.',
  outside_root: LEAVE_IT_TO_A_HUMAN,
  missing: LEAVE_IT_TO_A_HUMAN,
  locked: 'It is locked so that it is kept: do not commit, remove or change anything there. Leave it and tell a human.',
  project_unverified: undefined,
  detached: LEAVE_IT_TO_A_HUMAN,
  in_use: 'A live session works there. Close it only if it is your own child; otherwise leave it and tell a human.',
  status_failed: 'Check it with git status; if its state still cannot be read, leave it and tell a human.',
  dirty: LEAVE_IT_TO_A_HUMAN,
  submodules: LEAVE_IT_TO_A_HUMAN,
  removal_refused: 'Check it with git status; if it is still refused, leave it and tell a human.',
};

// No remove_worktree here: an unfinished worktree has no project marker, so the tool refuses it.
const UNFINISHED_ADD_AGENT_HINT = `${LEAVE_IT_TO_A_HUMAN} Retry once with a new branch name (if the branch existed, use it as base_ref). If that stops too, stop and tell a human.`;

/** The failure of a create_worktree as an agent reads it: a stopped `git worktree add` leaves its leftover to a human. */
export function asAgentCreationFailure(error: unknown): unknown {
  const isStoppedCreation = error instanceof WorktreeError && isUnfinishedAdd(error);
  if (!isStoppedCreation) return error;
  return new WorktreeError(error.code, error.message, UNFINISHED_ADD_AGENT_HINT);
}

function agentHintOf(error: OpenFleetError, reason: AgentRefusalReason): string | undefined {
  if (isUnknownStateRefusal(error)) return 'Do not remove or prune anything: leave it and tell a human.';
  if (isPartialRemoval(error)) return LEAVE_IT_TO_A_HUMAN;
  return AGENT_HINT_BY_REASON[reason];
}

/** The refusal as an agent reads it: the reason travels in the text, as the error line carries no structured detail. */
function asAgentRefusal(error: unknown): unknown {
  if (!(error instanceof OpenFleetError)) return error;
  const detail = error.options.detail as { reason?: AgentRefusalReason } | undefined;
  if (detail?.reason === undefined) return error;
  const reasonHint = agentHintOf(error, detail.reason);
  return new OpenFleetError(error.code, `${error.message} (reason: ${detail.reason})`, { hint: reasonHint ?? error.options.hint, detail });
}

export function registerWorktreeTools(server: McpServer, deps: RegisterWorktreeToolsDeps): void {
  const { worktrees, caller } = deps;
  const isRootSession = caller.parentId === undefined;
  const canRemoveWorktrees = isRootSession || caller.role === MANAGER_ROLE;

  server.registerTool('list_worktrees', {
    description: 'List the git worktrees of your own repository: path, branch, whether each is dirty, detached, locked, in use by a live session, and whether it can be removed (removable, notRemovableReason). '
      + 'repo_path defaults to your own directory and must be your own repository; query keeps the worktrees whose repository, branch or path contains the text',
    inputSchema: { repo_path: z.string().optional(), query: z.string().optional() },
  }, async ({ repo_path, query }) => {
    const repoPath = repo_path ?? caller.directory;
    if (!(await sameGitRepository(caller.directory, repoPath))) return refuse('outside_own_repository', 'repo_path must be the git repository of your own session directory');
    return ok(await worktrees.listForRepository(repoPath, query));
  });

  server.registerTool('remove_worktree', {
    description: 'Remove one clean linked worktree of your own repository (managers and root sessions only). Refuses the main worktree, a worktree outside the OpenFleet worktrees root, a locked or detached one, '
      + 'one with uncommitted or untracked files, one with initialized submodules, one a live session works in, and one your project did not create (project_unverified); the refusal names its reason. It never forces and never deletes the branch. '
      + 'Ignored files (node_modules, .env, build output) are not protected: they are deleted with the worktree, and ignoredFileCount in the result says how many. '
      + 'repo_path defaults to your own directory and must be your own repository; path is the worktree to remove',
    inputSchema: { repo_path: z.string().optional(), path: z.string().min(1) },
  }, async ({ repo_path, path }) => {
    if (!canRemoveWorktrees) return refuse('not_a_manager', 'only a manager or a root session may remove worktrees');
    const repoPath = repo_path ?? caller.directory;
    if (!(await sameGitRepository(caller.directory, repoPath))) return refuse('outside_own_repository', 'repo_path must be the git repository of your own session directory');
    try {
      return ok(await worktrees.removeFromRepository(repoPath, path, { requiredProject: { id: caller.projectId } }));
    } catch (error) {
      throw asAgentRefusal(error);
    }
  });
}
