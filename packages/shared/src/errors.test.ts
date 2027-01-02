import { describe, expect, it } from 'vitest';
import { ERROR_CODES, ERROR_KINDS, HTTP_STATUS_BY_KIND, OpenFleetError, RETRY_BY_KIND, isErrorEnvelope, retryOf, type ErrorCode } from './errors.js';

const RETRIES = ['never', 'after_refresh', 'later'];
const allCodes = Object.keys(ERROR_CODES) as ErrorCode[];

describe('the error registry', () => {
  it.each(allCodes)('gives %s exactly one known kind', (code) => {
    expect(ERROR_KINDS).toContain(ERROR_CODES[code].kind);
  });

  it.each(allCodes)('gives %s a retry hint when it overrides its kind', (code) => {
    const { retry } = ERROR_CODES[code] as { retry?: string };
    if (retry !== undefined) expect(RETRIES).toContain(retry);
  });

  it.each(ERROR_KINDS)('gives the %s kind an http status and a retry', (kind) => {
    expect(HTTP_STATUS_BY_KIND[kind]).toBeGreaterThanOrEqual(400);
    expect(RETRIES).toContain(RETRY_BY_KIND[kind]);
  });

  it('keeps every code already on the wire', () => {
    const wireCodes = [
      'invalid_body', 'invalid_json', 'invalid_url', 'unknown_harness', 'constraint_violation', 'unauthorized', 'not_found', 'project_not_found', 'no_state',
      'session_closed', 'stale_revision', 'file_backed', 'file_unreadable', 'path_escapes_docs_folder', 'duplicate_name', 'not_closed', 'directory_missing',
      'directory_changed', 'directory_unreadable', 'already_resolved', 'config_unreadable', 'config_read_only', 'payload_too_large', 'note_too_large', 'row_cap',
      'daemon_shutting_down', 'internal_error', 'launch_failed',
    ];
    expect(allCodes).toEqual(expect.arrayContaining(wireCodes));
  });

  it('files constraint_violation under invalid_request: a bad cell value is the caller\'s row (decision D10)', () => {
    expect(ERROR_CODES.constraint_violation.kind).toBe('invalid_request');
  });
});

