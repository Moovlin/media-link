// Package metadata enriches saved URLs with title, description and thumbnail
// information from OpenGraph/Twitter cards and YouTube's oEmbed endpoint.
package metadata

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/media-link/media-link/internal/config"
	"github.com/media-link/media-link/internal/model"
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

// New builds a Fetcher from configuration.
func New(cfg *config.Config, logger *slog.Logger) *HTTPFetcher {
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
		return errors.New("too many redirects while fetching metadata")
	}
	if _, err := validatePublicURL(req.URL.String()); err != nil {
		return err
	}
	return nil
}

// Fetch returns metadata for rawURL.
func (f *HTTPFetcher) Fetch(ctx context.Context, rawURL string) (*model.Metadata, error) {
	if !f.enabled {
		return nil, errors.New("metadata fetching is disabled")
	}
	pageURL, err := validatePublicURL(rawURL)
	if err != nil {
		return nil, err
	}

	ctx, cancel := context.WithTimeout(ctx, f.timeout)
	defer cancel()

	if isYouTube(pageURL) {
		if meta, err := fetchYouTube(ctx, f.client, pageURL); err == nil {
			return meta, nil
		} else if f.logger != nil {
			f.logger.Debug("youtube oembed failed, falling back to page metadata", "error", err)
		}
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, pageURL.String(), nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "MediaLink/1.0 (+https://github.com/media-link/media-link)")
	req.Header.Set("Accept", "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5")

	resp, err := f.client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("fetch %q: %w", pageURL.Hostname(), err)
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("fetch %q returned %s", pageURL.Hostname(), resp.Status)
	}
	contentType := resp.Header.Get("Content-Type")
	if !strings.Contains(contentType, "html") && !strings.Contains(contentType, "text/plain") {
		return nil, fmt.Errorf("unsupported content type %q", contentType)
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, f.maxBody+1))
	if err != nil {
		return nil, fmt.Errorf("read response: %w", err)
	}
	if int64(len(body)) > f.maxBody {
		return nil, fmt.Errorf("response exceeds %d bytes", f.maxBody)
	}

	meta := parseHTML(body, pageURL)
	if meta.Title == "" && meta.Description == "" {
		return nil, errors.New("no metadata found at URL")
	}
	return meta, nil
}
