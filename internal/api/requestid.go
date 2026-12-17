package api

import (
	"context"
	"net/http"

	"github.com/google/uuid"
)

// RequestIDHeader is the header carrying the per-request correlation id.
// A request that arrives with one keeps it, so an id minted by an upstream
// proxy stays consistent across the whole path; otherwise a fresh one is
// generated.
const RequestIDHeader = "X-Request-Id"

// contextKey is the private type for the request-id context key.
type contextKey struct{}

// requestIDKey is the context key holding the request id.
var requestIDKey contextKey

// RequestID returns the correlation id of the request, or an empty string if
// the request did not pass through requestIDMiddleware.
func RequestID(r *http.Request) string {
	id, _ := r.Context().Value(requestIDKey).(string)
	return id
}

// requestIDMiddleware assigns a correlation id to every request, reusing an
// inbound X-Request-Id when present.
func requestIDMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		id := r.Header.Get(RequestIDHeader)
		if id == "" {
			id = uuid.NewString()
		}
		w.Header().Set(RequestIDHeader, id)
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), requestIDKey, id)))
	})
}
