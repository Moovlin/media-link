package api_test

import (
	"context"
	"io"
	"log/slog"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/media-link/media-link/internal/api"
	"github.com/media-link/media-link/internal/api/handlers"
	"github.com/media-link/media-link/internal/auth"
	"github.com/media-link/media-link/internal/config"
	"github.com/media-link/media-link/internal/metadata"
	"github.com/media-link/media-link/internal/model"
	"github.com/media-link/media-link/internal/store/opener"
)

// fakeRefresher stands in for the feed poller so the refresh endpoint can be
// exercised without a running loop.
type fakeRefresher struct {
	created int
	err     error
	calls   int
	feedID  string
}

func (f *fakeRefresher) RefreshFeed(_ context.Context, feedID string) (int, error) {
	f.calls++
	f.feedID = feedID
	return f.created, f.err
}

// newFeedTestEnv builds the same environment as newTestEnv but attaches a
// refresher, which newTestEnv cannot do because it discards the Server.
func newFeedTestEnv(t *testing.T, refresher handlers.Refresher) *testEnv {
	t.Helper()
	cfg := &config.Config{
		DBDriver:             "sqlite",
		DBDSN:                filepath.Join(tempDir(t), "test.db"),
		AuthStrategies:       []string{"token"},
		MetadataFetchEnabled: false,
		MetadataFetchTimeout: time.Second,
		MetadataMaxBodyBytes: 1 << 20,
	}
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	st, err := opener.Open(context.Background(), cfg, logger)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })

	raw, hash, prefix, err := auth.Generate()
	if err != nil {
		t.Fatalf("generate token: %v", err)
	}
	if err := st.CreateToken(context.Background(), &model.Token{
		Name: "test", Prefix: prefix, TokenHash: hash, Scopes: []string{"read", "write"},
	}); err != nil {
		t.Fatalf("create token: %v", err)
	}

	server, err := api.New(cfg, st, metadata.New(cfg, logger), auth.New(st, cfg, logger), logger, nil)
	if err != nil {
		t.Fatalf("build server: %v", err)
	}
	server.SetFeedRefresher(refresher)
	return &testEnv{handler: server.Handler, store: st, token: raw}
}

// createFeed subscribes a feed and returns it, failing the test on any other
// status than 201.
func createFeed(t *testing.T, env *testEnv, body string) model.Feed {
	t.Helper()
	rec := env.do(t, http.MethodPost, "/api/v1/feeds", body, true)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create feed status = %d: %s", rec.Code, rec.Body.String())
	}
	return decode[model.Feed](t, rec)
}

