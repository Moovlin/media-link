// Package handlers implements the HTTP handlers for the JSON API.
package handlers

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/media-link/media-link/internal/config"
	"github.com/media-link/media-link/internal/httpx"
	"github.com/media-link/media-link/internal/metadata"
	"github.com/media-link/media-link/internal/model"
	"github.com/media-link/media-link/internal/oidc"
	"github.com/media-link/media-link/internal/store"
)

const maxRequestBody = 1 << 20

// Refresher triggers an immediate poll of one feed. The feed package
// implements it; the API only knows the method, so the poller can be
// wired up after the server is built.
type Refresher interface {
	RefreshFeed(ctx context.Context, feedID string) (int, error)
}

// Handler groups the API dependencies used by all endpoints.
type Handler struct {
	store     store.Store
	fetcher   metadata.Fetcher
	cfg       *config.Config
	logger    *slog.Logger
	limiter   *rateLimiter
	oidc      *oidc.Client
	refresher Refresher
}

// New creates a Handler.
func New(st store.Store, fetcher metadata.Fetcher, cfg *config.Config, logger *slog.Logger, oidcClient *oidc.Client) *Handler {
	return &Handler{
		store:   st,
		fetcher: fetcher,
		cfg:     cfg,
		logger:  logger,
		limiter: newRateLimiter(cfg.MetadataRateLimitPerMinute),
		oidc:    oidcClient,
	}
}

// SetRefresher attaches the feed poller used by the refresh endpoint. The
// poller is started after the server is built, so it is wired up separately.
func (h *Handler) SetRefresher(r Refresher) {
	h.refresher = r
}

func (h *Handler) decodeJSON(w http.ResponseWriter, r *http.Request, dst any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, maxRequestBody)
	decoder := json.NewDecoder(r.Body)
	if err := decoder.Decode(dst); err != nil {
		httpx.WriteValidationProblem(w, "Request body must be valid JSON: "+err.Error())
		return false
	}
	return true
}

func (h *Handler) writeValidation(w http.ResponseWriter, err error) bool {
	if err == nil {
		return false
	}
	httpx.WriteValidationProblem(w, err.Error())
	return true
}

func (h *Handler) writeStoreError(w http.ResponseWriter, operation string, err error) {
	if store.IsNotFound(err) {
		httpx.WriteProblem(w, http.StatusNotFound, "Not found", "The requested resource does not exist")
		return
	}
	httpx.LogAndWriteError(w, h.logger, operation, err)
}

func timestampNow() string {
	return time.Now().UTC().Format(time.RFC3339Nano)
}

// applyMetadata fills empty descriptive fields from fetched metadata. When
// overwrite is true, existing title, description and thumbnail are replaced.
func applyMetadata(item *model.Item, meta *model.Metadata, overwrite bool) {
	if meta.Title != "" && (overwrite || item.Title == "") {
		item.Title = meta.Title
	}
	if meta.Description != "" && (overwrite || item.Description == "") {
		item.Description = meta.Description
	}
	if meta.ThumbnailURL != "" && (overwrite || item.ThumbnailURL == "") {
		item.ThumbnailURL = meta.ThumbnailURL
	}
	if item.MediaType == "other" && meta.SuggestedType != "" {
		item.MediaType = meta.SuggestedType
	}
	if item.Metadata == nil {
		item.Metadata = map[string]any{}
	}
	for key, value := range map[string]string{
		"site_name": meta.SiteName,
		"embed_url": meta.EmbedURL,
	} {
		if value != "" {
			item.Metadata[key] = value
		}
	}
}

// enrichOnCreate performs optional metadata enrichment on item creation.
func (h *Handler) enrichOnCreate(r *http.Request, item *model.Item) {
	if !h.cfg.MetadataFetchOnCreate || h.fetcher == nil || item.URL == "" {
		return
	}
	meta, err := h.fetcher.Fetch(r.Context(), item.URL)
	if err != nil {
		h.logger.Warn("metadata fetch on create failed", "url", item.URL, "error", err)
		return
	}
	applyMetadata(item, meta, false)
	stamp := timestampNow()
	item.FetchedAt = &stamp
}

func splitValues(values []string) []string {
	var out []string
	for _, value := range values {
		for _, part := range strings.Split(value, ",") {
			if trimmed := strings.ToLower(strings.TrimSpace(part)); trimmed != "" {
				out = append(out, trimmed)
			}
		}
	}
	return out
}
