package handlers

import (
	"net/http"
	"strings"

	"github.com/media-link/media-link/internal/api/dto"
	"github.com/media-link/media-link/internal/httpx"
	"github.com/media-link/media-link/internal/model"
)

// CreateItem handles POST /api/v1/items.
func (h *Handler) CreateItem(w http.ResponseWriter, r *http.Request) {
	var req dto.CreateItemRequest
	if !h.decodeJSON(w, r, &req) {
		return
	}
	itemURL, mediaType, status, tags, err := dto.ValidateCreate(&req)
	if h.writeValidation(w, err) {
		return
	}

	item := &model.Item{
		Title:       strings.TrimSpace(req.Title),
		URL:         itemURL,
		MediaType:   mediaType,
		Status:      status,
		Rating:      req.Rating,
		Notes:       req.Notes,
		Description: req.Description,
		Tags:        tags,
		Metadata:    req.Metadata,
	}
	h.enrichOnCreate(r, item)

	if err := h.store.CreateItem(r.Context(), item); err != nil {
		httpx.LogAndWriteError(w, h.logger, "create item", err)
		return
	}
	h.stampChangeToken(w, r)
	httpx.WriteJSON(w, http.StatusCreated, item)
}

// ListItems handles GET /api/v1/items.
func (h *Handler) ListItems(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	filters, err := dto.ParseListFilters(query)
	if h.writeValidation(w, err) {
		return
	}

	filter := model.ItemFilter{
		Query:    strings.TrimSpace(query.Get("q")),
		Types:    splitValues(query["type"]),
		Statuses: splitValues(query["status"]),
		Tags:     splitValues(query["tag"]),
		Sort:     filters["sort"].(string),
		Order:    filters["order"].(string),
		Cursor:   query.Get("cursor"),
		Limit:    filters["limit"].(int),
	}
	if value, ok := filters["min_rating"]; ok {
		rating := value.(int)
		filter.MinRating = &rating
	}
	if value, ok := filters["max_rating"]; ok {
		rating := value.(int)
		filter.MaxRating = &rating
	}

	page, err := h.store.ListItems(r.Context(), filter)
	if err != nil {
		httpx.LogAndWriteError(w, h.logger, "list items", err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, page)
}

// GetItem handles GET /api/v1/items/{id}.
func (h *Handler) GetItem(w http.ResponseWriter, r *http.Request) {
	item, err := h.store.GetItem(r.Context(), r.PathValue("id"))
	if err != nil {
		h.writeStoreError(w, "get item", err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, item)
}

// ReplaceItem handles PUT /api/v1/items/{id}.
func (h *Handler) ReplaceItem(w http.ResponseWriter, r *http.Request) {
	var req dto.CreateItemRequest
	if !h.decodeJSON(w, r, &req) {
		return
	}
	itemURL, mediaType, status, tags, err := dto.ValidateCreate(&req)
	if h.writeValidation(w, err) {
		return
	}

	item := &model.Item{
		ID:          r.PathValue("id"),
		Title:       strings.TrimSpace(req.Title),
		URL:         itemURL,
		MediaType:   mediaType,
		Status:      status,
		Rating:      req.Rating,
		Notes:       req.Notes,
		Description: req.Description,
		Tags:        tags,
		Metadata:    req.Metadata,
		UpdatedAt:   timestampNow(),
	}
	if err := h.store.UpdateItem(r.Context(), item); err != nil {
		h.writeStoreError(w, "replace item", err)
		return
	}
	h.stampChangeToken(w, r)
	httpx.WriteJSON(w, http.StatusOK, item)
}

// PatchItem handles PATCH /api/v1/items/{id}.
func (h *Handler) PatchItem(w http.ResponseWriter, r *http.Request) {
	var req dto.PatchItemRequest
	if !h.decodeJSON(w, r, &req) {
		return
	}

	item, err := h.store.GetItem(r.Context(), r.PathValue("id"))
	if err != nil {
		h.writeStoreError(w, "get item for patch", err)
		return
	}

	effectiveType := item.MediaType
	if req.MediaType.Set {
		if normalized, err := dto.ValidateMediaType(req.MediaType.Value); err == nil {
			effectiveType = normalized
		}
	}
	fields := map[string]string{}
	if req.Title.Set {
		title := strings.TrimSpace(req.Title.Value)
		if title == "" || len(title) > 500 {
			fields["title"] = "must be between 1 and 500 characters"
		} else {
			item.Title = title
		}
	}
	if req.URL.Set {
		value := strings.TrimSpace(req.URL.Value)
		if value == "" && !model.MediaTypeNeedsURL(effectiveType) {
			item.URL = ""
		} else if validated, err := dto.ValidateURL(req.URL.Value); err != nil {
			fields["url"] = err.Error()
		} else {
			item.URL = validated
		}
	}
	if req.MediaType.Set {
		value, err := dto.ValidateMediaType(req.MediaType.Value)
		if err != nil {
			fields["media_type"] = err.Error()
		} else {
			item.MediaType = value
		}
	}
	if req.Status.Set {
		value, err := dto.ValidateStatus(req.Status.Value)
		if err != nil {
			fields["status"] = err.Error()
		} else {
			item.Status = value
		}
	}
	if req.Rating.Set {
		if err := dto.ValidateRating(req.Rating.Value); err != nil {
			fields["rating"] = err.Error()
		} else {
			item.Rating = req.Rating.Value
		}
	}
	if req.Notes.Set {
		if len(req.Notes.Value) > 20000 {
			fields["notes"] = "must be at most 20000 characters"
		} else {
			item.Notes = req.Notes.Value
		}
	}
	if req.Description.Set {
		if len(req.Description.Value) > 20000 {
			fields["description"] = "must be at most 20000 characters"
		} else {
			item.Description = req.Description.Value
		}
	}
	if req.Tags.Set {
		tags, err := dto.NormalizeTags(req.Tags.Value)
		if err != nil {
			fields["tags"] = err.Error()
		} else {
			item.Tags = tags
		}
	}
	if req.Metadata.Set {
		if err := dto.ValidateMetadata(req.Metadata.Value); err != nil {
			fields["metadata"] = err.Error()
		} else if req.Metadata.Value == nil {
			item.Metadata = map[string]any{}
		} else {
			item.Metadata = req.Metadata.Value
		}
	}
	if err := dto.Combine(fields); err != nil {
		httpx.WriteValidationProblem(w, err.Error())
		return
	}

	item.UpdatedAt = timestampNow()
	if err := h.store.UpdateItem(r.Context(), item); err != nil {
		h.writeStoreError(w, "patch item", err)
		return
	}
	h.stampChangeToken(w, r)
	httpx.WriteJSON(w, http.StatusOK, item)
}

// DeleteItem handles DELETE /api/v1/items/{id}.
func (h *Handler) DeleteItem(w http.ResponseWriter, r *http.Request) {
	deleted, err := h.store.DeleteItem(r.Context(), r.PathValue("id"))
	if err != nil {
		httpx.LogAndWriteError(w, h.logger, "delete item", err)
		return
	}
	if !deleted {
		httpx.WriteProblem(w, http.StatusNotFound, "Not found", "The requested item does not exist")
		return
	}
	h.stampChangeToken(w, r)
	w.WriteHeader(http.StatusNoContent)
}
