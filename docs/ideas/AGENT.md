# docs/ideas

Feature ideas, one markdown file per idea, grouped by time window. These are
design notes, not plans: each file states a goal, the shape of the change, the
open questions that need a decision, and a rough size.

- `README.md` — index of every idea, plus the ordering and dependency notes.
- `short-term/` — full specs. Inbox feed, tag auto-suggestion, auto-tag on
  create, random item by filter, token sessions showing as signed out. Two of
  them (inbox feed, tag auto-suggestion) are implemented; see the
  `**Status:**` convention below.
- `medium-term/` — condensed. In-app watch queue, RSS feed scraping, YouTube
  monitoring, notifications (implemented, webhook channel), private feed
  scraping, timestamp ordering.
- `long-term/` — condensed. iOS app/widget/share sheet, Home Assistant
  integration, multi-tenant product.

An implemented spec carries a `**Status:**` line near the top (right after
`**Rough size:**`) saying what was built, and ends with a `## What was built`
section that records the decisions, the deviations from the original spec and
any bugs the work uncovered. The inbox feed and tag auto-suggestion specs are
the model to follow.

The short-term specs are the actionable ones. Medium- and long-term ideas are
one paragraph plus the open questions, because their shape depends on
decisions that have not been made yet.

The "Notes from the codebase" section in each spec records the existing
implementation details the idea builds on (the exact function, table or route
it touches), so a future reader does not have to re-derive them.

Temporary files go under `/tmp/media-link/` — see the root `AGENT.md`.
