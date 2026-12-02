# Tag auto-suggestion in the UI

**Window:** Short term
**Rough size:** 2–3 days
**Status:** Implemented — signals (a) + (b) + (c) plus a channel/site-name
signal, weighted support scoring, min support 2, cap 4, in both the edit and
create modals. See [What was built](#what-was-built) at the end.

## Goal

When editing an item, offer tag suggestions derived from the tags of similar
items, so the user can accept a suggested tag set with one click instead of
typing tags from scratch. The stated goal is to skip the tagging step
entirely, so the suggestion must be good enough to accept unchanged.

## How "similar" is determined

The repository has no full-text search engine and no embeddings, and adding
either is well beyond short-term scope. Three options fit the existing stack:

- **(a) Same domain / same host.** Tags most frequent among items with the
  same URL host (`youtube.com`, `github.com`, `en.wikipedia.org`) or the same
  `media_type`. Cheap, predictable, and surprisingly good: "all my YouTube
  videos get `watch-later` and `tech`".
- **(b) Same tag co-occurrence.** When an item already has one tag, suggest the
  tags that most often appear alongside it. This is a tag-to-tag association
  computed from the existing `media_tags` join.
- **(c) Text similarity.** Compare title/description/notes tokens to other
  items' tokens (e.g. Jaccard overlap over the top-N keywords). More general,
  but noisier and more work.

**Recommendation:** start with **(a)** as the primary signal, add **(b)** as a
cheap second pass because it is a single aggregate query over data that already
exists, and treat **(c)** as out of scope.

> **Decided:** all three signals are implemented. (a) is the primary signal
> (`media_type` always, host as a tiebreaker), (b) is the second signal, and (c)
> is the third signal with the lowest weight.

## Where the suggestion is computed

- **Client-side.** The UI already loads the full tag list (`GET /api/v1/tags`,
  which returns `[{id, name, item_count}]`) and already renders list pages. The
  suggestion could be computed from items the client has already seen — but
  that is only a page or two of items, so the signal would be weak and
  inconsistent depending on scroll position.
- **Server-side (recommended).** A new endpoint returns suggestions for a
  specific item, computed from the whole database. Consistent, and the response
  can be cached.

Proposed endpoint:

```
GET /api/v1/items/{id}/tag-suggestions
→ { "suggestions": [{"name":"tech","score":8,"based_on":2}], "based_on": 3 }
```

`based_on` is how many similar items contributed, so the UI can say "based on 7
similar items" and suppress weak suggestions. Each suggestion carries its own
`based_on` (how many similar items carried that tag), its `name` and its
`score`.

A second endpoint serves the create modal, where there is no item yet:

```
GET /api/v1/tag-suggestions?url=https://youtube.com/x&type=youtube_video
→ { "suggestions": [...], "based_on": 3 }
```

Both `url` and `type` are optional. A missing or unparseable URL is not an
error — it simply contributes no host signal, and the endpoint answers `200`
with an empty `suggestions` list.

## Shape

| Area | Change |
|---|---|
| Model | `model.TagSuggestion{ Name string; Score float64; BasedOn int }` and `model.TagSuggestions{ Suggestions []TagSuggestion; BasedOn int }` in `internal/model/model.go`. |
| Store | New `store.Store` method, `SuggestTags(ctx, item) (*model.TagSuggestions, error)`, implemented in `internal/store/sqlstore/store.go` as an aggregate over `media_tags` joined to `media_items` filtered by host and/or `media_type`. |
| API | New handler in `internal/api/handlers/suggestions.go` + two routes in `internal/api/server.go`. |
| UI | In the edit modal, below the tag picker: a row of suggested tag chips; clicking one toggles it into the picker. Same for the create modal. |
| Tests | Store test asserting suggestions come back for a seeded item; handler test for the endpoint shape; JS test asserting a clicked suggestion lands in the tag picker. |

## Open questions

All five were decided during implementation. The answers are recorded here so
the next reader does not re-derive them.

1. Host-based, `media_type`-based, or both? **Both.** `media_type` always
   applies (every item has one); the host refines the signal when the item has
   a URL.
2. How many suggestions at once? **4.**
3. Is there a minimum support threshold? **Yes — 2.** A tag must be carried by
   at least 2 similar items, counted across all signals, to be suggested.
4. Should suggestions appear on the create modal too? **Yes.** The create modal
   has no item yet, so the signal there is the typed URL's host plus the
   selected media type, fetched live as the URL is typed. (Later extended to
   resolve the URL's channel/site name through the metadata fetcher; see
   [Channel / site-name signal](#channel--site-name-signal-added-later).)
5. Does accepting a suggestion write immediately, or is it a prefill? **Prefill
   only** — the save path stays the single write.

## Ranking

Signals contribute weighted support to a tag's score:

| Signal | Weight |
|---|---|
| Same channel / site name (`metadata["site_name"]`) | 6 |
| Same URL host | 4 |
| Same `media_type` | 3 |
| Shares a tag with the item (co-occurrence) | 2 |
| Similar wording (Jaccard overlap over title/description/notes tokens) | 1 |
| Same host but a *different* non-empty channel | 1 (replaces the host weight) |

An item that matches several signals contributes the sum of the applicable
weights to each tag it carries. Tags are then filtered by the minimum support
of 2, sorted by score descending and then by name ascending, and capped at 4.
A tag the item already carries is never suggested.

The channel signal is the strongest single signal, so a same-channel item beats
a same-host item (6 > 4). It is additive: a same-channel item on the same host
with the same media type earns 6 + 4 + 3 = 13, while a different-channel item
on that host earns only 1 + 3 = 4. The demotion keeps common tags across all of
one site's items discoverable while ranking the same channel's tags first. A
same-host item with *no* channel is not a conflict and keeps the full host
weight; only a different, non-empty channel is demoted.

## Notes from the codebase

- `GET /api/v1/tags` already returns `item_count` per tag
  (`model.TagWithCount`), so a "most used tags overall" fallback is available
  with no new query at all.
- `internal/store/sqlstore/store.go` already has the pattern for joining
  `media_tags` to `tags` (`loadTags`), and the filter conditions in
  `ListItems` are the model for the "similar items" predicate.
- The item's host is not stored separately — it has to be derived from
  `item.URL` at query time, which means either a SQL string function
  (dialect-specific) or deriving the host in Go and passing it as a filter
  parameter. The Go-side derivation is simpler and portable across both
  dialects.

## What was built

All three similarity signals, with the decisions above.

- **Signals.** `(a)` same host / `media_type`, `(b)` tag co-occurrence, `(c)`
  Jaccard overlap over the tokens of title, description and notes. The host is
  derived in Go (`url.Hostname()`, lowercased, `www.` stripped) and matched
  against candidate items with a portable `LIKE` prefix match on `url`, so
  nothing depends on a dialect-specific string function.
- **Scoring.** The weighted support table above. Text similarity contributes
  the least: it is the noisiest of the three signals.
- **Thresholds.** A tag needs 2 distinct supporting items; the result is capped
  at 4 and sorted by score then name.
- **Endpoints.** `GET /api/v1/items/{id}/tag-suggestions` for an existing item,
  and `GET /api/v1/tag-suggestions?url=&type=` for the create modal. Both
  answer `{"suggestions":[…],"based_on":N}` with `suggestions` never null.
- **UI.** Suggestions appear in both modals as a row of dimmed chips below the
  tag picker. Clicking one toggles the tag into the picker; clicking it again
  removes it. Accepting a suggestion only changes the picker — the write
  happens when the user saves. With two or more suggestions, a muted
  "Based on N similar items" note trails the chips, so the tags lead and their
  provenance follows; a lone suggestion carries no note.
- **Create modal.** The comma-separated tags text input was replaced with the
  same chip picker the edit modal uses, so a suggestion can be accepted with
  one click there too. The create suggestions are fetched live from the typed
  URL's host and the selected media type.

### Channel / site-name signal (added later)

The original implementation treated every YouTube video alike, because the host
signal only knows `youtube.com`. `metadata["site_name"]` was already stored —
`"<Author> on YouTube"` from the oEmbed `author_name` for YouTube, or
`og:site_name` / `twitter:domain` elsewhere — so it is now a first-class signal
with no new column, migration or backfill.

- **Ranking.** Same channel weighs 6, above same host (4). A same-host item
  from a different non-empty channel is demoted to 1 instead of 4, so it still
  contributes but ranks below same-channel and channel-less items. See the
  table above.
- **Portability.** The channel lives inside the `metadata` JSON TEXT column.
  Postgres has no `json_extract`, so the candidate query uses a portable `LIKE`
  prefilter and re-checks the real top-level `site_name` in Go with
  `strings.EqualFold`. The LIKE arm is only a prefilter: it may also hit a
  nested `site_name` key, and the Go check is what awards the weight.
- **Case folding.** SQLite's `LOWER` folds ASCII only; Postgres's folds full
  Unicode. An ASCII site name therefore uses a lowercased value pattern (both
  engines agree), while a non-ASCII one matches only the `"site_name"` key and
  leaves the comparison to Go. This keeps SQLite and Postgres selecting the
  same rows.
- **Create modal.** `GET /api/v1/tag-suggestions?url=&type=` resolves the typed
  URL's channel through the metadata fetcher before scoring. The fetch is best
  effort and honours `MEDIALINK_METADATA_FETCH_ENABLED`; a failure, timeout or
  disabled fetcher degrades to host/type-only scoring and still answers `200`.
  The endpoint deliberately does not consume the metadata rate limit, because a
  `429` would break suggestions.
- **Edit modal.** No handler change: the stored item already carries
  `site_name` when metadata was fetched on create or on demand. Items saved
  without metadata have no channel and keep the previous host/type behaviour.
- **Semantics.** For YouTube this is a genuine per-channel signal; for other
  sites it is a site-wide name, which is still finer than the host. The weight
  is the same for both and no provider is special-cased.

### Notes for the next idea

- `auto-tag-on-create` reuses `store.SuggestTags` directly. It gets the
  suggestion list from the result's `Suggestions` field and merges it into the
  item's tag list before the write. No new similarity query is needed.
- The suggestion endpoint returns tag **names**, while the tag pickers work in
  tag **ids**. The client has to map a suggested name onto an id through the
  cached tag list before it can tick the tag — and a suggested tag that is not
  in the cache yet needs `ensureTags()` first. This is the same id/name
  distinction that `tagNamesFromIds` exists for, and it is the easiest thing
  to get wrong.
