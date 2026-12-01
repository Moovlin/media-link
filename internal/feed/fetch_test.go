package feed

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/media-link/media-link/internal/config"
	"github.com/media-link/media-link/internal/model"
	"github.com/media-link/media-link/internal/netguard"
)

const minimalRSS = `<?xml version="1.0"?>
<rss version="2.0"><channel>
  <title>Test Feed</title>
  <link>https://example.com/</link>
  <item><guid>1</guid><title>One</title><link>https://example.com/1</link></item>
</channel></rss>`

func fetchTestConfig() *config.Config {
	return &config.Config{
		FeedFetchTimeout: time.Second,
		FeedMaxBodyBytes: 1 << 20,
		FeedInterval:     time.Hour,
		FeedMaxEntries:   50,
		FeedInboxTag:     "inbox",
	}
}

// testFetcher points the real fetch logic at an httptest server. The URL guard
// is the only thing replaced: it would reject the loopback address the test
// server listens on, and the guard itself is covered by its own test.
func testFetcher(server *httptest.Server, maxBody int64) *httpFetcher {
	return &httpFetcher{
		client:  server.Client(),
		maxBody: maxBody,
		timeout: time.Second,
		validate: func(raw string) (*url.URL, error) {
			return url.Parse(raw)
		},
	}
}

func TestFetchSendsConditionalHeadersAndParses(t *testing.T) {
	var (
		mu                           sync.Mutex
		ifNoneMatch, ifModifiedSince string
		accept, userAgent            string
	)

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		ifNoneMatch = r.Header.Get("If-None-Match")
		ifModifiedSince = r.Header.Get("If-Modified-Since")
		accept = r.Header.Get("Accept")
		userAgent = r.Header.Get("User-Agent")
		mu.Unlock()

		w.Header().Set("ETag", `"v1"`)
		w.Header().Set("Last-Modified", "Mon, 02 Jan 2006 15:04:05 GMT")
		w.Header().Set("Content-Type", "application/rss+xml")
		_, _ = w.Write([]byte(minimalRSS))
	}))
	defer server.Close()

	source := &model.Feed{
		URL:          server.URL + "/feed.xml",
		ETag:         `"v0"`,
		LastModified: "Sun, 01 Jan 2006 00:00:00 GMT",
	}
	result, err := testFetcher(server, 1<<20).Fetch(context.Background(), source)
	if err != nil {
		t.Fatalf("Fetch: %v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	if ifNoneMatch != `"v0"` {
		t.Fatalf("If-None-Match = %q, want the stored ETag", ifNoneMatch)
	}
	if ifModifiedSince != source.LastModified {
		t.Fatalf("If-Modified-Since = %q, want the stored last-modified", ifModifiedSince)
	}
	if !strings.Contains(accept, "application/rss+xml") {
		t.Fatalf("Accept = %q, want it to offer RSS", accept)
	}
	if !strings.Contains(userAgent, "MediaLink/1.0") {
		t.Fatalf("User-Agent = %q", userAgent)
	}

	if result.NotModified {
		t.Fatal("NotModified = true for a 200 response")
	}
	if result.ETag != `"v1"` || result.LastModified != "Mon, 02 Jan 2006 15:04:05 GMT" {
		t.Fatalf("validators = %q / %q, want the response headers", result.ETag, result.LastModified)
	}
	if result.Feed == nil || result.Feed.Title != "Test Feed" {
		t.Fatalf("parsed feed = %+v", result.Feed)
	}
	if len(result.Feed.Entries) != 1 {
		t.Fatalf("got %d entries, want 1", len(result.Feed.Entries))
	}
}

func TestFetchNotModified(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("If-None-Match") == `"v1"` {
			w.Header().Set("ETag", `"v1"`)
			w.WriteHeader(http.StatusNotModified)
			return
		}
		w.Header().Set("ETag", `"v1"`)
		_, _ = w.Write([]byte(minimalRSS))
	}))
	defer server.Close()

	fetcher := testFetcher(server, 1<<20)
	source := &model.Feed{URL: server.URL + "/feed.xml", ETag: `"v1"`}

	result, err := fetcher.Fetch(context.Background(), source)
	if err != nil {
		t.Fatalf("Fetch: %v", err)
	}
	if !result.NotModified {
		t.Fatal("NotModified = false for a 304 response")
	}
	if result.Feed != nil {
		t.Fatalf("Feed = %+v, want nil for a 304", result.Feed)
	}
	if result.ETag != `"v1"` {
		t.Fatalf("ETag = %q, want the validator to be left alone", result.ETag)
	}
}

func TestFetchServerError(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer server.Close()

	_, err := testFetcher(server, 1<<20).Fetch(context.Background(), &model.Feed{URL: server.URL})
	if err == nil {
		t.Fatal("Fetch accepted a 500 response, want an error")
	}
}

func TestFetchRejectsOversizedBody(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(minimalRSS))
	}))
	defer server.Close()

	_, err := testFetcher(server, 64).Fetch(context.Background(), &model.Feed{URL: server.URL})
	if err == nil {
		t.Fatal("Fetch accepted a body larger than the cap, want an error")
	}
	if !strings.Contains(err.Error(), "exceeds") {
		t.Fatalf("error = %v, want the size cap to be named", err)
	}
}

func TestFetchRejectsHTMLPage(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("<!DOCTYPE html>\n<html><body><p>This is the site, not a feed.</p></body></html>"))
	}))
	defer server.Close()

	_, err := testFetcher(server, 1<<20).Fetch(context.Background(), &model.Feed{URL: server.URL})
	if err == nil {
		t.Fatal("Fetch accepted an HTML page, want an error")
	}
	if !strings.Contains(err.Error(), "HTML") {
		t.Fatalf("error = %v, want the HTML case to be named", err)
	}
}

func TestFetcherBlocksPrivateAddresses(t *testing.T) {
	fetcher := NewFetcher(fetchTestConfig(), slog.Default())
	_, err := fetcher.Fetch(context.Background(), &model.Feed{URL: "http://127.0.0.1:8099/feed.xml"})
	if !errors.Is(err, netguard.ErrBlocked) {
		t.Fatalf("error = %v, want ErrBlocked", err)
	}
}
