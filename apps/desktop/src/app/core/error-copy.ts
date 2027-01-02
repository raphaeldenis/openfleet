import { ERROR_CODES, HTTP_STATUS_BY_KIND, retryOf, type DaemonIssue, type DegradedCode, type ErrorCode, type ErrorEnvelope, type ErrorRetry } from '@openfleet/shared';
import { readableDaemonText } from './daemon-text';
import { ApiError } from './fleet-api.service';
import { REFUSAL_COPY_BY_REASON, refusalReasonOf } from './worktree-refusal';

/** What the user was doing when the error came back: it decides the advice ("shorten the mission" vs "shorten the name"). */
export type ErrorAction = 'generic' | 'send' | 'create_session' | 'create_manager' | 'resume' | 'load_todos' | 'rename' | 'close' | 'load_handoff' | 'save_handoff' | 'save_project' | 'resume_manager' | 'reopen' | 'reopen_manager' | 'save_manager' | 'pause_manager' | 'load_worktrees' | 'remove_worktree' | 'save_project_hook' | 'save_project_escalation' | 'retry_escalation_handover';

export interface ErrorContext {
  action: ErrorAction;
}

export interface ErrorCopy {
  /** What happened, then what to do. An internal error ends with its ref. */
  text: string;
  /** The ref a human quotes, present for an internal error only. */
  ref?: string;
}

// Fixed copy of the actions that fail with no error worth telling apart.
export const INTERRUPT_ERROR = 'Could not interrupt the session — try again.';
export const SEND_ERROR = 'Could not send — your message is kept.';
export const GENERIC_DECISION_ERROR = 'Could not send decision — try again.';
export const GENERIC_REOPEN_ERROR = 'Could not resume the session — try again.';
export const DAEMON_UNREACHABLE = 'Can’t reach the OpenFleet daemon — check that it is running, then try again.';

/** `what` happened; `fix` is what the user does. The retry hint of the envelope decides the ending, so "try again" appears exactly when it can help. */
interface CodeCopy {
  what: string;
  fix?: string;
  /** A retry of an action the user just made needs no waiting: "try again" instead of "try again in a moment". */
  isRetryableAtOnce?: boolean;
}

