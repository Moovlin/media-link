package feed_test

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"testing"
	"time"

	"github.com/media-link/media-link/internal/config"
	"github.com/media-link/media-link/internal/feed"
	"github.com/media-link/media-link/internal/model"
	"github.com/media-link/media-link/internal/store"
)

// testConfig polls every feed on every pass. The due check has its own test;
// the rest of the tests should not depend on the wall clock.
func testConfig() *config.Config {
	return &config.Config{
		FeedInterval:     time.Nanosecond,
		FeedFetchTimeout: time.Second,
		FeedMaxBodyBytes: 1 << 20,
		FeedMaxEntries:   50,
		FeedInboxTag:     "inbox",
	}
}

func quietLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(discardWriter{}, &slog.HandlerOptions{Level: slog.LevelError}))
}

type discardWriter struct{}

func (discardWriter) Write(p []byte) (int, error) { return len(p), nil }

func stringPtr(value string) *string { return &value }

// fakeFetcher answers per feed URL. It is the seam that lets a test hand the
// poller a first document, then a second one with new entries, without an
// HTTP server.
type fakeFetcher struct {
	mu      sync.Mutex
	results map[string]*feed.FetchResult
	errs    map[string]error
	calls   int
}

func newFakeFetcher() *fakeFetcher {
	return &fakeFetcher{
		results: map[string]*feed.FetchResult{},
		errs:    map[string]error{},
	}
}

func (f *fakeFetcher) set(url string, result *feed.FetchResult) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.results[url] = result
}

func (f *fakeFetcher) fail(url string, err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.errs[url] = err
}

func (f *fakeFetcher) Fetch(_ context.Context, source *model.Feed) (*feed.FetchResult, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls++
	if err, ok := f.errs[source.URL]; ok {
		return nil, err
	}
	result, ok := f.results[source.URL]
	if !ok {
		return nil, fmt.Errorf("no fake result for %s", source.URL)
	}
	return result, nil
}

func (f *fakeFetcher) callCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.calls
}

// fakeStore implements only the persistence the poller uses. The embedded
// interface supplies the rest and panics if the poller calls something this
// fake does not model, which keeps the fake honest about the contract.
type fakeStore struct {
	store.Store
	mu           sync.Mutex
	feeds        []*model.Feed
	items        []*model.Item
	seen         map[string]map[string]string
	existingURLs map[string]bool
	fetches      []fakeFetch
}

type fakeFetch struct {
	feedID       string
	etag         string
	lastModified string
	fetchedAt    string
	errMessage   string
}

func newFakeStore(feeds ...*model.Feed) *fakeStore {
	return &fakeStore{
		feeds:        feeds,
		seen:         map[string]map[string]string{},
		existingURLs: map[string]bool{},
	}
}

func (s *fakeStore) ListFeeds(context.Context) ([]model.Feed, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]model.Feed, 0, len(s.feeds))
	for _, source := range s.feeds {
		out = append(out, *source)
	}
	return out, nil
}

func (s *fakeStore) GetFeed(_ context.Context, id string) (*model.Feed, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if source := s.find(id); source != nil {
		copied := *source
		return &copied, nil
	}
	return nil, store.ErrNotFound
}

func (s *fakeStore) SeenFeedEntries(_ context.Context, feedID string, guids map[string]string) (map[string]bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := map[string]bool{}
	for guid := range guids {
		if _, ok := s.seen[feedID][guid]; ok {
			out[guid] = true
		}
	}
	return out, nil
}

func (s *fakeStore) MarkFeedEntrySeen(_ context.Context, feedID, guid, itemID, url string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.seen[feedID] == nil {
		s.seen[feedID] = map[string]string{}
	}
	s.seen[feedID][guid] = itemID
	return nil
}

func (s *fakeStore) ItemExistsByURL(_ context.Context, url string) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.existingURLs[url] {
		return true, nil
	}
	for _, item := range s.items {
		if item.URL == url {
			return true, nil
		}
	}
	return false, nil
}

func (s *fakeStore) CreateItem(_ context.Context, item *model.Item) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if item.ID == "" {
		item.ID = fmt.Sprintf("item-%d", len(s.items)+1)
	}
	s.items = append(s.items, item)
	return nil
}