// TestFeedLifecycle covers the whole feed subscription flow: create, the
// duplicate rejection, list, patch and delete.
func TestFeedLifecycle(t *testing.T) {
	env := newTestEnv(t)

	created := env.do(t, http.MethodPost, "/api/v1/feeds", `{
		"url":"https://example.com/feed.xml",
		"tags":["News"," news ","Tech"],
		"interval_seconds":0
	}`, true)
	if created.Code != http.StatusCreated {
		t.Fatalf("create status = %d: %s", created.Code, created.Body.String())
	}
	feed := decode[model.Feed](t, created)
	if feed.ID == "" {
		t.Fatal("create response is missing the feed id")
	}
	if feed.URL != "https://example.com/feed.xml" {
		t.Errorf("url = %q", feed.URL)
	}
	if len(feed.Tags) != 2 || feed.Tags[0] != "news" || feed.Tags[1] != "tech" {
		t.Errorf("tags = %#v, want normalized [news tech]", feed.Tags)
	}
	if feed.IntervalSecs != 0 {
		t.Errorf("interval_seconds = %d, want 0", feed.IntervalSecs)
	}
	assertStamped(t, created, "create feed")

	// The same URL a second time is a conflict, not a second row.
	dup := env.do(t, http.MethodPost, "/api/v1/feeds", `{"url":"https://example.com/feed.xml"}`, true)
	if dup.Code != http.StatusConflict {
		t.Fatalf("duplicate status = %d, want 409: %s", dup.Code, dup.Body.String())
	}
	if !strings.Contains(dup.Body.String(), "already") {
		t.Errorf("duplicate problem = %s, want a clear message", dup.Body.String())
	}

	listed := decode[[]model.Feed](t, env.do(t, http.MethodGet, "/api/v1/feeds", "", true))
	if len(listed) != 1 || listed[0].ID != feed.ID {
		t.Fatalf("list = %+v, want the one created feed", listed)
	}

	patched := env.do(t, http.MethodPatch, "/api/v1/feeds/"+feed.ID,
		`{"tags":["later"],"interval_seconds":120}`, true)
	if patched.Code != http.StatusOK {
		t.Fatalf("patch status = %d: %s", patched.Code, patched.Body.String())
	}
	updated := decode[model.Feed](t, patched)
	if len(updated.Tags) != 1 || updated.Tags[0] != "later" {
		t.Errorf("patched tags = %#v, want [later]", updated.Tags)
	}
	if updated.IntervalSecs != 120 {
		t.Errorf("patched interval_seconds = %d, want 120", updated.IntervalSecs)
	}
	assertStamped(t, patched, "patch feed")

	// Only the fields present in the body change; the interval survives a
	// tags-only patch.
	tagsOnly := decode[model.Feed](t, env.do(t, http.MethodPatch, "/api/v1/feeds/"+feed.ID,
		`{"tags":["later","more"]}`, true))
	if tagsOnly.IntervalSecs != 120 {
		t.Errorf("interval_seconds = %d after a tags-only patch, want 120", tagsOnly.IntervalSecs)
	}

	deleted := env.do(t, http.MethodDelete, "/api/v1/feeds/"+feed.ID, "", true)
	if deleted.Code != http.StatusNoContent {
		t.Fatalf("delete status = %d: %s", deleted.Code, deleted.Body.String())
	}
	if deleted.Body.Len() != 0 {
		t.Errorf("delete should carry no body, got %q", deleted.Body.String())
	}
	assertStamped(t, deleted, "delete feed")

	if code := env.do(t, http.MethodDelete, "/api/v1/feeds/"+feed.ID, "", true).Code; code != http.StatusNotFound {
		t.Errorf("second delete status = %d, want 404", code)
	}
	if feeds := decode[[]model.Feed](t, env.do(t, http.MethodGet, "/api/v1/feeds", "", true)); len(feeds) != 0 {
		t.Errorf("list after delete = %+v, want empty", feeds)
	}
}

// TestFeedValidation pins the request validation: the URL is required and
// absolute, and the interval override is bounded.
func TestFeedValidation(t *testing.T) {
	env := newTestEnv(t)
	cases := []string{
		`{"url":""}`,
		`{"url":"not-a-url"}`,
		`{"url":"ftp://example.com/feed.xml"}`,
		`{"url":"https://example.com/feed.xml","interval_seconds":10}`,
		`{"url":"https://example.com/feed.xml","interval_seconds":2592001}`,
	}
	for _, body := range cases {
		if code := env.do(t, http.MethodPost, "/api/v1/feeds", body, true).Code; code != http.StatusBadRequest {
			t.Errorf("body %s: status = %d, want 400", body, code)
		}
	}

	// A patch with an out-of-range interval is rejected too.
	feed := createFeed(t, env, `{"url":"https://example.com/feed.xml"}`)
	if code := env.do(t, http.MethodPatch, "/api/v1/feeds/"+feed.ID,
		`{"interval_seconds":10}`, true).Code; code != http.StatusBadRequest {
		t.Errorf("patch bad interval status = %d, want 400", code)
	}
}