const COPY_BY_CODE: Record<ErrorCode, CodeCopy> = {
  invalid_body: { what: 'The daemon rejected these values', fix: 'check them and change what is wrong' },
  invalid_mode: { what: 'That manager mode does not exist', fix: 'choose watching, sleeping or disabled' },
  invalid_json: { what: 'The app sent a request the daemon could not read', fix: 'restart the app' },
  invalid_url: { what: 'That address is not valid', fix: 'check it' },
  invalid_branch_name: { what: 'The branch name is not valid', fix: 'pick another one' },
  unknown_harness: { what: 'This kind of agent is not available', fix: 'pick another one' },
  constraint_violation: { what: 'A value breaks a rule of this table', fix: 'fix the value' },
  message_too_long: { what: 'The message is too long', fix: 'shorten it' },
  query_too_long: { what: 'The query is too long', fix: 'shorten it' },
  outside_own_repository: { what: 'That path is outside the session’s repository', fix: 'pick one inside it' },
  docs_root_invalid: { what: 'That docs root cannot be used', fix: 'give an absolute path inside your home folder' },
  docs_root_forbidden: { what: 'That docs root is a folder OpenFleet or its tools keep for themselves', fix: 'pick another folder' },
  too_many_conditions: { what: 'A trigger accepts at most 32 conditions', fix: 'remove one first' },
  trigger_field_prefix: { what: 'The field of a table trigger condition must start with event.row. or event.previous.', fix: 'add the prefix' },
  cell_kind_reserved: { what: 'That kind of playbook cell is reserved for a later release', fix: 'use a script cell' },
  cell_kind_unsupported: { what: 'That kind of playbook cell does not exist (there is no shell cell)', fix: 'use a script cell with a program and arguments' },
  playbook_graph_invalid: { what: 'The cells of this playbook do not hold together: a link leads nowhere, a cell cannot be reached, or a loop has no retry', fix: 'fix the links between the cells' },
  playbook_limit_exceeded: { what: 'This playbook is over a size limit', fix: 'remove some cells' },
  secret_not_allowed_here: { what: 'A secret can only be used in a script environment value, an http header or an http auth field', fix: 'move it there' },
  untrusted_reference: { what: 'A value taken from the output of another cell cannot go in a script argument, an environment value, a url host or a header', fix: 'pass it in another way' },
  non_canonical_url: { what: 'An http url must start with scheme://host', fix: 'write it in that form' },
  unknown_token: { what: 'A {{ in a cell opens no reference to a declared input, a step, item, index or a secret', fix: 'fix the reference, or write {{open}} for two literal braces' },
  invalid_secret_name: { what: 'A secret name has only letters, digits and underscores, and does not start with a digit', fix: 'rename it' },

  unauthorized: { what: 'The daemon refused the app’s credentials', fix: 'check the admin token' },
  breaker_open: { what: 'A trigger fired too often and was disarmed', fix: 'check what fires it, then arm it again from the Triggers screen' },
  trigger_playbook_changed: { what: 'A playbook changed and the triggers that run it were disarmed', fix: 'review the playbook, then arm those triggers again from the Triggers screen' },
  human_proof_required: { what: 'Arming a trigger needs a human confirmation in the desktop app', fix: 'confirm it there' },

  not_found: { what: 'That item no longer exists' },
  project_not_found: { what: 'That project no longer exists' },
  no_state: { what: 'This session has not reported a working state yet' },
  session_not_found: { what: 'That session no longer exists' },
  note_not_found: { what: 'That note no longer exists' },
  store_not_found: { what: 'That table no longer exists' },
  view_not_found: { what: 'That view no longer exists' },
  row_not_found: { what: 'That row no longer exists' },
  manager_not_found: { what: 'That manager no longer exists' },
  proposal_not_found: { what: 'That proposal no longer exists' },
  law_not_found: { what: 'That law no longer exists' },
  escalation_not_found: { what: 'That escalation no longer exists' },
  trigger_not_found: { what: 'That trigger no longer exists' },
  trigger_condition_not_found: { what: 'That trigger condition no longer exists' },
  playbook_not_found: { what: 'That playbook no longer exists' },
  playbook_cell_not_found: { what: 'That playbook cell no longer exists' },
  playbook_version_not_found: { what: 'That version of the playbook is no longer kept', fix: 'pick one from the list of versions' },
  handoff_not_found: { what: 'That handoff is no longer in the docs folder', fix: 'pick another handoff or remove it' },

  session_closed: { what: 'The session is closed', fix: 'resume it first' },
  stale_revision: { what: 'This item changed since you opened it' },
  playbook_conflict: { what: 'This playbook changed since you opened it' },
  playbook_run_not_found: { what: 'This playbook run does not exist', fix: 'pick another run from the list of runs' },
  playbook_unapproved: { what: 'No one approved this playbook as it stands', fix: 'review its digest, then approve it' },
  approval_digest_mismatch: { what: 'The playbook changed since you read its digest', fix: 'read the approval again, then confirm' },
  script_changed: { what: 'A script is not the file that was approved', fix: 'review the script, then approve the playbook again' },
  script_not_allowed: { what: 'A script is outside the script roots or unsafe to start', fix: 'put the file under a script root, owned by you and writable by you only' },
  playbook_not_runnable: { what: 'This playbook has a cell the runner does not execute yet', fix: 'only script cells run for now' },
  playbook_run_busy: { what: 'A run is in progress', fix: 'wait for it to end' },
  playbook_review_backlog: { what: 'Too many runs await a review', fix: 'examine the interrupted runs before starting another' },
  manual_already_answered: { what: 'This step was already answered', fix: 'open the run to see its outcome' },
  manual_wait_expired: { what: 'The wait for this answer is over and the run has ended', fix: 'start the playbook again' },
  playbook_waiting_backlog: { what: 'Too many runs wait for a human answer in this project', fix: 'answer one of them before starting another' },
  playbook_locked: { what: 'This playbook is locked: agents cannot write to it', fix: 'edit it here, or unlock it' },
  file_backed: { what: 'This note lives in a file', fix: 'edit the file instead' },
  file_unreadable: { what: 'The daemon cannot read the note file right now' },
  path_escapes_docs_folder: { what: 'That path leaves the docs folder', fix: 'pick one inside it' },
  duplicate_name: { what: 'That name is already taken', fix: 'pick another one' },
  worktree_exists: { what: 'A folder for this branch already exists', fix: 'pick another branch name' },
  not_closed: { what: 'This session is not closed', fix: 'there is nothing to resume' },
  directory_missing: { what: 'The session’s directory no longer exists', fix: 'there is nothing to resume into' },
  directory_changed: { what: 'The session’s directory changed since it closed', fix: 'resume is refused for safety' },
  directory_unreadable: { what: 'The session’s directory cannot be read', fix: 'check its permissions' },
  already_resolved: { what: 'This was already decided elsewhere' },
  config_unreadable: { what: 'The daemon cannot read its configuration', fix: 'check the file permissions' },
  config_read_only: { what: 'The configuration is read-only', fix: 'make the file writable' },
  message_id_reused: { what: 'That message id was already used with another text' },
  too_many_pending: { what: 'Too many messages are waiting for this session' },
  governance_queue_full: { what: 'This manager already has as many proposals as allowed (10 pending + 50 waiting)', fix: 'answer or withdraw one first' },
  question_unclassified: { what: 'That question was not sent through the escalation ladder', fix: 'the manager must submit it with its class' },
  escalation_open: { what: 'A human answer is still open on this ticket', fix: 'answer the escalation first' },
  criteria_stale: { what: 'The plan changed since the arbiter gave its opinion', fix: 'ask for a new opinion on the current plan' },
  law_revision_conflict: { what: 'This law changed since you opened it' },
  law_withdrawn: { what: 'This law was withdrawn' },
  children_cap: { what: 'As many child sessions as allowed are already running', fix: 'close one first' },
  session_name_taken: { what: 'An open session already has that name', fix: 'pick another name' },
  outside_lineage: { what: 'That session is outside this manager’s team' },
  manager_paused: { what: 'This manager is paused', fix: 'resume its pulses first' },
  not_a_manager: { what: 'This session is not a manager' },
  mission_missing: { what: 'This manager has no mission to start from', fix: 'write its mission, then reopen it fresh' },
  mission_too_large: { what: 'This manager’s mission is too large to start from', fix: 'shorten its mission, then reopen it fresh' },
  base_not_read: { what: 'This manager has not read the current manager base', fix: 'it must read the whole base before it spawns' },
  note_not_read: { what: 'This manager has not read its whole mission note', fix: 'it must read the note and its mentions in full before it spawns' },
  findings_required: { what: 'The review findings of this ticket are missing', fix: 'record them first' },
  verdict_stale: { what: 'That verdict is for a commit that is no longer the latest', fix: 'review the latest commit' },
  directory_in_use: { what: 'Another session already uses this directory', fix: 'pick another directory' },
  duplicate_child: { what: 'A session with that name already exists here', fix: 'pick another name' },
  directory_not_in_project: { what: 'That directory belongs to no project', fix: 'pick a directory of the project' },
  no_parent: { what: 'This session has no parent' },
  spawn_raced: { what: 'The directory changed while the session was being created' },
  store_has_rows: { what: 'This table still has rows', fix: 'empty it first' },
  duplicate_id: { what: 'That id already exists' },
  no_docs_folder: { what: 'No docs folder is set', fix: 'set one first' },
  not_file_backed: { what: 'This note does not live in a file' },
  docs_folder_not_writable: { what: 'The docs folder is not writable', fix: 'fix the folder permissions' },
  docs_folder_already_used: { what: 'Another project already uses that docs folder', fix: 'pick another folder' },
  docs_folder_notes_unmatched: { what: 'Some notes have no file in that folder', fix: 'copy the old docs folder into it, subfolders included' },
  docs_root_not_writable: { what: 'That docs root is not writable', fix: 'fix the folder permissions' },

  payload_too_large: { what: 'The request is too large' },
  note_too_large: { what: 'This note is too large', fix: 'shorten it' },
  log_kind_not_allowed: { what: 'That kind is not allowed in a manager log', fix: 'pick one of the permitted kinds' },
  backlog_write_refused: { what: 'This project shares its repository with a team, so an agent that is not a manager cannot add to its backlog', fix: 'send the finding to the manager, who adds it if it belongs there' },
  row_cap: { what: 'This table reached its row limit', fix: 'delete some rows first' },
  row_guard_violation: { what: 'This project keeps a row journal append-only and a done row linked to a pull request', fix: 'resend the previous journal with a new line added, or set the pull request link first' },
  state_too_large: { what: 'The working state is too large', fix: 'shorten it' },

  daemon_shutting_down: { what: 'The daemon is shutting down' },
  daemon_degraded: { what: 'The daemon is running degraded', fix: 'restart it when convenient' },
  delivery_failed: { what: 'The message is not delivered yet and stays queued' },
  message_held_for_review: { what: 'The message was not sent: the CLI held it because it contains invisible characters', fix: 'resend it without them' },
  harness_exited: { what: 'The agent process ended', fix: 'resume the session' },
  claude_not_found: { what: 'The claude command is not on the daemon’s PATH', fix: 'install it, or start the daemon from a shell that has it' },
  disk_space_low: { what: 'The disk is almost full, so nothing new is started', fix: 'free some disk space (remove worktrees you no longer need)' },
  pty_exhausted: { what: 'The machine has no terminal (pty) left, so nothing new is started', fix: 'close terminals or sessions you no longer need' },
  worktree_growth_limit: { what: 'Too many merged worktrees are waiting to be removed in this repository', fix: 'remove the merged worktrees' },
  gemini_repo_not_reserved: { what: 'This repository is not reserved for Gemini CLI', fix: 'add it to geminiCli.reservedRepositories in config.json' },
  git_unavailable: { what: 'The daemon cannot use git', fix: 'check that git is installed and runs on this repository' },
  gh_unavailable: { what: 'The GitHub CLI is not available to the daemon', fix: 'install gh' },
  gh_not_authenticated: { what: 'The GitHub CLI is not signed in', fix: 'run gh auth login' },
  gh_bad_output: { what: 'The GitHub CLI answered something unreadable' },
  gh_timeout: { what: 'The GitHub CLI took too long to answer' },
  too_many_watched_prs: { what: 'This manager watches too many pull requests', fix: 'unwatch one' },
  harness_binary_broken: { what: 'The agent command fails its version check', fix: 'reinstall it, then spawn again' },
  secret_scope_not_found: { what: 'Nothing declares a secret under that playbook, connection or trigger' },
  secret_not_declared: { what: 'That secret name is not declared by its playbook, connection or trigger' },
  secret_not_connected_on_this_device: { what: 'The secret is not connected on this device', fix: 'set its value from this device' },
  secret_store_unavailable: { what: 'The secret store of the desktop app is not available', fix: 'unlock the keychain and keep the desktop app open' },
  secret_too_short: { what: 'A secret value holds at least 8 characters', fix: 'enter a longer value' },
  secret_nonce_invalid: { what: 'The confirmation of the desktop app is missing or expired', fix: 'confirm the action again in the desktop app' },
  integration_provider_unknown: { what: 'OpenFleet does not know that integration provider', fix: 'pick one of the providers it lists' },
  integration_host_not_allowed: { what: 'That host is not one the provider may reach', fix: 'use a host name of the provider, with no path or port' },
  integration_label_is_secret: { what: 'That name or resource looks like a credential', fix: 'use a plain label; set the credential through the secrets field' },
  integration_resource_invalid: { what: 'That resource is not a Jira project key', fix: 'enter a key of 2 to 10 capitals, digits or underscores, a letter first, or leave the resource empty' },
  integration_view_jql_refused: { what: 'That query uses a clause, a field or an operator the daemon does not run', fix: 'write simple AND clauses on the listed fields, with at most one ORDER BY' },
  integration_view_config_not_found: { what: 'That integration has no view configuration yet', fix: 'write one to propose it' },
  integration_view_proposal_not_found: { what: 'That integration has no proposal waiting for approval', fix: 'write a proposal, then approve it' },
  integration_item_not_found: { what: 'The daemon kept no issue with that key for this integration', fix: 'use a key from the list of issues' },
  integration_not_found: { what: 'That integration does not exist in this project' },
  integration_connection_not_found: { what: 'That integration connection does not exist' },
  integration_refresh_cooldown: { what: 'This connection was checked a moment ago, or too many checks are running', fix: 'wait for the cooldown to end' },

  internal_error: { what: 'The daemon hit an unexpected error' },
  launch_failed: { what: 'The agent failed to launch' },
  resume_timeout: { what: 'The agent did not come up in time' },
  db_stuck: { what: 'The daemon’s database is stuck', fix: 'restart the daemon' },
};

