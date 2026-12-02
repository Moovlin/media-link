# Ideas

Feature ideas for Media Link, organised by time window. Each idea is a
separate file with its own goal, shape, open questions and rough size.

## Short term

| Idea | Size | File |
|---|---|---|
| Inbox feed with fast tag editing | 3–5 days | [short-term/inbox-feed.md](short-term/inbox-feed.md) — **implemented** |
| Tag auto-suggestion in the UI | 2–3 days | [short-term/tag-auto-suggestion.md](short-term/tag-auto-suggestion.md) — **implemented** |
| Apply a tag from anywhere: mouse, keyboard and touch | 1 day | [short-term/tag-apply-anywhere.md](short-term/tag-apply-anywhere.md) — **implemented** |
| Auto-tag on create | 1–2 days | [short-term/auto-tag-on-create.md](short-term/auto-tag-on-create.md) |
| Random item based on filters | 1–2 days | [short-term/random-item.md](short-term/random-item.md) |
| Token sessions show as signed out | a few hours | [short-term/token-session-signed-out.md](short-term/token-session-signed-out.md) |

## Medium term

| Idea | File |
|---|---|
| In-app watch queue | [medium-term/in-app-queue.md](medium-term/in-app-queue.md) |
| RSS feed scraping | [medium-term/rss-feed-scraping.md](medium-term/rss-feed-scraping.md) — **implemented** |
| YouTube playlist and channel monitoring | [medium-term/youtube-monitoring.md](medium-term/youtube-monitoring.md) |
| Notifications for automatically added items | [medium-term/notifications.md](medium-term/notifications.md) — **implemented** (webhook channel) |
| Timestamps are not lexicographically ordered | [medium-term/timestamp-ordering.md](medium-term/timestamp-ordering.md) |
| Private feed scraping | [medium-term/private-feed-scraping.md](medium-term/private-feed-scraping.md) |

## Long term

| Idea | File |
|---|---|
| iOS app, widget and share sheet | [long-term/ios-app.md](long-term/ios-app.md) |
| Home Assistant integration | [long-term/home-assistant.md](long-term/home-assistant.md) |
| Multi-tenant product | [long-term/multi-tenant-product.md](long-term/multi-tenant-product.md) |

## Ordering and dependencies

Three of the five short-term ideas are done: tag auto-suggestion, the inbox
feed, and apply-a-tag-from-anywhere. The two that remain are independent of
each other.

**Apply a tag from anywhere** fixed the tag dropdown itself: the options
rendered without the scope the click handler needed, so clicking or tapping a
tag did nothing and only the keyboard path worked. It also gave the item
detail page a picker and made a card's tag chip filter the list.

**Auto-tag on create** is the cheapest remaining idea (1–2 days). It reuses
`store.SuggestTags`, the similarity signal tag auto-suggestion built, so
auto-suggestion being finished is what unblocks it; the reverse order would
have meant writing the similarity query twice.

**Inbox feed** ended up connected to auto-suggestion too: it uses the same
tag-suggestion endpoint — `GET /api/v1/items/{id}/tag-suggestions` — to
recommend tags on each card. Its membership rule is the `inbox` TAG rather
than the `planned` status the spec first recommended; that is a deliberate
change and it is recorded in the idea file.

**Random item based on filters** has not been started and does not depend on
the others.

**Token sessions show as signed out** is still not fixed, and it is
independent of all of them. It should be done first regardless: it is a few
hours, and until it is fixed a token user sees the wrong header on every page.

That leaves a sequence of **token sessions → auto-tag on create → random
item**: a few hours, then 1–2 days each. The more speculative parts — a
dedicated inbox flag, staged rather than immediate edits — can wait until
there is real usage to inform them.

**RSS feed scraping** is now implemented (see the medium-term table and its
"What was built" section): RSS 2.0 and Atom, a global poll interval with a
per-feed override, and a `/feeds` page. That also gives **YouTube playlist and
channel monitoring** the machinery it was waiting on — conditional GET, entry
dedupe and item creation from a poll — so it is the next medium-term idea that
can build on a finished one rather than from scratch. **Private feed scraping**
remains the separate home for per-feed authentication headers; the public-feed
poller deliberately did not grow them.

**Multi-tenant product** is the umbrella for the long-term ideas and the only
one with a hard ordering inside it. It is not a feature that can be dropped in
later: `tags.name` and `feeds.url` are globally `UNIQUE`, the change token is
global by design, and every `Store` method looks up by ID alone, so the
isolation work has to land before there is a second customer to leak to. It
depends on two medium-term ideas — **timestamp ordering** (fixed-width
timestamps, needed before a per-tenant `MAX(updated_at)` change token can be
correct) and **private feed scraping** (per-feed credentials, which become a
liability question once the credentials belong to a paying customer). It is
also what makes **iOS app** realistic: a native client needs a stable,
multi-account API surface, and it is what would finally force token scopes to
be enforced.

## Conventions used in these files

Each short-term idea is a full spec. Medium- and long-term ideas are
condensed: the goal, the shape, and the open questions, without the
per-area change tables.

Sizes are in days of focused work for one person, assuming the patterns in
this repo are followed — one Go binary, no JS build step, `html/template` +
htmx + vanilla JS in `internal/web`, all persistence behind `store.Store` with
SQL written once in `internal/store/sqlstore`, migrations in
`migrations/{sqlite,postgres}/`, and JS behaviour tests in `tests/`.
