package api_test

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/media-link/media-link/internal/api"
	"github.com/media-link/media-link/internal/auth"
	"github.com/media-link/media-link/internal/config"
	"github.com/media-link/media-link/internal/metadata"
	"github.com/media-link/media-link/internal/model"
	"github.com/media-link/media-link/internal/store"
	"github.com/media-link/media-link/internal/store/opener"
)

type testEnv struct {
	handler http.Handler
	store   store.Store
	token   string
}

// defaultQueueMarkDone returns the shipped default for the QueueMarkDone option,
// derived from config.Load() rather than a hardcoded value, so a test claiming
// "by default" actually exercises the real default. Environment variables that
// could affect Load's validation are pinned to safe values, while the option
// itself is read with its env var cleared.
func defaultQueueMarkDone(t *testing.T) bool {
	t.Helper()
	t.Setenv("MEDIALINK_QUEUE_MARK_DONE", "")
	for _, name := range []string{
		"PG_URL", "PG_HOST", "PG_PORT", "PG_DATABASE", "PG_USER", "PG_PASSWORD", "PG_SSLMODE",
	} {
		t.Setenv("MEDIALINK_"+name, "")
	}
	t.Setenv("MEDIALINK_DB_DRIVER", "sqlite")
	t.Setenv("MEDIALINK_DB_DSN", "data/medialink.db")
	t.Setenv("MEDIALINK_PORT", "8080")
	t.Setenv("MEDIALINK_AUTH_STRATEGIES", "token")
	t.Setenv("MEDIALINK_NOTIFY_ENABLED", "false")
	t.Setenv("MEDIALINK_FEED_ENABLED", "false")
	cfg, err := config.Load()
	if err != nil {
		t.Fatalf("config.Load: %v", err)
	}
	return cfg.QueueMarkDone
}

func newTestEnv(t *testing.T) *testEnv {
	t.Helper()
	cfg := &config.Config{
		DBDriver:             "sqlite",
		DBDSN:                filepath.Join(tempDir(t), "test.db"),
		AuthStrategies:       []string{"token"},
		MetadataFetchEnabled: false,
		MetadataFetchTimeout: time.Second,
		MetadataMaxBodyBytes: 1 << 20,
		// Mirrors the shipped default so the rest of the suite behaves like
		// production; TestQueueMarkDone verifies the default via config.Load.
		QueueMarkDone: true,
	}
	return newTestEnvWithFetcher(t, cfg, nil)
}

func newTestEnvWithFetcher(t *testing.T, cfg *config.Config, fetcher metadata.Fetcher) *testEnv {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	if fetcher == nil {
		fetcher = metadata.New(cfg, logger)
	}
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

	server, err := api.New(cfg, st, fetcher, auth.New(st, cfg, logger), logger, nil)
	if err != nil {
		t.Fatalf("build server: %v", err)
	}
	handler := server.Handler
	return &testEnv{handler: handler, store: st, token: raw}
}

func (e *testEnv) do(t *testing.T, method, path, body string, authorized bool) *httptest.ResponseRecorder {
	t.Helper()
	var reader io.Reader
	if body != "" {
		reader = strings.NewReader(body)
	}
	req := httptest.NewRequest(method, path, reader)
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	if authorized {
		req.Header.Set("Authorization", "Bearer "+e.token)
	}
	recorder := httptest.NewRecorder()
	e.handler.ServeHTTP(recorder, req)
	return recorder
}

func decode[T any](t *testing.T, recorder *httptest.ResponseRecorder) T {
	t.Helper()
	var value T
	if err := json.Unmarshal(recorder.Body.Bytes(), &value); err != nil {
		t.Fatalf("decode response %q: %v", recorder.Body.String(), err)
	}
	return value
}

// TestPageAuthenticationGuard verifies anonymous visitors are redirected to
// the sign-in page and that signed-in visitors see Sign out instead.
func TestPageAuthenticationGuard(t *testing.T) {
	env := newTestEnv(t)

	// The sign-in form must stay reachable without credentials, otherwise a
	// browser with only a localStorage token could never sign in.
	rec := env.do(t, http.MethodGet, "/session", "", false)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "medialink token create") {
		t.Fatalf("anonymous /session: code=%d body=%s", rec.Code, rec.Body.String())
	}

	// A protected page redirects, preserving the original path and query.
	rec = env.do(t, http.MethodGet, "/tags?tag=alpha", "", false)
	if rec.Code != http.StatusFound {
		t.Fatalf("anonymous /tags: status = %d, want 302", rec.Code)
	}
	want := "/session?redirect=%2Ftags%3Ftag%3Dalpha"
	if loc := rec.Header().Get("Location"); loc != want {
		t.Errorf("redirect Location = %q, want %q", loc, want)
	}

	// Authenticated pages render Sign out and no sign-in controls.
	rec = env.do(t, http.MethodGet, "/", "", true)
	if rec.Code != http.StatusOK {
		t.Fatalf("signed-in /: status = %d", rec.Code)
	}
	body := rec.Body.String()
	if !strings.Contains(body, ">Sign out<") || !strings.Contains(body, "data-clear-token") {
		t.Errorf("signed-in page should offer Sign out, got %s", body)
	}
	if strings.Contains(body, "data-sign-in-link") {
		t.Errorf("signed-in page should hide sign-in links, got %s", body)
	}
}

