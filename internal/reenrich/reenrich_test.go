package reenrich_test

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"sync"
	"testing"

	"github.com/media-link/media-link/internal/metadata"
	"github.com/media-link/media-link/internal/model"
	"github.com/media-link/media-link/internal/reenrich"
	"github.com/media-link/media-link/internal/store"
	"github.com/media-link/media-link/internal/store/sqlite"
	"github.com/media-link/media-link/internal/store/sqlstore"
)

// recordingFetcher is a deliberately small stand-in for metadata.Fetcher. The one in
// internal/api is in a different (external) test package and cannot be reused,
// and a fake keeps every test offline.
type recordingFetcher struct {
	mu      sync.Mutex
	results map[string]rrResult
	calls   []string
}

type rrResult struct {
	meta *model.Metadata
	err  error
}

func newRecordingFetcher() *recordingFetcher {
	return &recordingFetcher{results: map[string]rrResult{}}
}

func (f *recordingFetcher) set(rawURL string, meta *model.Metadata, err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.results[rawURL] = rrResult{meta: meta, err: err}
}

func (f *recordingFetcher) Fetch(_ context.Context, rawURL string) (*model.Metadata, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, rawURL)
	result, ok := f.results[rawURL]
	if !ok {
		return nil, metadata.ErrNoMetadata
	}
	return result.meta, result.err
}

func (f *recordingFetcher) callCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.calls)
}

func (f *recordingFetcher) called(rawURL string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, call := range f.calls {
		if call == rawURL {
			return true
		}
	}
	return false
}

