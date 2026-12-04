-- Restores the shape of 070: no `not_found` health. A health recorded as `not_found` reads as `unreachable`, the type a 404 had before 077; every other row is copied as it is.
CREATE TABLE integration_health_without_not_found (
  profile_id TEXT PRIMARY KEY REFERENCES integration_profiles(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('ok', 'auth_failed', 'unreachable', 'rate_limited')),
  checked_at TEXT NOT NULL
) STRICT;
INSERT INTO integration_health_without_not_found (profile_id, status, checked_at)
SELECT profile_id, CASE status WHEN 'not_found' THEN 'unreachable' ELSE status END, checked_at FROM integration_health;
DROP TABLE integration_health;
ALTER TABLE integration_health_without_not_found RENAME TO integration_health;
