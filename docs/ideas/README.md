# Ideas

Feature ideas for Media Link, organised by time window. Each idea is a
separate file with its own goal, shape, open questions and rough size.

## Short term

| Idea | Size | File |
|---|---|---|
| Inbox feed with fast tag editing | 3–5 days | [short-term/inbox-feed.md](short-term/inbox-feed.md) |
| Tag auto-suggestion in the UI | 2–3 days | [short-term/tag-auto-suggestion.md](short-term/tag-auto-suggestion.md) — **implemented** |
| Auto-tag on create | 1–2 days | [short-term/auto-tag-on-create.md](short-term/auto-tag-on-create.md) |
| Random item based on filters | 1–2 days | [short-term/random-item.md](short-term/random-item.md) |
| Token sessions show as signed out | a few hours | [short-term/token-session-signed-out.md](short-term/token-session-signed-out.md) |

## Medium term

| Idea | File |
|---|---|
| In-app watch queue | [medium-term/in-app-queue.md](medium-term/in-app-queue.md) |
| RSS feed scraping | [medium-term/rss-feed-scraping.md](medium-term/rss-feed-scraping.md) |
| YouTube playlist and channel monitoring | [medium-term/youtube-monitoring.md](medium-term/youtube-monitoring.md) |
| Notifications for automatically added items | [medium-term/notifications.md](medium-term/notifications.md) |
| Private feed scraping | [medium-term/private-feed-scraping.md](medium-term/private-feed-scraping.md) |

## Long term

| Idea | File |
|---|---|
| iOS app, widget and share sheet | [long-term/ios-app.md](long-term/ios-app.md) |
| Home Assistant integration | [long-term/home-assistant.md](long-term/home-assistant.md) |

## Ordering and dependencies

The five short-term ideas are independent except for one dependency:

- **Auto-tag on create reuses the similarity signal from tag auto-suggestion.**
  Building auto-suggestion first is therefore the cheaper path; the reverse
  order means writing the similarity query twice. Tag auto-suggestion is now
  implemented, so `store.SuggestTags` is the signal auto-tagging should reuse.
- Inbox feed and tag auto-suggestion both touch the tag picker. Doing them
  together is cheaper than separately, because the picker is factored out
  once rather than twice.

A sensible sequence is **auto-suggestion → auto-tag → random item → inbox
feed**: roughly 7–12 days of work. That leaves the more speculative parts (a
dedicated inbox flag, staged rather than immediate edits) until there is real
usage to inform them.

**Token sessions show as signed out** is independent of all of them and
should be done first regardless: it is a few hours, and until it is fixed a
token user sees the wrong header on every page.

## Conventions used in these files

Each short-term idea is a full spec. Medium- and long-term ideas are
condensed: the goal, the shape, and the open questions, without the
per-area change tables.

Sizes are in days of focused work for one person, assuming the patterns in
this repo are followed — one Go binary, no JS build step, `html/template` +
htmx + vanilla JS in `internal/web`, all persistence behind `store.Store` with
SQL written once in `internal/store/sqlstore`, migrations in
`migrations/{sqlite,postgres}/`, and JS behaviour tests in `tests/`.