func TestAuthRequired(t *testing.T) {
	env := newTestEnv(t)
	if got := env.do(t, http.MethodGet, "/api/v1/items", "", false).Code; got != http.StatusUnauthorized {
		t.Fatalf("unauthorized status = %d, want 401", got)
	}
	if got := env.do(t, http.MethodGet, "/api/v1/items", "", true).Code; got != http.StatusOK {
		t.Fatalf("authorized status = %d, want 200", got)
	}
}

func TestItemLifecycle(t *testing.T) {
	env := newTestEnv(t)

	created := env.do(t, http.MethodPost, "/api/v1/items", `{
		"title":"Dune", "url":"https://example.com/dune", "media_type":"BOOK",
		"status":"done", "rating":5, "tags":["Sci-Fi"," sci-fi ","books"]
	}`, true)
	if created.Code != http.StatusCreated {
		t.Fatalf("create status = %d: %s", created.Code, created.Body.String())
	}
	item := decode[model.Item](t, created)
	if item.MediaType != "book" || item.Status != "done" {
		t.Fatalf("normalization failed: %+v", item)
	}
	if item.CreatedAt == "" {
		t.Fatal("create response is missing created_at")
	}
	if len(item.Tags) != 2 || item.Tags[0] != "books" || item.Tags[1] != "sci-fi" {
		t.Fatalf("tags = %#v", item.Tags)
	}

	got := env.do(t, http.MethodGet, "/api/v1/items/"+item.ID, "", true)
	if got.Code != http.StatusOK {
		t.Fatalf("get status = %d", got.Code)
	}
	if decode[model.Item](t, got).Title != "Dune" {
		t.Fatal("get returned wrong item")
	}

	patched := env.do(t, http.MethodPatch, "/api/v1/items/"+item.ID, `{"rating":null,"notes":"re-read"}`, true)
	if patched.Code != http.StatusOK {
		t.Fatalf("patch status = %d: %s", patched.Code, patched.Body.String())
	}
	updated := decode[model.Item](t, patched)
	if updated.Rating != nil || updated.Notes != "re-read" {
		t.Fatalf("patch result = %+v", updated)
	}

	replaced := env.do(t, http.MethodPut, "/api/v1/items/"+item.ID, `{
		"title":"Dune Messiah", "url":"https://example.com/dune-messiah"
	}`, true)
	if replaced.Code != http.StatusOK {
		t.Fatalf("replace status = %d: %s", replaced.Code, replaced.Body.String())
	}
	replacedItem := decode[model.Item](t, replaced)
	if replacedItem.Title != "Dune Messiah" {
		t.Fatal("replace returned wrong title")
	}
	if replacedItem.CreatedAt != item.CreatedAt {
		t.Fatalf("replace lost created_at: %q != %q", replacedItem.CreatedAt, item.CreatedAt)
	}

	if code := env.do(t, http.MethodDelete, "/api/v1/items/"+item.ID, "", true).Code; code != http.StatusNoContent {
		t.Fatalf("delete status = %d", code)
	}
	if code := env.do(t, http.MethodGet, "/api/v1/items/"+item.ID, "", true).Code; code != http.StatusNotFound {
		t.Fatalf("get after delete status = %d", code)
	}
}

func TestValidation(t *testing.T) {
	env := newTestEnv(t)
	cases := []string{
		`{"title":"", "url":"https://example.com"}`,
		`{"title":"x", "url":"not-a-url"}`,
		`{"title":"x", "url":"https://example.com", "rating":9}`,
		`{"title":"x", "url":"https://example.com", "media_type":"Bad Type"}`,
		`{"title":"x", "media_type":"article"}`,
	}
	for _, body := range cases {
		if code := env.do(t, http.MethodPost, "/api/v1/items", body, true).Code; code != http.StatusBadRequest {
			t.Fatalf("body %s: status = %d, want 400", body, code)
		}
	}
}

func TestCreateWithoutURLForNoLinkTypes(t *testing.T) {
	env := newTestEnv(t)
	for _, mediaType := range []string{"book", "movie", "tv_show"} {
		body := `{"title":"Link-less ` + mediaType + `","media_type":"` + mediaType + `"}`
		res := env.do(t, http.MethodPost, "/api/v1/items", body, true)
		if res.Code != http.StatusCreated {
			t.Fatalf("%s: status = %d, want 201: %s", mediaType, res.Code, res.Body.String())
		}
		item := decode[model.Item](t, res)
		if item.URL != "" {
			t.Errorf("%s: url = %q, want empty", mediaType, item.URL)
		}
	}
}

func TestPatchEmptyURLForNoLinkType(t *testing.T) {
	env := newTestEnv(t)
	created := decode[model.Item](t, env.do(t, http.MethodPost, "/api/v1/items",
		`{"title":"Dune","media_type":"book"}`, true))

	res := env.do(t, http.MethodPatch, "/api/v1/items/"+created.ID, `{"url":""}`, true)
	if res.Code != http.StatusOK {
		t.Fatalf("patch status = %d, want 200: %s", res.Code, res.Body.String())
	}
	item := decode[model.Item](t, res)
	if item.URL != "" {
		t.Errorf("url = %q, want empty after patch", item.URL)
	}
}

