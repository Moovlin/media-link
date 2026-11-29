# Tag auto-suggestion in the UI

**Window:** Short term
**Rough size:** 2–3 days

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
→ { "suggestions": ["tech", "watch-later"], "based_on": 7 }
```

`based_on` is how many similar items contributed, so the UI can say "based on 7
similar items" and suppress weak suggestions.

## Shape

| Area | Change |
|---|---|
| Model | `model.TagSuggestion{ Name string; Score float64; BasedOn int }` in `internal/model/model.go`. |
| Store | New `store.Store` method, e.g. `SuggestTags(ctx, item) ([]model.TagSuggestion, error)`, implemented in `internal/store/sqlstore/store.go` as an aggregate over `media_tags` joined to `media_items` filtered by host and/or `media_type`. |
| API | New handler in `internal/api/handlers/` (e.g. `suggestions.go`) + a route in `internal/api/server.go`. |
| UI | In the edit modal, below the tag picker: a row of suggested tag chips; clicking one toggles it into the picker. Same for the create modal. |
| Tests | Store test asserting suggestions come back for a seeded item; handler test for the endpoint shape; JS test asserting a clicked suggestion lands in the tag picker. |

## Open questions

1. Host-based, `media_type`-based, or both? (Recommend: `media_type` always,
   host as a tiebreaker when the item has a URL.)
2. How many suggestions at once? Recommend 5.
3. Is there a minimum support threshold — e.g. a tag must appear on at least 2
   similar items to be suggested? Recommend yes; otherwise one-off tags get
   suggested.
4. Should suggestions appear on the create modal too, or only when editing an
   existing item? On create there is no item yet, so the host is the only
   similarity signal — recommend showing them only in the edit modal at first,
   since the create flow already has metadata auto-fill to lean on.
5. Does accepting a suggestion write immediately, or is it just a prefill for
   the normal save? Recommend prefill only — the save path stays the single
   write.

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
