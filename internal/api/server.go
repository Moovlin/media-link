// Package api wires the HTTP router, auth middleware and handlers together.
package api

import (
	"io/fs"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/media-link/media-link/internal/api/handlers"
	"github.com/media-link/media-link/internal/auth"
	"github.com/media-link/media-link/internal/clientip"
	"github.com/media-link/media-link/internal/config"
	"github.com/media-link/media-link/internal/httpx"
	"github.com/media-link/media-link/internal/metadata"
	"github.com/media-link/media-link/internal/oidc"
	"github.com/media-link/media-link/internal/store"
	"github.com/media-link/media-link/internal/web"
)

// Version can be overridden at build time with -ldflags.
var Version = "dev"

// Server owns the top-level HTTP handler.
type Server struct {
	Handler http.Handler
	handler *handlers.Handler
}

// SetFeedRefresher attaches the feed refresher used by the refresh endpoint.
// It is set after the server is built because the poller is started later.
func (s *Server) SetFeedRefresher(r handlers.Refresher) {
	s.handler.SetRefresher(r)
}

// New builds the HTTP handler tree.
func New(
	cfg *config.Config,
	st store.Store,
	fetcher metadata.Fetcher,
	authenticator *auth.Authenticator,
	logger *slog.Logger,
	oidcClient *oidc.Client,
) (*Server, error) {
	h := handlers.New(st, fetcher, cfg, logger, oidcClient)

	mux := http.NewServeMux()
	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, _ *http.Request) {
		httpx.WriteJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})
	mux.HandleFunc("GET /readyz", func(w http.ResponseWriter, r *http.Request) {
		if err := st.Ping(r.Context()); err != nil {
			httpx.WriteProblem(w, http.StatusServiceUnavailable, "Not ready", "The database is unavailable")
			return
		}
		httpx.WriteJSON(w, http.StatusOK, map[string]string{"status": "ready"})
	})
	mux.HandleFunc("GET /version", func(w http.ResponseWriter, _ *http.Request) {
		httpx.WriteJSON(w, http.StatusOK, map[string]any{
			"version":         Version,
			"database":        cfg.DBDriver,
			"auth_strategies": cfg.AuthStrategies,
			"metadata_fetch":  !h.FetchMetadataDisabled(),
			"ui_base_path":    cfg.UIBasePath,
		})
	})

	protected := http.NewServeMux()
	protected.HandleFunc("POST /api/v1/items", h.CreateItem)
	protected.HandleFunc("GET /api/v1/items", h.ListItems)
	protected.HandleFunc("GET /api/v1/items/{id}", h.GetItem)
	protected.HandleFunc("GET /api/v1/items/{id}/tag-suggestions", h.SuggestItemTags)
	protected.HandleFunc("PUT /api/v1/items/{id}", h.ReplaceItem)
	protected.HandleFunc("PATCH /api/v1/items/{id}", h.PatchItem)
	protected.HandleFunc("DELETE /api/v1/items/{id}", h.DeleteItem)
	protected.HandleFunc("GET /api/v1/tag-suggestions", h.SuggestTags)
	protected.HandleFunc("GET /api/v1/tags", h.ListTags)
	protected.HandleFunc("POST /api/v1/tags", h.CreateTag)
	protected.HandleFunc("PATCH /api/v1/tags/{id}", h.RenameTag)
	protected.HandleFunc("DELETE /api/v1/tags/{id}", h.DeleteTag)
	protected.HandleFunc("POST /api/v1/metadata/fetch", h.FetchMetadata)
	protected.HandleFunc("GET /api/v1/feeds", h.ListFeeds)
	protected.HandleFunc("POST /api/v1/feeds", h.CreateFeed)
	protected.HandleFunc("PATCH /api/v1/feeds/{id}", h.UpdateFeed)
	protected.HandleFunc("DELETE /api/v1/feeds/{id}", h.DeleteFeed)
	protected.HandleFunc("POST /api/v1/feeds/{id}/refresh", h.RefreshFeed)
	protected.HandleFunc("GET /api/v1/queue", h.ListQueue)
	protected.HandleFunc("POST /api/v1/queue", h.CreateQueueEntry)
	// "next" is a fixed segment, so it wins over the {id} patterns; it consumes
	// the head of the queue rather than reading it.
	protected.HandleFunc("POST /api/v1/queue/next", h.NextQueueEntry)
	protected.HandleFunc("PATCH /api/v1/queue/{id}", h.ReorderQueueEntry)
	protected.HandleFunc("DELETE /api/v1/queue/{id}", h.DeleteQueueEntry)
	protected.HandleFunc("POST /api/v1/queue/{id}/restore", h.RestoreQueueEntry)
	protected.HandleFunc("GET /api/v1/me", h.Me)
	// Polled by every open tab so a write in one of them refreshes the others.
	// It is a GET, so the CSRF guard on this mux does not apply to it.
	protected.HandleFunc("GET /api/v1/changes", h.Changes)

	statsHandler := http.HandlerFunc(h.GetStats)
	if cfg.StatsPublic {
		mux.Handle("GET /api/v1/stats", statsHandler)
	} else {
		protected.Handle("GET /api/v1/stats", statsHandler)
	}

	mux.Handle("/api/v1/", authenticator.CSRF(authenticator.Middleware(protected)))

	if oidcClient != nil {
		oidcHandlers := handlers.NewOIDCHandlers(h, oidcClient)
		oidcMux := http.NewServeMux()
		oidcMux.HandleFunc("GET /auth/oidc/login", oidcHandlers.Login)
		oidcMux.HandleFunc("GET /auth/oidc/callback", oidcHandlers.Callback)
		oidcMux.Handle("POST /auth/oidc/logout", authenticator.CSRF(http.HandlerFunc(oidcHandlers.Logout)))
		mux.Handle("/auth/oidc/", authenticator.OptionalAuth(oidcMux))
	}

	// Embed the web assets and mount the UI + static files. Assets are
	// referenced with absolute /static/... paths so they load under any base
	// path; only API calls need the optional prefix (applied below).
	ui, err := web.New(cfg, Version)
	if err != nil {
		return nil, err
	}
	uiMux := http.NewServeMux()
	// The sign-in page stays public: a token is kept in browser storage, so
	// only the form itself can collect it. Every other page requires a
	// principal and redirects anonymous visitors back to the sign-in page.
	uiMux.Handle("/session", authenticator.OptionalAuth(ui))
	uiMux.Handle("/", authenticator.PageAuth(ui, cfg.UIBasePath+"/session"))

	rootFS, err := subFS(web.WebFS, "web/static")
	if err != nil {
		return nil, err
	}
	staticFS := http.FS(rootFS)
	mux.Handle("/static/", staticCacheControl(http.StripPrefix("/static", http.FileServer(staticFS))))
	mux.Handle("/", uiMux)
	// The request id is assigned outermost so that the request the logger
	// receives already carries the id in its context.
	handler := requestIDMiddleware(requestLogger(logger, clientip.New(cfg.TrustedProxies), mux))
	if cfg.UIBasePath != "" {
		handler = wrapBasePrefix(cfg.UIBasePath, handler)
	}
	return &Server{Handler: handler, handler: h}, nil
}

