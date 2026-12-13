CREATE TABLE IF NOT EXISTS login_rate_limits (key TEXT PRIMARY KEY, minute INTEGER NOT NULL, hits INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_login_rate_limits_minute ON login_rate_limits(minute);
