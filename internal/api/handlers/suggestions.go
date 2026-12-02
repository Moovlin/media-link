package handlers

import (
	"net/http"

	"github.com/media-link/media-link/internal/api/dto"
	"github.com/media-link/media-link/internal/httpx"
	"github.com/media-link/media-link/internal/model"
)

// SuggestItemTags handles GET /api/v1/items/{id}/tag-suggestions.
func (h *Handler) SuggestItemTags(w http.ResponseWriter, r *http.Request) {
	item, err := h.store.GetItem(r.Context(), r.PathValue("id"))
	if err != nil {
		h.writeStoreError(w, "get item for suggestions", err)
		return
	}

	suggestions, err := h.store.SuggestTags(r.Context(), item)
	if err != nil {
		h.writeStoreError(w, "suggest tags", err)
		return
	}

	httpx.WriteJSON(w, http.StatusOK, suggestions)
}

// SuggestTags handles GET /api/v1/tag-suggestions.
func (h *Handler) SuggestTags(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()

	mediaType, _ := dto.ValidateMediaType(query.Get("type"))
	itemURL := query.Get("url")

	item := &model.Item{
		URL:       itemURL,
		MediaType: mediaType,
		Tags:      []string{},
	}

	// Resolve the channel/site name for the typed URL so the store can weight
	// suggestions by channel before the item is saved. This is best effort: the
	// endpoint's contract is "200 with a suggestions list", so a disabled
	// fetcher, an unreachable host or a timeout must degrade to host/type-only
	// scoring rather than fail the request.
	//
	// The endpoint deliberately does not call allowFetch: that would answer 429
	// and break suggestions, while the CachedFetcher already has a TTL cache and
	// a concurrency cap and the create modal debounces URL typing.
	if itemURL != "" && h.fetcher != nil && h.cfg != nil && h.cfg.MetadataFetchEnabled {
		meta, err := h.fetcher.Fetch(r.Context(), itemURL)
		switch {
		case err != nil:
			if h.logger != nil {
				h.logger.Debug("metadata fetch for tag suggestions failed", "url", itemURL, "error", err)
			}
		case meta != nil && meta.SiteName != "":
			item.Metadata = map[string]any{"site_name": meta.SiteName}
		}
	}

	suggestions, err := h.store.SuggestTags(r.Context(), item)
	if err != nil {
		h.writeStoreError(w, "suggest tags", err)
		return
	}

	httpx.WriteJSON(w, http.StatusOK, suggestions)
}