// subFS returns a sub-filesystem rooted at root.
func subFS(whole fs.FS, root string) (fs.FS, error) {
	return fs.Sub(whole, root)
}

// staticCacheControl sets an explicit caching policy on the static assets.
//
// The UI references every asset through the asset template helper, which
// appends a content hash (?v=<sha256 prefix>) taken from the bytes embedded in
// the binary. Such a URL is content-addressed: when the file changes, the hash
// changes, so a cached copy can never be stale. Those get a long, immutable
// max-age and the browser stops revalidating them at all.
//
// A request without a version query is not content-addressed - it may be an
// unhashed fallback (the helper returns the plain URL if the file is missing)
// or a hand-typed path. Those are cached only briefly and must be revalidated,
// so a redeploy is picked up quickly instead of lingering in the cache.
//
// Without this header Go's file server sends no Cache-Control at all, and an
// embedded FS carries no Last-Modified or ETag either, so the browser has no
// validator to work with and heuristically caches the response anyway. That is
// how a redeploy ends up serving stale JavaScript to every open tab.
func staticCacheControl(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if versioned := r.URL.Query().Get("v"); versioned != "" {
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		} else {
			w.Header().Set("Cache-Control", "public, max-age=3600, must-revalidate")
		}
		next.ServeHTTP(w, r)
	})
}

// wrapBasePrefix serves next under a path prefix (e.g. "/app"). Requests
// without the prefix still match, so the app works at the origin root by default.
func wrapBasePrefix(base string, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Path
		if strings.HasPrefix(p, base) {
			p = strings.TrimPrefix(p, base)
		}
		r2 := r.Clone(r.Context())
		r2.URL.Path = p
		r2.URL.RawPath = ""
		next.ServeHTTP(w, r2)
	})
}

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (r *statusRecorder) WriteHeader(status int) {
	r.status = status
	r.ResponseWriter.WriteHeader(status)
}

// requestLogger logs one line per request with the metadata needed to audit
// and investigate traffic: the request id, the network identity of the caller
// (the socket peer and the forwarded chain) and the client-supplied headers
// that identify the client.
func requestLogger(logger *slog.Logger, resolver *clientip.Resolver, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		recorder := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
		next.ServeHTTP(recorder, r)
		if r.URL.Path == "/healthz" || r.URL.Path == "/readyz" {
			return
		}
		attrs := []any{
			"method", r.Method,
			"path", r.URL.Path,
			"status", recorder.status,
			"duration_ms", time.Since(start).Milliseconds(),
			"request_id", RequestID(r),
		}
		attrs = append(attrs, resolver.AuditAttrs(r)...)
		// Every open tab polls /changes every few seconds, so logging successful
		// polls at INFO would bury the log in identical lines. Failures still
		// need to stay visible at any configured level.
		if r.URL.Path == "/api/v1/changes" {
			if recorder.status >= http.StatusBadRequest {
				logger.Error("request", attrs...)
			} else {
				logger.Debug("request", attrs...)
			}
			return
		}
		// A rejected request is the interesting one during an investigation:
		// brute-force attempts and credential probing all land here.
		switch {
		case recorder.status == http.StatusUnauthorized || recorder.status == http.StatusForbidden:
			logger.Warn("request", attrs...)
		case recorder.status >= http.StatusInternalServerError:
			logger.Error("request", attrs...)
		default:
			logger.Info("request", attrs...)
		}
	})
}
