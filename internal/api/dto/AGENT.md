# internal/api/dto

API request bodies and their validation rules. Kept separate from handlers so
create/replace/patch share the same checks.

- `Optional[T]` — distinguishes an absent JSON field from explicit `null`
  (needed by PATCH to clear rating/metadata).
- Request types: `CreateItemRequest` (POST/PUT, including `description`),
  `PatchItemRequest`, `CreateTagRequest`, `FetchMetadataRequest` (`url`,
  `item_id`, `overwrite`).
- Validators: `ValidateURL` (absolute http(s)), `ValidateMediaType` (lowercase
  slug ≤ 40, default `other`), `ValidateFeedMediaType` (feed-eligible type or
  empty for per-entry inference; link-free types are rejected), `ValidateStatus`
  (`planned`/`in_progress`/
  `done`/`archived`, default `planned`), `ValidateRating` (1–5 or nil),
  `NormalizeTags` (trim/lowercase/dedupe, ≤ 50 tags, ≤ 40 chars each),
  `ValidateMetadata` (JSON-serializable, ≤ 16 KiB), `ValidateTag`, and
  `ParseListFilters` (`limit` 1–100 default 20, sort keys, order, ratings).
- `ValidationError` / `Combine` aggregate per-field errors into one message;
  handlers turn these into 400 problem responses via `httpx`.

When adding a field to the item API, update the request structs here **and** the
corresponding validation + handler + store changes.

Temporary files go under `/tmp/media-link/` — see the root `AGENT.md`.
