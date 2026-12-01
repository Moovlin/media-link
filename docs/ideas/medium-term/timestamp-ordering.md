# Timestamps are not lexicographically ordered

**Window:** Medium term
**Rough size:** a few hours, plus a migration

## Goal

Make the stored timestamps sort the same way they do in time, so that
`MAX()`, `ORDER BY` and cursor comparisons on a TEXT column can never pick the
wrong row.

## The bug

Timestamps are stored as TEXT in RFC3339 with trailing zeros trimmed:

- `internal/store/sqlstore/time.go` — `nowString()` and `timeString()` both use
  `time.Now().UTC().Format(time.RFC3339Nano)`.
- The schema (`migrations/sqlite/0001_init.up.sql` and the Postgres
  equivalent) declares `created_at TEXT NOT NULL` and `updated_at TEXT NOT NULL`
  on `media_items`, `tags`, `api_tokens` and `sessions`.

Go's `time.RFC3339Nano` **removes trailing zeros** from the fractional
second. So two timestamps in the same second can be written very differently:

```
2026-01-01T00:00:00Z     exactly on the second — no fractional part
2026-01-01T00:00:00.5Z   half a second later
```

Compared as strings, the first is *greater* than the second: `'Z'` (0x5A) sorts
after `'.'` (0x2E). So `MAX(created_at)` returns the chronologically **older**
timestamp, and `ORDER BY created_at` puts the older row first.

The misordering needs both timestamps to fall in the same second. Across
different seconds the string order is correct, because the date and time
fields are fixed width.

## How likely is it

Low, but not zero, and the consequence is worse than the likelihood suggests.

Every timestamp the app writes comes from `time.Now()` — `internal/store/time.go`,
`internal/store/sqlstore/time.go`, `internal/api/handlers/handler.go` and
`internal/api/handlers/oidc.go` are the only sources. On Linux, `time.Now()`
has nanosecond resolution and essentially never lands on an exact zero
nanosecond: 0 out of 200 000 samples in a measurement on this machine. So the
write path does not produce the problematic form.

It becomes reachable if anything ever writes a timestamp that was not produced
by `time.Now()` — an import, a restored backup, a system with a coarse clock,
or a `time.Time` value with a zero nanosecond passed in from elsewhere.

## Where it bites

| Location | Use | Effect |
|---|---|---|
| `internal/store/sqlstore/store.go`, `ListItems` | `ORDER BY i.created_at` / `i.updated_at` with a cursor | The cursor comparison (`(expr < ? OR (expr = ? AND i.id < ?))`) can compare against the wrong row, so a page boundary can be placed wrongly and rows can be skipped or repeated. |
| `internal/store/sqlstore/store.go`, `ChangeToken` | `MAX(updated_at)` | Only needs "did it change", so a subtly wrong maximum is mostly harmless — but it is the same wrongness. |
| `internal/store/sqlstore/store.go`, `NewestItemByTag` | `MAX(i.created_at)` | The notifier uses the newest untriaged item's creation time to decide whether the inbox was refilled since the last notification. A wrong "newest" means a missed notification. |

## Shape

The choice is between fixing the stored format and fixing the queries.

**Fix the stored format.** Write timestamps in a fixed-width layout whose
string order is its time order — the fractional part always nine digits, e.g.
`2006-01-02T15:04:05.000000000Z07:00`. Then the plain string comparison every
query already does becomes correct, and the indexes on `created_at` /
`updated_at` keep working. This needs a migration that rewrites the existing
rows, and it touches every place that formats or parses these values:
`internal/store/time.go`, `internal/store/sqlstore/time.go`,
`internal/api/handlers/handler.go`, `internal/api/handlers/oidc.go`, and the
`time.Parse(time.RFC3339Nano, ...)` calls in `internal/auth/middleware.go` and
`internal/notify/notify.go`. Note that `time.Parse(time.RFC3339Nano, ...)`
already accepts the fixed-width form, so the parsers would keep working.

**Fix the queries.** Leave the storage alone and make the few order-sensitive
queries compare in a way that matches time order — e.g. order on a derived
expression, or select the candidate rows and pick the true maximum in Go. This
is smaller but leaves the format a trap for the next query that forgets.

The first is the one to recommend: it fixes the trap once, at the source,
rather than leaving a rule that every future query has to remember.

## Open questions

1. Should the migration rewrite the existing rows, or should the new format
   apply only to rows written from now on? Rewriting is better — the two
   formats would otherwise coexist in the same column and the ordering would
   be wrong across the boundary. The migration has to work on both SQLite and
   Postgres, and it needs to convert the trimmed form back into the
   fixed-width one.
2. Should the API's JSON timestamps change shape? They are RFC3339 already and
   are parsed by clients, so the answer is probably no: the wire format can
   stay trimmed while the stored format becomes fixed width. The two are
   separate concerns, and only the stored one has to be ordered.
3. Is a `CHECK` constraint or a column comment worth adding so the next person
   does not reintroduce a trimmed timestamp?

## Notes from the codebase

- `internal/store/sqlstore/time.go` and `internal/store/time.go` are two
  copies of the same two helpers. The one in `sqlstore` is the one the store
  uses; the one in `store` is used by `internal/store/migrate.go` for the
  migration log. Both need changing together.
- `internal/store/migrate.go` writes a `nowString()` into the migration
  history table.
- The `Dialect` (`internal/store/dialect.go`) only rewrites `?` to `$n`, so
  any SQL fix has to work unchanged on SQLite and Postgres. That is the main
  reason to fix the format rather than the queries.
- `internal/model/model.go` documents the convention: "Timestamps are
  RFC3339Nano strings in UTC so both SQLite and Postgres can store them as
  plain TEXT." That comment needs updating if the format changes.
- The cursor pagination is in `internal/store/sqlstore/store.go`,
  `ListItems`: `sortExpression`, `encodeCursor`, `decodeCursor` and
  `cursorValue`.