func TestListFiltersAndPagination(t *testing.T) {
	env := newTestEnv(t)
	items := []string{
		`{"title":"Alpha", "url":"https://example.com/a", "media_type":"book", "status":"done", "rating":5, "tags":["fav"]}`,
		`{"title":"Beta", "url":"https://example.com/b", "media_type":"movie", "status":"planned", "tags":["fav"]}`,
		`{"title":"Gamma", "url":"https://example.com/c", "media_type":"book", "status":"done", "rating":3, "tags":["later"]}`,
		`{"title":"Delta", "url":"https://example.com/d", "media_type":"article", "status":"done", "rating":4}`,
	}
	for _, body := range items {
		if code := env.do(t, http.MethodPost, "/api/v1/items", body, true).Code; code != http.StatusCreated {
			t.Fatalf("create failed: %d", code)
		}
	}

	filtered := decode[model.Page[model.Item]](t, env.do(t, http.MethodGet,
		"/api/v1/items?type=book&status=done&tag=fav&min_rating=4", "", true))
	if len(filtered.Items) != 1 || filtered.Items[0].Title != "Alpha" {
		t.Fatalf("filtered = %+v", filtered.Items)
	}

	searched := decode[model.Page[model.Item]](t, env.do(t, http.MethodGet, "/api/v1/items?q=delta", "", true))
	if len(searched.Items) != 1 || searched.Items[0].Title != "Delta" {
		t.Fatalf("search = %+v", searched.Items)
	}
	wildcard := decode[model.Page[model.Item]](t, env.do(t, http.MethodGet, "/api/v1/items?q=%25", "", true))
	if len(wildcard.Items) != 0 {
		t.Fatalf("literal %% search should match nothing, got %+v", wildcard.Items)
	}

	seen := map[string]bool{}
	cursor := ""
	total := 0
	for {
		path := "/api/v1/items?limit=2&sort=title&order=asc"
		if cursor != "" {
			path += "&cursor=" + cursor
		}
		page := decode[model.Page[model.Item]](t, env.do(t, http.MethodGet, path, "", true))
		for _, item := range page.Items {
			if seen[item.ID] {
				t.Fatalf("duplicate item %s", item.ID)
			}
			seen[item.ID] = true
			total++
		}
		if !page.HasMore {
			break
		}
		cursor = page.NextCursor
		if cursor == "" {
			t.Fatal("has_more without cursor")
		}
	}
	if total != 4 {
		t.Fatalf("paginated total = %d, want 4", total)
	}
}

// TestListExposesThumbnailFetchState pins the contract the web UI relies on
// to decide which items still need a thumbnail fetch: every list item carries
// fetched_at and thumbnail_url, and fetched_at is null until a metadata fetch
// has been performed for that item.
func TestListExposesThumbnailFetchState(t *testing.T) {
	fetcher := &stubFetcher{meta: scraped()}
	env := newTestEnvWithFetcher(t, metadataTestConfig(t), fetcher)

	created := env.do(t, http.MethodPost, "/api/v1/items", `{
		"title":"Manual title", "url":"https://example.com/a", "media_type":"article"
	}`, true)
	if created.Code != http.StatusCreated {
		t.Fatalf("create status = %d: %s", created.Code, created.Body.String())
	}
	item := decode[model.Item](t, created)

	// Before any fetch the item reports no fetch and no thumbnail, so the UI
	// knows it still needs one.
	page := decode[model.Page[model.Item]](t, env.do(t, http.MethodGet, "/api/v1/items", "", true))
	if len(page.Items) != 1 {
		t.Fatalf("list items = %d, want 1", len(page.Items))
	}
	if page.Items[0].FetchedAt != nil {
		t.Errorf("fetched_at = %v, want null before a fetch", *page.Items[0].FetchedAt)
	}
	if page.Items[0].ThumbnailURL != "" {
		t.Errorf("thumbnail_url = %q, want empty before a fetch", page.Items[0].ThumbnailURL)
	}

	// After a fetch both fields are populated, so the UI skips the item.
	res := env.do(t, http.MethodPost, "/api/v1/metadata/fetch",
		`{"url":"https://example.com/a","item_id":"`+item.ID+`"}`, true)
	if res.Code != http.StatusOK {
		t.Fatalf("fetch status = %d: %s", res.Code, res.Body.String())
	}
	page = decode[model.Page[model.Item]](t, env.do(t, http.MethodGet, "/api/v1/items", "", true))
	if page.Items[0].FetchedAt == nil {
		t.Error("fetched_at is null after a fetch, want a timestamp")
	}
	if page.Items[0].ThumbnailURL != "https://example.com/cover.jpg" {
		t.Errorf("thumbnail_url = %q, want the scraped image", page.Items[0].ThumbnailURL)
	}
}

