// Package handlers implements the HTTP handlers for the JSON API.
package handlers

import (
	"net/http"

	"github.com/media-link/media-link/internal/auth"
	"github.com/media-link/media-link/internal/httpx"
)

// Me returns the authenticated principal. The auth middleware already
// guarantees a principal is present, but we double-check to return a clean
// 401 rather than a 500 if the context is missing one.
func (h *Handler) Me(w http.ResponseWriter, r *http.Request) {
	p, _ := auth.FromContext(r.Context())
	if p == nil {
		httpx.WriteProblem(w, http.StatusUnauthorized, "Unauthorized", "A valid API token is required")
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]any{
		"subject": p.Subject,
		"source":  p.Source,
		"scopes":  p.Scopes,
	})
}
