-- Cross-tab sync needs a "last touched" timestamp on tags: a rename changes
-- only name, so an aggregate over created_at alone would never move and other
-- tabs would never learn about it. Identical to the SQLite version.
ALTER TABLE tags ADD COLUMN updated_at TEXT NOT NULL DEFAULT '';

-- Pre-existing tags were last touched when they were created.
UPDATE tags SET updated_at = created_at WHERE updated_at = '';

-- Keeps MAX(updated_at) in the change-token query an index scan.
CREATE INDEX IF NOT EXISTS idx_tags_updated_at ON tags(updated_at DESC);
