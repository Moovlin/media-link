# Multi-tenant product

**Window:** Long term
**Rough size:** several weeks, phased; only worth starting once hosting is the plan

## Goal

Turn Media Link from one operator's library into a product where many
customers each get their own library out of one deployment: separate data,
separate members, separate quotas, and a signup that costs a database row
rather than a server.

The hard part is not the signup form. It is that there is currently no tenant
concept anywhere in the code, and several schemas actively prevent one from
being added safely. That is what this note is about.

## The gap

`grep -rn "tenant\|owner_id\|user_id\|account_id\|workspace\|organization"`
over every `.go` and `.sql` file returns nothing. There is one library, one
set of tags, one queue, one feed list, and one change token.

What that means concretely:

- `auth.Principal` (`internal/auth/principal.go:9`) carries `ID`, `Subject`,
  `Source` and `Scopes`. `Subject` is a display value; nothing keys off it.
- Every `store.Store` method (`internal/store/store.go`) takes no tenant
  parameter. `GetItem(ctx, id)` looks up by ID alone
  (`internal/store/sqlstore/store.go:269`), `ListItems` has no owner predicate,
  `Stats` counts the whole library, `ItemExistsByURL` dedupes globally.
- Three schemas would break the moment a second customer exists:
  - `tags.name` is `UNIQUE` globally
    (`migrations/postgres/0001_init.up.sql:25`). Two customers both tagging
    "sci-fi" collide, and the `ON CONFLICT(name) DO UPDATE`
    in `ensureTagIDs` (`internal/store/sqlstore/store.go:153`, conflict clause
    at `:161`) makes customer B's item silently attach customer A's tag row.
    That is a cross-tenant leak on day one, not a scaling problem later.
  - `feeds.url` is `UNIQUE` globally
    (`migrations/postgres/0004_feeds.up.sql:7`), so customer B cannot
    subscribe to a URL customer A already has.
  - `media_items.url` has no unique constraint, but `ItemExistsByURL`
    (`internal/store/sqlstore/store.go:1891`) checks the whole table, so
    customer B's feed poller skips every entry customer A already saved.
- `ChangeToken` (`internal/store/sqlstore/store.go:945`) is global by design —
  the comment in `internal/api/handlers/changes.go:20` says so. With many
  tenants, one busy tenant's writes make every other tenant's browser refetch
  on every poll.
- Timestamps are `TEXT` written with `time.RFC3339Nano`, and
  `docs/ideas/medium-term/timestamp-ordering.md` already documents the
  resulting ordering bug: the format trims trailing zeros, so `...00Z` sorts
  after `...00.5Z`. Fix that before there are customers, not after.
- Migrations are numbered embedded files applied once by `store.Migrate`
  (`internal/store/migrate.go:19`). Adding a tenant column to eight tables
  means a new migration for both dialects plus a backfill of existing rows
  into a single tenant account.

## Isolation: the one axis that decides the rest

Separate Postgres users on shared tables is not isolation. It is a login
boundary, and the application bypasses it anyway by using one shared
connection pool. A query that forgets its tenant predicate leaks regardless of
which role ran it. Only two shapes are credible.

### Option A: one database per customer

Genuine, physically provable separation. A customer can be handed `psql`
credentials and reach nothing of anyone else's, and a bad migration or a
`DROP TABLE` in one database cannot touch another.

The cost is operational and grows linearly: migrations fan out across N
databases, connection pools multiply, backups multiply, and "which customer is
on which version" becomes a question you have to be able to answer.

### Option B: one database, a tenant column, Postgres Row-Level Security

Cheapest by a wide margin. RLS is enforced by the database rather than the
application: even if a Go query forgets `WHERE tenant_id = ?`, Postgres
refuses to return the row. You `SET LOCAL app.tenant_id` once per transaction
and every statement is filtered.

RLS has real costs, and they are the kind that fail quietly:

- Table owners bypass RLS unless `FORCE ROW LEVEL SECURITY` is set. A policy
  that looks correct and does nothing is the default state.
