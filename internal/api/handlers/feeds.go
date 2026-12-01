package handlers

import (
	"errors"
	"net/http"

	"github.com/media-link/media-link/internal/api/dto"
	"github.com/media-link/media-link/internal/httpx"
	"github.com/media-link/media-link/internal/model"
	"github.com/media-link/media-link/internal/store"
)

// ListFeeds handles GET /api/v1/feeds.
func (h *Handler) ListFeeds(w http.ResponseWriter, r *http.Request) {
	feeds, err := h.store.ListFeeds(r.Context())
	if err != nil {
		httpx.LogAndWriteError(w, h.logger, "list feeds", err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, feeds)
}

// CreateFeed handles POST /api/v1/feeds.
func (h *Handler) CreateFeed(w http.ResponseWriter, r *http.Request) {
	var req dto.CreateFeedRequest
	if !h.decodeJSON(w, r, &req) {
		return
	}

	fields := map[string]string{}
	feedURL, err := dto.ValidateFeedURL(req.URL)
	if err != nil {
		fields["url"] = err.Error()
	}
	tags, err := dto.NormalizeTags(req.Tags)
	if err != nil {
		fields["tags"] = err.Error()
	}
	interval, err := dto.ValidateFeedInterval(req.IntervalSecs)
	if err != nil {
		fields["interval_seconds"] = err.Error()
	}
	mediaType, err := dto.ValidateFeedMediaType(req.MediaType)
	if err != nil {
		fields["media_type"] = err.Error()
	}
	if err := dto.Combine(fields); err != nil {
		httpx.WriteValidationProblem(w, err.Error())
		return
	}

	feed := &model.Feed{URL: feedURL, Tags: tags, IntervalSecs: interval, MediaType: mediaType}
	if err := h.store.CreateFeed(r.Context(), feed); err != nil {
		if errors.Is(err, store.ErrDuplicate) {
			httpx.WriteProblem(w, http.StatusConflict, "Feed already exists", "A feed with this URL is already subscribed")
			return
		}
		httpx.LogAndWriteError(w, h.logger, "create feed", err)
		return
	}
	h.stampChangeToken(w, r)
	httpx.WriteJSON(w, http.StatusCreated, feed)
}

// UpdateFeed handles PATCH /api/v1/feeds/{id}.
func (h *Handler) UpdateFeed(w http.ResponseWriter, r *http.Request) {
	var req dto.UpdateFeedRequest
	if !h.decodeJSON(w, r, &req) {
		return
	}

	feed, err := h.store.GetFeed(r.Context(), r.PathValue("id"))
	if err != nil {
		h.writeStoreError(w, "get feed for patch", err)
		return
	}

	fields := map[string]string{}
	if req.Tags.Set {
		tags, err := dto.NormalizeTags(req.Tags.Value)
		if err != nil {
			fields["tags"] = err.Error()
		} else {
			feed.Tags = tags
		}
	}
	if req.IntervalSecs.Set {
		interval, err := dto.ValidateFeedInterval(req.IntervalSecs.Value)
		if err != nil {
			fields["interval_seconds"] = err.Error()
		} else {
			feed.IntervalSecs = interval
		}
	}
	if req.MediaType.Set {
		mediaType, err := dto.ValidateFeedMediaType(req.MediaType.Value)
		if err != nil {
			fields["media_type"] = err.Error()
		} else {
			feed.MediaType = mediaType
		}
	}
	if err := dto.Combine(fields); err != nil {
		httpx.WriteValidationProblem(w, err.Error())
		return
	}

	feed.UpdatedAt = timestampNow()
	if err := h.store.UpdateFeed(r.Context(), feed); err != nil {
		h.writeStoreError(w, "update feed", err)
		return
	}
	h.stampChangeToken(w, r)
	httpx.WriteJSON(w, http.StatusOK, feed)
}

// DeleteFeed handles DELETE /api/v1/feeds/{id}.
func (h *Handler) DeleteFeed(w http.ResponseWriter, r *http.Request) {
	deleted, err := h.store.DeleteFeed(r.Context(), r.PathValue("id"))
	if err != nil {
		httpx.LogAndWriteError(w, h.logger, "delete feed", err)
		return
	}
	if !deleted {
		httpx.WriteProblem(w, http.StatusNotFound, "Not found", "The requested feed does not exist")
		return
	}
	h.stampChangeToken(w, r)
	w.WriteHeader(http.StatusNoContent)
}

// RefreshFeed handles POST /api/v1/feeds/{id}/refresh. It polls one feed
// immediately instead of waiting for the background loop's next tick.
func (h *Handler) RefreshFeed(w http.ResponseWriter, r *http.Request) {
	// Without a poller there is nothing to trigger; the endpoint is still
	// registered so the UI gets a clear answer rather than a 404.
	if h.refresher == nil {
		httpx.WriteProblem(w, http.StatusServiceUnavailable, "Feed poller unavailable", "The feed poller is not enabled")
		return
	}

	id := r.PathValue("id")
	if _, err := h.store.GetFeed(r.Context(), id); err != nil {
		h.writeStoreError(w, "get feed for refresh", err)
		return
	}
	created, err := h.refresher.RefreshFeed(r.Context(), id)
	if err != nil {
		httpx.LogAndWriteError(w, h.logger, "refresh feed", err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]int{"created": created})
}
