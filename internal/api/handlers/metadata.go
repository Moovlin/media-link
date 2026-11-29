package handlers

import (
	"context"
	"errors"
	"net/http"
	"strconv"

	"github.com/media-link/media-link/internal/api/dto"
	"github.com/media-link/media-link/internal/auth"
	"github.com/media-link/media-link/internal/httpx"
	"github.com/media-link/media-link/internal/metadata"
)

// FetchMetadata handles POST /api/v1/metadata/fetch. Without item_id it
// returns the extracted metadata for preview; with item_id it saves the result
// onto the item and returns the updated item.
func (h *Handler) FetchMetadata(w http.ResponseWriter, r *http.Request) {
	var req dto.FetchMetadataRequest
	if !h.decodeJSON(w, r, &req) {
		return
	}
	pageURL, err := dto.ValidateURL(req.URL)
	if err != nil {
		httpx.WriteValidationProblem(w, "url: "+err.Error())
		return
	}
	if h.fetcher == nil {
		httpx.WriteProblem(w, http.StatusServiceUnavailable, "Metadata unavailable", "Metadata fetching is disabled")
		return
	}
	if !h.allowFetch(w, r) {
		return
	}

	meta, err := h.fetcher.Fetch(r.Context(), pageURL)
	if err != nil {
		h.writeFetchError(w, err)
		return
	}

	overwrite := req.Overwrite || h.cfg.MetadataFetchOverwrite
	if req.ItemID == "" {
		httpx.WriteJSON(w, http.StatusOK, meta)
		return
	}

	item, err := h.store.GetItem(r.Context(), req.ItemID)
	if err != nil {
		h.writeStoreError(w, "get item for metadata update", err)
		return
	}
	applyMetadata(item, meta, overwrite)
	stamp := timestampNow()
	item.FetchedAt = &stamp
	item.UpdatedAt = stamp
	if err := h.store.UpdateItem(r.Context(), item); err != nil {
		h.writeStoreError(w, "save metadata", err)
		return
	}
	// Saving metadata onto an item is a write, so it carries the change token
	// like the item endpoints do: the UI applies it in place and must not have
	// its own thumbnail fetch come back as an external change.
	h.stampChangeToken(w, r)
	httpx.WriteJSON(w, http.StatusOK, item)
}

// allowFetch applies the per-principal rate limit before any network work.
func (h *Handler) allowFetch(w http.ResponseWriter, r *http.Request) bool {
	key := "anonymous"
	if principal, ok := auth.FromContext(r.Context()); ok && principal != nil {
		if principal.ID != "" {
			key = principal.ID
		} else if principal.Subject != "" {
			key = principal.Subject
		}
	}
	allowed, retryAfter := h.limiter.allow(key)
	if allowed {
		return true
	}
	w.Header().Set("Retry-After", strconv.Itoa(retryAfter))
	httpx.WriteProblem(w, http.StatusTooManyRequests, "Too many metadata fetches",
		"Rate limit reached for metadata fetching")
	return false
}

// writeFetchError maps fetch failures to useful client status codes.
func (h *Handler) writeFetchError(w http.ResponseWriter, err error) {
	status := http.StatusBadGateway
	switch {
	case errors.Is(err, metadata.ErrDisabled):
		status = http.StatusServiceUnavailable
	case errors.Is(err, metadata.ErrInvalidURL), errors.Is(err, metadata.ErrBlocked),
		errors.Is(err, metadata.ErrNoMetadata):
		status = http.StatusUnprocessableEntity
	case errors.Is(err, metadata.ErrUnsupportedContent):
		status = http.StatusUnsupportedMediaType
	case errors.Is(err, metadata.ErrTimeout), errors.Is(err, context.DeadlineExceeded):
		status = http.StatusGatewayTimeout
	}
	httpx.WriteProblem(w, status, "Metadata fetch failed", err.Error())
}

// FetchMetadataDisabled reports whether fetching is turned off.
func (h *Handler) FetchMetadataDisabled() bool {
	return h.fetcher == nil || !h.cfg.MetadataFetchEnabled
}
