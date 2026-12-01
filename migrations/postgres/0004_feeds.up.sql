-- Feed subscriptions need two tables: the subscription itself (with the
-- conditional-GET validators and the per-feed poll interval) and the log of
-- entries already seen, which is what makes a poll see only new entries.
-- Identical to the SQLite version.
CREATE TABLE IF NOT EXISTS feeds (
    id               TEXT PRIMARY KEY,
    url              TEXT NOT NULL UNIQUE,
    title            TEXT NOT NULL DEFAULT '',
    tags             TEXT NOT NULL DEFAULT '[]',
    interval_seconds INTEGER NOT NULL DEFAULT 0,
    etag             TEXT NOT NULL DEFAULT '',
    last_modified    TEXT NOT NULL DEFAULT '',
    last_fetched_at  TEXT,
    last_error       TEXT NOT NULL DEFAULT '',
    entry_count      INTEGER NOT NULL DEFAULT 0,
    created_at       TEXT NOT NULL,
    updated_at       TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS feed_items (
    feed_id   TEXT NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
    guid      TEXT NOT NULL,
    item_id   TEXT NOT NULL DEFAULT '',
    url       TEXT NOT NULL DEFAULT '',
    fetched_at TEXT NOT NULL,
    PRIMARY KEY (feed_id, guid)
);

CREATE INDEX IF NOT EXISTS idx_feed_items_url ON feed_items(url);
