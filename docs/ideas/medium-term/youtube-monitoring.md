# YouTube playlist and channel monitoring

**Window:** Medium term

## Goal

Subscribe to a YouTube channel or playlist and have its new videos added
automatically.

## Shape

Two routes:

- **YouTube Data API** — the official route. Needs an API key, quota is
  finite, and it covers playlists properly. Cost: an API key and a quota
  budget.
- **YouTube's own RSS feeds** — `https://www.youtube.com/feeds/videos.xml?channel_id=…`
  and `…?playlist_id=…` need **no key** and no quota, and cover both channel
  uploads and playlist additions.

Recommendation: build on the RSS machinery from the feed-scraping idea and
treat YouTube as one more feed type. The `media_type` is then `youtube_video`
and the embed URL comes from the existing oEmbed fetcher.

That reuse is the argument for doing RSS first: YouTube monitoring becomes a
feed type rather than a new subsystem. The API key route can be added later
only if the RSS feed proves insufficient (it does not expose all playlist
metadata, for example).

## Notes from the codebase

- `internal/metadata/youtube.go` already extracts the video ID and builds
  `https://www.youtube.com/embed/<id>` for `embed_url`, so the watch-queue UI
  can embed a video with no new YouTube code.

## Open questions

- Per-channel vs per-playlist subscriptions, or both? (Both, but a playlist is
  itself a channel feed with a different URL parameter.)
- How are new videos tagged? By channel/playlist name, or by the uploader?
- Should a channel's older videos be backfilled on subscribe, or only new ones
  from that point on? (Recommend new only.)