- Connection pooling defeats a session-level `SET`. The setting has to be
  applied on every checkout, inside an explicit transaction. `sqlstore`
  currently issues 44 direct `s.db.QueryContext` / `QueryRowContext` /
  `ExecContext` calls outside any transaction, plus eight separate `BeginTx`
  blocks, so every one of those call sites has to move inside a tenant-scoped
  transaction wrapper.
- `pgbouncer` in transaction mode breaks `SET` unless it is `SET LOCAL` inside
  an explicit transaction.
- Getting it wrong is a silent wrong answer, not a loud error.

### Recommendation

Postgres with RLS on one shared cluster, mapped to the stated requirements:

- **Cost** — one database. Marginal cost per customer is a few megabytes.
- **Isolation** — stronger than per-role, because it is enforced by the
  database and survives application bugs.
- **Fast startup** — a new tenant is a row insert. No container, no database
  creation, no migration fan-out.
- **Data separation** — expressed in the schema, testable in isolation, and
  auditable with `SELECT * FROM pg_policies`.
- **"Pay more for less work"** — managed Postgres takes backups,
  point-in-time recovery and patching off the table.

What it gives up: per-customer database credentials, and physical separation
that is trivial to demonstrate. That is the right trade for individuals.
Revisit it if enterprise or compliance customers appear.

### The middle ground worth building

Shared Postgres with RLS, but keep the tenant boundary structurally visible in
the application so a customer can later be lifted into their own database as a
config change rather than a rewrite:

- Every `store.Store` method takes a `tenantID` and the SQL always filters on
  it.
- RLS then acts as a second, independent layer.

Remove the policy, give that customer their own database, and the application
code does not change. The belt is the part that keeps working when the
suspenders have a bug.

## Tenant identity and the store layer

### Identity

`Principal` needs a stable tenant identifier, and the tenant key must be the
IdP `sub` — the only immutable claim.

`internal/api/handlers/oidc.go:100` currently sets the session subject to the
email address in preference to `claims.Subject` (`:102`, and again from
userinfo at `:110`). Email is a bad tenant key because it changes. `Subject`
stays, for display, and the identity keying moves to `sub`.

Two tables:

```sql
tenants (id uuid PRIMARY KEY, slug text UNIQUE NOT NULL, name text NOT NULL,
         plan text NOT NULL DEFAULT 'free', created_at timestamptz NOT NULL);

tenant_members (tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
                subject text NOT NULL,          -- the IdP `sub` claim
                role text NOT NULL DEFAULT 'owner',
                created_at timestamptz NOT NULL,
                PRIMARY KEY (tenant_id, subject));
```

Sign-in resolves `sub` to a tenant through `tenant_members`. Multiple members
per tenant is a first-class case, not a later addition. `Principal` gains
`TenantID string`.

Display name and email belong in a separate profile column or table, keyed by
`subject`, so a customer can change their email without changing which tenant
they reach.

### The store layer

This is the bulk of the work, and it is mechanical in a way that is good: it
is a compile-time check that no call site was missed.

Every method in `internal/store/store.go` gains a tenant parameter:

- `GetItem(ctx, tenantID, id)` → `WHERE tenant_id = ? AND id = ?`.
- `ListItems(ctx, tenantID, filter)` → tenant predicate plus the existing
  filters.
- `Stats(ctx, tenantID)` → every count and GROUP BY scoped
  (`internal/store/sqlstore/store.go:849`).
- `SuggestTags(ctx, tenantID, item)` → the three candidate queries scoped.
- `ItemExistsByURL(ctx, tenantID, url)`.
- `ChangeToken(ctx, tenantID)`.
- `ListTags`, `CountItemsByTag`, `NewestItemByTag`, the queue methods, the
  feed methods, the token and session methods — all of them.

### Schema and migration changes

`media_items`, `tags`, `media_tags`, `feeds`, `feed_items`, `queue_entries`,
`api_tokens` and `sessions` all gain `tenant_id uuid NOT NULL`.
(`media_tags` and `feed_items` could derive it through their foreign keys, but
carrying the column makes the RLS policy on each table a one-liner instead of
a subquery.)

