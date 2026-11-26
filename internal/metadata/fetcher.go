// Package metadata enriches saved URLs with title, description and thumbnail
// information from JSON-LD, OpenGraph/Twitter cards, HTML and provider APIs.
package metadata

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/media-link/media-link/internal/config"
	"github.com/media-link/media-link/internal/model"
	"golang.org/x/net/html/charset"
)

// Fetcher extracts metadata from a URL.
type Fetcher interface {
	Fetch(ctx context.Context, rawURL string) (*model.Metadata, error)
}

// HTTPFetcher is a hardened HTTP implementation of Fetcher.
type HTTPFetcher struct {
	client  *http.Client
	maxBody int64
	timeout time.Duration
	enabled bool
	logger  *slog.Logger
}

// New builds a Fetcher from configuration, adding caching and request limits.
func New(cfg *config.Config, logger *slog.Logger) Fetcher {
	return NewService(cfg, logger, NewHTTPFetcher(cfg, logger))
}

// NewHTTPFetcher builds the underlying HTTP fetcher without caching.
func NewHTTPFetcher(cfg *config.Config, logger *slog.Logger) *HTTPFetcher {
	dialer := &net.Dialer{
		Timeout:   cfg.MetadataFetchTimeout,
		Control:   publicDialControl,
		KeepAlive: 30 * time.Second,
	}
	transport := &http.Transport{
		DialContext:           dialer.DialContext,
		TLSHandshakeTimeout:   cfg.MetadataFetchTimeout,
		ResponseHeaderTimeout: cfg.MetadataFetchTimeout,
		MaxIdleConns:          10,
		IdleConnTimeout:       30 * time.Second,
	}

	f := &HTTPFetcher{
		client: &http.Client{
			Transport: transport,
			Timeout:   cfg.MetadataFetchTimeout,
		},
		maxBody: cfg.MetadataMaxBodyBytes,
		timeout: cfg.MetadataFetchTimeout,
		enabled: cfg.MetadataFetchEnabled,
		logger:  logger,
	}
	f.client.CheckRedirect = f.checkRedirect
	return f
}

func (f *HTTPFetcher) checkRedirect(req *http.Request, via []*http.Request) error {
	if len(via) >= 3 {
		return fmt.Errorf("%w: too many redirects", ErrUpstream)
	}
	if _, err := validatePublicURL(req.URL.String()); err != nil {
		return err
	}
	return nil
}

// Fetch returns metadata for rawURL.
func (f *HTTPFetcher) Fetch(ctx context.Context, rawURL string) (*model.Metadata, error) {
	if !f.enabled {
		return nil, ErrDisabled
	}
	pageURL, err := validatePublicURL(rawURL)
	if err != nil {
		return nil, err
	}

	ctx, cancel := context.WithTimeout(ctx, f.timeout)
	defer cancel()

	// Provider APIs give high-confidence titles even when the page itself is
	// hard to parse. Their metadata is merged with page data below.
	var provider *model.Metadata
	if isYouTube(pageURL) {
		if meta, err := fetchYouTube(ctx, f.client, pageURL); err == nil {
			provider = meta
		} else if f.logger != nil {
			f.logger.Debug("youtube oembed failed, falling back to page metadata", "error", err)
		}
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, pageURL.String(), nil)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidURL, err)
	}
	req.Header.Set("User-Agent", "MediaLink/1.0 (+https://github.com/media-link/media-link)")
	req.Header.Set("Accept", "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5")

	resp, err := f.client.Do(req)
	if err != nil {
		return withProvider(provider, timeoutOrUpstream(err, pageURL))
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return withProvider(provider, fmt.Errorf("%w: fetch %q returned %s", ErrUpstream, pageURL.Hostname(), resp.Status))
	}
	contentType := resp.Header.Get("Content-Type")
	if !strings.Contains(contentType, "html") && !strings.Contains(contentType, "text/plain") {
		return withProvider(provider, fmt.Errorf("%w: %q", ErrUnsupportedContent, contentType))
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, f.maxBody+1))
	if err != nil {
		return withProvider(provider, fmt.Errorf("%w: read response: %v", ErrUpstream, err))
	}
	if int64(len(body)) > f.maxBody {
		return withProvider(provider, fmt.Errorf("%w: response exceeds %d bytes", ErrUpstream, f.maxBody))
	}

	// Decode non-UTF-8 pages before tokenizing; charset.NewReader also sniffs
	// the document's <meta charset> when the header has no charset parameter.
	reader, err := charset.NewReader(bytes.NewReader(body), contentType)
	if err != nil {
		reader = bytes.NewReader(body)
	}
	decoded, err := io.ReadAll(reader)
	if err != nil {
		return withProvider(provider, fmt.Errorf("%w: decode response: %v", ErrUpstream, err))
	}

	// Relative URLs must resolve against the final URL after redirects.
	baseURL := resp.Request.URL
	if baseURL == nil {
		baseURL = pageURL
	}
	meta := parseHTML(decoded, baseURL)
	if meta.Title == "" && meta.Description == "" {
		return withProvider(provider, ErrNoMetadata)
	}
	if provider != nil {
		meta = mergeMetadata(provider, meta)
	}
	return meta, nil
}

// mergeMetadata fills empty fields in primary from fallback. Provider data
// (primary) always wins so an oEmbed title is not replaced by page chrome.
func mergeMetadata(primary, fallback *model.Metadata) *model.Metadata {
	out := *primary
	if out.Title == "" {
		out.Title = fallback.Title
	}
	if out.Description == "" {
		out.Description = fallback.Description
	}
	if out.ThumbnailURL == "" {
		out.ThumbnailURL = fallback.ThumbnailURL
	}
	if out.SiteName == "" {
		out.SiteName = fallback.SiteName
	}
	if out.SuggestedType == "" {
		out.SuggestedType = fallback.SuggestedType
	}
	if out.EmbedURL == "" {
		out.EmbedURL = fallback.EmbedURL
	}
	if out.Source == "" {
		out.Source = fallback.Source
	}
	return &out
}

// withProvider returns partial provider metadata when the page fetch failed.
func withProvider(provider *model.Metadata, err error) (*model.Metadata, error) {
	if provider != nil && provider.Title != "" {
		return provider, nil
	}
	return nil, err
}

func timeoutOrUpstream(err error, pageURL *url.URL) error {
	if errors.Is(err, context.DeadlineExceeded) {
		return ErrTimeout
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return ErrTimeout
	}
	return fmt.Errorf("%w: fetch %q: %v", ErrUpstream, pageURL.Hostname(), err)
}