func TestTagsAndStats(t *testing.T) {
	env := newTestEnv(t)
	for _, body := range []string{
		`{"title":"A", "url":"https://example.com/a", "media_type":"book", "status":"done", "rating":4, "tags":["one"]}`,
		`{"title":"B", "url":"https://example.com/b", "media_type":"movie", "status":"planned", "rating":2, "tags":["one","two"]}`,
	} {
		if code := env.do(t, http.MethodPost, "/api/v1/items", body, true).Code; code != http.StatusCreated {
			t.Fatalf("create failed: %d", code)
		}
	}

	tags := decode[[]model.TagWithCount](t, env.do(t, http.MethodGet, "/api/v1/tags", "", true))
	if len(tags) != 2 || tags[0].Name != "one" || tags[0].ItemCount != 2 {
		t.Fatalf("tags = %+v", tags)
	}

	stats := decode[model.Stats](t, env.do(t, http.MethodGet, "/api/v1/stats", "", true))
	if stats.TotalItems != 2 || stats.TotalTags != 2 || stats.RatedItems != 2 {
		t.Fatalf("stats = %+v", stats)
	}
	if stats.AverageRating < 2.9 || stats.AverageRating > 3.1 {
		t.Fatalf("average rating = %f", stats.AverageRating)
	}
	if len(stats.ByType) != 2 || len(stats.ByStatus) != 2 || len(stats.ByTag) != 2 {
		t.Fatalf("stats buckets = %+v", stats)
	}

	tagID := tags[0].ID
	if code := env.do(t, http.MethodPatch, "/api/v1/tags/"+tagID, `{"name":"renamed"}`, true).Code; code != http.StatusOK {
		t.Fatalf("rename tag status = %d", code)
	}
	if code := env.do(t, http.MethodDelete, "/api/v1/tags/"+tagID, "", true).Code; code != http.StatusNoContent {
		t.Fatalf("delete tag status = %d", code)
	}
}

// statsBucketCount returns the count for value in a stats bucket list, or 0
// when the bucket is absent from the response.
func statsBucketCount(buckets []model.CountByValue, value string) int {
	for _, bucket := range buckets {
		if bucket.Value == value {
			return bucket.Count
		}
	}
	return 0
}

// TestFilteredStatsNarrowsCounts verifies GET /api/v1/stats accepts the same
// filters as GET /api/v1/items and computes every bucket over just the matching
// items. With no filter params the response must still describe the whole
// library, which the separate Stats page relies on.
func TestFilteredStatsNarrowsCounts(t *testing.T) {
	env := newTestEnv(t)
	for _, body := range []string{
		`{"title":"Alpha Book", "url":"https://example.com/a", "media_type":"book", "status":"done", "rating":5, "tags":["one","shared"]}`,
		`{"title":"Beta Movie", "url":"https://example.com/b", "media_type":"movie", "status":"done", "rating":3, "tags":["shared"]}`,
		`{"title":"Gamma Book", "url":"https://example.com/c", "media_type":"book", "status":"planned", "rating":1, "tags":["two"]}`,
	} {
		if code := env.do(t, http.MethodPost, "/api/v1/items", body, true).Code; code != http.StatusCreated {
			t.Fatalf("create failed: %d", code)
		}
	}

	all := decode[model.Stats](t, env.do(t, http.MethodGet, "/api/v1/stats", "", true))
	if all.TotalItems != 3 {
		t.Fatalf("unfiltered total_items = %d, want 3", all.TotalItems)
	}
	if statsBucketCount(all.ByType, "book") != 2 || statsBucketCount(all.ByType, "movie") != 1 {
		t.Fatalf("unfiltered by_type = %+v, want book:2 movie:1", all.ByType)
	}

	// status=done: only Alpha (book) and Beta (movie) match.
	done := decode[model.Stats](t, env.do(t, http.MethodGet, "/api/v1/stats?status=done", "", true))
	if done.TotalItems != 2 {
		t.Errorf("status=done total_items = %d, want 2", done.TotalItems)
	}
	if statsBucketCount(done.ByType, "book") != 1 || statsBucketCount(done.ByType, "movie") != 1 {
		t.Errorf("status=done by_type = %+v, want book:1 movie:1", done.ByType)
	}
	if statsBucketCount(done.ByStatus, "done") != 2 {
		t.Errorf("status=done by_status = %+v, want done:2", done.ByStatus)
	}
	if statsBucketCount(done.ByStatus, "planned") != 0 {
		t.Errorf("status=done by_status includes planned: %+v", done.ByStatus)
	}

	// type=book: only the two books; no other type may have a non-zero count.
	books := decode[model.Stats](t, env.do(t, http.MethodGet, "/api/v1/stats?type=book", "", true))
	if books.TotalItems != 2 {
		t.Errorf("type=book total_items = %d, want 2", books.TotalItems)
	}
	if statsBucketCount(books.ByType, "book") != 2 {
		t.Errorf("type=book by_type = %+v, want book:2", books.ByType)
	}
	for _, bucket := range books.ByType {
		if bucket.Value != "book" && bucket.Count != 0 {
			t.Errorf("type=book gave non-zero count for %q: %d", bucket.Value, bucket.Count)
		}
	}

	// q=gamma: matches the same item GET /api/v1/items?q=gamma returns.
	searched := decode[model.Stats](t, env.do(t, http.MethodGet, "/api/v1/stats?q=gamma", "", true))
	list := decode[model.Page[model.Item]](t, env.do(t, http.MethodGet, "/api/v1/items?q=gamma", "", true))
	if len(list.Items) != 1 || list.Items[0].Title != "Gamma Book" {
		t.Fatalf("items?q=gamma = %+v, want Gamma Book", list.Items)
	}
	if searched.TotalItems != len(list.Items) {
		t.Errorf("stats?q=gamma total_items = %d, want %d", searched.TotalItems, len(list.Items))
	}
	if statsBucketCount(searched.ByType, "book") != 1 || statsBucketCount(searched.ByType, "movie") != 0 {
		t.Errorf("stats?q=gamma by_type = %+v, want book:1", searched.ByType)
	}

	// tag=one: only Alpha carries it.
	tagged := decode[model.Stats](t, env.do(t, http.MethodGet, "/api/v1/stats?tag=one", "", true))
	if tagged.TotalItems != 1 {
		t.Errorf("tag=one total_items = %d, want 1", tagged.TotalItems)
	}
	if statsBucketCount(tagged.ByType, "book") != 1 || statsBucketCount(tagged.ByType, "movie") != 0 {
		t.Errorf("tag=one by_type = %+v, want book:1", tagged.ByType)
	}
	if statsBucketCount(tagged.ByStatus, "done") != 1 || statsBucketCount(tagged.ByStatus, "planned") != 0 {
		t.Errorf("tag=one by_status = %+v, want done:1", tagged.ByStatus)
	}

	// rating range 4..5: only Alpha (rated 5).
	rated := decode[model.Stats](t, env.do(t, http.MethodGet, "/api/v1/stats?min_rating=4&max_rating=5", "", true))
	if rated.TotalItems != 1 {
		t.Errorf("rating range total_items = %d, want 1", rated.TotalItems)
	}
	if rated.RatedItems != 1 || rated.AverageRating < 4.9 || rated.AverageRating > 5.1 {
		t.Errorf("rating range rated_items=%d avg=%f, want 1 / 5", rated.RatedItems, rated.AverageRating)
	}
	if statsBucketCount(rated.ByType, "book") != 1 || statsBucketCount(rated.ByType, "movie") != 0 {
		t.Errorf("rating range by_type = %+v, want book:1", rated.ByType)
	}
}