Then:

- `tags.name` `UNIQUE` → `UNIQUE (tenant_id, name)`.
- `feeds.url` `UNIQUE` → `UNIQUE (tenant_id, url)`.
- `api_tokens.token_hash` stays globally unique — a token hash is a bearer
  credential, and it should identify exactly one row.
- Every index gains `tenant_id` as its leading column. Composite index
  selectivity depends on the leftmost prefix; an index on `(created_at DESC)`
  that is not prefixed with `tenant_id` stops being useful the moment more
  than one tenant's rows are in the table.
- One RLS policy per table:
  `USING (tenant_id = current_setting('app.tenant_id')::uuid)`, with
  `FORCE ROW LEVEL SECURITY` on each table.
- Backfill existing rows into tenant #1.

### SQLite

SQLite and multi-tenancy do not mix: it has no RLS, so row-level separation
there means either one database file per tenant or application filtering only.
Recommendation: the hosted product is Postgres-only. `MEDIALINK_DB_DRIVER=sqlite`
stays for self-hosting — it is the right default for one person running it at
home — and the single binary keeps serving both.

That split also unlocks Postgres-specific work (RLS, `tsvector`, `JSONB`)
without paying for it twice in a dialect branch. Enforce the split in
configuration: `Config.Validate` (`internal/config/config.go:203`) already
switches on `DBDriver` and is the natural place to refuse SQLite when
multi-tenancy is enabled.

## Auth: one app, one multi-tenant IdP

The instinct of "a single IdP with many instances behind it" is right; the word
is wrong. This is one multi-tenant application with one IdP — one deployment
(or a few replicas behind a load balancer) and one identity provider. There is
no per-customer IdP to run.

The real decision is which IdP, and it is a build-versus-buy decision:

| Option | Kind | Trade |
|---|---|---|
| Auth0 / Clerk / WorkOS | managed | near-zero ops, social logins included, priced per MAU |
| Zitadel / Keycloak / Pocket ID | self-hosted | full control, you run and HA it |
| Supabase Auth | managed | near-zero ops, bundled if Supabase is the database |

Media Link already has Pocket ID working, and `internal/oidc/client.go` is a
proper OIDC relying party: authorization-code flow with PKCE (`:116`,
`code_challenge` at `:132`), nonce verification (`:131`, `ErrNonceMismatch` at
`:30`), and ID token verification.

That is the whole answer to "how hard is Google, Apple and Facebook": Pocket ID
supports OIDC upstream providers, including all three, so it is configuration
in the IdP, not code in Media Link. `internal/oidc/client.go` does not change
at all — which is the payoff of it being provider-agnostic.

Doing it natively would mean implementing each provider's token exchange,
handling Google's `hd` claim for workspace restriction, passing consent-screen
verification, and writing a second identity-linking path — days per provider,
and Apple additionally needs a $99/yr Apple Developer membership and domain
verification, while Facebook needs App Review for anything past basic profile
access. Recommendation: keep the OIDC RP in Media Link, put social login in the
IdP.

### Account linking

Signing in with Google and then with a passkey produces two `sub` values for
one human. `tenant_members` keyed on `subject` then treats them as members of
two tenants, or as two members of one, depending on how the row is written —
either way it is wrong.

Three options:

- Key on email. Simplest, but email is not guaranteed stable, and
  `email_verified` has to be honoured or the key is spoofable.
- Key on `sub` and let the IdP link accounts. Pocket ID does this when the
  email matches.
- An explicit link-account flow. Most work; most correct.

Recommendation: `sub` as the key, IdP-side linking as the mechanism, and an
explicit flow only if customers start hitting the case in numbers.

## Hosting

Ranked, with the recommendation first.

**Managed PaaS (Fly.io, Render, Railway) plus managed Postgres (Neon, RDS,
Supabase).** No server hardening, no SSH, no OS patching, no firewall rules;
TLS terminates at the edge and the Cloudflare Tunnel disappears. Roughly
$5–20/month for the service and $20–70/month for managed Postgres with
backups. More than a VPS, dramatically less work. One thing has to be checked
first: the app makes outbound requests (metadata, feeds), so the platform must
allow egress — Fly and Render do; generic serverless platforms do not suit this
application at all. This is the recommendation. It is runnable with
`fly deploy` and a `DATABASE_URL`.