// tempDir returns a scratch directory under /tmp/media-link, the project-wide
// location for temporary files (see the root AGENT.md).
func rrTempDir(t *testing.T) string {
	t.Helper()
	root := "/tmp/media-link"
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatalf("create temp root %s: %v", root, err)
	}
	dir, err := os.MkdirTemp(root, "reenrich-test-")
	if err != nil {
		t.Fatalf("create temp dir under %s: %v", root, err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return dir
}

func newRRStore(t *testing.T) store.Store {
	t.Helper()
	db, err := sqlite.Open(filepath.Join(rrTempDir(t), "test.db"))
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	if err := store.Migrate(context.Background(), db, store.SQLite, nil); err != nil {
		_ = db.Close()
		t.Fatalf("migrate: %v", err)
	}
	st := sqlstore.New(db, store.SQLite)
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func seedRRItem(t *testing.T, st store.Store, item *model.Item) *model.Item {
	t.Helper()
	if item.MediaType == "" {
		item.MediaType = "article"
	}
	if err := st.CreateItem(context.Background(), item); err != nil {
		t.Fatalf("create item: %v", err)
	}
	return item
}

func reloadRRItem(t *testing.T, st store.Store, item *model.Item) *model.Item {
	t.Helper()
	got, err := st.GetItem(context.Background(), item.ID)
	if err != nil {
		t.Fatalf("get item: %v", err)
	}
	return got
}

func rrSiteName(item *model.Item) string {
	if item.Metadata == nil {
		return ""
	}
	name, _ := item.Metadata["site_name"].(string)
	return name
}

func TestEnrichesItemMissingSiteName(t *testing.T) {
	st := newRRStore(t)
	fetcher := newRecordingFetcher()
	item := seedRRItem(t, st, &model.Item{URL: "https://example.com/a"})
	fetcher.set(item.URL, &model.Metadata{
		Title:       "Fetched title",
		Description: "Fetched description",
		SiteName:    "Veritasium on YouTube",
	}, nil)

	result, err := reenrich.Run(context.Background(), st, fetcher, reenrich.Options{})
	if err != nil {
		t.Fatalf("run: %v", err)
	}
	if result.Scanned != 1 || result.Fetched != 1 || result.Updated != 1 {
		t.Fatalf("result = %+v, want scanned/fetched/updated all 1", result)
	}
	if len(result.Failed) != 0 {
		t.Fatalf("unexpected failures: %v", result.Failed)
	}

	got := reloadRRItem(t, st, item)
	if rrSiteName(got) != "Veritasium on YouTube" {
		t.Fatalf("site_name = %q, want the fetched channel", rrSiteName(got))
	}
	if got.Title != "Fetched title" {
		t.Fatalf("title = %q, want filled title", got.Title)
	}
	if got.FetchedAt == nil {
		t.Fatal("fetched_at was not stamped")
	}
}

func TestSkipsItemThatAlreadyHasSiteName(t *testing.T) {
	st := newRRStore(t)
	fetcher := newRecordingFetcher()
	item := seedRRItem(t, st, &model.Item{
		URL:      "https://example.com/a",
		Metadata: map[string]any{"site_name": "Existing on YouTube"},
	})
	fetcher.set(item.URL, &model.Metadata{SiteName: "Different on YouTube"}, nil)

	result, err := reenrich.Run(context.Background(), st, fetcher, reenrich.Options{})
	if err != nil {
		t.Fatalf("run: %v", err)
	}
	if result.Skipped != 1 || result.SkippedEnriched != 1 {
		t.Fatalf("result = %+v, want one already-enriched skip", result)
	}
	if fetcher.callCount() != 0 {
		t.Fatalf("fetcher was called %d times for an item that has a site name", fetcher.callCount())
	}
	if got := rrSiteName(reloadRRItem(t, st, item)); got != "Existing on YouTube" {
		t.Fatalf("site_name = %q, want the stored value untouched", got)
	}
}

func TestForceRefetchesItemWithSiteName(t *testing.T) {
	st := newRRStore(t)
	fetcher := newRecordingFetcher()
	item := seedRRItem(t, st, &model.Item{
		URL:      "https://example.com/a",
		Metadata: map[string]any{"site_name": "Old on YouTube"},
	})
	fetcher.set(item.URL, &model.Metadata{SiteName: "New on YouTube"}, nil)

	result, err := reenrich.Run(context.Background(), st, fetcher, reenrich.Options{Force: true})
	if err != nil {
		t.Fatalf("run: %v", err)
	}
	if result.Fetched != 1 || result.Updated != 1 {
		t.Fatalf("result = %+v, want one forced fetch/update", result)
	}
	if !fetcher.called(item.URL) {
		t.Fatal("fetcher was not called under --force")
	}
	if got := rrSiteName(reloadRRItem(t, st, item)); got != "New on YouTube" {
		t.Fatalf("site_name = %q, want the refreshed channel", got)
	}
}

// TestTagsSurviveRoundTrip is the regression guard for UpdateItem rewriting tag
// links from item.Tags. Several tags are seeded so a partial loss is visible,
// not just an empty-vs-nonempty difference.
func TestTagsSurviveRoundTrip(t *testing.T) {
	st := newRRStore(t)
	fetcher := newRecordingFetcher()
	item := seedRRItem(t, st, &model.Item{
		URL:  "https://example.com/a",
		Tags: []string{"keep", "reading", "later"},
	})
	fetcher.set(item.URL, &model.Metadata{Title: "Title", SiteName: "Chan on YouTube"}, nil)

	if _, err := reenrich.Run(context.Background(), st, fetcher, reenrich.Options{}); err != nil {
		t.Fatalf("run: %v", err)
	}

	got := reloadRRItem(t, st, item)
	want := []string{"keep", "later", "reading"}
	if !reflect.DeepEqual(got.Tags, want) {
		t.Fatalf("tags after run = %v, want %v", got.Tags, want)
	}
	if len(got.TagIDs) != len(want) {
		t.Fatalf("tag ids after run = %v, want %d ids", got.TagIDs, len(want))
	}
}

func TestSkipsItemWithoutURL(t *testing.T) {
	st := newRRStore(t)
	fetcher := newRecordingFetcher()
	item := seedRRItem(t, st, &model.Item{Title: "A book", MediaType: "book"})

	result, err := reenrich.Run(context.Background(), st, fetcher, reenrich.Options{})
	if err != nil {
		t.Fatalf("run: %v", err)
	}
	if result.Scanned != 1 || result.Skipped != 1 || result.SkippedNoURL != 1 {
		t.Fatalf("result = %+v, want one no-URL skip", result)
	}
	if fetcher.callCount() != 0 {
		t.Fatalf("fetcher was called %d times for an item without a URL", fetcher.callCount())
	}
	if got := reloadRRItem(t, st, item); rrSiteName(got) != "" {
		t.Fatal("item without URL was unexpectedly enriched")
	}
}

func TestFetchFailureDoesNotStopTheRun(t *testing.T) {
	st := newRRStore(t)
	fetcher := newRecordingFetcher()
	broken := seedRRItem(t, st, &model.Item{URL: "https://example.com/broken"})
	healthy := seedRRItem(t, st, &model.Item{URL: "https://example.com/healthy"})
	fetcher.set(broken.URL, nil, metadata.ErrNoMetadata)
	fetcher.set(healthy.URL, &model.Metadata{SiteName: "Healthy on YouTube"}, nil)

	result, err := reenrich.Run(context.Background(), st, fetcher, reenrich.Options{})
	if err != nil {
		t.Fatalf("run returned a fatal error for one bad URL: %v", err)
	}
	if result.Scanned != 2 || result.Updated != 1 {
		t.Fatalf("result = %+v, want both scanned and one updated", result)
	}
	if result.Failed["no metadata"] != 1 {
		t.Fatalf("failed = %v, want one 'no metadata'", result.Failed)
	}
	if got := rrSiteName(reloadRRItem(t, st, healthy)); got != "Healthy on YouTube" {
		t.Fatalf("healthy item site_name = %q, want it still enriched", got)
	}
	if fetcher.callCount() != 2 {
		t.Fatalf("fetcher calls = %d, want 2", fetcher.callCount())
	}
}

func TestFailureReasonsAreBucketed(t *testing.T) {
	st := newRRStore(t)
	fetcher := newRecordingFetcher()
	cases := []struct {
		url    string
		err    error
		reason string
	}{
		{"https://example.com/blocked", metadata.ErrBlocked, "blocked/private address"},
		{"https://example.com/invalid", metadata.ErrInvalidURL, "invalid URL"},
		{"https://example.com/timeout", metadata.ErrTimeout, "timeout"},
		{"https://example.com/upstream", metadata.ErrUpstream, "upstream error"},
	}
	for _, tc := range cases {
		seedRRItem(t, st, &model.Item{URL: tc.url})
		fetcher.set(tc.url, nil, tc.err)
	}

	result, err := reenrich.Run(context.Background(), st, fetcher, reenrich.Options{})
	if err != nil {
		t.Fatalf("run: %v", err)
	}
	for _, tc := range cases {
		if result.Failed[tc.reason] != 1 {
			t.Errorf("failed[%q] = %d, want 1 (all: %v)", tc.reason, result.Failed[tc.reason], result.Failed)
		}
	}
}

func TestDisabledFetcherIsFatal(t *testing.T) {
	st := newRRStore(t)
	fetcher := newRecordingFetcher()
	item := seedRRItem(t, st, &model.Item{URL: "https://example.com/a"})
	fetcher.set(item.URL, nil, metadata.ErrDisabled)

	_, err := reenrich.Run(context.Background(), st, fetcher, reenrich.Options{})
	if !errors.Is(err, metadata.ErrDisabled) {
		t.Fatalf("err = %v, want ErrDisabled", err)
	}
}

func TestDryRunWritesNothing(t *testing.T) {
	st := newRRStore(t)
	fetcher := newRecordingFetcher()
	item := seedRRItem(t, st, &model.Item{URL: "https://example.com/a", Title: "User title"})
	fetcher.set(item.URL, &model.Metadata{Title: "Fetched title", SiteName: "Chan on YouTube"}, nil)

	result, err := reenrich.Run(context.Background(), st, fetcher, reenrich.Options{DryRun: true})
	if err != nil {
		t.Fatalf("run: %v", err)
	}
	if result.Updated != 1 {
		t.Fatalf("result.Updated = %d, want 1 (would update)", result.Updated)
	}
	if fetcher.callCount() != 1 {
		t.Fatalf("dry run made %d fetches, want 1", fetcher.callCount())
	}

	got := reloadRRItem(t, st, item)
	if got.Title != "User title" {
		t.Fatalf("title = %q, want the stored value", got.Title)
	}
	if rrSiteName(got) != "" {
		t.Fatalf("site_name = %q, want no write in dry-run", rrSiteName(got))
	}
	if got.FetchedAt != nil {
		t.Fatal("fetched_at was written during dry-run")
	}
}

func TestOverwriteControlsFieldReplacement(t *testing.T) {
	t.Run("without overwrite keeps existing fields", func(t *testing.T) {
		st := newRRStore(t)
		fetcher := newRecordingFetcher()
		item := seedRRItem(t, st, &model.Item{
			URL:         "https://example.com/a",
			Title:       "User title",
			Description: "User description",
		})
		fetcher.set(item.URL, &model.Metadata{
			Title:       "Fetched title",
			Description: "Fetched description",
			SiteName:    "Chan on YouTube",
		}, nil)

		if _, err := reenrich.Run(context.Background(), st, fetcher, reenrich.Options{}); err != nil {
			t.Fatalf("run: %v", err)
		}
		got := reloadRRItem(t, st, item)
		if got.Title != "User title" {
			t.Fatalf("title = %q, want the user's value kept", got.Title)
		}
		if got.Description != "User description" {
			t.Fatalf("description = %q, want the user's value kept", got.Description)
		}
		if rrSiteName(got) != "Chan on YouTube" {
			t.Fatalf("site_name = %q, want it filled", rrSiteName(got))
		}
	})

	t.Run("with overwrite replaces fields", func(t *testing.T) {
		st := newRRStore(t)
		fetcher := newRecordingFetcher()
		item := seedRRItem(t, st, &model.Item{
			URL:         "https://example.com/a",
			Title:       "User title",
			Description: "User description",
		})
		fetcher.set(item.URL, &model.Metadata{
			Title:       "Fetched title",
			Description: "Fetched description",
		}, nil)

		if _, err := reenrich.Run(context.Background(), st, fetcher, reenrich.Options{Overwrite: true}); err != nil {
			t.Fatalf("run: %v", err)
		}
		got := reloadRRItem(t, st, item)
		if got.Title != "Fetched title" {
			t.Fatalf("title = %q, want the fetched title", got.Title)
		}
		if got.Description != "Fetched description" {
			t.Fatalf("description = %q, want the fetched description", got.Description)
		}
	})
}

func TestLimitStopsAfterNItems(t *testing.T) {
	st := newRRStore(t)
	fetcher := newRecordingFetcher()
	items := []*model.Item{
		seedRRItem(t, st, &model.Item{URL: "https://example.com/1"}),
		seedRRItem(t, st, &model.Item{URL: "https://example.com/2"}),
		seedRRItem(t, st, &model.Item{URL: "https://example.com/3"}),
	}
	for _, item := range items {
		fetcher.set(item.URL, &model.Metadata{SiteName: "Chan on YouTube"}, nil)
	}

	result, err := reenrich.Run(context.Background(), st, fetcher, reenrich.Options{Limit: 2})
	if err != nil {
		t.Fatalf("run: %v", err)
	}
	if result.Scanned != 2 {
		t.Fatalf("scanned = %d, want 2", result.Scanned)
	}
	if result.Updated != 2 {
		t.Fatalf("updated = %d, want 2", result.Updated)
	}
	if fetcher.callCount() != 2 {
		t.Fatalf("fetcher calls = %d, want 2", fetcher.callCount())
	}

	enriched := 0
	for _, item := range items {
		if rrSiteName(reloadRRItem(t, st, item)) != "" {
			enriched++
		}
	}
	if enriched != 2 {
		t.Fatalf("%d items enriched, want exactly 2", enriched)
	}
}

func TestSuggestedTypeAppliedOnlyToOther(t *testing.T) {
	st := newRRStore(t)
	fetcher := newRecordingFetcher()
	other := seedRRItem(t, st, &model.Item{URL: "https://example.com/other", MediaType: "other"})
	article := seedRRItem(t, st, &model.Item{URL: "https://example.com/article", MediaType: "article"})
	fetcher.set(other.URL, &model.Metadata{SuggestedType: "youtube_video"}, nil)
	fetcher.set(article.URL, &model.Metadata{SuggestedType: "youtube_video"}, nil)

	result, err := reenrich.Run(context.Background(), st, fetcher, reenrich.Options{})
	if err != nil {
		t.Fatalf("run: %v", err)
	}
	if result.MediaTypeUpdated != 1 {
		t.Fatalf("media type updated = %d, want 1", result.MediaTypeUpdated)
	}
	if got := reloadRRItem(t, st, other); got.MediaType != "youtube_video" {
		t.Fatalf("other item media_type = %q, want the suggestion", got.MediaType)
	}
	if got := reloadRRItem(t, st, article); got.MediaType != "article" {
		t.Fatalf("article item media_type = %q, want it unchanged", got.MediaType)
	}
}
