-- Automatic worktree removal is off for every project until a human turns it on through the admin REST route.
ALTER TABLE projects ADD COLUMN worktree_auto_removal INTEGER NOT NULL DEFAULT 0;

-- The last known pull request of each linked worktree, and the last decision taken on it: the single source the inventory reads and a later pass resumes from.
CREATE TABLE worktree_gc_state (
  worktree_path TEXT PRIMARY KEY,
  repo_path TEXT NOT NULL,
  branch TEXT,
  github_repository TEXT NOT NULL,
  pr_number INTEGER,
  pr_url TEXT,
  pr_state TEXT CHECK (pr_state IN ('OPEN', 'MERGED', 'CLOSED')),
  head_ref_oid TEXT,
  pr_seen_at TEXT,
  decision TEXT NOT NULL CHECK (decision IN ('removable', 'kept', 'to_triage')),
  reason TEXT NOT NULL,
  decided_at TEXT NOT NULL
) STRICT;
CREATE INDEX worktree_gc_state_repo_path ON worktree_gc_state (repo_path);