**Managed VPS (Hetzner, DigitalOcean, Vultr) plus the existing Docker
Compose.** `compose.yaml` works as-is, but you then own OS patching, Docker
daemon updates, TLS (use Caddy in front), backups, monitoring, and the tunnel's
availability story. The `cloudflared` service (`compose.yaml:75`) is a single
instance, so it is not highly available: if it dies the product is down, and
HA needs at least two. Running Postgres on the same host means owning backups
and point-in-time recovery; running only the app on the VPS and pointing it at
managed Postgres is the better split.

**Kubernetes.** No. Enormous overhead for a single Go binary and one Postgres.

**Serverless / per-request.** Wrong shape. There is a background poller
(`internal/feed/poller.go:42`), a notifier (`internal/notify/notify.go`), a 24h
session cookie, and long-lived database connections.

**A VM or container per customer.** That is the thing this design exists to
avoid; see the next section.

Whatever the platform, two changes are prerequisites for more than one replica:
`compose.yaml` uses fixed `container_name` values (`:9`, `:55`, `:77`), and the
tunnel is single-instance. The application itself is stateless — sessions and
items are both in Postgres — so horizontal scaling is straightforward once
nothing depends on a local volume.

## Containers per customer

The reasoning behind the question is sound: people want fast signup, real
isolation, and a known cost. But a container per customer is the wrong shape
for this product, for four reasons.

- **Cold start.** A container per customer means creating one at signup. Even
  a tiny Go binary on a warm node takes seconds to pull and boot. With RLS and
  a shared database, a new customer is a row insert and their first request is
  served immediately.
- **Cost.** A hundred customers who each open the app once a month means a
  hundred idle containers, all of them billed.
- **The isolation is weaker than it looks.** A container per customer runs the
  same binary. A query-builder bug that drops the tenant filter affects every
  container equally. You would still need application-level isolation inside
  each container, which is the same work as RLS minus the database enforcement.
- **Operations.** An orchestrator, image lifecycle management, per-tenant
  secrets and environment, health checks, and rolling restarts across N
  containers.

There is a case where it makes sense: a customer whose data volume is large
enough to need dedicated hardware (millions of items), or a "bring your own
resource" tier. That is a future tier, not the default.

If per-container isolation is chosen anyway, the fast-startup requirement points
at four things, and the codebase already does one of them: a pre-pulled image on
every node; an image small enough to start in milliseconds (the current
distroless static build is around 20MB — good); health-check-gated traffic, which
`/readyz` (`internal/api/server.go:51`) already implements correctly by pinging
the database; and a per-container connection-pool cap so a thundering herd
cannot exhaust Postgres.

## Feed credentials

`docs/ideas/medium-term/private-feed-scraping.md` already lays out the tiers and
its table is accurate. Multi-tenancy adds three things to it.

**Storage.** Per-feed columns on `feeds`:

```sql
auth_type        TEXT NOT NULL DEFAULT 'none',  -- none | basic | bearer | header
auth_secret      BYTEA,                         -- nonce || ciphertext || tag
auth_header_name TEXT                          -- for auth_type = 'header'
```

**Key management.** The key must come from somewhere the operator cannot
casually read and the application can. An env var
(`MEDIALINK_FEED_SECRET_KEY`) is the simplest and `.env.example:56` already
sets the precedent with `POCKETID_ENCRYPTION_KEY`. KMS envelope encryption
(AWS or GCP) is better on a PaaS: rotation without downtime, and the key never
sits in the process environment. A key per tenant — derive each feed's DEK from
a master key and the tenant ID via HKDF — bounds the blast radius of one
compromised key and makes "delete this customer's data" a key-deletion rather
than a sweep.

**Liability.** This is the part that changes with a paying customer. A customer
putting their account credentials into your product means a leak is their
account, not their reading list. So:

