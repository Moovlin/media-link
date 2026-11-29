package handlers

import (
	"net/http"

	"github.com/media-link/media-link/internal/api/dto"
	"github.com/media-link/media-link/internal/httpx"
)

// ListTags handles GET /api/v1/tags.
func (h *Handler) ListTags(w http.ResponseWriter, r *http.Request) {
	tags, err := h.store.ListTags(r.Context())
	if err != nil {
		httpx.LogAndWriteError(w, h.logger, "list tags", err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, tags)
}

// CreateTag handles POST /api/v1/tags.
func (h *Handler) CreateTag(w http.ResponseWriter, r *http.Request) {
	var req dto.CreateTagRequest
	if !h.decodeJSON(w, r, &req) {
		return
	}
	name, err := dto.ValidateTag(req.Name)
	if err != nil {
		httpx.WriteValidationProblem(w, err.Error())
		return
	}
	tag, err := h.store.CreateTag(r.Context(), name)
	if err != nil {
		httpx.LogAndWriteError(w, h.logger, "create tag", err)
		return
	}
	h.stampChangeToken(w, r)
	httpx.WriteJSON(w, http.StatusCreated, tag)
}

// RenameTag handles PATCH /api/v1/tags/{id}.
func (h *Handler) RenameTag(w http.ResponseWriter, r *http.Request) {
	var req dto.CreateTagRequest
	if !h.decodeJSON(w, r, &req) {
		return
	}
	name, err := dto.ValidateTag(req.Name)
	if err != nil {
		httpx.WriteValidationProblem(w, err.Error())
		return
	}
	tag, err := h.store.RenameTag(r.Context(), r.PathValue("id"), name)
	if err != nil {
		h.writeStoreError(w, "rename tag", err)
		return
	}
	h.stampChangeToken(w, r)
	httpx.WriteJSON(w, http.StatusOK, tag)
}

// DeleteTag handles DELETE /api/v1/tags/{id}.
func (h *Handler) DeleteTag(w http.ResponseWriter, r *http.Request) {
	deleted, err := h.store.DeleteTag(r.Context(), r.PathValue("id"))
	if err != nil {
		httpx.LogAndWriteError(w, h.logger, "delete tag", err)
		return
	}
	if !deleted {
		httpx.WriteProblem(w, http.StatusNotFound, "Not found", "The requested tag does not exist")
		return
	}
	h.stampChangeToken(w, r)
	w.WriteHeader(http.StatusNoContent)
}
