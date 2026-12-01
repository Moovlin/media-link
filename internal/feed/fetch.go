package feed

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"time"

	"github.com/media-link/media-link/internal/config"
	"github.com/media-link/media-link/internal/model"
	"github.com/media-link/media-link/internal/netguard"
)

// Fetcher downloads and parses feeds.
type Fetcher interface {
	Fetch(ctx context.Context, feed *model.Feed) (*FetchResult, error)
}

// FetchResult is the outcome of one feed download.
type FetchResult struct {
	// NotModified is true when the server answered 304 and the feed is
	// unchanged. The validators are then left as they were.
	NotModified  bool
	ETag         string
	LastModified string
	Feed         *Feed
}

// NewFetcher builds a Fetcher from configuration.
func NewFetcher(cfg *config.Config, logger *slog.Logger) Fetcher {
	// The dialer re-checks the resolved address at connect time; the redirect
	// hook re-validates every hop. Together they close the window between the
	// URL check and the connection, which is where a DNS-rebinding target
	// would otherwise slip through.
	dialer := &net.Dialer{
		Timeout:   cfg.FeedFetchTimeout,
		Control:   netguard.PublicDialControl,
		KeepAlive: 30 * time.Second,
	}
	transport := &http.Transport{
		DialContext:           dialer.DialContext,
		TLSHandshakeTimeout:   cfg.FeedFetchTimeout,
		ResponseHeaderTimeout: cfg.FeedFetchTimeout,
		MaxIdleConns:          10,
		IdleConnTimeout:       30 * time.Second,
	}
	client := &http.Client{
		Transport: transport,
		Timeout:   cfg.FeedFetchTimeout,
	}
	// Feeds are commonly served from high ports, so the 80/443 rule the
	// metadata path keeps must not apply here.
	client.CheckRedirect = netguard.CheckRedirect(3, netguard.AllowAnyPort)

	return &httpFetcher{
		client:  client,
		maxBody: cfg.FeedMaxBodyBytes,
		timeout: cfg.FeedFetchTimeout,
		logger:  logger,
		validate: func(raw string) (*url.URL, error) {
			return netguard.ValidatePublicURL(raw, netguard.AllowAnyPort)
		},
	}
}

// httpFetcher is the guarded HTTP implementation of Fetcher.
type httpFetcher struct {
	client  *http.Client
	maxBody int64
	timeout time.Duration
	logger  *slog.Logger

	// validate is the SSRF guard. It is a field so a test can point the
	// fetcher at a loopback server; production always uses netguard.
	validate func(raw string) (*url.URL, error)
}

// Fetch downloads one feed and parses it.
//
// The stored validators are sent as conditional headers so an unchanged feed
// costs a 304 and no body. The response validators are returned rather than
// stored here: recording the outcome belongs to the poller, which also has to
// record the failure when the fetch never got that far.
func (f *httpFetcher) Fetch(ctx context.Context, source *model.Feed) (*FetchResult, error) {
	feedURL, err := f.validate(source.URL)
	if err != nil {
		return nil, err
	}

	ctx, cancel := context.WithTimeout(ctx, f.timeout)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, feedURL.String(), nil)
	if err != nil {
		return nil, fmt.Errorf("build request: %w", err)
	}
	req.Header.Set("User-Agent", "MediaLink/1.0 (+https://github.com/media-link/media-link)")
	req.Header.Set("Accept", "application/rss+xml, application/atom+xml, application/xml;q=0.9, */*;q=0.5")
	if source.ETag != "" {
		req.Header.Set("If-None-Match", source.ETag)
	}
	if source.LastModified != "" {
		req.Header.Set("If-Modified-Since", source.LastModified)
	}

	resp, err := f.client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("fetch feed %q: %w", feedURL.Hostname(), err)
	}
	defer resp.Body.Close()

	result := &FetchResult{
		ETag:         resp.Header.Get("ETag"),
		LastModified: resp.Header.Get("Last-Modified"),
	}
	// A server that answers 304 without repeating its headers still means the
	// old validator is the current one.
	if result.ETag == "" {
		result.ETag = source.ETag
	}
	if result.LastModified == "" {
		result.LastModified = source.LastModified
	}

	if resp.StatusCode == http.StatusNotModified {
		result.NotModified = true
		return result, nil
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("feed %q returned %s", feedURL.Hostname(), resp.Status)
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, f.maxBody+1))
	if err != nil {
		return nil, fmt.Errorf("read feed %q: %w", feedURL.Hostname(), err)
	}
	if int64(len(body)) > f.maxBody {
		return nil, fmt.Errorf("feed %q exceeds %d bytes", feedURL.Hostname(), f.maxBody)
	}
	if looksLikeHTML(body) {
		return nil, fmt.Errorf("feed %q returned an HTML page, not a feed", feedURL.Hostname())
	}

	parsed, err := Parse(body)
	if err != nil {
		return nil, fmt.Errorf("parse feed %q: %w", feedURL.Hostname(), err)
	}
	result.Feed = parsed
	return result, nil
}

// looksLikeHTML catches the common wrong-URL case: the user pasted the site
// itself instead of its feed, and the server answered with its homepage.
//
// The check is deliberately narrow. A content type is not trusted, because
// plenty of feeds are served as text/plain, but a document that opens with an
// HTML doctype or an <html> tag is never a feed.
func looksLikeHTML(body []byte) bool {
	head := bytes.TrimSpace(body)
	head = bytes.TrimPrefix(head, []byte("\xef\xbb\xbf"))
	if len(head) > 64 {
		head = head[:64]
	}
	head = bytes.ToLower(head)
	return bytes.HasPrefix(head, []byte("<!doctype html")) || bytes.HasPrefix(head, []byte("<html"))
}
