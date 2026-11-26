# Media Link — Web UI Plan

A plan for adding a **server-rendered web UI** to Media Link, complementing the existing JSON API. This is a separate doc from `PLAN.md` (which covers the API/backend); it focuses on the front-end layer, its integration with the API, and the deployment wiring.

## Context

Media Link is a pure-Go, single-binary CRUD app for storing links to arbitrary media (books, articles, movies, YouTube, podcasts, etc.). Relevant facts for the UI:

- The API is JSON only, under `/api/v1/*`, and every call requires `Authorization: Bearer <token>` (except `/healthz`, `/readyz`, `/version`).
- **No JS build step** is a deliberate design decision (one Go binary). `PLAN.md` already reserves `web/` for a later "server-rendered/htmx UI" included via `go:embed`.
- Runs in a **distroless nonroot** image on port 8080; assets should ride inside the binary, not the `/data` volume.
- Data model: `media_items` (title, url, media_type, status ∈ planned/in_progress/done/archived, rating 1–5|null, notes, description, thumbnail_url, metadata JSON, tags[]), `tags` (unique `name`, has `id`), `media_tags` join, `api_tokens`.
- Auth is a middleware chain over `auth.Principal`; handlers depend only on the principal in context and never on how it was obtained.

## Decisions

| Area | Decision |
|---|---|
| Rendering | Server-rendered Go (`html/template`) + **htmx** for partial updates + a little vanilla JS + **hand-written CSS**. No npm. |
| Assets | `//go:embed web/...` baked into the binary → no Dockerfile change, distroless-friendly. |
| Auth baseline | Token entered in a sign-in form, stored in `localStorage`, sent on every request. |
| Auth abstraction | UI depends only on `auth.Principal` (via `/me`), never on how it was obtained → **proxy/identity auth plugs in later with no UI changes**. |
| Scope | **MVP only.** |
| Base path | Optional `MEDIALINK_UI_BASE_PATH` (e.g. `/app`) for subpath deployments behind Cloudflare / oauth2-proxy. Empty by default (root). |
| Tag data | Add `tag_ids` to the item payload so the editor can link to existing tags. |

## Architecture

**Single binary, one origin.** The Go mux serves:

- `GET /` → the UI (rendered with `html/template`);
- `GET /static/*` → `http.FileServer` over the embedded assets;
- `GET /api/v1/*` → the existing JSON API (unchanged);
- `GET /healthz`, `/readyz`, `/version` → as-is.

When `MEDIALINK_UI_BASE_PATH` is set (e.g. `/app`), the UI shell, static assets, and API mux are all mounted under that prefix. When empty, everything serves at root (the common case for a plain `cloudflared` tunnel).

**Stack:** Go templates + htmx + vanilla JS + hand-written CSS. The client talks to the API via `fetch` to `/api/v1/*`.

### Suggested layout

```
web/
  templates/
    base.html
    index.html        # dashboard/list + filters
    item.html         # detail + editor
    tags.html
    stats.html
    session.html      # sign-in
  static/css/app.css
  static/js/app.js          # token session, filters, star rating, toasts
  static/js/api.js          # fetch helpers + auth header + base-path prefixing
```

Assets are embedded with `//go:embed web` and served via `http.FS` + `http.FileServer`.

## Auth — the abstraction that makes option 2 reusable

The key idea: **the UI never depends on *how* the principal was obtained.** It mirrors how the API handlers already depend only on `auth.Principal` in the request context.

Two tiny server endpoints do the work:

| Endpoint | Purpose | Works in both modes? |
|---|---|---|
| `GET /api/v1/version` (already public, returns `auth_strategies`) | Tells the UI whether to show a sign-in form | yes |
| `GET /api/v1/me` (new, authed) → `{subject, source, scopes}` | Returns "who am I" for the nav/header | yes |

