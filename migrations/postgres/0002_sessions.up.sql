CREATE TABLE IF NOT EXISTS sessions (
    id            TEXT PRIMARY KEY,
    subject       TEXT NOT NULL,
    principal_id  TEXT NOT NULL,
    created_at    TEXT NOT NULL,
    expires_at    TEXT NOT NULL,
    last_used_at  TEXT,
    id_token_hint TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_sessions_subject ON sessions(subject);
CREATE INDEX IF NOT EXISTS idx_sessions_expires_at ON sessions(expires_at);