const WORDS_OF_RETRY: Record<ErrorRetry, (copy: CodeCopy) => string> = {
  never: ({ what, fix }) => (fix ? `${what} — ${fix}.` : `${what}.`),
  later: ({ what, fix, isRetryableAtOnce }) => {
    if (fix) return `${what} — ${fix}, then try again.`;
    return isRetryableAtOnce ? `${what} — try again.` : `${what} — try again in a moment.`;
  },
  after_refresh: ({ what }) => `${what} — reload, then try again.`,
};

const FALLBACK_BY_RETRY: Record<ErrorRetry, string> = {
  never: 'The daemon could not do that.',
  later: 'The daemon could not do that — try again in a moment.',
  after_refresh: 'Something changed — reload, then try again.',
};

/** A refusal that carries a status and nothing else, as a proxy or a body limit answers it. */
const COPY_BY_BARE_STATUS = new Map<number, string>([
  [413, 'The request is too large.'],
  [429, 'Too many requests — try again in a moment.'],
]);

const LOAD_TODOS_FAILED_BY_RETRY: Record<ErrorRetry, string> = {
  never: "Can't load the todos.",
  later: "Can't load the todos — try again.",
  after_refresh: "Can't load the todos — reload, then try again.",
};

const SHORTEN_BY_ACTION: Record<'create_session' | 'create_manager', string> = {
  create_session: 'shorten the directory or the name',
  create_manager: 'shorten the mission',
};

