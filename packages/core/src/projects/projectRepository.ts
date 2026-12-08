import type { DatabaseSync } from 'node:sqlite';
import { EscalationPolicySchema, type EscalationPolicy } from '@openfleet/shared';

export interface ProjectRecord {
  id: string;
  name: string;
  docsFolderPath: string | null;
  createdAt: string;
  /** Absent when no hook is configured. */
  postCreateHookScript?: string;
  /** Absent when the default applies. */
  postCreateHookTimeoutSeconds?: number;
  /** Present and true when the project's rows are guarded; absent means off. */
  rowGuardEnabled?: true;
  /** Present and true when the project's repository is shared with a team; absent means it is the fleet's own. */
  sharedRepo?: true;
  /** Present and true when the daemon removes the worktrees of merged pull requests; absent means it only reports them. */
  worktreeAutoRemoval?: true;
  /** Absent when the project sets none, or when the stored one no longer passes the schema: the defaults of the ladder then apply. */
  escalation?: EscalationPolicy;
}

/** A field left out keeps its value; `null` clears the ones that can be cleared. */
export interface ProjectPatch {
  name?: string;
  docsFolderPath?: string;
  postCreateHookScript?: string | null;
  postCreateHookTimeoutSeconds?: number | null;
  rowGuardEnabled?: boolean;
  sharedRepo?: boolean;
  worktreeAutoRemoval?: boolean;
  escalation?: EscalationPolicy | null;
}

interface Row {
  id: string; name: string; docs_folder_path: string | null; created_at: string;
  post_create_hook_script: string | null; post_create_hook_timeout_seconds: number | null; row_guard_enabled: number; shared_repo: number;
  worktree_auto_removal: number; escalation_policy_json: string | null;
}

const escalationPolicyOf = (storedJson: string | null): EscalationPolicy | undefined => {
  if (storedJson === null) return undefined;
  const parsed = EscalationPolicySchema.safeParse(JSON.parse(storedJson));
  return parsed.success ? parsed.data : undefined;
};

const toProject = (r: Row): ProjectRecord => {
  const escalation = escalationPolicyOf(r.escalation_policy_json);
  return {
    id: r.id, name: r.name, docsFolderPath: r.docs_folder_path, createdAt: r.created_at,
    ...(r.post_create_hook_script !== null && { postCreateHookScript: r.post_create_hook_script }),
    ...(r.post_create_hook_timeout_seconds !== null && { postCreateHookTimeoutSeconds: r.post_create_hook_timeout_seconds }),
    ...(r.row_guard_enabled === 1 && { rowGuardEnabled: true as const }),
    ...(r.shared_repo === 1 && { sharedRepo: true as const }),
    ...(r.worktree_auto_removal === 1 && { worktreeAutoRemoval: true as const }),
    ...(escalation !== undefined && { escalation }),
  };
};

const policyJsonOf = (policy: EscalationPolicy | null): string | null => (policy === null ? null : JSON.stringify(policy));

const keptWhenUndefined = <T>(patched: T | undefined, current: T): T => (patched === undefined ? current : patched);

export class ProjectRepository {
  private readonly db: DatabaseSync;

  constructor(db: DatabaseSync) {
    this.db = db;
  }

  insert(record: ProjectRecord): void {
    this.db.prepare('INSERT INTO projects (id, name, docs_folder_path, created_at) VALUES (?, ?, ?, ?)')
      .run(record.id, record.name, record.docsFolderPath, record.createdAt);
  }
  update(id: string, patch: ProjectPatch): void {
    const current = this.get(id);
    if (!current) return;
    this.db.prepare('UPDATE projects SET name = ?, docs_folder_path = ?, post_create_hook_script = ?, post_create_hook_timeout_seconds = ?, row_guard_enabled = ?, shared_repo = ?, worktree_auto_removal = ?, escalation_policy_json = ? WHERE id = ?')
      .run(
        patch.name ?? current.name,
        patch.docsFolderPath ?? current.docsFolderPath,
        keptWhenUndefined(patch.postCreateHookScript, current.postCreateHookScript ?? null),
        keptWhenUndefined(patch.postCreateHookTimeoutSeconds, current.postCreateHookTimeoutSeconds ?? null),
        Number(keptWhenUndefined(patch.rowGuardEnabled, current.rowGuardEnabled === true)),
        Number(keptWhenUndefined(patch.sharedRepo, current.sharedRepo === true)),
        Number(keptWhenUndefined(patch.worktreeAutoRemoval, current.worktreeAutoRemoval === true)),
        policyJsonOf(keptWhenUndefined(patch.escalation, current.escalation ?? null)),
        id,
      );
  }
  delete(id: string): void {
    this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
  }
  get(id: string): ProjectRecord | undefined {
    const row = this.db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as Row | undefined;
    return row ? toProject(row) : undefined;
  }
  list(): ProjectRecord[] {
    return (this.db.prepare('SELECT * FROM projects ORDER BY created_at').all() as unknown as Row[]).map(toProject);
  }
}
