-- The watch queue lives in its own table rather than as a column on
-- media_items: an item can be queued, consumed and re-queued over time, and
-- the queue needs its own ordering and history without touching the item.
-- Deleting an item takes its entry with it through the cascade: a queue entry
-- whose item is gone would have nothing to play.
-- Identical to the SQLite version.
CREATE TABLE IF NOT EXISTS queue_entries (
    id          TEXT PRIMARY KEY,
    item_id     TEXT NOT NULL REFERENCES media_items(id) ON DELETE CASCADE,
    position    INTEGER NOT NULL DEFAULT 0,
    consumed_at TEXT,
    added_at    TEXT NOT NULL,
    updated_at  TEXT NOT NULL
);

-- An item can be in the queue at most once: re-queueing an item reuses its
-- existing row, whether that row is still active or already in the history.
CREATE UNIQUE INDEX IF NOT EXISTS idx_queue_entries_item ON queue_entries(item_id);

-- position is the rank among the active (unconsumed) entries, where 0 is the
-- next one to play. consumed_at IS NULL means active; a non-NULL timestamp
-- means the entry was worked through and is kept as history.
CREATE INDEX IF NOT EXISTS idx_queue_entries_position ON queue_entries(position);
