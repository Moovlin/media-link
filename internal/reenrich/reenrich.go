// Package reenrich backfills metadata for items already in the library.
//
// The tag-suggestion scorer treats metadata["site_name"] (for YouTube, the
// channel name from oEmbed) as its strongest signal. That field is only written
// on create when MEDIALINK_METADATA_FETCH_ON_CREATE is enabled, which defaults
// to false, so most existing items have no channel. This package walks the
// library, re-fetches the missing metadata and saves it so the signal works for
// the whole library without a one-off migration.
//
// The loop is deliberately separate from cmd/medialink: it is the only part
// with real logic, and this way it can be tested with a fake fetcher and no
// command-line plumbing.
package reenrich

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"reflect"
	"strings"
	"time"

	"github.com/media-link/media-link/internal/metadata"
	"github.com/media-link/media-link/internal/model"
	"github.com/media-link/media-link/internal/store"
)

// pageSize is the largest page ListItems serves (it caps the limit at 100).
// Reading full pages keeps the number of round trips down without depending on
// a server-side streaming cursor.
const pageSize = 100

// Options controls one bulk run.
type Options struct {
	// Force re-fetches items that already carry a site name. Without it those
	// items are skipped, which is what makes a second run cheap.
	Force bool
	// Overwrite replaces an existing title, description or thumbnail instead
	// of only filling empty ones.
	Overwrite bool
	// Limit stops after this many items were scanned (0 means no limit).
	Limit int
	// DryRun performs the fetches but writes nothing; Updated then counts the
	// items that would have changed.
	DryRun bool
	// Logger receives progress and per-item failure messages. A nil logger is
	// allowed and simply discards them.
	Logger *slog.Logger
	// Delay is the pause between fetch attempts (not between items). It is a
	// politeness knob for bulk runs; zero disables it, which is what the tests
	// use. The metadata fetcher already caps its own concurrency, so the
	// command adds pacing rather than a second concurrency limit.
	Delay time.Duration
}

// Result summarises one bulk re-enrich run. Failed is keyed by a human-readable
// reason so the operator can see what could not be enriched and why.
type Result struct {
	Scanned          int
	Fetched          int
	Updated          int
	MediaTypeUpdated int
	Skipped          int
	SkippedNoURL     int
	SkippedEnriched  int
	Failed           map[string]int
}

// Run walks the library and enriches items page by page.
//
// Only a failure of the library itself (listing items) or a disabled fetcher is
// fatal. A single bad URL is recorded in Result.Failed and the run continues:
// a dead link in a 500-item library must not stop the rest.
func Run(ctx context.Context, st store.Store, fetcher metadata.Fetcher, opts Options) (*Result, error) {
	if fetcher == nil {
		return nil, fmt.Errorf("re-enrich: fetcher is nil")
	}
	if opts.Limit < 0 {
		return nil, fmt.Errorf("re-enrich: limit must not be negative")
	}
	result := &Result{Failed: map[string]int{}}

	// Sort by created_at (the store's default) rather than updated_at:
	// UpdateItem bumps updated_at, and sorting on a column this loop writes
	// would corrupt cursor pagination. created_at is immutable here.
	filter := model.ItemFilter{Limit: pageSize}
	var attempts int
	done := false
	for !done {
		page, err := st.ListItems(ctx, filter)
		if err != nil {
			return nil, fmt.Errorf("list items: %w", err)
		}
		for i := range page.Items {
			if opts.Limit > 0 && result.Scanned >= opts.Limit {
				done = true
				break
			}
			item := &page.Items[i]
			result.Scanned++

			if strings.TrimSpace(item.URL) == "" {
				result.Skipped++
				result.SkippedNoURL++
				continue
			}
			if !opts.Force && hasSiteName(item) {
				result.Skipped++
				result.SkippedEnriched++
				continue
			}

			// Space the actual network calls out; skips cost nothing upstream
			// and should not make the run slower than necessary.
			if attempts > 0 {
				if err := sleep(ctx, opts.Delay); err != nil {
					return nil, err
				}
			}
			attempts++

			meta, err := fetcher.Fetch(ctx, item.URL)
			if err != nil {
				// A disabled fetcher is a configuration mistake, not an item
				// problem: report it once and stop instead of failing every
				// item with the same reason.
				if errors.Is(err, metadata.ErrDisabled) {
					return nil, fmt.Errorf("fetch %q: %w", item.URL, err)
				}
				reason := failureReason(err)
				result.Failed[reason]++
				logf(opts.Logger, slog.LevelWarn, "metadata fetch failed",
					"url", item.URL, "reason", reason, "error", err)
				continue
			}
			result.Fetched++

			// Apply to a copy first so a no-op fetch (for example forcing a
			// refresh of an item that is already complete) does not rewrite
			// the row and bump updated_at. It also keeps dry-run honest: it
			// reports exactly the fields a real run would change.
			updated := cloneItem(*item)
			metadata.Apply(&updated, meta, opts.Overwrite)
			if !fieldsChanged(*item, updated) {
				continue
			}
			mediaTypeChanged := item.MediaType != updated.MediaType
			if opts.DryRun {
				result.Updated++
				if mediaTypeChanged {
					result.MediaTypeUpdated++
				}
				logf(opts.Logger, slog.LevelDebug, "would enrich item", "id", item.ID, "url", item.URL)
				continue
			}

			stamp := time.Now().UTC().Format(time.RFC3339Nano)
			updated.FetchedAt = &stamp
			updated.UpdatedAt = stamp
			// updated carries the Tags/TagIDs ListItems loaded. UpdateItem
			// rewrites the tag links from exactly that slice, so passing the
			// listed item through unchanged is what keeps tags from being
			// wiped. Do not construct a fresh Item here.
			if err := st.UpdateItem(ctx, &updated); err != nil {
				result.Failed["save error"]++
				logf(opts.Logger, slog.LevelWarn, "save enriched item failed",
					"id", item.ID, "url", item.URL, "error", err)
				continue
			}
			result.Updated++
			if mediaTypeChanged {
				result.MediaTypeUpdated++
			}
			logf(opts.Logger, slog.LevelDebug, "enriched item", "id", item.ID, "url", item.URL)
		}
		if !page.HasMore {
			break
		}
		filter.Cursor = page.NextCursor
	}
	logf(opts.Logger, slog.LevelInfo, "re-enrich finished",
		"scanned", result.Scanned,
		"fetched", result.Fetched,
		"updated", result.Updated,
		"media_type_updated", result.MediaTypeUpdated,
		"skipped", result.Skipped,
		"failed", totalFailed(result),
	)
	return result, nil
}

