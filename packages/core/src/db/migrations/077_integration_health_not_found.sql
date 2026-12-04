-- A provider that answers 404 (the repository or the scope of an integration is missing) is recorded as its own health, `not_found`, apart from `unreachable`.
-- A CHECK cannot be altered in place, so integration_health is rebuilt with the new value; nothing references it, and every recorded health is copied as it is.
CREATE TABLE integration_health_with_not_found (
  profile_id TEXT PRIMARY KEY REFERENCES integration_profiles(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('ok', 'auth_failed', 'unreachable', 'rate_limited', 'not_found')),
  checked_at TEXT NOT NULL
) STRICT;
INSERT INTO integration_health_with_not_found (profile_id, status, checked_at) SELECT profile_id, status, checked_at FROM integration_health;
DROP TABLE integration_health;
ALTER TABLE integration_health_with_not_found RENAME TO integration_health;