- Never log the secret, at any level including debug. Audit every log line that
  touches a feed.
- Never return the secret to the UI. "Configured / not configured" is the whole
  surface.
- Consider making credential storage opt-in per tenant (a paid tier), which
  shrinks the surface that holds secrets.
- Do not support cookie sessions (tier 5 in the existing doc). Owning cookie
  expiry and refresh means owning the failure mode where a customer's feed
  silently stops, and that is a support burden with no upside.

**A real leak path to fix.** The credential must be applied after SSRF
validation and must never be sent to a redirect target.
`internal/feed/fetch.go:58` sets `client.CheckRedirect = netguard.CheckRedirect(3, netguard.AllowAnyPort)`,
which revalidates the URL on each hop. Go's `net/http` strips `Authorization`
on a cross-host redirect automatically, but it forwards other custom headers —
so an `X-API-Key` header would leak to a redirect target on a different host.
Fix: set the credential header inside a `RoundTripper` that checks the request
host against the feed host, or delete the header in `CheckRedirect` when the
host does not match.

## Full-text search

Postgres full-text search is a column and an index, not an architecture change,
so adding it later is cheap *provided* the hosted product is already on
Postgres. The expensive-to-change-later items are smaller and less obvious.

**Do now**, because they are migrations later:

- Store timestamps as native Postgres types. `TIMESTAMPTZ`, not `TEXT`. A
  `tsvector` ranking that decays by recency needs a real timestamp, and today
  `Stats` builds the cutoff in Go with `timeString(now.AddDate(0, 0, -7))`
  (`internal/store/sqlstore/store.go:885`).
- Use `JSONB` for `metadata`, not `TEXT`. It is
  `metadata TEXT NOT NULL DEFAULT '{}'` today
  (`migrations/postgres/0001_init.up.sql:11`), parsed in Go by `decodeMetadata`
  (`internal/store/sqlstore/store.go:86`). The comment in
  `addTypeHostCandidates` (`:1333`) explains the channel comparison happens in
  Go because "Postgres has no json_extract" — that is wrong, Postgres has
  `jsonb_extract_path_text`. The current query runs a `LIKE` over raw JSON text
  and re-checks with `strings.EqualFold` in the row loop
  (the `LIKE` arm at `:1389`, the re-check below it) purely as a workaround.
  `JSONB` makes the channel query a `->>` comparison, makes `metadata` GIN
  indexable, and lets `metadata->>'site_name'` be indexed directly. The
  dialect branch is small but not zero: the `?` JSON operator collides with the
  `?` placeholder syntax `database/sql` rewrites to `$n`, so reach keys with
  `->`/`->>` or `jsonb_exists` rather than the `?` operator.
- Decide the search scope now: title, description, notes, tags, and later
  full-text content. Extracted article bodies belong in their own table, never
  on `media_items`.
- Keep the `q` filter parameter's meaning stable. `ListItems` currently runs
  `LIKE '%query%'` across four columns
  (`internal/store/sqlstore/store.go:468`). When FTS lands, `q` stays the
  parameter name and only the implementation changes, so the UI and API clients
  keep working.

**Do later**, once there is something to search:

```sql
ALTER TABLE media_items ADD COLUMN search_vector tsvector
  GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce(title, '')), 'A') ||
    setweight(to_tsvector('english', coalesce(description, '')), 'B') ||
    setweight(to_tsvector('english', coalesce(notes, '')), 'C')
  ) STORED;

CREATE INDEX idx_media_items_search ON media_items USING GIN (search_vector);
```

RLS does not interfere: policies are applied before the scan, so the GIN index
still does its job.

### The million-item cliff is not search

FTS handles a million rows without effort. At a million items the first real
performance problem is elsewhere:

- The `SuggestTags` candidate queries
  (`typeHostCandidateQuery` `internal/store/sqlstore/store.go:1295`,
  `coTagCandidateQuery` `:1474`, `textCandidateQuery` `:1536`). Two of the
  three filter with a leading-wildcard `LIKE` over non-indexed columns (the
  host arm at `:1345`, the metadata arm at `:1389`, the text arm at `:1558`),
  and a leading wildcard cannot use a B-tree index, so each is a sequential
  scan. The third, the co-tag query, is a `DISTINCT` join over `media_tags`.
  All three then sort the matched set by `updated_at` and take `LIMIT 500`.
