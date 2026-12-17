package auth

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/media-link/media-link/internal/clientip"
	"github.com/media-link/media-link/internal/config"
	"github.com/media-link/media-link/internal/httpx"
	"github.com/media-link/media-link/internal/model"
	"github.com/media-link/media-link/internal/store"
)

var errInvalidCredentials = errors.New("invalid or revoked API token")

// Authenticator implements the configured chain of auth strategies.
type Authenticator struct {
	store    store.Store
	cfg      *config.Config
	logger   *slog.Logger
	resolver *clientip.Resolver
}

// New creates an Authenticator.
func New(st store.Store, cfg *config.Config, logger *slog.Logger) *Authenticator {
	return &Authenticator{
		store:    st,
		cfg:      cfg,
		logger:   logger,
		resolver: clientip.New(cfg.TrustedProxies),
	}
}

// Middleware wraps a handler and requires an authenticated principal.
func (a *Authenticator) Middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		principal, err := a.authenticate(w, r)
		if err != nil {
			a.logAuthFailure(r, "invalid_credentials", err)
			a.unauthorized(w, err.Error())
			return
		}
		if principal == nil {
			a.logAuthFailure(r, "missing_credentials", nil)
			a.unauthorized(w, "Authentication is required")
			return
		}
		a.serve(w, r, next, principal)
	})
}

// logAuthFailure records a rejected authentication attempt with the network
// identity of the caller. Repeated failures from one address are the
// signature of credential probing, so they must be visible at WARN.
func (a *Authenticator) logAuthFailure(r *http.Request, reason string, err error) {
	attrs := []any{
		"event", "auth_failure",
		"reason", reason,
	}
	attrs = append(attrs, a.resolver.AuthAuditAttrs(r)...)
	if err != nil {
		attrs = append(attrs, "error", err)
	}
	a.logger.Warn("auth", attrs...)
}

// OptionalAuth runs the same strategies but never rejects the request. It is
// used for pages and auth endpoints that should render for anonymous visitors
// while still seeing the current principal when one is available.
func (a *Authenticator) OptionalAuth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		principal, err := a.authenticate(w, r)
		if err != nil {
			a.logger.Debug("optional auth failed", "error", err)
		}
		if principal == nil {
			next.ServeHTTP(w, r)
			return
		}
		a.serve(w, r, next, principal)
	})
}

// PageAuth attaches the current principal to the request context for
// server-rendered pages and redirects anonymous visitors to signInPath with a
// safe return URL. The sign-in page itself must stay outside this guard: token
// credentials live in the browser, so a page request cannot carry them and
// must be allowed to reach the form where the token is entered.
func (a *Authenticator) PageAuth(next http.Handler, signInPath string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		principal, err := a.authenticate(w, r)
		if err != nil {
			a.logger.Debug("page auth failed", "error", err)
		}
		if principal == nil {
			// r.URL.Path has already had the UI base path stripped, so put it
			// back before handing the return URL to the sign-in page.
			base := strings.TrimSuffix(signInPath, "/session")
			returnTo := base + r.URL.Path
			if r.URL.RawQuery != "" {
				returnTo += "?" + r.URL.RawQuery
			}
			target := signInPath
			if returnTo != signInPath {
				target += "?redirect=" + url.QueryEscape(returnTo)
			}
			http.Redirect(w, r, target, http.StatusFound)
			return
		}
		a.serve(w, r, next, principal)
	})
}

// CSRF rejects state-changing requests that carry the OIDC session cookie when
// they do not originate from this app. Token-authenticated API clients do not
// send the cookie and are unaffected. SameSite cookies provide the first line
// of defence; this Origin/Referer check covers older browsers and forms.
func (a *Authenticator) CSRF(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if isUnsafeMethod(r.Method) && hasSessionCookie(r, a.cfg.SessionCookieName) && !sameOrigin(r) {
			httpx.WriteProblem(w, http.StatusForbidden, "Forbidden", "Cross-origin request rejected")
			return
		}
		next.ServeHTTP(w, r)
	})
}

func isUnsafeMethod(method string) bool {
	switch strings.ToUpper(method) {
	case http.MethodGet, http.MethodHead, http.MethodOptions, http.MethodTrace:
		return false
	default:
		return true
	}
}

func hasSessionCookie(r *http.Request, name string) bool {
	_, err := r.Cookie(name)
	return err == nil
}