const BRANCH_NAME_RULES =
  'use up to 250 letters, digits, dots, dashes, underscores or slashes, start with a letter, digit or underscore, and avoid “..”, “//”, a trailing “.”, a part starting with “.” and the “.lock” ending';

type ActionCopy = Partial<Record<ErrorCode, CodeCopy>>;

function createCopy(kind: 'session' | 'manager'): ActionCopy {
  const action = kind === 'session' ? 'create_session' : 'create_manager';
  return {
    invalid_body: { what: 'The daemon rejected these values', fix: 'check the directory and the other fields' },
    invalid_branch_name: { what: 'The branch name is not valid', fix: BRANCH_NAME_RULES },
    worktree_exists: { what: 'A folder for this branch already exists', fix: 'pick another branch name' },
    payload_too_large: { what: 'The request is too large', fix: SHORTEN_BY_ACTION[action] },
    internal_error: { what: `The daemon hit an internal error while creating the ${kind}`, isRetryableAtOnce: true },
  };
}

function resumeCopy(subject: 'session' | 'manager'): ActionCopy {
  return {
    not_closed: { what: `This ${subject} is not closed`, fix: 'nothing to resume' },
    directory_missing: { what: `This ${subject}'s directory no longer exists`, fix: 'nothing to resume into' },
    directory_changed: { what: `This ${subject}'s directory changed since it closed`, fix: 'resume refused for safety' },
    directory_unreadable: { what: `This ${subject}'s directory can't be read`, fix: 'check its permissions' },
    launch_failed: { what: 'The harness failed to relaunch', isRetryableAtOnce: true },
  };
}