- `ChangeToken` (`:945`) runs six aggregates, including
  `COUNT(*) FROM media_items`, and is polled every few seconds by every open
  tab. At a million items that is a full index scan per poll per tab.

Fix `ChangeToken` now: a monotonic counter incremented by triggers makes it an
O(1) read per tenant instead of six aggregate scans. That is the first cliff,
and it has nothing to do with search.

## Full-text content extraction

Mostly a question of storage shape and who does the work.

**A separate table, not a column:**

```sql
CREATE TABLE item_contents (
  item_id      text PRIMARY KEY REFERENCES media_items(id) ON DELETE CASCADE,
  tenant_id    uuid NOT NULL,
  content      text NOT NULL,
  html         text,
  word_count   integer,
  lang         text,
  extractor    text NOT NULL,
  extracted_at timestamptz NOT NULL
);
```

Reasons: the row is large (articles run 5–50KB) and should not bloat
`media_items`, which every list query touches; extraction can be re-run with a
better extractor, which a separate table makes a re-populate rather than a
migration; and a FTS index over a large text column slows GIN builds and
vacuums on the main table.

**Decide now so it is not a migration later:**

- Include `extractor` and `extracted_at` from the first version.
- Make it asynchronous. Metadata fetch is optional and synchronous
  (`METADATA_FETCH_ON_CREATE`, default false —
  `internal/config/config.go:101`) and already has a TTL cache, a singleflight
  group and a concurrency semaphore (`internal/metadata/service.go:29`).
  Full-text extraction is far heavier than an OpenGraph scrape, so it belongs in
  a job table (`extraction_jobs (item_id, attempts, next_attempt_at)`) polled by
  a worker, or as an extension of the existing poller. Item creation must never
  block on a ten-second page fetch.
- Size it. 1M items × ~20KB average is about 20GB of article text. That number
  is the main reason per-customer SQLite is untenable and shared Postgres is
  fine.
- Copyright is a genuine commercial consideration, not a technical one.
  Storing a link and metadata is a different act from storing the article body.
  That may be a reason to keep full-text extraction out of the paid product, or
  to make it an explicitly opt-in, local-only feature. Note that feed entries
  already deliver publisher-provided text: `internal/feed/parse.go` puts the
  RSS `description` and Atom `content` into `Entry.Summary` (`:158`, `:233`),
  truncated to `maxSummaryChars = 20000` (`:39`), and the poller stores that as
  `Item.Description` (`internal/feed/poller.go:228`). Feed-sourced items
  therefore already carry whatever body the publisher distributed, which is the
  legally cleaner position.
- Keep the SSRF guard. `netguard` (DNS resolution plus a dial-time
  `PublicDialControl` plus redirect re-validation) is exactly right, and
  `internal/feed/fetch.go:40` is the pattern to copy. Extraction means fetching
  arbitrary pages derived from customer input at scale, which makes the service
  a better target for SSRF attacks against its own network. Also note that the
  metadata rate limit is per-principal, not per-tenant, and does not cover the
  feed path at all (`internal/api/handlers/metadata.go:69`), so per-tenant fetch
  limits have to be added deliberately rather than assumed to exist.

## Ordered work plan

**Phase 1 — foundations, before a single paying customer.**

1. Fixed-width timestamps, per `docs/ideas/medium-term/timestamp-ordering.md`.
   Cheap now, expensive later.
2. `metadata` → `JSONB`, `created_at`/`updated_at` → `TIMESTAMPTZ`. Postgres
   for the hosted build; SQLite stays for self-hosting.
3. Replace the `ChangeToken` aggregates with a monotonic counter. This is the
   million-item cliff.
4. Add `tenants` and `tenant_members`, and `TenantID` on `Principal`. Key on
   the IdP `sub`, not email.
5. Add `tenant_id` to every data table, scope every `Store` method, add
   composite indexes, backfill to tenant #1.

