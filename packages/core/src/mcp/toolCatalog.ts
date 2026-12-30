import { TOOL_CATEGORIES, type ToolCategory } from '@openfleet/shared';

export { TOOL_CATEGORIES, type ToolCategory };

/**
 * read_only: changes nothing.
 * additive: creates or appends, or edits a record that keeps its history.
 * destructive: removes data, or overwrites content or settings in place without history.
 * execution_external: runs git or a process, or delivers a message into a session.
 */
export type ToolDomain = 'data_stores' | 'notes' | 'sessions' | 'managers' | 'governance' | 'escalation' | 'review' | 'worktrees' | 'projects' | 'knowledge' | 'working_state' | 'triggers' | 'playbooks' | 'integrations';

export interface ToolCatalogEntry {
  domain: ToolDomain;
  category: ToolCategory;
}

/** A tool the catalog does not know counts as mutating, so the activity log errs towards recording. */
export const isMutatingTool = (toolName: string): boolean => TOOL_CATALOG[toolName]?.category !== 'read_only';

/** Metadata for every MCP tool; a test fails when a registered tool has no entry. It enforces nothing. */
export const TOOL_CATALOG: Readonly<Record<string, ToolCatalogEntry>> = {
  add_data_store_column: { domain: 'data_stores', category: 'destructive' },
  create_data_store: { domain: 'data_stores', category: 'additive' },
  create_data_store_view: { domain: 'data_stores', category: 'additive' },
  delete_data_store_column: { domain: 'data_stores', category: 'destructive' },
  delete_data_store_row: { domain: 'data_stores', category: 'destructive' },
  delete_data_store_view: { domain: 'data_stores', category: 'destructive' },
  describe_data_store: { domain: 'data_stores', category: 'read_only' },
  get_data_store: { domain: 'data_stores', category: 'read_only' },
  insert_data_store_rows: { domain: 'data_stores', category: 'additive' },
  list_data_store_views: { domain: 'data_stores', category: 'read_only' },
  list_row_changes: { domain: 'data_stores', category: 'read_only' },
  query_data_store: { domain: 'data_stores', category: 'read_only' },
  reorder_data_store_columns: { domain: 'data_stores', category: 'destructive' },
  reorder_data_store_row: { domain: 'data_stores', category: 'additive' },
  set_data_store_natural_key: { domain: 'data_stores', category: 'destructive' },
  update_data_store_column: { domain: 'data_stores', category: 'destructive' },
  update_data_store_row: { domain: 'data_stores', category: 'additive' },
  update_data_store_rows: { domain: 'data_stores', category: 'additive' },
  update_data_store_view: { domain: 'data_stores', category: 'destructive' },

  add_note_section: { domain: 'notes', category: 'additive' },
  append_to_note: { domain: 'notes', category: 'additive' },
  create_note: { domain: 'notes', category: 'additive' },
  delete_note: { domain: 'notes', category: 'destructive' },
  delete_note_section: { domain: 'notes', category: 'destructive' },
  get_note: { domain: 'notes', category: 'read_only' },
  get_note_version: { domain: 'notes', category: 'read_only' },
  list_note_sections: { domain: 'notes', category: 'read_only' },
  list_note_versions: { domain: 'notes', category: 'read_only' },
  list_notes: { domain: 'notes', category: 'read_only' },
  move_note: { domain: 'notes', category: 'additive' },
  restore_note_version: { domain: 'notes', category: 'additive' },
  search_notes: { domain: 'notes', category: 'read_only' },
  unified_search: { domain: 'projects', category: 'read_only' },
  update_note: { domain: 'notes', category: 'additive' },
  update_note_section: { domain: 'notes', category: 'additive' },

  close_session: { domain: 'sessions', category: 'destructive' },
  create_session: { domain: 'sessions', category: 'execution_external' },
  get_session_card: { domain: 'sessions', category: 'read_only' },
  get_session_status: { domain: 'sessions', category: 'read_only' },
  list_children: { domain: 'sessions', category: 'read_only' },
  list_sessions: { domain: 'sessions', category: 'read_only' },
  message_parent: { domain: 'sessions', category: 'execution_external' },
  send_session_message: { domain: 'sessions', category: 'execution_external' },
  update_session: { domain: 'sessions', category: 'destructive' },

  cancel_argus_event: { domain: 'managers', category: 'destructive' },
  get_argus_governance: { domain: 'managers', category: 'read_only' },
  get_argus_status: { domain: 'managers', category: 'read_only' },
  get_manager_base: { domain: 'managers', category: 'read_only' },
  get_manager_mission: { domain: 'managers', category: 'read_only' },
  list_argus_events: { domain: 'managers', category: 'read_only' },
  list_watched_prs: { domain: 'managers', category: 'read_only' },
  message_argus: { domain: 'managers', category: 'execution_external' },
  pulse_now: { domain: 'managers', category: 'execution_external' },
  schedule_argus_event: { domain: 'managers', category: 'additive' },
  set_argus_log_store: { domain: 'managers', category: 'destructive' },
  set_manager_profile: { domain: 'managers', category: 'destructive' },
  unwatch_pr: { domain: 'managers', category: 'destructive' },
  watch_pr: { domain: 'managers', category: 'additive' },

  list_denied_commands: { domain: 'governance', category: 'read_only' },
  propose_law: { domain: 'governance', category: 'additive' },
  propose_permission: { domain: 'governance', category: 'additive' },
  request_resource_access: { domain: 'governance', category: 'additive' },
  withdraw_proposal: { domain: 'governance', category: 'destructive' },

  approve_plan_criteria: { domain: 'escalation', category: 'additive' },
  report_arbiter_opinion: { domain: 'escalation', category: 'execution_external' },
  submit_plan_questions: { domain: 'escalation', category: 'execution_external' },

  report_ship_verdict: { domain: 'review', category: 'execution_external' },
  report_step_finding: { domain: 'review', category: 'execution_external' },

  create_worktree: { domain: 'worktrees', category: 'execution_external' },
  list_worktrees: { domain: 'worktrees', category: 'read_only' },
  remove_worktree: { domain: 'worktrees', category: 'destructive' },

  bootstrap_project_profile: { domain: 'projects', category: 'additive' },
  list_project_folders: { domain: 'projects', category: 'read_only' },
  list_projects: { domain: 'projects', category: 'read_only' },

  search_knowledge: { domain: 'knowledge', category: 'read_only' },

  get_github_pr: { domain: 'integrations', category: 'read_only' },
  list_github_prs: { domain: 'integrations', category: 'read_only' },

  add_playbook_cell: { domain: 'playbooks', category: 'additive' },
  clear_playbook_secret: { domain: 'playbooks', category: 'destructive' },
  create_playbook: { domain: 'playbooks', category: 'additive' },
  delete_playbook: { domain: 'playbooks', category: 'destructive' },
  delete_playbook_cell: { domain: 'playbooks', category: 'destructive' },
  get_playbook: { domain: 'playbooks', category: 'read_only' },
  cancel_playbook_run: { domain: 'playbooks', category: 'destructive' }, // managers only: stops a run and the whole tree of runs it belongs to, like close_session
  get_playbook_run: { domain: 'playbooks', category: 'read_only' },
  get_playbook_schema: { domain: 'playbooks', category: 'read_only' },
  list_playbook_runs: { domain: 'playbooks', category: 'read_only' },
  run_playbook: { domain: 'playbooks', category: 'execution_external' }, // starts the approved cells of a playbook: scripts, http calls, store reads and writes, child playbooks
  run_playbook_cell: { domain: 'playbooks', category: 'execution_external' }, // starts the entry cell of an approved playbook (every attempt of its retry, and its child run for a subPlaybook cell); no other cell runs alone
  list_playbook_cells: { domain: 'playbooks', category: 'read_only' },
  get_playbook_version: { domain: 'playbooks', category: 'read_only' },
  list_playbook_secret_statuses: { domain: 'playbooks', category: 'read_only' },
  list_playbook_versions: { domain: 'playbooks', category: 'read_only' },
  list_playbooks: { domain: 'playbooks', category: 'read_only' },
  reorder_playbook_cells: { domain: 'playbooks', category: 'additive' },
  restore_playbook_version: { domain: 'playbooks', category: 'additive' }, // a new revision; the replaced content is kept as a version
  set_playbook_inputs: { domain: 'playbooks', category: 'additive' },
  update_playbook_cell: { domain: 'playbooks', category: 'additive' },

  get_integration_health: { domain: 'integrations', category: 'read_only' },
  list_integrations: { domain: 'integrations', category: 'read_only' },
  refresh_integration: { domain: 'integrations', category: 'execution_external' }, // calls the provider once, inside a cooldown

  get_jira_issue: { domain: 'integrations', category: 'read_only' },
  list_integration_view_items: { domain: 'integrations', category: 'read_only' },
  list_jira_issues: { domain: 'integrations', category: 'read_only' },
  save_integration_view_config: { domain: 'integrations', category: 'destructive' }, // replaces the waiting proposal in place, with no history; the active configuration is never touched
  search_jira_issues: { domain: 'integrations', category: 'read_only' },
  validate_integration_view_config: { domain: 'integrations', category: 'read_only' }, // a pure check

  get_working_state: { domain: 'working_state', category: 'read_only' },
  update_working_state: { domain: 'working_state', category: 'destructive' },

  add_trigger_condition: { domain: 'triggers', category: 'additive' },
  create_trigger: { domain: 'triggers', category: 'additive' },
  delete_trigger: { domain: 'triggers', category: 'destructive' },
  delete_trigger_condition: { domain: 'triggers', category: 'destructive' },
  get_trigger: { domain: 'triggers', category: 'read_only' },
  get_trigger_schema: { domain: 'triggers', category: 'read_only' },
  list_trigger_fires: { domain: 'triggers', category: 'read_only' },
  list_triggers: { domain: 'triggers', category: 'read_only' },
  set_trigger_policy: { domain: 'triggers', category: 'additive' },
  set_trigger_run: { domain: 'triggers', category: 'additive' },
  set_trigger_when: { domain: 'triggers', category: 'additive' },
  update_trigger_condition: { domain: 'triggers', category: 'additive' },
};