func (s *fakeStore) RecordFeedFetch(_ context.Context, id, etag, lastModified, fetchedAt, errMessage string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.fetches = append(s.fetches, fakeFetch{
		feedID:       id,
		etag:         etag,
		lastModified: lastModified,
		fetchedAt:    fetchedAt,
		errMessage:   errMessage,
	})
	if source := s.find(id); source != nil {
		source.ETag = etag
		source.LastModified = lastModified
		source.LastFetchedAt = &fetchedAt
		source.LastError = errMessage
	}
	return nil
}

// find must be called with the lock held.
func (s *fakeStore) find(id string) *model.Feed {
	for _, source := range s.feeds {
		if source.ID == id {
			return source
		}
	}
	return nil
}

func (s *fakeStore) feed(id string) *model.Feed {
	s.mu.Lock()
	defer s.mu.Unlock()
	source := s.find(id)
	if source == nil {
		return nil
	}
	copied := *source
	return &copied
}

func (s *fakeStore) created() []*model.Item {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]*model.Item(nil), s.items...)
}

func (s *fakeStore) wasSeen(feedID, guid string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	_, ok := s.seen[feedID][guid]
	return ok
}

func (s *fakeStore) fetchesFor(feedID string) []fakeFetch {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := []fakeFetch{}
	for _, fetch := range s.fetches {
		if fetch.feedID == feedID {
			out = append(out, fetch)
		}
	}
	return out
}

func (s *fakeStore) setLastFetched(id string, at time.Time) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if source := s.find(id); source != nil {
		source.LastFetchedAt = stringPtr(at.UTC().Format(time.RFC3339Nano))
	}
}

// TestFirstFetchRecordsEntriesAsSeen is the "new entries only" contract: a
// fresh subscription starts empty, however much the feed already offers.
func TestFirstFetchRecordsEntriesAsSeen(t *testing.T) {
	source := &model.Feed{ID: "feed-1", URL: "https://example.com/feed.xml", Title: "Example", Tags: []string{"tech"}}
	st := newFakeStore(source)
	fetcher := newFakeFetcher()
	fetcher.set(source.URL, &feed.FetchResult{
		ETag: `"v1"`,
		Feed: &feed.Feed{Title: "Example", Entries: []feed.Entry{
			{GUID: "a", URL: "https://example.com/a", Title: "A"},
			{GUID: "b", URL: "https://example.com/b", Title: "B"},
		}},
	})

	poller := feed.New(st, fetcher, testConfig(), quietLogger())
	poller.PollOnce(context.Background())

	if got := len(st.created()); got != 0 {
		t.Fatalf("created %d items on the first fetch, want 0", got)
	}
	for _, guid := range []string{"a", "b"} {
		if !st.wasSeen("feed-1", guid) {
			t.Fatalf("entry %q was not recorded as seen", guid)
		}
	}

	stored := st.feed("feed-1")
	if stored.LastFetchedAt == nil || *stored.LastFetchedAt == "" {
		t.Fatal("last_fetched_at was not set, so the next poll would backfill")
	}
	if stored.ETag != `"v1"` {
		t.Fatalf("etag = %q, want the validator from the response", stored.ETag)
	}
}

