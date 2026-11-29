# Private feed scraping

**Window:** Medium term

## Goal

Subscribe to feeds that require authentication — the ones behind a login, a
paywall, or a private URL.

## Feasibility

The question is really about what kind of authentication. The tiers differ
sharply:

| Tier | Example | Feasible? | Notes |
|---|---|---|---|
| URL-embedded credentials | `https://user:pass@host/feed.xml` | Yes | Trivial, but the credentials end up in logs |
| HTTP basic auth | `Authorization: Basic …` | Yes | One header per feed request |
| Bearer / API key | `Authorization: Bearer …` | Yes | One header per feed request |
| Custom auth header | `X-API-Key: …` | Yes | One header per feed request |
| Cookie session | `Cookie: session=…` | Awkward | Works, but the cookie expires and must be refreshed |
| Interactive login (OAuth device flow) | Google, Twitter | Possible | Token refresh and per-provider code |
| JavaScript-rendered page | Anything behind a SPA | No, not by fetching | Needs a headless browser |

**Recommendation:** implement the first three tiers — per-feed auth headers
plus basic auth — and store the credentials encrypted at rest with a key from
the environment. Never render the full credential back to the UI; the tag
management page shows "configured / not configured" only.

For anything requiring a login flow or JavaScript rendering, the honest answer
is to use a bridge rather than to scrape: a self-hosted miniflux/FreshRSS
instance, Feed43, or a dedicated service that exposes the private feed as a
public RSS URL. Media Link then subscribes to the bridge like any other feed.

## Shape

`feeds` gains `auth_type` (`none` / `basic` / `bearer` / `header`) and
`auth_secret` (encrypted). The feed fetcher applies the right header per
feed. The key comes from an env var (`MEDIALINK_FEED_SECRET_KEY`), and the
encryption must use an authenticated mode (AES-GCM), not a bare cipher.

## Open questions

- Where does the encryption key live — env var, or a file in the data volume?
- Is per-feed credential storage acceptable, or should the app support shared
  credential profiles ("my Google feed", "my work feed")?
- Should the UI ever allow editing a credential after it is set, or only
  replacing it wholesale?
