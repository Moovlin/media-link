package auth

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/media-link/media-link/internal/config"
	"github.com/media-link/media-link/internal/httpx"
	"github.com/media-link/media-link/internal/model"
	"github.com/media-link/media-link/internal/store"
)

var errInvalidCredentials = errors.New("invalid or revoked API token")

// Authenticator implements the configured chain of auth strategies.
type Authenticator struct {
	store  store.Store
	cfg    *config.Config
	logger *slog.Logger
}

// New creates an Authenticator.
func New(st store.Store, cfg *config.Config, logger *slog.Logger) *Authenticator {
	return &Authenticator{store: st, cfg: cfg, logger: logger}
}

// Middleware wraps a handler and requires an authenticated principal.
func (a *Authenticator) Middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for _, name := range a.cfg.AuthStrategies {
			switch strings.ToLower(strings.TrimSpace(name)) {
			case "token":
				principal, err := a.tokenPrincipal(r)
				if err != nil {
					a.unauthorized(w, err.Error())
					return
				}
				if principal != nil {
					a.serve(w, r, next, principal)
					return
				}
			case "proxy":
				if principal, ok := a.proxyPrincipal(r); ok {
					a.serve(w, r, next, principal)
					return
				}
			}
		}
		a.unauthorized(w, "A valid API token is required")
	})
}

func (a *Authenticator) serve(w http.ResponseWriter, r *http.Request, next http.Handler, p *Principal) {
	next.ServeHTTP(w, r.WithContext(WithPrincipal(r.Context(), p)))
}

func (a *Authenticator) unauthorized(w http.ResponseWriter, detail string) {
	w.Header().Set("WWW-Authenticate", `Bearer realm="media-link"`)
	httpx.WriteProblem(w, http.StatusUnauthorized, "Unauthorized", detail)
}

func (a *Authenticator) tokenPrincipal(r *http.Request) (*Principal, error) {
	header := r.Header.Get("Authorization")
	if strings.TrimSpace(header) == "" {
		return nil, nil
	}

	parts := strings.Fields(header)
	var raw string
	switch len(parts) {
	case 1:
		// Allow callers that send the raw token without a "Bearer" scheme.
		raw = parts[0]
	case 2:
		if !strings.EqualFold(parts[0], "Bearer") {
			return nil, errInvalidCredentials
		}
		raw = parts[1]
	default:
		return nil, errInvalidCredentials
	}
	raw = strings.TrimSpace(raw)
	if !strings.HasPrefix(raw, Prefix) {
		return nil, errInvalidCredentials
	}

	token, err := a.store.GetTokenByHash(r.Context(), Hash(raw))
	if err != nil {
		if store.IsNotFound(err) {
			return nil, errInvalidCredentials
		}
		return nil, err
	}
	if token.RevokedAt != nil && strings.TrimSpace(*token.RevokedAt) != "" {
		return nil, errInvalidCredentials
	}

	a.touchToken(r.Context(), token)
	return &Principal{
		ID:      token.ID,
		Subject: token.Subject,
		Source:  "token",
		Scopes:  token.Scopes,
	}, nil
}

func (a *Authenticator) touchToken(ctx context.Context, token *model.Token) {
	if token.LastUsedAt != nil {
		if last, err := time.Parse(time.RFC3339Nano, *token.LastUsedAt); err == nil && time.Since(last) < time.Minute {
			return
		}
	}
	if err := a.store.TouchToken(ctx, token.ID, time.Now().UTC()); err != nil {
		a.logger.Debug("could not record token use", "error", err)
	}
}

func (a *Authenticator) proxyPrincipal(r *http.Request) (*Principal, bool) {
	host := r.RemoteAddr
	if parsed, _, err := net.SplitHostPort(r.RemoteAddr); err == nil {
		host = parsed
	}
	ip := net.ParseIP(strings.Trim(host, "[]"))
	if ip == nil {
		return nil, false
	}

	trusted := false
	for _, network := range a.cfg.TrustedProxies {
		if network.Contains(ip) {
			trusted = true
			break
		}
	}
	if !trusted {
		return nil, false
	}

	for _, header := range a.cfg.ProxyHeaders {
		if value := strings.TrimSpace(r.Header.Get(header)); value != "" {
			return &Principal{
				ID:      "proxy:" + value,
				Subject: value,
				Source:  "proxy",
			}, true
		}
	}
	return nil, false
}
