package handlers

import (
	"net/http"

	"github.com/media-link/media-link/internal/httpx"
)

// GetStats handles GET /api/v1/stats.
func (h *Handler) GetStats(w http.ResponseWriter, r *http.Request) {
	stats, err := h.store.Stats(r.Context())
	if err != nil {
		httpx.LogAndWriteError(w, h.logger, "get stats", err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, stats)
}
