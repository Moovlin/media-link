# Random item based on filters

**Window:** Short term
**Rough size:** 1–2 days

## Goal

Given a set of filters (media type, tags, status, and optionally the rating
range and free-text query), return one matching item at random — the "what
should I watch next?" button.

## Shape

The existing `GET /api/v1/items` supports `q`, `type`, `status`, `tag`,
`min_rating`, `max_rating`, `sort`, `order`, `cursor` and `limit`. A random
pick needs the same filter set with a different selection strategy.

Two ways to implement:

- **(a) New endpoint (recommended).** `GET /api/v1/items/random?type=…&tag=…&status=…`
  returning a single item. The store gets a `RandomItem(ctx, filter)` method.
- **(b) Reuse the list endpoint.** `GET /api/v1/items?limit=100&sort=random`
  with a `RANDOM()` ordering. Simpler on the surface, but it returns up to 100
  rows to pick one, and it is wasteful.

**Recommendation:** **(a)**, with the filter parsing shared with `ListItems`
so the two accept exactly the same parameters.

### Routing note

Go 1.22+ `ServeMux` matches the more specific pattern, so
`GET /api/v1/items/random` wins over `GET /api/v1/items/{id}` regardless of
registration order — verified locally against the repo's Go version. Registering
the literal route is therefore safe, but it deserves a comment in
`internal/api/server.go`, because the behaviour is not obvious to a reader who
knows pre-1.22 `ServeMux` (where the two patterns would have conflicted).

### Selecting the row

`ORDER BY RANDOM()` works in both SQLite and Postgres, but it sorts the whole
matching set, which is fine for a self-hosted library with thousands of items
and wasteful for millions. A cheaper approach is `LIMIT 1 OFFSET <random
offset>`, which requires a count first, or a sampling approach that neither
dialect shares. For a self-hosted single-user app, `ORDER BY RANDOM() LIMIT 1`
is the right trade-off.

The count of matches (`based_on`) is also useful to return, so the UI can say
"1 of 47 matches" and disable the button when there is nothing to pick.

## Shape

| Area | Change |
|---|---|
| Model | `model.RandomItem{ Item *model.Item; BasedOn int }` in `internal/model/model.go`. |
| Store | New `store.Store` method `RandomItem(ctx, filter) (*model.RandomItem, error)` in `internal/store/store.go`, implemented in `internal/store/sqlstore/store.go` — the filter conditions are the same as in `ListItems`, so that code should be factored into a shared helper rather than copied. |
| API | New handler in `internal/api/handlers/items.go` (or a new `random.go`) + a route in `internal/api/server.go`. |
| UI | A "Surprise me" button on the dashboard that opens the random item's detail page (`/item/{id}`), plus one on the item detail page ("Next random"). The filter panel's current type/status/tag/rating selection should be reused as the filter set. |
| Tests | Store test asserting the returned item matches the filter and the count is right; handler test for the shape; JS test asserting the button navigates to the returned item. |

## Open questions

1. Does the filter set include the free-text query `q`, or only the structured
   filters? Recommend: all of them, since they are the same filter object.
2. Should a random pick include items already `done`/`archived`? The status
   filter already answers this; the default when no status is given should
   probably exclude `archived`.
3. Is `based_on` (the match count) worth the extra query? Recommend yes — it
   makes the button's state honest ("no matches") — but it can be dropped if
   the count query is slow.
4. Does the UI need a "shuffle several" mode (return N random items)?
   Recommend deferring; it is a small extension once the single-item version
   exists.

## Notes from the codebase

- `dto.ParseListFilters` already parses `limit`, `sort`, `order`,
  `min_rating` and `max_rating` into a `map[string]any`, and `ListItems` in
  `internal/api/handlers/items.go` assembles the `model.ItemFilter` from the
  query parameters. The random handler should reuse that assembly so both
  endpoints accept exactly the same parameters — the cleanest form is to
  extract the assembly into a helper both handlers call.
- The `model.ItemFilter` struct already carries everything needed; no new
  filter fields are required for this feature.
- `internal/store/sqlstore/store.go` `ListItems` builds its `conditions` slice
  from the filter. Factoring that into a shared `buildConditions(f)` helper is
  what keeps `RandomItem` from drifting from `ListItems`.
