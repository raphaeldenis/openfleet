-- The day of the last worktree-gc daily line: one row, so a restart never writes a second line the same day and one past midnight catches up.
CREATE TABLE worktree_gc_daily (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  reported_on TEXT NOT NULL
) STRICT;