// sameOrigin accepts the browser-supplied Origin (or Referer) only when its
// scheme and host match the request. X-Forwarded-Proto is honoured because TLS
// is terminated at Cloudflare's edge; it is used only for this comparison,
// never to grant identity. The limitation is that non-browser clients can set
// both headers, so this is a browser CSRF guard, not an API authorisation check.
func sameOrigin(r *http.Request) bool {
	origin := r.Header.Get("Origin")
	if origin == "" {
		if site := r.Header.Get("Sec-Fetch-Site"); site == "same-origin" || site == "none" {
			return true
		}
		origin = r.Header.Get("Referer")
	}
	if origin == "" {
		return false
	}
	u, err := url.Parse(origin)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return false
	}
	if !strings.EqualFold(u.Host, r.Host) {
		return false
	}
	return strings.EqualFold(u.Scheme, requestScheme(r))
}

func requestScheme(r *http.Request) string {
	if r.TLS != nil {
		return "https"
	}
	if proto := r.Header.Get("X-Forwarded-Proto"); proto != "" {
		if first := strings.TrimSpace(strings.Split(proto, ",")[0]); first != "" {
			return first
		}
	}
	return "http"
}

func (a *Authenticator) authenticate(w http.ResponseWriter, r *http.Request) (*Principal, error) {
	for _, name := range a.cfg.AuthStrategies {
		switch strings.ToLower(strings.TrimSpace(name)) {
		case "token":
			principal, err := a.tokenPrincipal(r)
			if err != nil {
				return nil, err
			}
			if principal != nil {
				return principal, nil
			}
		case "oidc":
			principal, err := a.oidcPrincipal(w, r)
			if err != nil {
				return nil, err
			}
			if principal != nil {
				return principal, nil
			}
		case "proxy":
			if principal, ok := a.proxyPrincipal(r); ok {
				return principal, nil
			}
		}
	}
	return nil, nil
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
	if !a.resolver.TrustsPeer(r) {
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

// oidcPrincipal resolves the session cookie to a principal. Unknown, expired
// and malformed sessions are treated as anonymous and their stale cookie is
// cleared so the browser does not keep sending it.
func (a *Authenticator) oidcPrincipal(w http.ResponseWriter, r *http.Request) (*Principal, error) {
	cookie, err := r.Cookie(a.cfg.SessionCookieName)
	if err != nil {
		return nil, nil
	}

	session, err := a.store.GetSession(r.Context(), cookie.Value)
	if err != nil {
		if store.IsNotFound(err) {
			a.clearSessionCookie(w)
			return nil, nil
		}
		return nil, err
	}
	if session.ExpiresAt == "" {
		a.clearSessionCookie(w)
		return nil, nil
	}
	expires, err := time.Parse(time.RFC3339Nano, session.ExpiresAt)
	if err != nil || !time.Now().Before(expires) {
		a.clearSessionCookie(w)
		return nil, nil
	}

	a.touchSession(r.Context(), session)
	return &Principal{
		ID:      "oidc:" + session.PrincipalID,
		Subject: session.Subject,
		Source:  "oidc",
		Scopes:  []string{},
	}, nil
}

func (a *Authenticator) touchSession(ctx context.Context, session *model.Session) {
	if session.LastUsedAt != nil {
		if last, err := time.Parse(time.RFC3339Nano, *session.LastUsedAt); err == nil && time.Since(last) < time.Minute {
			return
		}
	}
	if err := a.store.TouchSession(ctx, session.ID, time.Now().UTC()); err != nil {
		a.logger.Debug("could not record session use", "error", err)
	}
}

func (a *Authenticator) clearSessionCookie(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{
		Name:     a.cfg.SessionCookieName,
		Value:    "",
		Path:     "/",
		MaxAge:   -1,
		HttpOnly: true,
		Secure:   a.cfg.SessionSecure,
		SameSite: SameSiteMode(a.cfg.SessionSameSite),
	})
}

// SameSiteMode converts the configured same-site name to a cookie attribute.
func SameSiteMode(value string) http.SameSite {
	switch strings.ToLower(strings.TrimSpace(value)) {
	case "strict":
		return http.SameSiteStrictMode
	case "none":
		return http.SameSiteNoneMode
	default:
		return http.SameSiteLaxMode
	}
}
