package api_test

import (
	"context"
	"errors"
	"net/http"
	"path/filepath"
	"testing"
	"time"

	"github.com/media-link/media-link/internal/config"
	"github.com/media-link/media-link/internal/metadata"
	"github.com/media-link/media-link/internal/model"
)

type stubFetcher struct {
	meta  *model.Metadata
	err   error
	calls int
}

func (s *stubFetcher) Fetch(_ context.Context, _ string) (*model.Metadata, error) {
	s.calls++
	return s.meta, s.err
}

func metadataTestConfig(t *testing.T) *config.Config {
	t.Helper()
	return &config.Config{
		DBDriver:                   "sqlite",
		DBDSN:                      filepath.Join(t.TempDir(), "test.db"),
		AuthStrategies:             []string{"token"},
		MetadataFetchEnabled:       true,
		MetadataFetchTimeout:       time.Second,
		MetadataMaxBodyBytes:       1 << 20,
		MetadataRateLimitPerMinute: 30,
	}
}

func scraped() *model.Metadata {
	return &model.Metadata{
		Title:         "Scraped Title",
		Description:   "Scraped summary",
		ThumbnailURL:  "https://example.com/cover.jpg",
		SuggestedType: "article",
		Source:        "opengraph",
	}
}

func TestCreateAndPatchPersistDescription(t *testing.T) {
	env := newTestEnv(t)
	created := env.do(t, http.MethodPost, "/api/v1/items", `{
		"title":"Manual", "url":"https://example.com/a", "media_type":"article",
		"description":"My own summary"
	}`, true)
	if created.Code != http.StatusCreated {
		t.Fatalf("create status = %d: %s", created.Code, created.Body.String())
	}
	item := decode[model.Item](t, created)
	if item.Description != "My own summary" {
		t.Fatalf("description = %q", item.Description)
	}

	patched := env.do(t, http.MethodPatch, "/api/v1/items/"+item.ID, `{"description":"Updated summary"}`, true)
	if patched.Code != http.StatusOK {
		t.Fatalf("patch status = %d: %s", patched.Code, patched.Body.String())
	}
	if got := decode[model.Item](t, patched).Description; got != "Updated summary" {
		t.Fatalf("patched description = %q", got)
	}
}

func TestMetadataFetchPreview(t *testing.T) {
	fetcher := &stubFetcher{meta: scraped()}
	env := newTestEnvWithFetcher(t, metadataTestConfig(t), fetcher)

	res := env.do(t, http.MethodPost, "/api/v1/metadata/fetch", `{"url":"https://example.com/a"}`, true)
	if res.Code != http.StatusOK {
		t.Fatalf("fetch status = %d: %s", res.Code, res.Body.String())
	}
	meta := decode[model.Metadata](t, res)
	if meta.Title != "Scraped Title" || meta.Description != "Scraped summary" || meta.Source != "opengraph" {
		t.Fatalf("metadata = %+v", meta)
	}
	if fetcher.calls != 1 {
		t.Fatalf("fetch calls = %d, want 1", fetcher.calls)
	}
}

func TestMetadataFetchAppliesToItem(t *testing.T) {
	fetcher := &stubFetcher{meta: scraped()}
	env := newTestEnvWithFetcher(t, metadataTestConfig(t), fetcher)

	created := env.do(t, http.MethodPost, "/api/v1/items", `{
		"title":"Manual title", "url":"https://example.com/a", "media_type":"article"
	}`, true)
	item := decode[model.Item](t, created)

	res := env.do(t, http.MethodPost, "/api/v1/metadata/fetch",
		`{"url":"https://example.com/a","item_id":"`+item.ID+`"}`, true)
	if res.Code != http.StatusOK {
		t.Fatalf("fetch status = %d: %s", res.Code, res.Body.String())
	}
	updated := decode[model.Item](t, res)
	if updated.Title != "Manual title" {
		t.Fatalf("title should not be replaced without overwrite: %q", updated.Title)
	}
	if updated.Description != "Scraped summary" || updated.ThumbnailURL != "https://example.com/cover.jpg" {
		t.Fatalf("metadata not applied: %+v", updated)
	}
	if updated.FetchedAt == nil {
		t.Fatal("fetched_at was not set")
	}

	res = env.do(t, http.MethodPost, "/api/v1/metadata/fetch",
		`{"url":"https://example.com/a","item_id":"`+item.ID+`","overwrite":true}`, true)
	if got := decode[model.Item](t, res).Title; got != "Scraped Title" {
		t.Fatalf("title with overwrite = %q", got)
	}
}

