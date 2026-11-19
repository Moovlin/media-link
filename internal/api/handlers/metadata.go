package handlers

import (
	"net/http"

	"github.com/media-link/media-link/internal/api/dto"
	"github.com/media-link/media-link/internal/httpx"
)

// FetchMetadata handles POST /api/v1/metadata/fetch.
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

	meta, err := h.fetcher.Fetch(r.Context(), pageURL)
	if err != nil {
		httpx.WriteProblem(w, http.StatusBadGateway, "Metadata fetch failed", err.Error())
		return
	}

	if req.ItemID == "" {
		httpx.WriteJSON(w, http.StatusOK, meta)
		return
	}

	item, err := h.store.GetItem(r.Context(), req.ItemID)
	if err != nil {
		h.writeStoreError(w, "get item for metadata update", err)
		return
	}
	applyMetadata(item, meta)
	stamp := timestampNow()
	item.FetchedAt = &stamp
	item.UpdatedAt = stamp
	if err := h.store.UpdateItem(r.Context(), item); err != nil {
		h.writeStoreError(w, "save metadata", err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, item)
}

// FetchMetadataDisabled reports whether fetching is turned off.
func (h *Handler) FetchMetadataDisabled() bool {
	return h.fetcher == nil || !h.cfg.MetadataFetchEnabled
}