function reopenCopy(subject: 'session' | 'manager'): ActionCopy {
  return {
    not_closed: { what: `This ${subject} is not closed`, fix: 'there is nothing to reopen' },
    directory_missing: { what: `This ${subject}'s directory no longer exists`, fix: 'there is nothing to reopen into' },
    directory_changed: { what: `This ${subject}'s directory changed since it closed`, fix: 'reopening is refused for safety' },
    directory_unreadable: { what: `This ${subject}'s directory can't be read`, fix: 'check its permissions' },
    launch_failed: { what: 'The harness failed to relaunch', isRetryableAtOnce: true },
  };
}

const COPY_BY_ACTION: Record<ErrorAction, ActionCopy> = {
  generic: {},
  send: {},
  create_session: createCopy('session'),
  create_manager: createCopy('manager'),
  resume: resumeCopy('session'),
  resume_manager: resumeCopy('manager'),
  reopen: reopenCopy('session'),
  reopen_manager: reopenCopy('manager'),
  save_manager: {
    invalid_body: { what: 'The daemon rejected these values', fix: 'check the pulse, the children cap and the mission' },
    manager_not_found: { what: 'This manager no longer exists' },
  },
  pause_manager: {},
  load_todos: {},
  rename: {},
  close: {},
  load_handoff: {},
  save_handoff: {
    docs_folder_not_writable: { what: 'The handoff was not written: the docs folder is not writable', fix: 'fix the folder permissions' },
    no_docs_folder: { what: 'The handoff was not written: this project has no docs folder yet', fix: 'set one' },
    path_escapes_docs_folder: { what: 'The handoff was not written: a link in the docs folder leads outside it', fix: 'remove the link' },
  },
  save_project: {
    invalid_body: { what: 'That folder cannot be used: use an existing absolute folder path' },
    docs_folder_not_writable: { what: 'That folder is not writable', fix: 'fix its permissions' },
    docs_folder_already_used: { what: 'Another project already uses that folder', fix: 'pick another one' },
    path_escapes_docs_folder: { what: 'That folder contains a link that leads outside it', fix: 'pick a folder without one' },
  },
  save_project_hook: {
    invalid_body: { what: 'That script cannot be used: give the absolute path of an executable file that only you can write' },
    project_not_found: { what: 'That project no longer exists' },
  },
  save_project_escalation: {
    invalid_body: { what: 'The daemon rejected this policy', fix: 'contract and security always stay on the list' },
    project_not_found: { what: 'That project no longer exists' },
  },
  retry_escalation_handover: {
    invalid_body: { what: 'The manager list is still full', fix: 'free a place in its questions_for_human, then retry' },
  },
  load_worktrees: {},
  remove_worktree: {
    not_found: { what: 'That worktree no longer exists' },
    constraint_violation: { what: 'The worktree was not removed' },
    directory_in_use: { what: 'The worktree was not removed' },
  },
};

