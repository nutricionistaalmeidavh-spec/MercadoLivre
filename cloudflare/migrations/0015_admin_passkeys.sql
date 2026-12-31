CREATE TABLE IF NOT EXISTS admin_passkeys (id TEXT PRIMARY KEY, scope TEXT NOT NULL, public_key TEXT NOT NULL, counter INTEGER NOT NULL, label TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER);
CREATE INDEX IF NOT EXISTS idx_admin_passkeys_scope ON admin_passkeys(scope, created_at);
CREATE TABLE IF NOT EXISTS admin_passkey_challenges (id TEXT PRIMARY KEY, scope TEXT NOT NULL, purpose TEXT NOT NULL, challenge TEXT NOT NULL, session_digest TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_admin_passkey_challenges_expiry ON admin_passkey_challenges(expires_at);
CREATE TABLE IF NOT EXISTS admin_attempts (subject TEXT NOT NULL, bucket INTEGER NOT NULL, hits INTEGER NOT NULL, PRIMARY KEY (subject, bucket));
CREATE INDEX IF NOT EXISTS idx_admin_attempts_bucket ON admin_attempts(bucket);