func TestHealthEndpointsArePublic(t *testing.T) {
	env := newTestEnv(t)
	for _, path := range []string{"/healthz", "/readyz", "/version"} {
		if code := env.do(t, http.MethodGet, path, "", false).Code; code != http.StatusOK {
			t.Fatalf("%s status = %d", path, code)
		}
	}
}

func TestMeEndpoint(t *testing.T) {
	env := newTestEnv(t)

	if code := env.do(t, http.MethodGet, "/api/v1/me", "", false).Code; code != http.StatusUnauthorized {
		t.Fatalf("unauthorized /me status = %d, want 401", code)
	}
	got := env.do(t, http.MethodGet, "/api/v1/me", "", true)
	if got.Code != http.StatusOK {
		t.Fatalf("authorized /me status = %d, want 200: %s", got.Code, got.Body.String())
	}
	var me struct {
		Subject string   `json:"subject"`
		Source  string   `json:"source"`
		Scopes  []string `json:"scopes"`
	}
	if err := json.Unmarshal(got.Body.Bytes(), &me); err != nil {
		t.Fatalf("decode /me: %v", err)
	}
	if me.Subject != "" {
		t.Errorf("subject = %q, want empty (token has no subject)", me.Subject)
	}
	if me.Source != "token" {
		t.Errorf("source = %q, want token", me.Source)
	}
	if len(me.Scopes) != 2 || me.Scopes[0] != "read" || me.Scopes[1] != "write" {
		t.Errorf("scopes = %v", me.Scopes)
	}
}

func TestTagIDsOnItems(t *testing.T) {
	env := newTestEnv(t)
	body := `{"title":"T","url":"https://example.com/t","media_type":"book","status":"done","rating":5,"tags":["alpha","beta"]}`
	created := env.do(t, http.MethodPost, "/api/v1/items", body, true)

	var item model.Item
	if err := json.Unmarshal(created.Body.Bytes(), &item); err != nil {
		t.Fatalf("decode create response: %v", err)
	}
	if len(item.TagIDs) != 2 {
		t.Fatalf("create tag_ids = %v, want 2 entries", item.TagIDs)
	}

	got := env.do(t, http.MethodGet, "/api/v1/items/"+item.ID, "", true)
	var gotItem model.Item
	if err := json.Unmarshal(got.Body.Bytes(), &gotItem); err != nil {
		t.Fatalf("decode get response: %v", err)
	}
	if len(gotItem.TagIDs) != 2 || len(gotItem.Tags) != 2 {
		t.Fatalf("get tag_ids/tags = %+v, want 2 each", gotItem)
	}

	// Filtering by tag must also return tag_ids.
	filtered := env.do(t, http.MethodGet, "/api/v1/items?tag=alpha", "", true)
	var page model.Page[model.Item]
	if err := json.Unmarshal(filtered.Body.Bytes(), &page); err != nil {
		t.Fatalf("decode filtered response: %v", err)
	}
	if len(page.Items) != 1 || len(page.Items[0].TagIDs) != 2 {
		t.Fatalf("filtered tag_ids = %+v", page.Items[0].TagIDs)
	}
}