**Phase 2 — isolation.**

6. RLS policies on every table, `FORCE ROW LEVEL SECURITY`, and
   `SET LOCAL app.tenant_id` in a transaction wrapper around every store
   operation. Both layers correct: belt and suspenders.
7. Per-tenant resource limits: fetch rate, item count, storage quota.

**Phase 3 — product surface.**

8. Social sign-in through the IdP. Pocket ID already supports Google, Apple
   and Facebook as upstream providers; this is configuration.
9. Account linking for multiple `sub` values per person.
10. Billing (Stripe) → `tenants.plan` → limits.
11. Feed credentials: AES-GCM, KMS-wrapped key, opt-in per tenant, plus the
    redirect-header-leak fix.

**Phase 4 — later.**

12. FTS via `tsvector` and a GIN index, keeping `q` as the parameter name.
13. Async full-text extraction, optional and possibly local-only.

Deferred indefinitely: per-customer containers, Kubernetes, multi-region.

## Pushback on the original framing

**"I don't think it makes sense to run each instance on a separate server."**
Correct, and it goes further than that: separate containers do not make sense
either. The original instinct — shared Postgres with per-container users — was
circling the right answer and stopped one step short of the part that actually
delivers isolation. A per-container user and password gives a login boundary
that the application immediately bypasses with a shared connection pool. RLS is
the piece that holds when the query is wrong.

**"SQLite probably isn't the best bet."** Right, and the million-item argument
is only half of it. The other half is that SQLite has no RLS, so SQLite makes
tenant separation strictly weaker — the same application-level filtering would
be the only defence. Keep SQLite for self-hosting, and enforce the difference
in configuration rather than in documentation: refuse
`MEDIALINK_DB_DRIVER=sqlite` when multi-tenancy is enabled.

## Open questions

- Does the paid product require Postgres-only, or is a SQLite-backed
  single-tenant install still a supported product for people who want to
  self-host? The code supports both today; the decision is about which one is
  sold and which one is "bring your own".
- Per-customer database credentials: worth offering to any tier, or only to a
  compliance tier that does not exist yet?
- Does a tenant have exactly one owner, or are roles needed on day one
  (`tenant_members.role`)? Anything beyond "owner" is product design, not
  isolation.
- Do members share one library, or does a tenant contain per-member libraries?
  Everything above assumes one library per tenant, which is the simpler and
  cheaper model, but it makes a "shared household" account a different product.
- Is full-text extraction in the paid product at all, given the copyright
  position? If not, is it a local-only feature, which means SQLite grows a
  feature the hosted build does not have?
- Which IdP: keep Pocket ID self-hosted, or move to a managed one for the
  hosted product? The OIDC RP does not care, so this can slip later than most
  of the other decisions.
- Is email a sufficient account-linking key until proven otherwise, or is
  explicit linking needed from the first release?

## Notes from the codebase

- `internal/auth/principal.go:9` — `Principal{ID, Subject, Source, Scopes}`.
  No tenant field. `internal/auth` is the only place handlers learn who is
  calling.
- `internal/store/store.go` — the whole persistence contract, 43 methods,
  none of which takes a tenant. The `ErrNotFound` / `ErrDuplicate` sentinels at
  `:131` and `:134` are what a scoped lookup must keep returning.
- `internal/store/sqlstore/store.go:269` — `GetItem` selects by `i.id` alone.
- `internal/store/sqlstore/store.go:448` — `ListItems`; the text filter is the
  four-column `LIKE` at `:468`.
- `internal/store/sqlstore/store.go:849` — `Stats`; bare `COUNT(*)` over
  `media_items` at `:856`, `tags` at `:859`, plus two `GROUP BY` queries and
  the seven-day/thirty-day cutoffs at `:885` and `:890`.
- `internal/store/sqlstore/store.go:919` — `changeTokenQuery`: six aggregates.
  `:945` — `ChangeToken`, which formats them into the opaque token.