- **Token mode (baseline):** `/version` shows token auth → UI renders a sign-in form. On submit the user's Bearer token is stored in `localStorage` and attached to every `/api/v1/*` fetch. `/me` validates/echoes it. If the token is stale, `/me` 401s and the UI shows an error.
- **Proxy/identity mode (future):** the sign-in form is hidden (no token to enter). `/me` returns the proxy `Remote-User` subject from the trusted header. **The UI code is identical — the only difference is that `/me` now yields a proxy principal instead of a token one.** No UI edits required.

So the sign-in form is gated on the `auth_strategies` field already returned by `/version`, and identity always comes from `/me`. That's the seam that makes option 2 a drop-in later.

### Base path (`MEDIALINK_UI_BASE_PATH`, optional)

Used when the app is deployed under a subpath (oauth2-proxy, subpath tunnel):

| Layer | Empty base path | With `/app` |
|---|---|---|
| UI shell | `GET /` | `GET /app/` |
| Static assets | `GET /static/*` | `GET /app/static/*` |
| API | `GET /api/v1/*` | `GET /app/api/v1/*` |

- **Server:** the root mux mounts the UI shell, the static `FileServer`, and the API under the prefix when the flag is set.
- **Client:** `api.js` reads `ui_base_path` (exposed on the already-public `/version` response) and prefixes every API call; static assets are referenced with absolute `/static/...` paths so they load at any base path.
- **Common case:** a plain `cloudflared` tunnel mapping an exact host needs no flag — root works out of the box. The flag only kicks in for subpath proxies.

## Server-side changes (small)

1. **Add `GET /api/v1/me`** → `{subject, source, scopes}` (authenticated). This is the one real new endpoint.
2. **Add `tag_ids []string` to the item payload.** Items return `tags: []string` (names), but the editor benefits from the resolved `tag_ids` (there's a `media_tags` join keyed by `tag_id`, but nothing surfaces it). Requires a small SELECT change in both the SQLite and Postgres stores.
   - The existing `tags: []string` names stay for backwards compatibility.
   - **MVP fallback** (if the store change is deferred): the existing `PATCH` flow auto-creates tags from free names, so tag *editing* still works — you just won't link to pre-existing tags by ID. Recommend adding `tag_ids` since it makes the editor much better and it's a one-line-per-dialect addition.
3. **Expose `ui_base_path` on `/version`** (already public, non-sensitive) so the client can prefix API calls.

## MVP feature set

1. **Sign-in** (token form, gated on `/version` `auth_strategies`).
2. **Dashboard / list** with server-side filters: `q`, type, tag, status select, collapsible panel with type, rating range and sort, cursor pagination, tag chips.
3. **Item detail + editor** (title, url, media_type, status, rating star, notes, description, tags, metadata); "fetch metadata" button.
4. **Tags** management (create/rename/delete), shown inline on the list.
5. **Stats** page (counts by type/status/tag, avg rating, recent additions).

## Build order

1. **Scaffold** `web/`, `//go:embed`, root-mux mounts (root + optional base path), blank shell; add `GET /me` + `ui_base_path` on `/version`.
2. **Auth:** sign-in form + `localStorage` token + `api.js` header wiring; wire `/me` into nav.
3. **List + filters + cursor pagination.**
4. **Item detail + editor** (with `tag_ids`).
5. **Tags management.**
6. **Metadata enrich action + thumbnail/description display.**
7. **Stats page.**
8. **Polish + tests** (`GET /` → 200 HTML, `/static/app.css` served, `/me` 401-without-token → principal-with-token; the API CRUD/filters/stats tests are already covered).

## Deployment

- Same container, same port 8080 — no new ports.
- `go:embed` → no Dockerfile change; assets ride in the binary (distroless-friendly, nonroot).
- Ensure `web/` is **not** in `.dockerignore` (it's read at build time by `go:embed`).
- Optional `MEDIALINK_UI_BASE_PATH` for subpath proxies; empty by default.

## Testing

- Existing API tests are unaffected.
- Add: `GET /` returns 200 HTML; `/static/app.css` served; `/me` 401 without a token, principal with a token; base-path routing (when set).
- htmx requests (POST /items then GET list) are already covered by the API tests.