// TestBasePathRouting verifies the UI is served under a base path prefix and
// that requests without the prefix still work (Cloudflare subpath deployment).
func TestBasePathRouting(t *testing.T) {
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	cfg := &config.Config{
		DBDriver:             "sqlite",
		DBDSN:                filepath.Join(tempDir(t), "test.db"),
		AuthStrategies:       []string{"token"},
		MetadataFetchEnabled: false,
		UIBasePath:           "/app",
	}
	st, err := opener.Open(context.Background(), cfg, logger)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	defer st.Close()

	raw, hash, prefix, err := auth.Generate()
	if err != nil {
		t.Fatalf("generate token: %v", err)
	}
	if err := st.CreateToken(context.Background(), &model.Token{
		Name: "test", Prefix: prefix, TokenHash: hash, Scopes: []string{"read", "write"},
	}); err != nil {
		t.Fatalf("create token: %v", err)
	}

	srv, err := api.New(cfg, st, metadata.New(cfg, logger), auth.New(st, cfg, logger), logger, nil)
	if err != nil {
		t.Fatalf("build server: %v", err)
	}
	h := srv.Handler

	// With prefix: /app/session renders the sign-in page.
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/app/session", nil)
	req.Header.Set("Authorization", "Bearer "+raw)
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /app/session: status = %d (%s)", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "medialink token create") {
		t.Errorf("expected sign-in form under base path, got %q", rec.Body.String())
	}

	// Anonymous pages redirect to the sign-in page with a safe return URL.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/app/tags", nil))
	if rec.Code != http.StatusFound {
		t.Fatalf("GET /app/tags anonymous: status = %d", rec.Code)
	}
	if loc := rec.Header().Get("Location"); loc != "/app/session?redirect=%2Fapp%2Ftags" {
		t.Errorf("redirect Location = %q, want /app/session?redirect=%%2Fapp%%2Ftags", loc)
	}

	// With a valid token the tags page renders and offers Sign out instead.
	rec = httptest.NewRecorder()
	tagsReq := httptest.NewRequest(http.MethodGet, "/app/tags", nil)
	tagsReq.Header.Set("Authorization", "Bearer "+raw)
	h.ServeHTTP(rec, tagsReq)
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "Loading tags") {
		t.Errorf("expected tags page under base path, got code=%d body=%s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "Sign out") || strings.Contains(rec.Body.String(), "data-sign-in-link") {
		t.Errorf("signed-in page should offer Sign out and hide sign-in links, got %s", rec.Body.String())
	}

	// Without prefix: /session still works at the origin root.
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/session", nil))
	if rec.Code != http.StatusOK || !strings.Contains(rec.Body.String(), "Sign in") {
		t.Errorf("expected sign-in page without prefix, got code=%d body=%s", rec.Code, rec.Body.String())
	}

	// API calls under the prefix still resolve.
	rec = httptest.NewRecorder()
	meReq := httptest.NewRequest(http.MethodGet, "/app/api/v1/me", nil)
	meReq.Header.Set("Authorization", "Bearer "+raw)
	h.ServeHTTP(rec, meReq)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /app/api/v1/me: status = %d (%s)", rec.Code, rec.Body.String())
	}
}

// TestStaticAssetsServed verifies the embedded CSS/JS files actually resolve
// at /static/*. The HTML template only asserts the link tags exist; without
// this test a broken embedded path silently 404s every stylesheet and script.
func TestStaticAssetsServed(t *testing.T) {
	env := newTestEnv(t)

	cases := []struct {
		path string
		want string
	}{
		{"/static/css/app.css", ":root"},
		{"/static/js/app.js", "Media Link web UI logic"},
	}
	for _, tc := range cases {
		rec := env.do(t, http.MethodGet, tc.path, "", false)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s: status = %d", tc.path, rec.Code)
		}
		if !strings.Contains(rec.Body.String(), tc.want) {
			t.Errorf("GET %s: expected %q in body", tc.path, tc.want)
		}
	}
}

// TestStaticAssetsCacheControl pins the caching policy for static assets.
//
// The UI references assets with a content hash (?v=…), so they are
// content-addressed and can be cached immutably. An unhashed URL is not
// content-addressed and must be revalidated.
//
// This matters because Go's file server sends no Cache-Control at all, so
// browsers heuristically cache assets - which is how a redeploy ends up
// serving stale JavaScript to every open tab.
func TestStaticAssetsCacheControl(t *testing.T) {
	env := newTestEnv(t)

	cases := []struct {
		name   string
		path   string
		want   string
		absent []string
	}{
		{
			name: "versioned asset is immutable",
			path: "/static/js/app.js?v=deadbeef",
			want: "public, max-age=31536000, immutable",
		},
		{
			name: "unversioned asset is revalidated",
			path: "/static/js/app.js",
			want: "public, max-age=3600, must-revalidate",
			// An immutable unversioned URL would defeat the point.
			absent: []string{"immutable"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := env.do(t, http.MethodGet, tc.path, "", false)
			if rec.Code != http.StatusOK {
				t.Fatalf("GET %s: status = %d", tc.path, rec.Code)
			}
			got := rec.Header().Get("Cache-Control")
			if got != tc.want {
				t.Errorf("GET %s: Cache-Control = %q, want %q", tc.path, got, tc.want)
			}
			for _, a := range tc.absent {
				if strings.Contains(got, a) {
					t.Errorf("GET %s: Cache-Control %q must not contain %q", tc.path, got, a)
				}
			}
		})
	}
}

