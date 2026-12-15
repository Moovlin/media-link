package handlers

import (
	"net/http"
	"strings"

	"github.com/media-link/media-link/internal/api/dto"
	"github.com/media-link/media-link/internal/httpx"
	"github.com/media-link/media-link/internal/model"
)

// GetStats handles GET /api/v1/stats. It accepts the same item filters as
// GET /api/v1/items, so the dashboard can ask for bucket counts over the
// filtered subset it is showing; with no filters it returns whole-library
// totals.
func (h *Handler) GetStats(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	filters, err := dto.ParseListFilters(query)
	if h.writeValidation(w, err) {
		return
	}

	filter := model.StatsFilter{
		Query:    strings.TrimSpace(query.Get("q")),
		Types:    splitValues(query["type"]),
		Statuses: splitValues(query["status"]),
		Tags:     splitValues(query["tag"]),
	}
	if value, ok := filters["min_rating"]; ok {
		rating := value.(int)
		filter.MinRating = &rating
	}
	if value, ok := filters["max_rating"]; ok {
		rating := value.(int)
		filter.MaxRating = &rating
	}

	stats, err := h.store.StatsFiltered(r.Context(), filter)
	if err != nil {
		httpx.LogAndWriteError(w, h.logger, "get stats", err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, stats)
}
