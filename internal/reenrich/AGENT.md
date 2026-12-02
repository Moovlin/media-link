# internal/reenrich

Bulk metadata backfill behind `medialink re-enrich`. It exists because the
tag-suggestion scorer's strongest signal is `metadata["site_name"]` (the YouTube
channel), which is only written on create when
`MEDIALINK_METADATA_FETCH_ON_CREATE` is enabled (off by default). This package
fills that field for the existing library.

- `reenrich.go` — `Run()` pages through `ListItems` (100 per page, sorted by
  immutable `created_at` so updates cannot disturb the cursor), skips items with
  no URL or an existing site name (unless `Force`), fetches the rest with a
  bounded, paced loop and saves via `UpdateItem`. It reuses
  `metadata.Apply` so field filling matches the HTTP endpoint exactly
  (`Overwrite` only replaces title/description/thumbnail; `site_name`/`embed_url`
  always update; `other` adopts the suggested type). Results are returned as a
  `Result` with per-reason failure counts; individual failures never abort the
  run. `DryRun` performs fetches and reports changed items without writing.
- Tests: `reenrich_test.go` uses an in-package fake fetcher and a temp SQLite
  store; no network. Includes the tag-preservation guard around `UpdateItem`.

Temporary files go under `/tmp/media-link/` — see the root `AGENT.md`.