// TestLaterFetchCreatesOnlyNewEntries checks the second poll: entries that
// were seen on the first fetch stay out, the new one becomes an item.
func TestLaterFetchCreatesOnlyNewEntries(t *testing.T) {
	source := &model.Feed{ID: "feed-1", URL: "https://example.com/feed.xml", Title: "Example", Tags: []string{"tech", "golang"}}
	st := newFakeStore(source)
	fetcher := newFakeFetcher()
	fetcher.set(source.URL, &feed.FetchResult{Feed: &feed.Feed{Entries: []feed.Entry{
		{GUID: "a", URL: "https://example.com/a", Title: "A"},
		{GUID: "b", URL: "https://example.com/b", Title: "B"},
	}}})

	poller := feed.New(st, fetcher, testConfig(), quietLogger())
	poller.PollOnce(context.Background())

	fetcher.set(source.URL, &feed.FetchResult{
		ETag: `"v2"`,
		Feed: &feed.Feed{Entries: []feed.Entry{
			{GUID: "c", URL: "https://example.com/c", ImageURL: "https://example.com/c.jpg", PublishedAt: "2024-05-01T12:00:00Z"},
			{GUID: "a", URL: "https://example.com/a", Title: "A"},
			{GUID: "b", URL: "https://example.com/b", Title: "B"},
		}},
	})
	poller.PollOnce(context.Background())

	items := st.created()
	if len(items) != 1 {
		t.Fatalf("created %d items on the second fetch, want 1", len(items))
	}
	item := items[0]
	if item.URL != "https://example.com/c" {
		t.Fatalf("item URL = %q, want the only new entry", item.URL)
	}
	// The entry has no title, so the URL is the name it gets.
	if item.Title != "https://example.com/c" {
		t.Fatalf("title = %q, want the URL fallback", item.Title)
	}
	if item.MediaType != "article" {
		t.Fatalf("media type = %q, want article", item.MediaType)
	}
	if item.Status != "planned" {
		t.Fatalf("status = %q, want planned", item.Status)
	}
	if item.ThumbnailURL != "https://example.com/c.jpg" {
		t.Fatalf("thumbnail = %q, want the entry image", item.ThumbnailURL)
	}
	if item.FetchedAt == nil || *item.FetchedAt == "" {
		t.Fatal("fetched_at was not set")
	}

	wantTags := []string{"tech", "golang", "inbox"}
	if len(item.Tags) != len(wantTags) {
		t.Fatalf("tags = %v, want %v", item.Tags, wantTags)
	}
	for i, tag := range wantTags {
		if item.Tags[i] != tag {
			t.Fatalf("tags = %v, want %v", item.Tags, wantTags)
		}
	}

	if item.Metadata["source"] != source.URL {
		t.Fatalf("metadata source = %v, want %q", item.Metadata["source"], source.URL)
	}
	if item.Metadata["feed"] != "Example" {
		t.Fatalf("metadata feed = %v, want Example", item.Metadata["feed"])
	}
	if item.Metadata["published"] != "2024-05-01T12:00:00Z" {
		t.Fatalf("metadata published = %v", item.Metadata["published"])
	}

	if !st.wasSeen("feed-1", "c") {
		t.Fatal("the new entry was not recorded as seen")
	}
}

func TestEntryWithExistingURLIsSkippedButRecorded(t *testing.T) {
	source := &model.Feed{ID: "feed-1", URL: "https://example.com/feed.xml"}
	st := newFakeStore(source)
	st.existingURLs["https://example.com/already-saved"] = true
	fetcher := newFakeFetcher()
	fetcher.set(source.URL, &feed.FetchResult{Feed: &feed.Feed{Entries: []feed.Entry{
		{GUID: "old", URL: "https://example.com/already-saved", Title: "Saved elsewhere"},
	}}})

	poller := feed.New(st, fetcher, testConfig(), quietLogger())
	poller.PollOnce(context.Background()) // first pass: everything is new

	fetcher.set(source.URL, &feed.FetchResult{Feed: &feed.Feed{Entries: []feed.Entry{
		{GUID: "dupe", URL: "https://example.com/already-saved", Title: "Saved elsewhere"},
	}}})
	poller.PollOnce(context.Background())

	if got := len(st.created()); got != 0 {
		t.Fatalf("created %d items for a URL already in the library, want 0", got)
	}
	if !st.wasSeen("feed-1", "dupe") {
		t.Fatal("the duplicate entry was not recorded as seen, so it would be retried forever")
	}
}

func TestYouTubeEntryBecomesYouTubeVideo(t *testing.T) {
	source := &model.Feed{ID: "feed-1", URL: "https://example.com/feed.xml"}
	st := newFakeStore(source)
	fetcher := newFakeFetcher()
	fetcher.set(source.URL, &feed.FetchResult{Feed: &feed.Feed{Entries: []feed.Entry{
		{GUID: "intro", URL: "https://example.com/intro"},
	}}})

	poller := feed.New(st, fetcher, testConfig(), quietLogger())
	poller.PollOnce(context.Background())

	fetcher.set(source.URL, &feed.FetchResult{Feed: &feed.Feed{Entries: []feed.Entry{
		{GUID: "video", URL: "https://www.youtube.com/watch?v=abc123", ImageURL: "relative.jpg"},
	}}})
	poller.PollOnce(context.Background())

	items := st.created()
	if len(items) != 1 {
		t.Fatalf("created %d items, want 1", len(items))
	}
	if items[0].MediaType != "youtube_video" {
		t.Fatalf("media type = %q, want youtube_video", items[0].MediaType)
	}
	if items[0].ThumbnailURL != "" {
		t.Fatalf("thumbnail = %q, want a relative image to be dropped", items[0].ThumbnailURL)
	}
}