// TestStaticAssetsCacheControlIgnoresEmptyVersion makes sure a bare ?v= (an
// empty version) is treated as unversioned rather than as a content hash.
func TestStaticAssetsCacheControlIgnoresEmptyVersion(t *testing.T) {
	env := newTestEnv(t)
	rec := env.do(t, http.MethodGet, "/static/js/app.js?v=", "", false)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET status = %d", rec.Code)
	}
	if got := rec.Header().Get("Cache-Control"); got != "public, max-age=3600, must-revalidate" {
		t.Errorf("Cache-Control = %q, want the unversioned policy", got)
	}
}

// TestStaticAssetVersionMatchesEmbeddedBytes checks that the hash the UI puts
// in the asset URL is the hash of the bytes the server actually serves. If the
// two disagreed, a browser would cache the old file under the new URL and the
// cache-busting would silently stop working.
func TestStaticAssetVersionMatchesEmbeddedBytes(t *testing.T) {
	env := newTestEnv(t)

	// The page references the assets with the hash the server computes.
	page := env.do(t, http.MethodGet, "/session", "", false)
	if page.Code != http.StatusOK {
		t.Fatalf("GET /session: status = %d", page.Code)
	}
	ref := regexp.MustCompile(`src="/static/js/app\.js\?v=([0-9a-f]+)"`).FindStringSubmatch(page.Body.String())
	if ref == nil {
		t.Fatalf("page does not reference a versioned app.js: %s", page.Body.String())
	}

	// Fetching that exact URL must return the file, and it must be cached
	// immutably because it carries the version.
	asset := env.do(t, http.MethodGet, "/static/js/app.js?v="+ref[1], "", false)
	if asset.Code != http.StatusOK {
		t.Fatalf("GET versioned asset: status = %d", asset.Code)
	}
	if got := asset.Header().Get("Cache-Control"); !strings.Contains(got, "immutable") {
		t.Errorf("versioned asset Cache-Control = %q, want an immutable policy", got)
	}
}

