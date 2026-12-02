# internal/metadata

Enriches saved URLs with title, description, thumbnail, site name, suggested
media type, embed URL and the extraction `source`. No API keys required.

- `fetcher.go` — `Fetcher` interface and hardened `HTTPFetcher`: validates the
  URL, applies a configurable timeout, tries YouTube oEmbed for YouTube URLs and
  merges its title/thumbnail with page data, decodes the response charset,
  enforces HTML/text content types, caps the body at `MetadataMaxBodyBytes`,
  resolves relative URLs against the final post-redirect URL, limits redirects
  to 3 (re-validating each hop) via `checkRedirect`, and rejects pages with no
  title/description. `mergeMetadata()` gives provider fields precedence.
- `opengraph.go` — tokenizes HTML (`golang.org/x/net/html`) and extracts, in
  order: JSON-LD (`@graph` aware, type-ranked), OpenGraph, Twitter cards,
  standard meta tags, then `<title>`/`<h1>`/first long `<p>`; first duplicate
  wins, whitespace is collapsed and fields are length-capped. `<base href>` is
  honored for relative image/video URLs; `suggestType()` guesses
  `youtube_video`/`video`/`movie`/`book`/`article` from the hostname.
- `service.go` — `CachedFetcher` wraps any `Fetcher` with a TTL cache,
  singleflight coalescing and a concurrency semaphore. Errors are not cached.
  `New()` returns this wrapper around `HTTPFetcher`.
- `apply.go` — `Apply()` fills empty title/description/thumbnail (or replaces
  them under `overwrite`), always stores a fetched `site_name`/`embed_url`, and
  adopts `SuggestedType` while the item is still `other`. Shared by the HTTP
  metadata endpoint and `medialink re-enrich` so both behave identically.
- `errors.go` — sentinel errors (`ErrDisabled`, `ErrInvalidURL`, `ErrBlocked`,
  `ErrUnsupportedContent`, `ErrNoMetadata`, `ErrUpstream`, `ErrTimeout`) used by
  the API layer for status-code mapping.
- `youtube.go` — calls YouTube's public oEmbed endpoint; `videoID()` handles
  `watch?v=`, `youtu.be/`, `/embed/`, `/shorts/` and `/live/` URL shapes.
- `ssrf.go` — `validatePublicURL` allows http(s) only, no credentials, ports
  80/443 only, resolves DNS and rejects non-public IPs (loopback, private,
  link-local, multicast, CGNAT, IPv6 ULA); `publicDialControl` re-checks the
  dial target at connect time to prevent DNS rebinding.
- Tests: `opengraph_test.go`, `ssrf_test.go`.

Fetching is gated by `MEDIALINK_METADATA_FETCH_ENABLED`; on-create enrichment is
opt-in via `MEDIALINK_METADATA_FETCH_ON_CREATE` (handled in `api/handlers`).

Temporary files go under `/tmp/media-link/` — see the root `AGENT.md`.