func TestFeedMediaTypeOverridesEntryInference(t *testing.T) {
	source := &model.Feed{ID: "feed-1", URL: "https://example.com/feed.xml", MediaType: "podcast"}
	// A timestamp in the past makes this a later poll, so the entries below are
	// created rather than recorded as the initial batch.
	source.LastFetchedAt = stringPtr(time.Now().UTC().Add(-time.Hour).Format(time.RFC3339Nano))
	st := newFakeStore(source)
	fetcher := newFakeFetcher()
	fetcher.set(source.URL, &feed.FetchResult{Feed: &feed.Feed{Entries: []feed.Entry{
		{GUID: "video", URL: "https://www.youtube.com/watch?v=abc"},
		{GUID: "episode", URL: "https://example.com/episode", Enclosure: "https://example.com/episode.mp3"},
		{GUID: "post", URL: "https://example.com/post"},
	}}})

	poller := feed.New(st, fetcher, testConfig(), quietLogger())
	poller.PollOnce(context.Background())

	items := st.created()
	if len(items) != 3 {
		t.Fatalf("created %d items, want 3", len(items))
	}
	for _, item := range items {
		if item.MediaType != "podcast" {
			t.Errorf("%s: media type = %q, want the feed's podcast override", item.URL, item.MediaType)
		}
	}
}

func TestFeedWithoutMediaTypeInfersEachEntry(t *testing.T) {
	source := &model.Feed{ID: "feed-1", URL: "https://example.com/feed.xml"}
	source.LastFetchedAt = stringPtr(time.Now().UTC().Add(-time.Hour).Format(time.RFC3339Nano))
	st := newFakeStore(source)
	fetcher := newFakeFetcher()
	fetcher.set(source.URL, &feed.FetchResult{Feed: &feed.Feed{Entries: []feed.Entry{
		{GUID: "video", URL: "https://www.youtube.com/watch?v=abc"},
		{GUID: "episode", URL: "https://example.com/episode", Enclosure: "https://example.com/episode.mp3"},
		{GUID: "post", URL: "https://example.com/post"},
	}}})

	poller := feed.New(st, fetcher, testConfig(), quietLogger())
	poller.PollOnce(context.Background())

	items := st.created()
	if len(items) != 3 {
		t.Fatalf("created %d items, want 3", len(items))
	}
	want := map[string]string{
		"https://www.youtube.com/watch?v=abc": "youtube_video",
		"https://example.com/episode":         "podcast",
		"https://example.com/post":            "article",
	}
	for _, item := range items {
		if got := item.MediaType; got != want[item.URL] {
			t.Errorf("%s: media type = %q, want %q", item.URL, got, want[item.URL])
		}
	}
}

func TestMediaTypeFor(t *testing.T) {
	cases := []struct {
		name  string
		entry feed.Entry
		want  string
	}{
		{"article", feed.Entry{URL: "https://example.com/post"}, "article"},
		{"youtube watch", feed.Entry{URL: "https://www.youtube.com/watch?v=abc"}, "youtube_video"},
		{"youtube short link", feed.Entry{URL: "https://youtu.be/abc"}, "youtube_video"},
		{"youtube shorts", feed.Entry{URL: "https://youtube.com/shorts/abc"}, "youtube_video"},
		{"podcast", feed.Entry{URL: "https://example.com/episode", Enclosure: "https://example.com/episode.mp3"}, "podcast"},
	}
	for _, testCase := range cases {
		if got := feed.MediaTypeFor(testCase.entry); got != testCase.want {
			t.Errorf("%s: media type = %q, want %q", testCase.name, got, testCase.want)
		}
	}
}

