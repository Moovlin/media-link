package feed

import (
	"context"
	"fmt"
	"log/slog"
	"net/url"
	"strings"
	"time"

	"github.com/media-link/media-link/internal/config"
	"github.com/media-link/media-link/internal/model"
	"github.com/media-link/media-link/internal/store"
)

// Poller fetches the subscribed feeds and turns new entries into items. It is
// the only writer in the app that acts without a request, so every dedupe rule
// that keeps a poll idempotent lives here.
type Poller struct {
	store   store.Store
	fetcher Fetcher
	cfg     *config.Config
	logger  *slog.Logger
	now     func() time.Time
}

// New creates a Poller.
func New(st store.Store, fetcher Fetcher, cfg *config.Config, logger *slog.Logger) *Poller {
	return &Poller{
		store:   st,
		fetcher: fetcher,
		cfg:     cfg,
		logger:  logger,
		now:     time.Now,
	}
}

// Start runs the poll loop until ctx is cancelled.
//
// The first pass happens immediately, so a restart does not leave every feed
// waiting for a full interval before it is polled again.
func (p *Poller) Start(ctx context.Context) {
	go func() {
		p.PollOnce(ctx)
		ticker := time.NewTicker(p.cfg.FeedInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				p.PollOnce(ctx)
			}
		}
	}()
}

// PollOnce runs one pass over every feed that is due.
//
// RefreshFeed is the single-feed entry point the API uses; this one sweeps the
// whole subscription list.
func (p *Poller) PollOnce(ctx context.Context) {
	feeds, err := p.store.ListFeeds(ctx)
	if err != nil {
		if ctx.Err() == nil {
			p.logger.Error("list feeds", "error", err)
		}
		return
	}

	for i := range feeds {
		if ctx.Err() != nil {
			return
		}
		source := &feeds[i]
		if !p.due(source) {
			continue
		}
		// A failing feed records its error and the loop moves on. One broken
		// URL must not starve every feed after it.
		_, _ = p.pollFeed(ctx, source)
	}
}

// RefreshFeed polls one feed immediately and returns the number of items it
// created.
func (p *Poller) RefreshFeed(ctx context.Context, feedID string) (int, error) {
	source, err := p.store.GetFeed(ctx, feedID)
	if err != nil {
		return 0, err
	}
	return p.pollFeed(ctx, source)
}

// due reports whether a feed is ready for its next poll. A feed without an
// interval of its own follows the global one.
func (p *Poller) due(source *model.Feed) bool {
	if source.LastFetchedAt == nil || *source.LastFetchedAt == "" {
		return true
	}
	last, err := time.Parse(time.RFC3339Nano, *source.LastFetchedAt)
	if err != nil {
		// An unreadable timestamp means "unknown", not "recently polled": the
		// feed is retried now rather than never being polled again.
		return true
	}
	interval := p.cfg.FeedInterval
	if source.IntervalSecs > 0 {
		interval = time.Duration(source.IntervalSecs) * time.Second
	}
	return p.now().Sub(last) >= interval
}

// pollFeed fetches one feed and applies its entries. The returned count is the
// number of items created by this poll.
func (p *Poller) pollFeed(ctx context.Context, source *model.Feed) (int, error) {
	fetchedAt := p.now().UTC().Format(time.RFC3339Nano)

	result, err := p.fetcher.Fetch(ctx, source)
	if err != nil {
		// The validators are kept, so the next conditional GET still matches
		// and an unchanged feed is not downloaded again just because one poll
		// failed.
		p.recordError(ctx, source, fetchedAt, err)
		if ctx.Err() == nil {
			p.logger.Error("fetch feed", "feed", source.ID, "url", source.URL, "error", err)
		}
		return 0, err
	}

	if result.NotModified {
		if err := p.store.RecordFeedFetch(ctx, source.ID, result.ETag, result.LastModified, fetchedAt, ""); err != nil {
			p.logRecordError(ctx, source, err)
			return 0, err
		}
		p.logger.Info("feed unchanged", "feed", source.ID, "url", source.URL)
		return 0, nil
	}

	created, err := p.processEntries(ctx, source, result.Feed.Entries)
	if err != nil {
		// The fetch itself worked, but the entries were not applied. The old
		// validators stay in place so the next poll retries the same document
		// instead of treating the half-applied pass as caught up.
		p.logRecordError(ctx, source, err)
		return created, err
	}

	if err := p.store.RecordFeedFetch(ctx, source.ID, result.ETag, result.LastModified, fetchedAt, ""); err != nil {
		p.logRecordError(ctx, source, err)
		return created, err
	}
	p.logger.Info("feed polled", "feed", source.ID, "url", source.URL, "items", created)
	return created, nil
}