// TestFeedMediaTypeValidation pins the feed-specific rule: an assigned type
// must be feed-eligible, while an empty value is accepted because it means
// "infer each entry". A bad value names media_type in the validation problem.
func TestFeedMediaTypeValidation(t *testing.T) {
	env := newTestEnv(t)

	invalid := env.do(t, http.MethodPost, "/api/v1/feeds",
		`{"url":"https://example.com/feed.xml","media_type":"banana"}`, true)
	if invalid.Code != http.StatusBadRequest {
		t.Fatalf("invalid media_type status = %d, want 400: %s", invalid.Code, invalid.Body.String())
	}
	if !strings.Contains(invalid.Body.String(), "media_type") {
		t.Errorf("problem = %s, want it to name media_type", invalid.Body.String())
	}

	// The link-free types are not offerable: a feed entry always has a URL, so
	// an assigned book/movie/tv_show would produce an item unlike a hand-made
	// one. The API, not just the modal, refuses them and says why.
	for _, mediaType := range []string{"book", "movie", "tv_show"} {
		rec := env.do(t, http.MethodPost, "/api/v1/feeds",
			`{"url":"https://example.com/`+mediaType+`.xml","media_type":"`+mediaType+`"}`, true)
		if rec.Code != http.StatusBadRequest {
			t.Errorf("%s media_type status = %d, want 400: %s", mediaType, rec.Code, rec.Body.String())
		}
		if body := rec.Body.String(); !strings.Contains(body, "does not need a link") {
			t.Errorf("%s media_type problem = %s, want the link-free reason", mediaType, body)
		}
	}

	feed := createFeed(t, env, `{"url":"https://example.com/feed.xml","media_type":"Podcast"}`)
	if feed.MediaType != "podcast" {
		t.Fatalf("media_type = %q after create, want normalized podcast", feed.MediaType)
	}

	cleared := decode[model.Feed](t, env.do(t, http.MethodPatch, "/api/v1/feeds/"+feed.ID,
		`{"media_type":""}`, true))
	if cleared.MediaType != "" {
		t.Fatalf("media_type = %q after clearing, want empty", cleared.MediaType)
	}

	badPatch := env.do(t, http.MethodPatch, "/api/v1/feeds/"+feed.ID,
		`{"media_type":"banana"}`, true)
	if badPatch.Code != http.StatusBadRequest {
		t.Fatalf("invalid patch media_type status = %d, want 400: %s", badPatch.Code, badPatch.Body.String())
	}
}

// TestRefreshFeedWithoutPoller pins the disabled case: the endpoint exists but
// explains that no poller is attached instead of failing obscurely.
func TestRefreshFeedWithoutPoller(t *testing.T) {
	env := newTestEnv(t)
	feed := createFeed(t, env, `{"url":"https://example.com/feed.xml"}`)

	rec := env.do(t, http.MethodPost, "/api/v1/feeds/"+feed.ID+"/refresh", "", true)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("refresh status = %d, want 503: %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "not enabled") {
		t.Errorf("refresh problem = %s, want a message naming the disabled poller", rec.Body.String())
	}
}

// TestRefreshFeedWithPoller checks the signal the UI shows: how many items the
// immediate poll created.
func TestRefreshFeedWithPoller(t *testing.T) {
	refresher := &fakeRefresher{}
	env := newFeedTestEnv(t, refresher)
	feed := createFeed(t, env, `{"url":"https://example.com/feed.xml"}`)

	rec := env.do(t, http.MethodPost, "/api/v1/feeds/"+feed.ID+"/refresh", "", true)
	if rec.Code != http.StatusOK {
		t.Fatalf("refresh status = %d: %s", rec.Code, rec.Body.String())
	}
	body := decode[map[string]int](t, rec)
	if body["created"] != 0 {
		t.Errorf("created = %d, want 0", body["created"])
	}
	if refresher.calls != 1 || refresher.feedID != feed.ID {
		t.Errorf("refresher called %d times for %q, want once for %q", refresher.calls, refresher.feedID, feed.ID)
	}

	if code := env.do(t, http.MethodPost, "/api/v1/feeds/does-not-exist/refresh", "", true).Code; code != http.StatusNotFound {
		t.Errorf("refresh missing feed status = %d, want 404", code)
	}
}
