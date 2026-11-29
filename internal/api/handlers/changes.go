package handlers

import (
	"net/http"

	"github.com/media-link/media-link/internal/httpx"
)

// changeTokenHeader is stamped on every successful mutation so the browser can
// move its polling baseline to exactly the state the response describes.
// Deletes answer 204 with no body, which is why the token travels in a header
// rather than in the JSON document.
const changeTokenHeader = "X-Change-Token"

// Changes handles GET /api/v1/changes. It reports a single opaque token that
// moves whenever any item or tag is created, updated, renamed or deleted. The
// web UI polls it every few seconds so a change made in one tab reloads the
// others; the payload is deliberately tiny because it is polled often.
//
// The token is global on purpose: per-user attribution is out of scope, and in a
// self-hosted single-operator library a change anywhere is a change the other
// tabs need to see.
func (h *Handler) Changes(w http.ResponseWriter, r *http.Request) {
	token, err := h.store.ChangeToken(r.Context())
	if err != nil {
		httpx.LogAndWriteError(w, h.logger, "change token", err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]string{"token": token})
}

// stampChangeToken records the change token for the state the handler is about
// to return. Call it after the write succeeded and before the response is
// written, since headers are flushed by the first write.
//
// A failure here is not worth failing a mutation over: the client falls back to
// ignoring the next token difference it observes, so the tab's own change is
// still not double-refreshed, one poll interval later.
func (h *Handler) stampChangeToken(w http.ResponseWriter, r *http.Request) {
	token, err := h.store.ChangeToken(r.Context())
	if err != nil {
		h.logger.Warn("read change token", "error", err)
		return
	}
	w.Header().Set(changeTokenHeader, token)
}
