# docs/ideas

Feature ideas, one markdown file per idea, grouped by time window. These are
design notes, not plans: each file states a goal, the shape of the change, the
open questions that need a decision, and a rough size.

- `README.md` — index of every idea, plus the ordering and dependency notes.
- `short-term/` — full specs. Inbox feed, tag auto-suggestion, auto-tag on
  create, random item by filter, token sessions showing as signed out.
- `medium-term/` — condensed. In-app watch queue, RSS feed scraping, YouTube
  monitoring, notifications, private feed scraping.
- `long-term/` — condensed. iOS app/widget/share sheet, Home Assistant
  integration.

The short-term specs are the actionable ones. Medium- and long-term ideas are
one paragraph plus the open questions, because their shape depends on
decisions that have not been made yet.

The "Notes from the codebase" section in each spec records the existing
implementation details the idea builds on (the exact function, table or route
it touches), so a future reader does not have to re-derive them.

Temporary files go under `/tmp/media-link/` — see the root `AGENT.md`.
