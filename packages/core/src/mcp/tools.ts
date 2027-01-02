import { ARBITER_ROLE, CONTRACT_VERSION, configDirHarnessRefusalOf, countsAgainstChildrenCap, DEFAULT_ESCALATION_POLICY, effortRefusalOf, MANAGER_ROLE, ManagerSpecSchema, ModelIdSchema, PERMISSION_MODES, type Approval, type Session } from '@openfleet/shared';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { z } from 'zod';
import { createWorktreeWithHook, overlayOf, postCreateHookOf } from '../git/worktreeCreation.js';
import { isPathWithin, sameGitRepository } from '../git/worktrees.js';
import { isDirectoryInProject } from '../projects/projectMembership.js';

// A session directory stored before it was resolved, or one that no longer exists, is compared as stored.
function realPathOrItself(directory: string): string {
  try {
    return realpathSync.native(directory);
  } catch {
    return directory;
  }
}
import type { ProjectRepository } from '../projects/projectRepository.js';
import type { WorktreeGcStateRepository } from '../worktrees/worktreeGcStateRepository.js';
import { resolveModel, type ModelTable } from '../models.js';
import type { ApprovalService } from '../governance/approvalService.js';
import type { ManagerService } from '../managers/managerService.js';
import { baseReadVerdictOf, type BaseNotReadEnforcement } from '../managers/baseReadGuard.js';
import { NOTE_NOT_READ_RULE_ID, noteReadVerdictOf, type NoteNotReadEnforcement } from '../managers/noteReadGuard.js';
import type { DenialJournal } from '../policy/ports.js';
import type { NoteRepository } from '../notes/noteRepository.js';
import { toManagerView, type ManagerBaseIdentity } from '../managers/managerView.js';
import { log } from '../logger.js';
import type { PulseScheduler } from '../managers/pulseScheduler.js';
import { guardedFor, ok, refuse } from './toolResults.js';
import { asAgentCreationFailure } from './worktreeTools.js';
import { lineageSessionView, managerView, sessionView } from './toolViews.js';
import { resolveConfigDir } from '../sessions/configDir.js';
import type { HeldFor, SessionService } from '../sessions/sessionService.js';
import { SessionInsertRefusedError } from '../sessions/sessionInsertRefusedError.js';
import { sessionLastMessage } from './sessionLastMessage.js';
import { field, TOOL_NAME_MAX_CHARS } from '../sessions/daemonNotice.js';
import { pendingPermissionViewOf, type PendingPermissionView } from './pendingPermissionView.js';
import { maskedSecrets } from '../redact.js';
import type { ManagerDenials } from '../policy/managerDenials.js';
import type { ReviewFindingsRepository } from '../review/reviewFindingsRepository.js';
import type { ScheduledEventService } from '../managers/scheduledEventService.js';
import { scheduledEventView } from './scheduledEventTools.js';
import { localDateTimeOf } from '../managers/localDateTime.js';

const isArbiter = (session: Session): boolean => session.role === ARBITER_ROLE;
const refuseArbiterLifecycle = () => refuse('outside_lineage', 'an arbiter is run by the escalation service: only the daemon and the human open, message or close it');

const MAX_AMBIGUITY_CANDIDATES = 4;
const MAX_CANDIDATE_NAME_CHARS = 24;

function managerAmbiguityMessage(matches: Session[]): string {
  const listedManagers = matches.slice(0, MAX_AMBIGUITY_CANDIDATES);
  const candidates = listedManagers.map(({ id, name }) => {
    const safeName = maskedSecrets(name).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');
    const shortenedName = safeName.length > MAX_CANDIDATE_NAME_CHARS ? `${safeName.slice(0, MAX_CANDIDATE_NAME_CHARS - 1)}…` : safeName;
    return `${id} (${shortenedName})`;
  });
  const remainingCount = matches.length - listedManagers.length;
  return `ambiguous manager: ${candidates.join('; ')}; ${remainingCount} more. Use an exact id or a more specific name.`;
}

const HELD_REASON_TEXT: Record<HeldFor, string> = {
  human_draft: 'Not delivered yet: the human has an unsent draft in this session\'s terminal prompt. It is delivered once they send or clear it; do not resend.',
};