// hasSiteName mirrors the store's own channel signal: the value must be a
// non-empty string. A malformed value is treated as missing so a run can fix
// it rather than skipping it forever.
func hasSiteName(item *model.Item) bool {
	if item.Metadata == nil {
		return false
	}
	name, ok := item.Metadata["site_name"].(string)
	return ok && strings.TrimSpace(name) != ""
}

// failureReason maps a fetch error to a stable, human-readable bucket. The
// buckets are what make a bulk run diagnosable: "blocked/private address" is
// expected for localhost/LAN links, while "timeout" may be worth retrying.
func failureReason(err error) string {
	switch {
	case errors.Is(err, metadata.ErrBlocked):
		return "blocked/private address"
	case errors.Is(err, metadata.ErrInvalidURL):
		return "invalid URL"
	case errors.Is(err, metadata.ErrNoMetadata):
		return "no metadata"
	case errors.Is(err, metadata.ErrUnsupportedContent):
		return "unsupported content"
	case errors.Is(err, metadata.ErrTimeout), errors.Is(err, context.DeadlineExceeded):
		return "timeout"
	case errors.Is(err, metadata.ErrUpstream):
		return "upstream error"
	default:
		return "other error"
	}
}

// fieldsChanged reports whether Apply actually modified something it owns. It
// intentionally ignores FetchedAt/UpdatedAt and the derived Queued flag, so a
// refresh that found nothing new does not count as an update.
func fieldsChanged(before, after model.Item) bool {
	return before.Title != after.Title ||
		before.Description != after.Description ||
		before.ThumbnailURL != after.ThumbnailURL ||
		before.MediaType != after.MediaType ||
		!metadataEqual(before.Metadata, after.Metadata)
}

// metadataEqual treats nil and an empty map as equal: Apply may allocate an
// empty map, but storing it is not a meaningful change.
func metadataEqual(a, b map[string]any) bool {
	if len(a) == 0 && len(b) == 0 {
		return true
	}
	return reflect.DeepEqual(a, b)
}

// cloneItem copies the metadata map because Apply mutates it in place. The tag
// slices are only read by UpdateItem, so sharing them is safe and preserves the
// associations that ListItems loaded.
func cloneItem(item model.Item) model.Item {
	clone := item
	if item.Metadata != nil {
		clone.Metadata = make(map[string]any, len(item.Metadata))
		for key, value := range item.Metadata {
			clone.Metadata[key] = value
		}
	}
	return clone
}

func totalFailed(result *Result) int {
	total := 0
	for _, count := range result.Failed {
		total += count
	}
	return total
}

func logf(logger *slog.Logger, level slog.Level, msg string, args ...any) {
	if logger == nil {
		return
	}
	logger.Log(context.Background(), level, msg, args...)
}

// sleep waits for d or until the run is cancelled, whichever comes first.
func sleep(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return nil
	}
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-timer.C:
		return nil
	}
}