const FALLBACK_BY_ACTION: Partial<Record<ErrorAction, string>> = {
  send: SEND_ERROR,
  rename: 'Could not rename — try again.',
  close: 'Could not close the session — try again.',
  create_session: 'Could not create the session — try again.',
  create_manager: 'Could not create the manager — try again.',
  resume: GENERIC_REOPEN_ERROR,
  resume_manager: 'Could not resume the manager — try again.',
  reopen: 'Could not reopen the session — try again.',
  reopen_manager: 'Could not reopen the manager — try again.',
  save_manager: 'The manager was not saved — try again.',
  pause_manager: 'The pulses were not changed — try again.',
  load_handoff: 'The preview could not be loaded — the daemon did not answer in time.',
  save_handoff: 'The handoff was not written — try again.',
  save_project: 'The project was not saved — try again.',
  save_project_hook: 'The hook was not saved — try again.',
  save_project_escalation: 'The escalation policy was not saved — try again.',
  retry_escalation_handover: 'The hand-over was not retried — try again.',
  load_worktrees: 'The worktrees could not be listed — try again.',
  remove_worktree: 'The worktree was not removed — try again.',
};

const NOT_CONNECTED_BY_ACTION: Partial<Record<ErrorAction, string>> = {
  send: SEND_ERROR,
  create_session: 'Could not create the session — check your connection, then try again.',
  create_manager: 'Could not create the manager — check your connection, then try again.',
  resume: 'Could not resume the session — check your connection, then try again.',
  resume_manager: 'Could not resume the manager — check your connection, then try again.',
  reopen: 'Could not reopen the session — check your connection, then try again.',
  reopen_manager: 'Could not reopen the manager — check your connection, then try again.',
  save_manager: 'The manager was not saved — check your connection, then try again.',
  pause_manager: 'The pulses were not changed — check your connection, then try again.',
  rename: 'Could not rename — check your connection, then try again.',
  close: 'Could not close the session — check your connection, then try again.',
  load_handoff: 'The preview could not be loaded — check your connection, then try again.',
  save_handoff: 'The handoff was not written — check your connection, then try again.',
  save_project: 'The project was not saved — check your connection, then try again.',
  save_project_hook: 'The hook was not saved — check your connection, then try again.',
  save_project_escalation: 'The escalation policy was not saved — check your connection, then try again.',
  retry_escalation_handover: 'The hand-over was not retried — check your connection, then try again.',
  load_worktrees: 'The worktrees could not be listed — check your connection, then try again.',
  remove_worktree: 'The daemon did not answer: the worktree may or may not be removed — check the list before trying again.',
};