// processEntries records the feed's entries and creates the ones that are new.
//
// The first successful fetch is special: everything the feed already offers is
// recorded as seen and nothing is created. That is what "new entries only"
// means for a subscription: the library starts from the moment of subscribing.
func (p *Poller) processEntries(ctx context.Context, source *model.Feed, entries []Entry) (int, error) {
	// Feeds list their newest entries first, so the cap keeps the newest ones.
	if p.cfg.FeedMaxEntries > 0 && len(entries) > p.cfg.FeedMaxEntries {
		entries = entries[:p.cfg.FeedMaxEntries]
	}

	guids := make(map[string]string, len(entries))
	for _, entry := range entries {
		guids[entry.GUID] = entry.URL
	}
	seen, err := p.store.SeenFeedEntries(ctx, source.ID, guids)
	if err != nil {
		return 0, fmt.Errorf("check seen entries: %w", err)
	}

	if source.LastFetchedAt == nil || *source.LastFetchedAt == "" {
		for _, entry := range entries {
			if seen[entry.GUID] {
				continue
			}
			if err := p.store.MarkFeedEntrySeen(ctx, source.ID, entry.GUID, "", entry.URL); err != nil {
				return 0, fmt.Errorf("record initial entry: %w", err)
			}
		}
		return 0, nil
	}

	created := 0
	for _, entry := range entries {
		if seen[entry.GUID] {
			continue
		}

		exists, err := p.store.ItemExistsByURL(ctx, entry.URL)
		if err != nil {
			return created, fmt.Errorf("check item url: %w", err)
		}
		if exists {
			// The URL is already in the library, possibly from another feed.
			// Recording it as seen is what keeps the check from running again
			// on every poll for the rest of the feed's life.
			if err := p.store.MarkFeedEntrySeen(ctx, source.ID, entry.GUID, "", entry.URL); err != nil {
				return created, fmt.Errorf("record duplicate entry: %w", err)
			}
			seen[entry.GUID] = true
			continue
		}

		item := p.itemFor(source, entry)
		if err := p.store.CreateItem(ctx, item); err != nil {
			return created, fmt.Errorf("create item: %w", err)
		}
		if err := p.store.MarkFeedEntrySeen(ctx, source.ID, entry.GUID, item.ID, entry.URL); err != nil {
			return created, fmt.Errorf("record entry: %w", err)
		}
		// A feed can list the same GUID twice; marking it here keeps the
		// second copy from being treated as new within this pass.
		seen[entry.GUID] = true
		created++
	}
	return created, nil
}

// itemFor builds the item a feed entry becomes. The feed supplies everything:
// there is no page fetch to enrich it, so a missing title falls back to the
// URL rather than leaving the item nameless.
func (p *Poller) itemFor(source *model.Feed, entry Entry) *model.Item {
	title := entry.Title
	if title == "" {
		title = entry.URL
	}

	metadata := map[string]any{}
	if source.URL != "" {
		metadata["source"] = source.URL
	}
	if source.Title != "" {
		metadata["feed"] = source.Title
	}
	if entry.PublishedAt != "" {
		metadata["published"] = entry.PublishedAt
	}

	fetchedAt := p.now().UTC().Format(time.RFC3339Nano)
	// A feed can pin one type for everything it publishes; otherwise each entry
	// is classified on its own (YouTube, podcast enclosure, article).
	mediaType := source.MediaType
	if mediaType == "" {
		mediaType = MediaTypeFor(entry)
	}
	return &model.Item{
		Title:        title,
		URL:          entry.URL,
		MediaType:    mediaType,
		Status:       "planned",
		Description:  entry.Summary,
		ThumbnailURL: absoluteHTTPURL(entry.ImageURL),
		Tags:         p.tagsFor(source),
		Metadata:     metadata,
		FetchedAt:    &fetchedAt,
	}
}

// tagsFor is the feed's tags plus the inbox tag. The feed's title is not a
// tag: it would drown out the user's own vocabulary in the tag picker.
func (p *Poller) tagsFor(source *model.Feed) []string {
	inbox := strings.ToLower(strings.TrimSpace(p.cfg.FeedInboxTag))
	tags := make([]string, 0, len(source.Tags)+1)
	hasInbox := false
	for _, tag := range source.Tags {
		if inbox != "" && strings.EqualFold(strings.TrimSpace(tag), inbox) {
			hasInbox = true
		}
		tags = append(tags, tag)
	}
	if inbox != "" && !hasInbox {
		tags = append(tags, inbox)
	}
	return tags
}

// recordError stores a failed poll on the feed, keeping the validators so the
// next conditional GET is still a match.
func (p *Poller) recordError(ctx context.Context, source *model.Feed, fetchedAt string, cause error) {
	if err := p.store.RecordFeedFetch(ctx, source.ID, source.ETag, source.LastModified, fetchedAt, cause.Error()); err != nil {
		if ctx.Err() == nil {
			p.logger.Error("record feed error", "feed", source.ID, "error", err)
		}
	}
}

func (p *Poller) logRecordError(ctx context.Context, source *model.Feed, err error) {
	if ctx.Err() == nil {
		p.logger.Error("poll feed", "feed", source.ID, "url", source.URL, "error", err)
	}
}

// MediaTypeFor guesses the media type of a feed entry.
func MediaTypeFor(entry Entry) string {
	if isYouTubeURL(entry.URL) {
		return "youtube_video"
	}
	if entry.Enclosure != "" {
		return "podcast"
	}
	return "article"
}

// isYouTubeURL matches the link shapes YouTube feeds publish: watch pages,
// shorts and the short youtu.be form. A channel or playlist URL is not a
// video, so those stay articles.
func isYouTubeURL(raw string) bool {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return false
	}
	host := strings.ToLower(strings.TrimPrefix(parsed.Hostname(), "www."))
	switch {
	case host == "youtu.be":
		return true
	case host == "youtube.com", strings.HasSuffix(host, ".youtube.com"):
		path := strings.ToLower(parsed.Path)
		return strings.HasPrefix(path, "/watch") ||
			strings.HasPrefix(path, "/shorts") ||
			strings.HasPrefix(path, "/embed")
	}
	return false
}

// absoluteHTTPURL keeps only image URLs an <img> can actually load. A feed may
// put a relative image in an entry, and there is no base to resolve it
// against that is guaranteed to be the publisher's.
func absoluteHTTPURL(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	parsed, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return ""
	}
	if parsed.Host == "" {
		return ""
	}
	return raw
}