// No longer a pty-write constraint (Task 6h moved delivery to bracketed-paste typing, which handles
// arbitrarily long bodies) — this is a sane upper bound for agent-to-agent messages, matching the cap
// Scape applies to the same tools.
const MAX_MESSAGE_BODY_BYTES = 8192;
function tooLongMessage(body: string): string | undefined {
  const byteLength = Buffer.byteLength(body, 'utf8');
  return byteLength > MAX_MESSAGE_BODY_BYTES ? `message too long: ${byteLength} bytes, max ${MAX_MESSAGE_BODY_BYTES}` : undefined;
}

export interface RegisterToolsDeps {
  sessions: SessionService;
  caller: Session;
  worktreesRoot: string;
  /** Where the record of a path is forgotten once a worktree is created there; absent, none is kept. */
  worktreeGcState?: Pick<WorktreeGcStateRepository, 'forget'>;
  /** The home directory a config_dir must live under; absent, the OS home directory. */
  homeDirectory?: string;
  projects: Pick<ProjectRepository, 'get'>;
  approvals: ApprovalService;
  managers: ManagerService;
  pulseScheduler: PulseScheduler;
  modelTable: ModelTable;
  managerDenials?: Pick<ManagerDenials, 'countsOf'>;
  /** The pending scheduled events get_argus_status lists; absent, it lists none. */
  scheduledEvents?: Pick<ScheduledEventService, 'pendingOf'>;
  /** The review findings the ship gate reads; absent, get_argus_status lists no blocked ticket. */
  reviewFindings?: Pick<ReviewFindingsRepository, 'latestAdversarialLinePerTicketOf'>;
  /** The manager base this daemon ships. Absent, spawning is not checked against it and the manager view reports no base. */
  managerBase?: ManagerBaseIdentity;
  /** Whether a spawn without the current base is refused or only warned; absent, BASE_NOT_READ_ENFORCEMENT (refuse) applies. */
  baseNotReadEnforcement?: BaseNotReadEnforcement;
  /** Where the revision of a manager's mission note is read; absent, a spawn is not checked against that note. */
  noteRepo?: Pick<NoteRepository, 'get'>;
  /** Whether a spawn without the mission note read in full is refused or only warned; absent, NOTE_NOT_READ_ENFORCEMENT (warn_only) applies. */
  noteNotReadEnforcement?: NoteNotReadEnforcement;
  /** Where a note_not_read warning is recorded for the count of a manager's warnings; absent, the warning is not counted. */
  denialJournal?: Pick<DenialJournal, 'record'>;
}

const MODEL_REQUIRED_MESSAGE = 'a manager must name the model of its child: haiku, sonnet, opus or fable.';

const BASE_NOT_READ_MESSAGE = 'You have not read the current manager base (get_manager_base, whole), so no child is spawned.';
const BASE_NOT_READ_HINT = 'Call get_manager_base without section, then spawn again.';

const baseNotReadWarning = { code: 'base_not_read', message: `${BASE_NOT_READ_MESSAGE} ${BASE_NOT_READ_HINT}` } as const;

const NOTE_NOT_READ_MESSAGE = 'You have not read your mission note in full (get_note, every page and every mention), so no child is spawned.';
const NOTE_NOT_READ_HINT = 'Call get_note on your mission note, follow nextOffset and each mentionsIndex entry that has readWith until no answer says complete false, then spawn again.';

const NOTE_NOT_READ_WARNING_MESSAGE = 'You have not read your mission note in full (get_note, every page and every mention), but the child is created anyway.';
const NOTE_NOT_READ_WARNING_HINT = 'Call get_note on your mission note, follow nextOffset and each mentionsIndex entry that has readWith until no answer says complete false; do not spawn this child again.';

const noteNotReadWarning = { code: 'note_not_read', message: `${NOTE_NOT_READ_WARNING_MESSAGE} ${NOTE_NOT_READ_WARNING_HINT}` } as const;

/** Records the warning in the denial journal, where the per-manager count over 48 hours reads it; a journal that fails never stops the spawn. */
function journalNoteNotReadWarning(journal: Pick<DenialJournal, 'record'> | undefined, manager: Session): void {
  try {
    journal?.record({
      sessionId: manager.id, managerId: manager.id, role: manager.role, profile: MANAGER_ROLE, harness: manager.harness,
      ruleId: NOTE_NOT_READ_RULE_ID, decisionSource: 'policy', outcome: 'observed', toolName: 'create_session', command: 'create_session',
      alternative: NOTE_NOT_READ_WARNING_HINT, actor: 'session',
    });
  } catch (error) {
    log('warn', `note_not_read warning could not be journaled: ${error instanceof Error ? error.message : String(error)}`, manager.id);
  }
}