// readChangeToken polls GET /api/v1/changes and returns its token.
func readChangeToken(t *testing.T, env *testEnv) string {
	t.Helper()
	rec := env.do(t, http.MethodGet, "/api/v1/changes", "", true)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET /api/v1/changes: status = %d (%s)", rec.Code, rec.Body.String())
	}
	var body struct {
		Token string `json:"token"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode changes response %q: %v", rec.Body.String(), err)
	}
	if body.Token == "" {
		t.Fatal("changes response has an empty token")
	}
	return body.Token
}

// assertStamped checks the mutation reported the token of the state it wrote, so
// the client can move its polling baseline without waiting for the next poll.
func assertStamped(t *testing.T, rec *httptest.ResponseRecorder, what string) string {
	t.Helper()
	stamped := rec.Header().Get("X-Change-Token")
	if stamped == "" {
		t.Fatalf("%s response is missing the X-Change-Token header", what)
	}
	return stamped
}

// TestChangesEndpoint covers the cross-tab sync contract: the endpoint is
// authenticated, stable while nothing happens, and moves with every mutation —
// and each mutation hands back the token of the state it wrote.
func TestChangesEndpoint(t *testing.T) {
	env := newTestEnv(t)

	// A GET, so the CSRF guard does not apply, but the auth middleware does.
	if code := env.do(t, http.MethodGet, "/api/v1/changes", "", false).Code; code != http.StatusUnauthorized {
		t.Fatalf("unauthorized status = %d, want 401", code)
	}

	before := readChangeToken(t, env)
	if after := readChangeToken(t, env); after != before {
		t.Fatalf("token moved between two polls with no write: %q -> %q", before, after)
	}

	created := env.do(t, http.MethodPost, "/api/v1/items",
		`{"title":"Dune","url":"https://example.com/dune","tags":["sci-fi"]}`, true)
	if created.Code != http.StatusCreated {
		t.Fatalf("create status = %d: %s", created.Code, created.Body.String())
	}
	item := decode[model.Item](t, created)
	token := assertStamped(t, created, "create item")
	if token == before {
		t.Fatal("creating an item did not change the token")
	}
	if polled := readChangeToken(t, env); polled != token {
		t.Fatalf("token after create: polled %q, header %q", polled, token)
	}
	before = token

	patched := env.do(t, http.MethodPatch, "/api/v1/items/"+item.ID, `{"notes":"re-read"}`, true)
	if patched.Code != http.StatusOK {
		t.Fatalf("patch status = %d", patched.Code)
	}
	token = assertStamped(t, patched, "patch item")
	if token == before {
		t.Fatal("patching an item did not change the token")
	}
	before = token

	// Tags: the rename is the mutation that needs tags.updated_at, and a delete
	// removes a row, which is what the token's COUNT half is for.
	tagID := decode[[]model.TagWithCount](t, env.do(t, http.MethodGet, "/api/v1/tags", "", true))[0].ID
	renamed := env.do(t, http.MethodPatch, "/api/v1/tags/"+tagID, `{"name":"classics"}`, true)
	if renamed.Code != http.StatusOK {
		t.Fatalf("rename tag status = %d: %s", renamed.Code, renamed.Body.String())
	}
	token = assertStamped(t, renamed, "rename tag")
	if token == before {
		t.Fatal("renaming a tag did not change the token")
	}
	before = token

	deletedTag := env.do(t, http.MethodDelete, "/api/v1/tags/"+tagID, "", true)
	if deletedTag.Code != http.StatusNoContent {
		t.Fatalf("delete tag status = %d", deletedTag.Code)
	}
	token = assertStamped(t, deletedTag, "delete tag")
	if token == before {
		t.Fatal("deleting a tag did not change the token")
	}
	if deletedTag.Body.Len() != 0 {
		t.Errorf("delete tag should carry no body, got %q", deletedTag.Body.String())
	}
	before = token

	deletedItem := env.do(t, http.MethodDelete, "/api/v1/items/"+item.ID, "", true)
	if deletedItem.Code != http.StatusNoContent {
		t.Fatalf("delete item status = %d", deletedItem.Code)
	}
	token = assertStamped(t, deletedItem, "delete item")
	if token == before {
		t.Fatal("deleting an item did not change the token")
	}
	if polled := readChangeToken(t, env); polled != token {
		t.Fatalf("token after delete: polled %q, header %q", polled, token)
	}
}

// TestFailedMutationCarriesNoToken keeps the baseline honest: a rejected write
// must not stamp a token, or the tab that made it would swallow the change that
// another tab actually did make.
func TestFailedMutationCarriesNoToken(t *testing.T) {
	env := newTestEnv(t)
	before := readChangeToken(t, env)

	missing := env.do(t, http.MethodDelete, "/api/v1/items/does-not-exist", "", true)
	if missing.Code != http.StatusNotFound {
		t.Fatalf("delete missing item status = %d, want 404", missing.Code)
	}
	if stamped := missing.Header().Get("X-Change-Token"); stamped != "" {
		t.Errorf("404 response stamped a change token: %q", stamped)
	}
	if got := readChangeToken(t, env); got != before {
		t.Errorf("a failed delete moved the token: %q -> %q", before, got)
	}

	invalid := env.do(t, http.MethodPost, "/api/v1/items", `{"title":""}`, true)
	if invalid.Code != http.StatusBadRequest {
		t.Fatalf("invalid create status = %d, want 400", invalid.Code)
	}
	if stamped := invalid.Header().Get("X-Change-Token"); stamped != "" {
		t.Errorf("400 response stamped a change token: %q", stamped)
	}
}

// failingChangesStore fails only the change-token read. Auth still validates
// against the wrapped store, so a request reaches the handler and fails there.
type failingChangesStore struct {
	store.Store
}

func (failingChangesStore) ChangeToken(context.Context) (string, error) {
	return "", errors.New("change token unavailable")
}

// TestChangesRequestLogging pins the log level of the polled endpoint: a
// successful poll must stay out of INFO (DEBUG only) and a failed poll must be
// reported at ERROR.
func TestChangesRequestLogging(t *testing.T) {
	cfg := &config.Config{
		DBDriver:             "sqlite",
		DBDSN:                filepath.Join(tempDir(t), "test.db"),
		AuthStrategies:       []string{"token"},
		MetadataFetchEnabled: false,
	}
	var logs bytes.Buffer
	logger := slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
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

	okServer, err := api.New(cfg, st, metadata.New(cfg, logger), auth.New(st, cfg, logger), logger, nil)
	if err != nil {
		t.Fatalf("build server: %v", err)
	}
	failServer, err := api.New(cfg, failingChangesStore{Store: st}, metadata.New(cfg, logger), auth.New(st, cfg, logger), logger, nil)
	if err != nil {
		t.Fatalf("build failing server: %v", err)
	}

	do := func(h http.Handler) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/changes", nil)
		req.Header.Set("Authorization", "Bearer "+raw)
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		return rec
	}
	requestLine := func(out string) string {
		for _, line := range strings.Split(out, "\n") {
			if strings.Contains(line, "msg=request") {
				return line
			}
		}
		return ""
	}

	logs.Reset()
	if rec := do(okServer.Handler); rec.Code != http.StatusOK {
		t.Fatalf("successful changes status = %d: %s", rec.Code, rec.Body.String())
	}
	out := logs.String()
	if strings.Contains(out, "level=INFO") {
		t.Errorf("successful /changes produced an INFO record:\n%s", out)
	}
	line := requestLine(out)
	if line == "" || !strings.Contains(line, "level=DEBUG") {
		t.Errorf("successful /changes request record = %q, want level=DEBUG", line)
	}

	logs.Reset()
	if rec := do(failServer.Handler); rec.Code != http.StatusInternalServerError {
		t.Fatalf("failing changes status = %d, want 500", rec.Code)
	}
	line = requestLine(logs.String())
	if line == "" || !strings.Contains(line, "level=ERROR") || !strings.Contains(line, "path=/api/v1/changes") {
		t.Errorf("failed /changes request record = %q, want an ERROR record for /api/v1/changes", line)
	}
}
