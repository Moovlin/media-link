# internal/metadata

Enriches saved URLs with title, description, thumbnail, site name, suggested
media type and embed URL. No API keys required.

- `fetcher.go` — `Fetcher` interface and hardened `HTTPFetcher`: validates the
  URL, applies a configurable timeout, tries YouTube oEmbed first for YouTube
  URLs (falls back to page parsing), enforces HTML/text content types, caps the
  body at `MetadataMaxBodyBytes`, limits redirects to 3 (re-validating each hop)
  via `checkRedirect`, and rejects pages with no title/description.
- `opengraph.go` — tokenizes HTML (`golang.org/x/net/html`) and extracts
  OpenGraph/Twitter-card `<meta>` tags plus `<title>`; resolves relative image/
  video URLs; `suggestType()` guesses `youtube_video`/`video`/`movie`/`book`/
  `article` from the hostname.
- `youtube.go` — calls YouTube's public oEmbed endpoint; `videoID()` handles
  `watch?v=`, `youtu.be/`, `/embed/`, `/shorts/` and `/live/` URL shapes.
- `ssrf.go` — `validatePublicURL` allows http(s) only, no credentials, ports
  80/443 only, resolves DNS and rejects non-public IPs (loopback, private,
  link-local, multicast, CGNAT, IPv6 ULA); `publicDialControl` re-checks the
  dial target at connect time to prevent DNS rebinding.
- Tests: `opengraph_test.go`, `ssrf_test.go`.

Fetching is gated by `MEDIALINK_METADATA_FETCH_ENABLED`; on-create enrichment is
opt-in via `MEDIALINK_METADATA_FETCH_ON_CREATE` (handled in `api/handlers`).
