# Auto-tag on create

**Window:** Short term
**Rough size:** 1–2 days, once the tag auto-suggestion store method exists

## Goal

A boolean flag on item creation that automatically assigns tags based on
similar items, so a newly saved item arrives pre-tagged.

## Relationship to tag auto-suggestion

This is explicitly an extension of the tag auto-suggestion idea: it reuses the
same similarity signal and the same store method, but applies the result
instead of offering it.

## Merge semantics

The stated requirement: "support merging any tags sent with those which are
automatically assigned, assuming that a non-empty tag list was provided & this
flag is specified". The literal reading is *only merge when the caller supplied
a non-empty tag list*. That is unusual — an item with no tags at all would get
no automatic tags — so the behaviour to implement explicitly is:

| Request `tags` | `auto_tag` | Result |
|---|---|---|
| absent / `[]` | `false` | no automatic tags (today's behaviour) |
| absent / `[]` | `true` | **decision needed** — automatic tags only, or nothing? |
| `["sci-fi"]` | `false` | `["sci-fi"]` |
| `["sci-fi"]` | `true` | `["sci-fi"]` ∪ automatic tags |

**Recommendation:** auto tags are applied whenever `auto_tag` is true, and the
supplied tags are merged with them (union, deduplicated, normalized). The
"non-empty tag list" condition then only controls whether the *supplied* list
participates in the merge — which is trivially true either way, since an empty
list contributes nothing to a union.

This is flagged explicitly because the literal requirement produces the
surprising behaviour of "auto-tag does nothing for a brand-new item", which is
probably not what is wanted.

## Where the flag lives

- **Per-request field (recommended).** `auto_tag: true` in the `POST /items`
  body. Explicit, per-item, and the UI can set it from a checkbox in the
  create modal. It composes with the existing semantics of "this one item",
  which is what a user wants.
- **Server-side default.** A `MEDIALINK_AUTO_TAG_ON_CREATE=true` config flag
  that turns it on for every create. Also worth having, but it should be a
  *default* that a per-request `auto_tag: false` can override.

**Recommendation:** implement the per-request field first; add the config
default only if it turns out to be wanted — it changes the behaviour of
existing API clients, so it should be opt-in either way.

## Shape

| Area | Change |
|---|---|
| DTO | `AutoTag bool \`json:"auto_tag"\`` on `CreateItemRequest` in `internal/api/dto/dto.go`. |
| Model | Nothing new required — the item already carries a tag list. |
| Store | Reuses the suggestion query from the auto-suggestion idea. `CreateItem` already auto-creates tags by name (`ensureTagIDs`), so merged tag names need no new persistence work. |
| Handler | In `CreateItem` (`internal/api/handlers/items.go`), after `ValidateCreate`, if `req.AutoTag` then call the suggestion method and union the result into `item.Tags` before `CreateItem`. |
| Config | Optional `MEDIALINK_AUTO_TAG_ON_CREATE` (default `false`) plus a `MEDIALINK_AUTO_TAG_MAX` cap (default 5) if the config-default variant is wanted. |
| UI | A checkbox in the create modal ("Auto-tag from similar items"), only shown when the suggestion feature is available. |
| Tests | Handler test: create with `auto_tag: true` and a seeded corpus → the response carries the merged tag list; create with `auto_tag: false` → unchanged; create with `auto_tag: true` and an explicit tag list → union. |

## Open questions

1. Merge when the supplied tag list is empty — apply automatic tags anyway, or
   not? (Recommend: apply them.)
2. Are automatic tags *visible* in the UI as such (e.g. a different chip style,
   "auto"), or indistinguishable from manual tags? Recommend: indistinguishable,
   but recorded in `metadata.auto_tags` so the provenance is recoverable without
   a schema change.
3. Can automatic tags be removed later without the auto-tagger re-adding them
   on the next update? Recommend: auto-tagging happens only on create, so a
   later removal sticks. Note this means `PUT`/`PATCH` must not re-run the
   tagger.
4. Should the tag cap be configurable? Recommend yes, with a default of 5.

## Notes from the codebase

- `CreateItem` in `internal/store/sqlstore/store.go` calls
  `replaceItemTags`, which calls `ensureTagIDs` — tags are upserted by name,
  so a merged tag list needs no new persistence work at all.
- `dto.NormalizeTags` already lowercases, trims and deduplicates, and caps the
  list at 50 tags; the merge in the handler should normalize the *combined*
  list so the union is deduplicated and stays within the cap.
- `internal/api/handlers/items.go` `CreateItem` calls `h.enrichOnCreate`
  before the write; the auto-tag step belongs next to it, and both should run
  before `h.store.CreateItem`.