const isKnownCode = (code: string | undefined): code is ErrorCode => code !== undefined && Object.hasOwn(ERROR_CODES, code);

const STALE_ROW_RESOURCE = 'data_store_row';

/** What moved, when the `stale_revision` detail names the resource: a table row or a manager profile; a note names none. */
const STALE_REVISION_COPY_BY_RESOURCE = new Map<string, CodeCopy>([
  [STALE_ROW_RESOURCE, { what: 'This row changed since you opened it' }],
  ['manager_profile', { what: 'This manager profile changed since you opened it' }],
]);

function staleRevisionResourceOf(envelope: ErrorEnvelope | undefined): string | undefined {
  const detail = envelope?.detail;
  const isRecord = typeof detail === 'object' && detail !== null;
  const resource = isRecord ? (detail as Record<string, unknown>)['resource'] : undefined;
  return typeof resource === 'string' ? resource : undefined;
}

/** Whether a write was refused because the table row it targets changed since the user opened it. */
export function isStaleRowError(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'stale_revision' && staleRevisionResourceOf(error.envelope) === STALE_ROW_RESOURCE;
}

function staleRevisionCopyOf(envelope: ErrorEnvelope | undefined): CodeCopy {
  const resource = staleRevisionResourceOf(envelope);
  return (resource === undefined ? undefined : STALE_REVISION_COPY_BY_RESOURCE.get(resource)) ?? COPY_BY_CODE.stale_revision;
}

const endsWithPeriod = (sentence: string) => (/[.!?]$/.test(sentence) ? sentence : `${sentence}.`);
const capitalized = (sentence: string) => sentence.charAt(0).toUpperCase() + sentence.slice(1);

/** The daemon's own caller-safe words: its message, then its hint. */
function copyOfDaemonWords(envelope: ErrorEnvelope): string {
  const sentenceOf = (daemonWords: string) => endsWithPeriod(capitalized(readableDaemonText(daemonWords)));
  const message = sentenceOf(envelope.message);
  return envelope.hint ? `${message} ${sentenceOf(envelope.hint)}` : message;
}

/** What the copy is built from: the same facts whether the failure came as a response or as a websocket envelope. */
interface Failure {
  code: string | undefined;
  status: number;
  envelope: ErrorEnvelope | undefined;
}

function retryOfFailure({ envelope, status }: Failure, code: ErrorCode | undefined): ErrorRetry {
  if (envelope) return envelope.retry;
  if (code) return retryOf(code);
  const canSucceedLater = status === 0 || status === 429 || status >= 500;
  return canSucceedLater ? 'later' : 'never';
}

function withRef(text: string, envelope: ErrorEnvelope | undefined): ErrorCopy {
  const ref = envelope?.kind === 'internal' ? envelope.id : undefined;
  return ref ? { text: `${text} (ref ${ref})`, ref } : { text };
}

/** A refused removal says why when the daemon names a reason; every other failure reads the entry of the action, then of the code. */
function copyOfKnownCode({ action, code, envelope }: { action: ErrorAction; code: ErrorCode; envelope: ErrorEnvelope | undefined }): CodeCopy {
  const refusalReason = action === 'remove_worktree' ? refusalReasonOf(envelope) : undefined;
  if (refusalReason) return REFUSAL_COPY_BY_REASON[refusalReason];
  const copyOfCode = code === 'stale_revision' ? staleRevisionCopyOf(envelope) : COPY_BY_CODE[code];
  return COPY_BY_ACTION[action][code] ?? copyOfCode;
}