describe('the wire contract of the registry', () => {
  const KIND_AND_RETRY_BY_CODE: Record<ErrorCode, string> = {
    invalid_body: 'invalid_request/never', invalid_json: 'invalid_request/never', invalid_url: 'invalid_request/never', invalid_branch_name: 'invalid_request/never', invalid_mode: 'invalid_request/never', unknown_harness: 'invalid_request/never',
    constraint_violation: 'invalid_request/never', row_guard_violation: 'invalid_request/never', log_kind_not_allowed: 'invalid_request/never', backlog_write_refused: 'invalid_request/never', message_held_for_review: 'invalid_request/never', message_too_long: 'invalid_request/never', query_too_long: 'invalid_request/never', outside_own_repository: 'invalid_request/never',
    too_many_conditions: 'invalid_request/never', trigger_field_prefix: 'invalid_request/never',
    cell_kind_reserved: 'invalid_request/never', cell_kind_unsupported: 'invalid_request/never', playbook_graph_invalid: 'invalid_request/never', playbook_limit_exceeded: 'invalid_request/never',
    secret_not_allowed_here: 'invalid_request/never', untrusted_reference: 'invalid_request/never', non_canonical_url: 'invalid_request/never', unknown_token: 'invalid_request/never', invalid_secret_name: 'invalid_request/never',
    unauthorized: 'unauthorized/never', human_proof_required: 'unauthorized/never',
    trigger_not_found: 'not_found/never', trigger_condition_not_found: 'not_found/never', playbook_not_found: 'not_found/never', playbook_cell_not_found: 'not_found/never', playbook_version_not_found: 'not_found/never', playbook_run_not_found: 'not_found/never',
    playbook_conflict: 'conflict/after_refresh', playbook_locked: 'conflict/never',
    playbook_unapproved: 'conflict/never', approval_digest_mismatch: 'conflict/after_refresh', script_changed: 'conflict/never', script_not_allowed: 'conflict/never', playbook_not_runnable: 'conflict/never', playbook_run_busy: 'conflict/later', playbook_review_backlog: 'conflict/never',
    manual_already_answered: 'conflict/never', manual_wait_expired: 'conflict/never', playbook_waiting_backlog: 'conflict/never',
    not_found: 'not_found/never', project_not_found: 'not_found/never', no_state: 'not_found/never', session_not_found: 'not_found/never',
    note_not_found: 'not_found/never', store_not_found: 'not_found/never', view_not_found: 'not_found/never', row_not_found: 'not_found/never',
    manager_not_found: 'not_found/never', proposal_not_found: 'not_found/never',
    governance_queue_full: 'conflict/later',
    question_unclassified: 'invalid_request/never', escalation_open: 'conflict/later', criteria_stale: 'conflict/never', escalation_not_found: 'not_found/never',
    law_not_found: 'not_found/never', law_revision_conflict: 'conflict/after_refresh', law_withdrawn: 'conflict/never',
    breaker_open: 'conflict/never', trigger_playbook_changed: 'conflict/never',
    integration_provider_unknown: 'invalid_request/never', integration_host_not_allowed: 'invalid_request/never', integration_label_is_secret: 'invalid_request/never',
    integration_resource_invalid: 'invalid_request/never',
    integration_view_jql_refused: 'invalid_request/never', integration_view_config_not_found: 'not_found/never', integration_view_proposal_not_found: 'not_found/never', integration_item_not_found: 'not_found/never',
    integration_not_found: 'not_found/never', integration_connection_not_found: 'not_found/never', integration_refresh_cooldown: 'conflict/later',
    session_closed: 'conflict/never', stale_revision: 'conflict/after_refresh', file_backed: 'conflict/never', file_unreadable: 'conflict/later',
    path_escapes_docs_folder: 'conflict/never', duplicate_name: 'conflict/never', worktree_exists: 'conflict/never',
    not_closed: 'conflict/never', directory_missing: 'conflict/never', directory_changed: 'conflict/never',
    directory_unreadable: 'conflict/never', already_resolved: 'conflict/never', config_unreadable: 'conflict/never',
    config_read_only: 'conflict/never', message_id_reused: 'conflict/never', too_many_pending: 'conflict/later', children_cap: 'conflict/later', session_name_taken: 'conflict/never',
    outside_lineage: 'conflict/never', not_a_manager: 'conflict/never', manager_paused: 'conflict/never', mission_missing: 'conflict/never', mission_too_large: 'conflict/never', directory_in_use: 'conflict/never',
    duplicate_child: 'conflict/never', no_parent: 'conflict/never', spawn_raced: 'conflict/later',
    store_has_rows: 'conflict/never', duplicate_id: 'conflict/never', no_docs_folder: 'conflict/never', not_file_backed: 'conflict/never',
    docs_folder_not_writable: 'conflict/later', docs_folder_already_used: 'conflict/never', docs_folder_notes_unmatched: 'conflict/later', handoff_not_found: 'not_found/never',
    docs_root_invalid: 'invalid_request/never', docs_root_forbidden: 'invalid_request/never', docs_root_not_writable: 'conflict/later',
    base_not_read: 'conflict/never', note_not_read: 'conflict/never', findings_required: 'conflict/never', verdict_stale: 'conflict/never',
    payload_too_large: 'too_large/never', note_too_large: 'too_large/never', row_cap: 'too_large/never', state_too_large: 'too_large/never',
    daemon_shutting_down: 'unavailable/later', daemon_degraded: 'unavailable/later', delivery_failed: 'unavailable/later', harness_exited: 'unavailable/never',
    claude_not_found: 'unavailable/never', disk_space_low: 'unavailable/later', pty_exhausted: 'unavailable/later',worktree_growth_limit: 'unavailable/later',gemini_repo_not_reserved: 'invalid_request/never', git_unavailable: 'unavailable/never',
    gh_unavailable: 'unavailable/never', gh_not_authenticated: 'unavailable/never', gh_bad_output: 'unavailable/later', gh_timeout: 'unavailable/later',
    too_many_watched_prs: 'conflict/later',
    harness_binary_broken: 'unavailable/later', directory_not_in_project: 'conflict/never',
    secret_scope_not_found: 'not_found/never', secret_not_declared: 'not_found/never', secret_not_connected_on_this_device: 'unavailable/never',
    secret_store_unavailable: 'unavailable/later', secret_too_short: 'invalid_request/never', secret_nonce_invalid: 'unauthorized/never',
    internal_error: 'internal/later', launch_failed: 'internal/later', resume_timeout: 'internal/later', db_stuck: 'internal/later',
  };

  it('gives every code the kind and the retry the spec lists', () => {
    const actual = Object.fromEntries(allCodes.map((code) => [code, `${ERROR_CODES[code].kind}/${retryOf(code)}`]));

    expect(actual).toEqual(KIND_AND_RETRY_BY_CODE);
  });

  it('answers each kind with the http status the desktop and the agents read', () => {
    expect(HTTP_STATUS_BY_KIND).toEqual({
      invalid_request: 400, unauthorized: 401, not_found: 404, conflict: 409, too_large: 413, unavailable: 503, internal: 500,
    });
  });

  it('gives each kind the default retry the spec lists', () => {
    expect(RETRY_BY_KIND).toEqual({
      invalid_request: 'never', unauthorized: 'never', not_found: 'never', conflict: 'after_refresh', too_large: 'never', unavailable: 'later', internal: 'later',
    });
  });
});

describe('OpenFleetError', () => {
  it('derives its kind from the registry', () => {
    const error = new OpenFleetError('row_cap', 'the store is full.');
    expect(error.kind).toBe('too_large');
  });

  it('carries its code, hint and cause', () => {
    const cause = new Error('root');
    const error = new OpenFleetError('stale_revision', 'the note moved.', { hint: 'reload it', cause });
    expect({ code: error.code, message: error.message, hint: error.options.hint, cause: error.cause }).toEqual({
      code: 'stale_revision', message: 'the note moved.', hint: 'reload it', cause,
    });
  });
});

describe('isErrorEnvelope', () => {
  const envelope = { error: 'not_found', kind: 'not_found', retry: 'never', message: 'gone.' };

  it('accepts a complete envelope', () => {
    expect(isErrorEnvelope(envelope)).toBe(true);
  });

  it.each([
    ['null', null],
    ['a string', 'not_found'],
    ['a legacy body without kind', { error: 'not_found' }],
    ['an unknown kind', { ...envelope, kind: 'weird' }],
    ['an unknown retry', { ...envelope, retry: 'sometimes' }],
    ['a non-string message', { ...envelope, message: 4 }],
  ])('rejects %s', (_label, value) => {
    expect(isErrorEnvelope(value)).toBe(false);
  });
});
