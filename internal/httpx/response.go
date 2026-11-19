// Package httpx contains small HTTP helpers shared by the API and auth layers.
package httpx

import (
	"encoding/json"
	"log/slog"
	"net/http"
	"strconv"
)

// Problem is an RFC 9457 problem details response.
type Problem struct {
	Type     string `json:"type"`
	Title    string `json:"title"`
	Status   int    `json:"status"`
	Detail   string `json:"detail,omitempty"`
	Instance string `json:"instance,omitempty"`
}

// WriteProblem writes a problem+json response.
func WriteProblem(w http.ResponseWriter, status int, title, detail string) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(Problem{
		Type:   "https://httpstatuses.io/" + strconv.Itoa(status),
		Title:  title,
		Status: status,
		Detail: detail,
	})
}

// WriteValidationProblem writes a 400 response for invalid input.
func WriteValidationProblem(w http.ResponseWriter, detail string) {
	WriteProblem(w, http.StatusBadRequest, "Invalid request", detail)
}

// WriteJSON writes a JSON response with a status code.
func WriteJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

// MethodNotAllowed writes a 405 problem response.
func MethodNotAllowed(w http.ResponseWriter) {
	w.Header().Set("Allow", "GET, POST, PATCH, PUT, DELETE")
	WriteProblem(w, http.StatusMethodNotAllowed, "Method not allowed", "")
}

// LogAndWriteError logs an internal error and returns a 500 without leaking
// implementation details to the client.
func LogAndWriteError(w http.ResponseWriter, logger *slog.Logger, operation string, err error) {
	logger.Error(operation, "error", err)
	WriteProblem(w, http.StatusInternalServerError, "Internal server error", "The request could not be completed")
}