func TestFetchErrorIsRecordedAndDoesNotStopOtherFeeds(t *testing.T) {
	broken := &model.Feed{ID: "broken", URL: "https://broken.example/feed.xml", ETag: `"keep"`, LastModified: "Mon, 02 Jan 2006 15:04:05 GMT"}
	good := &model.Feed{ID: "good", URL: "https://good.example/feed.xml"}
	st := newFakeStore(broken, good)
	fetcher := newFakeFetcher()
	fetcher.fail(broken.URL, errors.New("boom"))
	fetcher.set(good.URL, &feed.FetchResult{Feed: &feed.Feed{Entries: []feed.Entry{
		{GUID: "g", URL: "https://good.example/1"},
	}}})

	poller := feed.New(st, fetcher, testConfig(), quietLogger())
	poller.PollOnce(context.Background())

	if !st.wasSeen("good", "g") {
		t.Fatal("the feed after the failing one was not polled")
	}

	stored := st.feed("broken")
	if stored.LastError != "boom" {
		t.Fatalf("last_error = %q, want the fetch failure", stored.LastError)
	}
	if stored.ETag != `"keep"` {
		t.Fatalf("etag = %q, want the old validator preserved", stored.ETag)
	}
	if stored.LastModified != "Mon, 02 Jan 2006 15:04:05 GMT" {
		t.Fatalf("last_modified = %q, want the old validator preserved", stored.LastModified)
	}
	if got := len(st.fetchesFor("broken")); got != 1 {
		t.Fatalf("recorded %d fetches for the failing feed, want 1", got)
	}
	if st.fetchesFor("broken")[0].errMessage != "boom" {
		t.Fatalf("recorded error message = %q", st.fetchesFor("broken")[0].errMessage)
	}
}

func TestPollOnceSkipsFeedsThatAreNotDue(t *testing.T) {
	source := &model.Feed{ID: "feed-1", URL: "https://example.com/feed.xml"}
	source.LastFetchedAt = stringPtr(time.Now().UTC().Add(-time.Minute).Format(time.RFC3339Nano))
	st := newFakeStore(source)
	fetcher := newFakeFetcher()
	fetcher.set(source.URL, &feed.FetchResult{Feed: &feed.Feed{Entries: []feed.Entry{
		{GUID: "a", URL: "https://example.com/a"},
	}}})

	cfg := testConfig()
	cfg.FeedInterval = time.Hour
	poller := feed.New(st, fetcher, cfg, quietLogger())
	poller.PollOnce(context.Background())

	if got := fetcher.callCount(); got != 0 {
		t.Fatalf("fetched %d times a feed that is not due, want 0", got)
	}

	st.setLastFetched("feed-1", time.Now().UTC().Add(-2*time.Hour))
	poller.PollOnce(context.Background())

	if got := fetcher.callCount(); got != 1 {
		t.Fatalf("fetched %d times an overdue feed, want 1", got)
	}
}

func TestMaxEntriesKeepsTheNewest(t *testing.T) {
	source := &model.Feed{ID: "feed-1", URL: "https://example.com/feed.xml"}
	source.LastFetchedAt = stringPtr(time.Now().UTC().Add(-time.Hour).Format(time.RFC3339Nano))
	st := newFakeStore(source)
	fetcher := newFakeFetcher()
	// Feeds list their newest entry first, so entry "a" is the one to keep.
	fetcher.set(source.URL, &feed.FetchResult{Feed: &feed.Feed{Entries: []feed.Entry{
		{GUID: "a", URL: "https://example.com/a"},
		{GUID: "b", URL: "https://example.com/b"},
		{GUID: "c", URL: "https://example.com/c"},
	}}})

	cfg := testConfig()
	cfg.FeedMaxEntries = 1
	poller := feed.New(st, fetcher, cfg, quietLogger())
	poller.PollOnce(context.Background())

	items := st.created()
	if len(items) != 1 {
		t.Fatalf("created %d items, want 1", len(items))
	}
	if items[0].URL != "https://example.com/a" {
		t.Fatalf("created %q, want the newest entry", items[0].URL)
	}
}

func TestRefreshFeedCreatesItemsAndReportsErrors(t *testing.T) {
	source := &model.Feed{ID: "feed-1", URL: "https://example.com/feed.xml"}
	source.LastFetchedAt = stringPtr(time.Now().UTC().Format(time.RFC3339Nano))
	st := newFakeStore(source)
	fetcher := newFakeFetcher()
	fetcher.set(source.URL, &feed.FetchResult{Feed: &feed.Feed{Entries: []feed.Entry{
		{GUID: "a", URL: "https://example.com/a"},
		{GUID: "b", URL: "https://example.com/b"},
	}}})

	cfg := testConfig()
	cfg.FeedInterval = time.Hour // the feed is not due; a refresh must still poll it
	poller := feed.New(st, fetcher, cfg, quietLogger())

	created, err := poller.RefreshFeed(context.Background(), "feed-1")
	if err != nil {
		t.Fatalf("RefreshFeed: %v", err)
	}
	if created != 2 {
		t.Fatalf("created = %d, want 2", created)
	}

	if _, err := poller.RefreshFeed(context.Background(), "missing"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("error = %v, want store.ErrNotFound for an unknown feed", err)
	}
}