function copyOfFailure(failure: Failure, { action }: ErrorContext): ErrorCopy {
  const { envelope } = failure;
  const code = isKnownCode(failure.code) ? failure.code : undefined;
  const retry = retryOfFailure(failure, code);
  const isRemovalGitDidNotComplete = action === 'remove_worktree' && refusalReasonOf(envelope) === 'removal_refused';
  // A git failure covers an unreadable repository as well as a stopped worktree creation: only the daemon's words tell them apart.
  // They carry no retry ending, so they stand only where the envelope asks for none.
  const isFinalGitFailure = code === 'git_unavailable' && retry === 'never';
  const areDaemonWordsNeeded = isRemovalGitDidNotComplete || isFinalGitFailure;
  if (envelope && areDaemonWordsNeeded) return withRef(copyOfDaemonWords(envelope), envelope);
  if (code) return withRef(WORDS_OF_RETRY[retry](copyOfKnownCode({ action, code, envelope })), envelope);
  if (envelope) return withRef(copyOfDaemonWords(envelope), envelope);
  const copyOfBareStatus = COPY_BY_BARE_STATUS.get(failure.status);
  if (copyOfBareStatus) return { text: copyOfBareStatus };
  if (action === 'load_todos') return { text: LOAD_TODOS_FAILED_BY_RETRY[retry] };
  return { text: FALLBACK_BY_ACTION[action] ?? FALLBACK_BY_RETRY[retry] };
}

/** Whether trying again can help: the same decision the sentence of `copyFor` ends on. */
export function retryOfError(error: unknown): ErrorRetry {
  if (!(error instanceof ApiError)) return 'later';
  const code = isKnownCode(error.code) ? error.code : undefined;
  return retryOfFailure({ code: error.code, status: error.status, envelope: error.envelope }, code);
}

/** The copy of an envelope that reached the app on the websocket instead of as a response. */
export function copyOfEnvelope(envelope: ErrorEnvelope, context: ErrorContext): ErrorCopy {
  return copyOfFailure({ code: envelope.error, status: HTTP_STATUS_BY_KIND[envelope.kind], envelope }, context);
}

const ADVICE_OF_STUCK_ISSUE = 'restart it when convenient';
const ADVICE_OF_SELF_CLEARING_ISSUE = 'it may clear by itself';

const ADVICE_BY_DEGRADED_CODE: Record<DegradedCode, string> = {
  uncaught_exception: ADVICE_OF_STUCK_ISSUE,
  db_stuck: ADVICE_OF_STUCK_ISSUE,
  hook_fail_open: ADVICE_OF_SELF_CLEARING_ISSUE,
  ws_broadcast_failed: ADVICE_OF_SELF_CLEARING_ISSUE,
  docs_folder_unreadable: ADVICE_OF_SELF_CLEARING_ISSUE,
  power_assertion_unavailable: ADVICE_OF_SELF_CLEARING_ISSUE,
};

const withoutTrailingPeriod = (sentence: string) => sentence.replace(/\.$/, '');

/** What a degraded-daemon issue says and what to do about it: restart only when it does not clear by itself. */
export function copyOfDaemonIssue({ code, message }: DaemonIssue): string {
  return `${withoutTrailingPeriod(readableDaemonText(message))} — ${ADVICE_BY_DEGRADED_CODE[code]}`;
}

/**
 * The sentence the user reads for a failed request: what happened, then what to do. Resolution order:
 * the entry of the action, the entry of the code, the daemon's own words for a code this app does not know, the fallback.
 * It never shows a raw message, a status number or a code.
 */
export function copyFor(error: unknown, context: ErrorContext): ErrorCopy {
  if (error instanceof ApiError) return copyOfFailure({ code: error.code, status: error.status, envelope: error.envelope }, context);
  return { text: NOT_CONNECTED_BY_ACTION[context.action] ?? DAEMON_UNREACHABLE };
}