- `internal/store/sqlstore/store.go:153` — `ensureTagIDs`; the
  `ON CONFLICT(name) DO UPDATE SET name = excluded.name` at `:161` is the
  cross-tenant tag merge. The same clause appears again for explicit tag
  creation at `:663`.
- `internal/store/sqlstore/store.go:1891` — `ItemExistsByURL`, the global
  dedupe.
- `internal/store/sqlstore/store.go:86` — `decodeMetadata`, the Go-side JSON
  parse that `JSONB` would replace.
- `internal/store/sqlstore/store.go:1295`, `:1474`, `:1536` — the
  `typeHostCandidateQuery`, `coTagCandidateQuery` and `textCandidateQuery`
  constants. They are package-level so a query-shape test can inspect them, so
  adding a tenant placeholder changes those tests too.
- `migrations/postgres/0001_init.up.sql:11` — `metadata TEXT NOT NULL DEFAULT '{}'`;
  `:25` — `tags.name TEXT NOT NULL UNIQUE`; `:13`/`:14` — `created_at` and
  `updated_at` as `TEXT`.
- `migrations/postgres/0004_feeds.up.sql:7` — `feeds.url TEXT NOT NULL UNIQUE`.
- `migrations/{postgres,sqlite}/` — six numbered migrations each, applied once
  by `store.Migrate` (`internal/store/migrate.go:19`). A tenant migration is
  `0007` in both directories.
- `internal/api/handlers/oidc.go:100` — the subject-selection block that prefers
  email over `claims.Subject`; `:119` writes it to `Session.Subject` while
  `:120` stores the real `sub` in `PrincipalID`. Splitting those two cleanly is
  the first tenant-identity change.
- `internal/oidc/client.go` — PKCE (`:116`, `code_challenge` at `:132`), nonce
  (`:131`) and `ErrNonceMismatch` (`:30`). Provider-agnostic; unchanged by any
  of this.
- `internal/api/handlers/changes.go:20` — "The token is global on purpose",
  the comment that has to go.
- `internal/api/server.go:51` — `/readyz` pings the database and returns 503
  when it fails. Already the right health check for gated traffic.
- `internal/config/config.go:203` — `Config.Validate` switching on `DBDriver`;
  the place to refuse SQLite when multi-tenancy is on. `:101` —
  `METADATA_FETCH_ON_CREATE` default false. `:150` —
  `METADATA_RATE_LIMIT_PER_MINUTE` default 30.
- `internal/api/handlers/metadata.go:69` — `allowFetch`, the rate limiter. It
  is keyed on `principal.ID`, falling back to `Subject`, and lives in one
  process's memory, so it is per-principal-per-replica, not per-tenant. The
  feed fetcher has no rate limit at all.
- `internal/metadata/service.go:29` — `CachedFetcher`: TTL cache, a
  singleflight group and a channel semaphore (`sem`, `:32`). The shape to copy
  for an extraction worker.
- `internal/feed/fetch.go:58` — `CheckRedirect = netguard.CheckRedirect(3, netguard.AllowAnyPort)`;
  `:40` onwards is the SSRF pattern (dial-time `Control` plus per-hop
  revalidation).
- `internal/feed/parse.go:114` — parses the Media RSS namespace
  (`http://search.yahoo.com/mrss/ content`) into `rssMedia`, used by
  `selectMedia` (`:289`) for the thumbnail and audio enclosure. It does *not*
  parse `content:encoded`; the body text that arrives today is the RSS
  `description` and Atom `content`, mapped to `Entry.Summary` at `:158`/`:233`
  and stored as `Item.Description` by `internal/feed/poller.go:228`.
- `compose.yaml:9`, `:55`, `:77` — fixed `container_name` values for
  `medialink`, `pocketid` and `cloudflared`; `:75` is the single-instance
  tunnel.
- `.env.example:56` — `POCKETID_ENCRYPTION_KEY`, the precedent for a
  `MEDIALINK_FEED_SECRET_KEY`.
- `Dockerfile` — multi-stage build into
  `gcr.io/distroless/static-debian12:nonroot`, `CGO_ENABLED=0`, roughly 20MB;
  the image is already the right shape for fast container startup.