export function registerTools(server: McpServer, deps: RegisterToolsDeps): void {
  const { sessions, caller, approvals, managers, pulseScheduler, modelTable, managerBase } = deps;
  const guarded = guardedFor(caller);
  const sendMessage = (send: () => { status: 'delivered' | 'queued'; messageId: string; heldFor?: HeldFor }) =>
    guarded(() => {
      const { status, messageId, heldFor } = send();
      return { status, message_id: messageId, ...(heldFor && { reason: HELD_REASON_TEXT[heldFor] }) };
    });
  const realPathOrSelf = (directory: string) => (existsSync(directory) ? realpathSync.native(directory) : directory);
  const isSameDirectory = (first: string, second: string): boolean => {
    if (first === second) return true;
    try {
      const firstStat = statSync(first);
      const secondStat = statSync(second);
      return firstStat.dev === secondStat.dev && firstStat.ino === secondStat.ino;
    } catch {
      return false;
    }
  };
  const isSessionDirectory = (session: Session, realDirectory: string): boolean => {
    const recordedRealpath = sessions.directoryRealpathOf(session.id);
    const isRecordedDirectory = recordedRealpath ? isSameDirectory(recordedRealpath, realDirectory) : false;
    return isRecordedDirectory || isSameDirectory(realPathOrSelf(session.directory), realDirectory);
  };
  const findLineageSessionOwning = (realDirectory: string): Session | undefined => {
    const visited = new Set<string>();
    for (let session: Session | undefined = caller; session && !visited.has(session.id); session = session.parentId ? sessions.get(session.parentId) : undefined) {
      visited.add(session.id);
      if (isSessionDirectory(session, realDirectory)) return session;
    }
    return undefined;
  };
  const comparableName = (name: string) => name.trim().normalize('NFC');
  const findLiveChildDuplicating = (input: { name: string; realDirectory: string }): { child: Session; sameAs: 'name' | 'directory' } | undefined => {
    const requestedName = comparableName(input.name);
    for (const child of sessions.list()) {
      const isLiveChildOfCaller = child.parentId === caller.id && child.state !== 'closed';
      if (!isLiveChildOfCaller) continue;
      if (comparableName(child.name) === requestedName) return { child, sameAs: 'name' };
      if (isSessionDirectory(child, input.realDirectory)) return { child, sameAs: 'directory' };
    }
    return undefined;
  };
  const isInLineage = (target: Session) => target.id === caller.id || target.parentId === caller.id || target.id === caller.parentId;

  const pendingPermissionFor = (sessionId: string): PendingPermissionView | undefined => {
    const pending = approvals.listPending().find((a: Approval) => a.sessionId === sessionId);
    if (!pending) return undefined;
    const view = pendingPermissionViewOf(pending, new Date());
    return { ...view, toolName: field(view.toolName, { maxChars: TOOL_NAME_MAX_CHARS, writtenByChild: true }) };
  };

  const isDescendant = (target: Session): boolean => {
    let current: Session | undefined = target;
    while (current?.parentId) {
      if (current.parentId === caller.id) return true;
      current = sessions.get(current.parentId);
    }
    return false;
  };

  const COMPACT_SESSION = 'Returns a compact session: id, name, emoji, directory, state, stateSince, model, effort, role, exitCode, closedAt, plus resolvedModel, modelDriftedFrom, worktree, branch, runtimeAttention, readiness (pending, ready or failed) and readinessReason (no_output_at_launch, no_start_signal) and readinessDetail (masked output tail, in memory) when set; permissionMode and harness are not echoed';

  server.registerTool('get_session_status', { description: `State of your session or one in your lineage. ${COMPACT_SESSION}`, inputSchema: { session_id: z.string().optional() } }, async ({ session_id }) => {
    const target = sessions.get(session_id ?? caller.id);
    if (!target || !isInLineage(target)) return refuse('outside_lineage', 'session not found or outside your lineage');
    const pendingPermission = pendingPermissionFor(target.id);
    return ok(pendingPermission ? { ...sessionView(target), pendingPermission } : sessionView(target));
  });

  server.registerTool('get_session_card', { description: `Session status plus last_message: the latest assistant transcript text, redacted and capped at 8192 UTF-8 bytes, null when unavailable. ${COMPACT_SESSION}`, inputSchema: { session_id: z.string().optional() } }, async ({ session_id }) => {
    const target = sessions.get(session_id ?? caller.id);
    if (!target || !isInLineage(target)) return refuse('outside_lineage', 'session not found or outside your lineage');
    const lastMessage = sessionLastMessage(sessions.trustedTranscriptFileOf(target.id));
    return ok({ ...sessionView(target), last_message: lastMessage });
  });

  server.registerTool('list_children', { description: `Sessions you spawned. ${COMPACT_SESSION}; no parentId, they are all yours`, inputSchema: {} }, async () => ok(sessions.list().filter((s) => s.parentId === caller.id).map(sessionView)));

  server.registerTool('list_sessions', { description: `You, your children, and every descendant beneath them. ${COMPACT_SESSION}; each session also carries its parentId`, inputSchema: {} }, async () =>
    ok(sessions.list().filter((s) => s.id === caller.id || isDescendant(s)).map(lineageSessionView)),
  );

  server.registerTool('send_session_message', { description: 'Send a message to a child (or your parent). Queued if it is busy or its human has an unsent draft in the terminal prompt (the result then carries a reason), delivered on its next idle turn. Pass back a previous message_id to retry idempotently.', inputSchema: { target_uuid: z.string(), body: z.string().min(1), message_id: z.uuid().optional() } }, async ({ target_uuid, body, message_id }) => {
    const tooLong = tooLongMessage(body);
    if (tooLong) return refuse('message_too_long', tooLong);
    const target = sessions.get(target_uuid);
    if (!target || !isInLineage(target) || target.id === caller.id) return refuse('outside_lineage', 'target not found or outside your lineage');
    if (isArbiter(target)) return refuseArbiterLifecycle();
    return sendMessage(() => sessions.sendMessage({ sessionId: target.id, body, fromSessionId: caller.id, messageId: message_id }));
  });

  server.registerTool('message_parent', { description: 'Report to the manager that spawned you. Pass back a previous message_id to retry idempotently.', inputSchema: { body: z.string().min(1), message_id: z.uuid().optional() } }, async ({ body, message_id }) => {
    const tooLong = tooLongMessage(body);
    if (tooLong) return refuse('message_too_long', tooLong);
    if (!caller.parentId) return refuse('no_parent', 'this session has no parent');
    return sendMessage(() => sessions.sendMessage({ sessionId: caller.parentId!, body, fromSessionId: caller.id, messageId: message_id }));
  });

  const normalizedManagerName = (name: string) => name.trim().normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
  server.registerTool('message_argus', { description: 'Message your parent manager by default, or an authorized parent/direct-child manager by exact id, accent-insensitive name, or unique name prefix. Uses the existing queued delivery and agent envelope; never answers a permission gate. Pass message_id to retry idempotently.', inputSchema: { message: z.string().min(1), target: z.string().trim().min(1).optional(), message_id: z.uuid().optional() } }, async ({ message, target, message_id }) => {
    const tooLong = tooLongMessage(message);
    if (tooLong) return refuse('message_too_long', tooLong);
    if (target === undefined && !caller.parentId) return refuse('no_parent', 'this session has no parent');
    const isAuthorizedManager = (session: Session) => session.role === MANAGER_ROLE && session.id !== caller.id && isInLineage(session);
    const authorizedManagers = sessions.list().filter(isAuthorizedManager);
    const requestedTarget = target ?? caller.parentId!;
    const exactId = authorizedManagers.find((manager) => manager.id === requestedTarget);
    const hasInaccessibleParentManager = target === undefined && exactId === undefined;
    if (hasInaccessibleParentManager) return refuse('outside_lineage', 'target not found or outside your lineage');
    const requestedName = normalizedManagerName(requestedTarget);
    if (!requestedName) return refuse('invalid_body', 'target must contain a manager name or id');
    const exactNames = authorizedManagers.filter((manager) => normalizedManagerName(manager.name) === requestedName);
    const prefixMatches = authorizedManagers.filter((manager) => normalizedManagerName(manager.name).startsWith(requestedName));
    const nameMatches = exactNames.length > 0 ? exactNames : prefixMatches;
    const matches = exactId ? [exactId] : nameMatches;
    if (matches.length === 0) return refuse('outside_lineage', 'target not found or outside your lineage');
    if (matches.length > 1) {
      return refuse('invalid_body', managerAmbiguityMessage(matches));
    }
    const manager = matches[0]!;
    return sendMessage(() => sessions.sendMessage({ sessionId: manager.id, body: message, fromSessionId: caller.id, messageId: message_id }));
  });

  server.registerTool('create_worktree', { description: 'Create an isolated git worktree for a task. If your project configures a post-create script it runs in the new worktree; a failing script never fails the call, it adds a warnings entry (reason timeout, exit_nonzero, not_executable, not_found, unsafe_permissions or spawn_failed)', inputSchema: { repo_path: z.string(), branch_name: z.string(), base_ref: z.string().optional().describe('Existing branch, tag or commit sha of the repository the new branch starts from; defaults to the current HEAD of repo_path') } }, async ({ repo_path, branch_name, base_ref }) => {
    const isCallersOwnRepo = await sameGitRepository(caller.directory, repo_path);
    if (!isCallersOwnRepo) return refuse('outside_own_repository', 'repo_path must be the git repository of your own session directory');
    await sessions.assertEnoughDiskSpace();
    const project = caller.projectId ? deps.projects.get(caller.projectId) : undefined;
    const growthWarning = await sessions.judgeWorktreeGrowth({ projectId: caller.projectId, directory: repo_path });
    const hook = postCreateHookOf(project);
    const overlay = overlayOf(project, deps.worktreesRoot);
    const created = await createWorktreeWithHook({ repoPath: repo_path, branchName: branch_name, baseRef: base_ref, worktreesRoot: deps.worktreesRoot, projectId: project?.id, hook, overlay })
      .catch((error: unknown) => { throw asAgentCreationFailure(error); });
    deps.worktreeGcState?.forget(created.path);
    return ok(growthWarning ? { ...created, growthWarning } : created);
  });

  server.registerTool('create_session', { description: `Spawn a child coding session in a directory (use create_worktree first). A manager must pass model (haiku, sonnet, opus or fable), except on gemini-cli. ${COMPACT_SESSION}`, inputSchema: {
    directory: z.string(), name: z.string().refine((name) => name.trim().length > 0, 'name must not be blank'), emoji: z.string().optional(), model: ModelIdSchema.optional(),
    seeded_prompt: z.string().optional(), role: z.string().optional(), permission_mode: z.enum(PERMISSION_MODES).optional(),
    allow_duplicate: z.boolean().optional(), effort: z.string().optional(), config_dir: z.string().optional(),
    manager: z.object({ pulse_seconds: ManagerSpecSchema.shape.pulseSeconds, children_cap: ManagerSpecSchema.shape.childrenCap, mission: z.string().min(1) }).optional(),
  } }, async (input) => {
    // A parentless caller is a human-launched root session (a lead or a manager), always trusted to
    // bootstrap a manager; an MCP-spawned child needs the manager role itself — see Task 7 report deviation.
    const isRootSession = caller.parentId === undefined;
    // The same trust boundary gates both spawning a manager and overriding the gated default permission
    // mode: a plain MCP-spawned child gets neither privilege.
    const isTrustedOrchestrator = isRootSession || caller.role === MANAGER_ROLE;
    const resolvedTargetRole = input.manager ? MANAGER_ROLE : input.role;
    if (resolvedTargetRole === ARBITER_ROLE) return refuse('invalid_body', 'role "arbiter" is spawned by the daemon only');
    if (resolvedTargetRole === MANAGER_ROLE && !input.manager) return refuse('invalid_body', 'role "manager" requires a manager spec');
    if (input.manager && !isTrustedOrchestrator) return refuse('not_a_manager', 'only an existing manager may create another manager');

    if (input.permission_mode !== undefined) {
      if (!isTrustedOrchestrator) return refuse('not_a_manager', 'only a manager or a root session may set permission_mode; a plain caller\'s children always get manual');
      if (input.permission_mode === 'bypassPermissions') return refuse('invalid_body', 'bypassPermissions cannot be set through MCP');
    }

    // The child runs on the caller's harness, so that harness decides which effort levels exist.
    const effortRefusal = input.effort === undefined ? undefined : effortRefusalOf(caller.harness, input.effort);
    if (effortRefusal) return refuse('invalid_body', effortRefusal);

    // A manager without a model would leave the choice to the CLI, whose default may be the most expensive tier.
    const isManagerNamingNoModel = caller.role === MANAGER_ROLE && input.model === undefined;
    const doesChildHarnessHaveTiers = caller.harness !== 'gemini-cli';
    if (isManagerNamingNoModel && doesChildHarnessHaveTiers) return refuse('invalid_body', MODEL_REQUIRED_MESSAGE);

    // The account profile is chosen by the caller alone: nothing detects or picks one, and the refusal never repeats the requested path.
    const configDirHarnessRefusal = input.config_dir === undefined ? undefined : configDirHarnessRefusalOf(caller.harness);
    if (configDirHarnessRefusal) return refuse('invalid_body', configDirHarnessRefusal);
    const configDirResolution = input.config_dir === undefined ? undefined : resolveConfigDir({ requested: input.config_dir, homeDirectory: deps.homeDirectory ?? homedir(), openfleetHome: process.env.OPENFLEET_HOME });
    if (configDirResolution && 'refusal' in configDirResolution) return refuse('invalid_body', configDirResolution.refusal);
    const configDir = configDirResolution?.realPath;

    // The directory must already exist: without this, a symlinked "..' segment could be lexically
    // collapsed back inside the root by path.resolve() while the OS actually opened somewhere else, and
    // a genuinely missing directory used to reach the harness, which then died with exit 1 instead of
    // failing this tool call cleanly.
    if (!existsSync(input.directory)) return refuse('directory_missing', `directory does not exist: ${input.directory}`);
    // realpathSync.native, not the plain (non-native) realpathSync: Node's own JS reimplementation has a
    // lexical blind spot for some symlink + ".." combinations that the native OS call does not.
    const realDirectory = realpathSync.native(input.directory);

    sessions.assertHarnessAccepts({ harness: caller.harness, directory: realDirectory });
    await sessions.assertHarnessHealthy(caller.harness);

    const ownerOfRequestedDirectory = findLineageSessionOwning(realDirectory);
    if (ownerOfRequestedDirectory) {
      return refuse(
        'directory_in_use',
        `directory ${realDirectory} is already the working directory of session ${ownerOfRequestedDirectory.id} (${ownerOfRequestedDirectory.name}), which is you or one of your ancestors.`,
        'Use a worktree (create_worktree) or another directory.',
      );
    }

    // ponytail: a task is identified by the child's name or directory, not by a task id; a manager that
    // renames its children defeats the guard. Upgrade path: a `task` field matched against the backlog row.
    const refuseLiveDuplicate = () => {
      const liveDuplicate = input.allow_duplicate ? undefined : findLiveChildDuplicating({ name: input.name, realDirectory });
      if (!liveDuplicate) return undefined;
      const { child, sameAs } = liveDuplicate;
      return refuse(
        'duplicate_child',
        `session ${child.id} (${child.name}) is already a live child of yours (state ${child.state}) with the same ${sameAs}.`,
        `Message it with send_session_message, close_session ${child.id} if stuck or dead and respawn, or pass allow_duplicate: true with a different name if two are intended.`,
      );
    };
    const earlyDuplicateRefusal = refuseLiveDuplicate();
    if (earlyDuplicateRefusal) return earlyDuplicateRefusal;

    const isWithinWorktreesRoot = isPathWithin(realDirectory, deps.worktreesRoot);
    // Inside the worktrees root the directory is allowed whatever git answers, so a git that cannot run refuses nothing here.
    const isCallersOwnRepo = await sameGitRepository(caller.directory, realDirectory).catch((error: unknown) => {
      if (isWithinWorktreesRoot) return false;
      throw error;
    });
    if (!isWithinWorktreesRoot && !isCallersOwnRepo) return refuse('outside_own_repository', 'directory must be inside the worktrees root or inside your own git repository');

    const callerProjectId = caller.projectId;
    if (callerProjectId !== undefined) {
      const callerProject = deps.projects.get(callerProjectId);
      const projectDirectories = sessions.list().filter((session) => session.projectId === callerProjectId).map((session) => realPathOrItself(session.directory));
      const isInCallersProject = await isDirectoryInProject({ realDirectory, projectDirectories, docsFolderPath: callerProject?.docsFolderPath ?? null, sameGitRepository });
      const projectName = callerProject?.name ?? callerProjectId;
      if (!isInCallersProject) return refuse('directory_not_in_project', `directory ${realDirectory} belongs to no project.`, `Spawn inside project "${projectName}": use one of its directories or a worktree of its repository (create_worktree).`);
    }

    const isDirectoryUnchangedSinceChecks = existsSync(input.directory) && realpathSync.native(input.directory) === realDirectory;
    if (!isDirectoryUnchangedSinceChecks) return refuse('spawn_raced', `directory ${input.directory} changed while the spawn was being checked: retry`);

    const refuseClosedCaller = () => {
      const isCallerStillLive = sessions.get(caller.id)?.state !== 'closed';
      if (isCallerStillLive) return undefined;
      return refuse('session_closed', `your session ${caller.id} is no longer live: it was closed while the spawn was being checked, so no child is created`);
    };
    const refuseAtChildrenCap = () => {
      if (caller.role !== MANAGER_ROLE) return undefined;
      const activeChildren = sessions.list().filter((s) => s.parentId === caller.id && countsAgainstChildrenCap(s)).length;
      // A manager-role caller with no ManagerRecord (legacy data, a role forged before this guard existed,
      // a deleted record) is capped at 0 rather than treated as unlimited — defence in depth.
      const childrenCap = managers.get(caller.id)?.childrenCap ?? 0;
      if (activeChildren < childrenCap) return undefined;
      return refuse('children_cap', `manager children cap reached (${activeChildren}/${childrenCap})`);
    };
    // Asked here, so a refused caller gets no base or note warning, and again right before the insert:
    // creating the session awaits, and other calls change these three answers meanwhile.
    const refuseSpawn = () => refuseClosedCaller() ?? refuseLiveDuplicate() ?? refuseAtChildrenCap();
    const spawnRefusal = refuseSpawn();
    if (spawnRefusal) return spawnRefusal;

    const warnings: (typeof baseNotReadWarning | typeof noteNotReadWarning)[] = [];
    if (caller.role === MANAGER_ROLE) {
      const record = managers.get(caller.id);
      const baseReadVerdict = record && managerBase ? baseReadVerdictOf({ record, currentBase: managerBase, enforcement: deps.baseNotReadEnforcement }): 'allow';
      if (baseReadVerdict === 'refuse') return refuse('base_not_read', BASE_NOT_READ_MESSAGE, BASE_NOT_READ_HINT);
      if (baseReadVerdict === 'warn') warnings.push(baseNotReadWarning);

      const currentNoteRev = record?.missionNoteId === undefined ? undefined : deps.noteRepo?.get(record.missionNoteId)?.rev;
      const noteReadVerdict = record ? noteReadVerdictOf({ record, currentNoteRev, enforcement: deps.noteNotReadEnforcement }) : 'allow';
      if (noteReadVerdict === 'refuse') return refuse('note_not_read', NOTE_NOT_READ_MESSAGE, NOTE_NOT_READ_HINT);
      if (noteReadVerdict === 'warn') warnings.push(noteNotReadWarning);
    }

    const resolvedModel = input.model ? resolveModel(modelTable, input.model) : undefined;
    // Any MCP-originated create_session call comes from an orchestrating session (parentId is always
    // set), so its children default to the gated permission mode unless the caller overrides it —
    // phase 1 deviation #11(a): otherwise `auto`-mode callers never see a PermissionRequest at all.
    // Amendment A1: the gated default is 'manual', never 'default' — PERMISSION_MODES no longer accepts it.
    const permissionMode = input.permission_mode ?? 'manual';

    const spec = {
      directory: realDirectory, name: input.name, emoji: input.emoji ?? '🤖', model: resolvedModel,
      seededPrompt: input.seeded_prompt, role: input.role, parentId: caller.id, harness: caller.harness, permissionMode, projectId: caller.projectId, effort: input.effort, configDir,
    };

    let insertRefusal: ReturnType<typeof refuseSpawn>;
    const assertCanInsert = () => (insertRefusal = refuseSpawn());
    // Recorded only for a child that exists: a refused or failed spawn leaves no trace of its warnings.
    const recordSpawnWarnings = () => {
      if (warnings.includes(baseNotReadWarning)) {
        log('warn', `manager ${caller.id} spawns a session without having read the current manager base`, undefined, { code: 'base_not_read', sessionId: caller.id });
      }
      if (warnings.includes(noteNotReadWarning)) {
        log('warn', `manager ${caller.id} spawns a session without having read its mission note in full`, undefined, { code: 'note_not_read', sessionId: caller.id });
        journalNoteNotReadWarning(deps.denialJournal, caller);
      }
    };
    let child: Session;
    try {
      if (input.manager) {
        child = await managers.createManagerSession({ ...spec, role: MANAGER_ROLE, manager: { pulseSeconds: input.manager.pulse_seconds, childrenCap: input.manager.children_cap, mission: input.manager.mission } }, { assertCanInsert, onSessionCreated: recordSpawnWarnings });
      } else {
        child = await sessions.create(spec, { assertCanInsert });
        recordSpawnWarnings();
      }
    } catch (error) {
      if (error instanceof SessionInsertRefusedError && insertRefusal) return insertRefusal;
      throw error;
    }
    const hasWarnings = warnings.length > 0;
    return ok(hasWarnings ? { ...sessionView(child), warnings } : sessionView(child));
  });

  server.registerTool('update_session', { description: "Change the model of yourself or one of your children (a rung name like 'opus' or an exact model id)", inputSchema: { session_id: z.string().optional(), model: ModelIdSchema } }, async ({ session_id, model }) => {
    const targetId = session_id ?? caller.id;
    if (targetId !== caller.id) {
      const target = sessions.get(targetId);
      if (!target || target.parentId !== caller.id) return refuse('outside_lineage', 'you can only update yourself or your own child');
      if (isArbiter(target)) return refuseArbiterLifecycle();
    }
    return ok(sessions.updateModel(targetId, resolveModel(modelTable, model)));
  });

  server.registerTool('get_argus_status', { description: 'Your manager record (if any) and each child: state, pending permission, queued messages. The record holds the size and sha256 of your mission, not its body; mission body: get_manager_mission', inputSchema: {} }, async () => {
    const children = sessions.list().filter((s) => s.parentId === caller.id).map((child) => ({
      id: child.id, name: child.name, state: child.state, stateSince: child.stateSince,
      pendingPermission: pendingPermissionFor(child.id),
      queuedMessageCount: sessions.queuedMessageCount(child.id),
      ...(child.runtimeAttention && { runtimeAttention: child.runtimeAttention }),
      ...(child.restartPending && { restartPending: true }),
    }));
    const record = caller.role === MANAGER_ROLE ? managers.get(caller.id) : undefined;
    const escalationPolicy = (caller.projectId ? deps.projects.get(caller.projectId)?.escalation : undefined) ?? DEFAULT_ESCALATION_POLICY;
    const manager = record ? { ...managerView(toManagerView(record, sessions.list().filter((s) => s.parentId === caller.id && countsAgainstChildrenCap(s)).length, deps.managerDenials?.countsOf(record.sessionId), managerBase)), escalationPolicy } : null;
    const blockedTickets = (deps.reviewFindings?.latestAdversarialLinePerTicketOf(caller.id) ?? [])
      .filter((line) => line.severity === 'no-go')
      .map(({ ticket, sha, reasons }) => ({ ticket, sha, reasons }));
    const scheduledEvents = (deps.scheduledEvents?.pendingOf(caller.id) ?? []).map(scheduledEventView);
    return ok({ contract_version: CONTRACT_VERSION, now_local: localDateTimeOf(new Date()), manager, children, blockedTickets, scheduled_events: scheduledEvents });
  });

  server.registerTool('pulse_now', { description: 'Trigger an immediate pulse for a manager (yourself, or a manager you are the parent of)', inputSchema: { session_id: z.string().optional() } }, async ({ session_id }) => {
    const targetId = session_id ?? caller.id;
    const target = sessions.get(targetId);
    // Narrower than isInLineage: a manager may pulse itself or a manager it is the direct parent of, but
    // never its own parent — pulsing your manager is not "yours to trigger" even though you can message it.
    const isSelfOrOwnManagedChild = target !== undefined && (target.id === caller.id || target.parentId === caller.id);
    if (!target || !isSelfOrOwnManagedChild || target.role !== MANAGER_ROLE) return refuse('not_a_manager', 'target is not a manager in your lineage');
    const record = pulseScheduler.pulseNow(targetId);
    if (!record) return refuse('manager_not_found', 'manager record not found');
    return ok({ pulsed: true });
  });

  server.registerTool('close_session', { description: 'Close one of your children', inputSchema: { session_id: z.string() } }, async ({ session_id }) => {
    const target = sessions.get(session_id);
    if (!target || target.parentId !== caller.id) return refuse('outside_lineage', 'not your child');
    if (isArbiter(target)) return refuseArbiterLifecycle();
    await sessions.close(target.id, { closedByParent: true });
    return ok({ closed: target.id });
  });
}
