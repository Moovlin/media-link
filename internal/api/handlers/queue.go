package handlers

import (
	"errors"
	"net/http"
	"strings"

	"github.com/media-link/media-link/internal/api/dto"
	"github.com/media-link/media-link/internal/httpx"
	"github.com/media-link/media-link/internal/model"
	"github.com/media-link/media-link/internal/store"
)

// queueList is the body of GET /api/v1/queue. The web UI reads entries and
// count, so the two travel together rather than as a bare array.
type queueList struct {
	Entries []model.QueueEntry `json:"entries"`
	Count   int                `json:"count"`
}

// ListQueue handles GET /api/v1/queue.
//
// Only the active entries are returned by default. ?include_consumed=true also
// returns the consumed history, following the active entries; "true", "1" and
// "yes" are accepted as the truthy spelling.
func (h *Handler) ListQueue(w http.ResponseWriter, r *http.Request) {
	includeConsumed := truthy(r.URL.Query().Get("include_consumed"))
	entries, err := h.store.ListQueueEntries(r.Context(), includeConsumed)
	if err != nil {
		httpx.LogAndWriteError(w, h.logger, "list queue", err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, queueList{Entries: entries, Count: len(entries)})
}

// CreateQueueEntry handles POST /api/v1/queue.
func (h *Handler) CreateQueueEntry(w http.ResponseWriter, r *http.Request) {
	var req dto.CreateQueueEntryRequest
	if !h.decodeJSON(w, r, &req) {
		return
	}

	itemID, err := dto.ValidateQueueItemID(req.ItemID)
	if err != nil {
		httpx.WriteValidationProblem(w, "item_id "+err.Error())
		return
	}

	entry, err := h.store.CreateQueueEntry(r.Context(), itemID)
	if err != nil {
		switch {
		case errors.Is(err, store.ErrNotFound):
			httpx.WriteProblem(w, http.StatusNotFound, "Not found", "The requested item does not exist")
			return
		case errors.Is(err, store.ErrDuplicate):
			httpx.WriteProblem(w, http.StatusConflict, "Item already queued", "This item is already in the queue")
			return
		}
		httpx.LogAndWriteError(w, h.logger, "create queue entry", err)
		return
	}
	h.stampChangeToken(w, r)
	httpx.WriteJSON(w, http.StatusCreated, entry)
}

// NextQueueEntry handles POST /api/v1/queue/next. It consumes the entry at the
// head of the queue and returns it, so "play the next thing" is a mutation
// rather than a read.
func (h *Handler) NextQueueEntry(w http.ResponseWriter, r *http.Request) {
	entries, err := h.store.ListQueueEntries(r.Context(), false)
	if err != nil {
		httpx.LogAndWriteError(w, h.logger, "list queue for next", err)
		return
	}
	if len(entries) == 0 {
		httpx.WriteProblem(w, http.StatusNotFound, "Queue is empty", "There is nothing in the queue to play")
		return
	}
	h.consumeQueueEntry(w, r, entries[0].ID)
}

// ReorderQueueEntry handles PATCH /api/v1/queue/{id}.
func (h *Handler) ReorderQueueEntry(w http.ResponseWriter, r *http.Request) {
	var req dto.ReorderQueueEntryRequest
	if !h.decodeJSON(w, r, &req) {
		return
	}
	if err := dto.ValidateQueuePosition(req.Position); err != nil {
		httpx.WriteValidationProblem(w, "position "+err.Error())
		return
	}

	entry, err := h.store.ReorderQueueEntry(r.Context(), r.PathValue("id"), req.Position)
	if err != nil {
		if errors.Is(err, store.ErrNotFound) {
			httpx.WriteProblem(w, http.StatusNotFound, "Not found", "The requested queue entry does not exist")
			return
		}
		if isConsumedEntryError(err) {
			httpx.WriteValidationProblem(w, "A consumed queue entry cannot be reordered; restore it first")
			return
		}
		httpx.LogAndWriteError(w, h.logger, "reorder queue entry", err)
		return
	}
	h.stampChangeToken(w, r)
	httpx.WriteJSON(w, http.StatusOK, entry)
}

// DeleteQueueEntry handles DELETE /api/v1/queue/{id}.
func (h *Handler) DeleteQueueEntry(w http.ResponseWriter, r *http.Request) {
	deleted, err := h.store.DeleteQueueEntry(r.Context(), r.PathValue("id"))
	if err != nil {
		httpx.LogAndWriteError(w, h.logger, "delete queue entry", err)
		return
	}
	if !deleted {
		httpx.WriteProblem(w, http.StatusNotFound, "Not found", "The requested queue entry does not exist")
		return
	}
	h.stampChangeToken(w, r)
	w.WriteHeader(http.StatusNoContent)
}

// RestoreQueueEntry handles POST /api/v1/queue/{id}/restore. The entry loses its
// consumed timestamp and rejoins the end of the queue.
func (h *Handler) RestoreQueueEntry(w http.ResponseWriter, r *http.Request) {
	entry, err := h.store.RestoreQueueEntry(r.Context(), r.PathValue("id"))
	if err != nil {
		h.writeStoreError(w, "restore queue entry", err)
		return
	}
	h.stampChangeToken(w, r)
	httpx.WriteJSON(w, http.StatusOK, entry)
}

// consumeQueueEntry marks one entry consumed, applies the QueueMarkDone rule to
// its item and writes the entry. Every consume path goes through it so the
// item-status rule cannot drift between endpoints.
func (h *Handler) consumeQueueEntry(w http.ResponseWriter, r *http.Request, id string) {
	entry, err := h.store.ConsumeQueueEntry(r.Context(), id)
	if err != nil {
		h.writeStoreError(w, "consume queue entry", err)
		return
	}
	if h.cfg.QueueMarkDone {
		if err := h.markQueueItemDone(r, entry); err != nil {
			httpx.LogAndWriteError(w, h.logger, "mark queue item done", err)
			return
		}
	}
	h.stampChangeToken(w, r)
	httpx.WriteJSON(w, http.StatusOK, entry)
}

// markQueueItemDone persists status "done" on the consumed entry's item,
// leaving its other fields as the user set them. The entry's embedded item is
// updated too, so the response describes the state that was just written.
func (h *Handler) markQueueItemDone(r *http.Request, entry *model.QueueEntry) error {
	if entry.Item == nil {
		item, err := h.store.GetItem(r.Context(), entry.ItemID)
		if err != nil {
			return err
		}
		entry.Item = item
	}
	if entry.Item.Status == "done" {
		return nil
	}
	entry.Item.Status = "done"
	entry.Item.UpdatedAt = timestampNow()
	return h.store.UpdateItem(r.Context(), entry.Item)
}

// isConsumedEntryError reports whether a store error is the reorder rejection
// for a consumed entry. The store does not export a sentinel for this (it is a
// caller mistake rather than a missing row), so the stable message suffix is
// the contract; without it a bad position would surface as a 500.
func isConsumedEntryError(err error) bool {
	return err != nil && strings.Contains(err.Error(), "entry is consumed")
}

// truthy reports whether an optional query flag asks for the extra rows. The
// web UI sends "true"; "1" and "yes" are accepted so a hand-written request is
// not rejected over a spelling.
func truthy(value string) bool {
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "true", "1", "yes":
		return true
	default:
		return false
	}
}