func TestMetadataFetchFillsEmptyTitle(t *testing.T) {
	fetcher := &stubFetcher{meta: scraped()}
	env := newTestEnvWithFetcher(t, metadataTestConfig(t), fetcher)

	item := &model.Item{Title: "", URL: "https://example.com/a", MediaType: "article", Status: "planned"}
	if err := env.store.CreateItem(context.Background(), item); err != nil {
		t.Fatalf("create item: %v", err)
	}
	res := env.do(t, http.MethodPost, "/api/v1/metadata/fetch",
		`{"url":"https://example.com/a","item_id":"`+item.ID+`"}`, true)
	if res.Code != http.StatusOK {
		t.Fatalf("fetch status = %d: %s", res.Code, res.Body.String())
	}
	if got := decode[model.Item](t, res).Title; got != "Scraped Title" {
		t.Fatalf("title = %q", got)
	}
}

func TestMetadataFetchDisabledAndBadURL(t *testing.T) {
	cfg := metadataTestConfig(t)
	cfg.MetadataFetchEnabled = false
	disabled := newTestEnvWithFetcher(t, cfg, metadata.New(cfg, nil))
	res := disabled.do(t, http.MethodPost, "/api/v1/metadata/fetch", `{"url":"https://example.com/a"}`, true)
	if res.Code != http.StatusServiceUnavailable {
		t.Fatalf("disabled status = %d: %s", res.Code, res.Body.String())
	}

	cfg = metadataTestConfig(t)
	enabled := newTestEnvWithFetcher(t, cfg, metadata.New(cfg, nil))
	res = enabled.do(t, http.MethodPost, "/api/v1/metadata/fetch", `{"url":"http://127.0.0.1:8080/"}`, true)
	if res.Code != http.StatusUnprocessableEntity {
		t.Fatalf("loopback URL status = %d: %s", res.Code, res.Body.String())
	}
}

func TestMetadataFetchRateLimit(t *testing.T) {
	cfg := metadataTestConfig(t)
	cfg.MetadataRateLimitPerMinute = 1
	env := newTestEnvWithFetcher(t, cfg, &stubFetcher{meta: scraped()})

	body := `{"url":"https://example.com/a"}`
	if res := env.do(t, http.MethodPost, "/api/v1/metadata/fetch", body, true); res.Code != http.StatusOK {
		t.Fatalf("first fetch status = %d: %s", res.Code, res.Body.String())
	}
	res := env.do(t, http.MethodPost, "/api/v1/metadata/fetch", body, true)
	if res.Code != http.StatusTooManyRequests {
		t.Fatalf("second fetch status = %d: %s", res.Code, res.Body.String())
	}
	if res.Header().Get("Retry-After") == "" {
		t.Fatal("missing Retry-After header")
	}
}

func TestMetadataFetchErrorMapping(t *testing.T) {
	cases := []struct {
		err  error
		want int
	}{
		{metadata.ErrDisabled, http.StatusServiceUnavailable},
		{metadata.ErrInvalidURL, http.StatusUnprocessableEntity},
		{metadata.ErrBlocked, http.StatusUnprocessableEntity},
		{metadata.ErrUnsupportedContent, http.StatusUnsupportedMediaType},
		{metadata.ErrTimeout, http.StatusGatewayTimeout},
		{errors.New("boom"), http.StatusBadGateway},
	}
	for _, tc := range cases {
		env := newTestEnvWithFetcher(t, metadataTestConfig(t), &stubFetcher{err: tc.err})
		res := env.do(t, http.MethodPost, "/api/v1/metadata/fetch", `{"url":"https://example.com/a"}`, true)
		if res.Code != tc.want {
			t.Errorf("error %v: status = %d, want %d: %s", tc.err, res.Code, tc.want, res.Body.String())
		}
	}
}
