-- A feed can pin the media type of the items it creates. An empty value keeps
-- the per-entry inference (YouTube links, audio enclosures, otherwise articles),
-- so the column defaults to '' instead of a concrete category.
-- Identical to the SQLite version.
ALTER TABLE feeds ADD COLUMN media_type TEXT NOT NULL DEFAULT '';
