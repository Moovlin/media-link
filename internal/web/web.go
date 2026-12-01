// Package web renders the Media Link web UI from embedded templates. The UI is
// server-rendered with htmx for partial updates; it talks to the JSON API.
package web

import (
	"crypto/sha256"
	"embed"
	"encoding/hex"
	"encoding/json"
	"html/template"
	"net/http"
	"strings"

	"github.com/media-link/media-link/internal/auth"
	"github.com/media-link/media-link/internal/config"
	"github.com/media-link/media-link/internal/model"
)

//go:embed web
var WebFS embed.FS

// ServeHTTP satisfies http.Handler by delegating to Serve.
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h.Serve(w, r)
}

// MediaTypes is the single source of truth for the media type categories. It is
// shared by the filter chips on the dashboard and the media_type selects in the
// create/edit modals so the two always offer the same choices.
var MediaTypes = []string{
	"book", "movie", "tv_show", "youtube_video",
	"article", "podcast", "audio", "website", "other",
}

// UIConfig is the small slice of server state the client needs at runtime.
type UIConfig struct {
	APIBase       string // base URL for API calls, e.g. "/api/v1" or "/app/api/v1"
	UIBase        string // base path, e.g. "/app" (empty at the origin root)
	ShowSignIn    bool   // true when the token auth strategy is available
	OIDCEnabled   bool   // true when OIDC passkey sign-in is available
	OIDCLoginURL  string // link to start the OIDC flow
	OIDCLogoutURL string // form action that ends the OIDC session
	MetaFetch     bool   // whether metadata fetching is enabled
	Version       string
	MediaTypes    []string // media type categories shared with the filter chips
	NoURLTypes    []string // media types that don't need a URL
}

// Handler renders UI pages and dispatches to sub-templates.
type Handler struct {
	templates *template.Template
	cfg       UIConfig
}

// New builds the UI handler from configuration.
func New(cfg *config.Config, version string) (*Handler, error) {
	funcs := template.FuncMap{
		// js serializes a value as a JS literal. Strings are emitted as-is;
		// structs/objects are JSON-encoded (used for the MediaLink client config).
		"js": func(v any) template.JS {
			b, err := json.Marshal(v)
			if err != nil {
				return template.JS(`{}`)
			}
			return template.JS(string(b))
		},
		"css": func(s string) template.CSS { return template.CSS(s) },
		// asset appends a short hash of the embedded file to a static URL so
		// browsers refetch it whenever the asset changes. No build step needed.
		"asset": func(url string) string {
			name := strings.TrimPrefix(url, "/static/")
			data, err := WebFS.ReadFile("web/static/" + name)
			if err != nil {
				return url
			}
			sum := sha256.Sum256(data)
			return url + "?v=" + hex.EncodeToString(sum[:])[:8]
		},
	}
	t, err := template.New("").Funcs(funcs).ParseFS(WebFS, "web/templates/*.html")
	if err != nil {
		return nil, err
	}
	h := &Handler{
		templates: t,
		cfg: UIConfig{
			APIBase:       cfg.UIBasePath + "/api/v1",
			UIBase:        cfg.UIBasePath,
			ShowSignIn:    cfg.HasTokenAuth(),
			OIDCEnabled:   cfg.HasOIDCAuth(),
			OIDCLoginURL:  cfg.UIBasePath + "/auth/oidc/login",
			OIDCLogoutURL: cfg.UIBasePath + "/auth/oidc/logout",
			MetaFetch:     cfg.MetadataFetchEnabled,
			Version:       version,
			MediaTypes:    MediaTypes,
			NoURLTypes:    model.MediaTypesWithoutURL,
		},
	}
	return h, nil
}

// Serve renders a page based on the (base-path-stripped) request path.
func (h *Handler) Serve(w http.ResponseWriter, r *http.Request) {
	// Pages are defined as {{define}} blocks whose names are the template
	// entry points (index, item, tags, stats, session). We execute the define
	// name rather than the file name: a page file is a collection of define
	// blocks, and html/template emits only whitespace when executed by file name.
	switch r.URL.Path {
	case "/":
		h.render(w, r, "index")
	case "/item/":
		// /item/{id} detail page. The concrete id is filled in client-side via
		// the API; unknown shapes fall through to the client's loading state.
		h.render(w, r, "item")
	case "/tags":
		h.render(w, r, "tags")
	case "/stats":
		h.render(w, r, "stats")
	case "/inbox":
		h.render(w, r, "inbox")
	case "/queue":
		h.render(w, r, "queue")
	case "/feeds":
		h.render(w, r, "feeds")
	case "/session":
		h.render(w, r, "session")
	default:
		http.NotFound(w, r)
	}
}

func (h *Handler) render(w http.ResponseWriter, r *http.Request, name string) {
	p, _ := auth.FromContext(r.Context())
	titles := map[string]string{
		"index":   "Media Link",
		"item":    "Item",
		"tags":    "Tags",
		"stats":   "Stats",
		"inbox":   "Inbox",
		"queue":   "Queue",
		"feeds":   "Feeds",
		"session": "Sign in",
	}
	data := map[string]any{
		"Title":      titles[name],
		"Active":     r.URL.Path,
		"Principal":  p,
		"BrandText":  "🔗 Media Link",
		"MediaLink":  h.cfg,
		"MediaTypes": h.cfg.MediaTypes,
	}
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	if err := h.templates.ExecuteTemplate(w, name, data); err != nil {
		http.Error(w, "internal error rendering "+name+": "+err.Error(), http.StatusInternalServerError)
	}
}
