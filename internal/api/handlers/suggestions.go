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

	item := &model.Item{
		URL:       query.Get("url"),
		MediaType: mediaType,
		Tags:      []string{},
	}

	suggestions, err := h.store.SuggestTags(r.Context(), item)
	if err != nil {
		h.writeStoreError(w, "suggest tags", err)
		return
	}

	httpx.WriteJSON(w, http.StatusOK, suggestions)
}
