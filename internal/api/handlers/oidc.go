package handlers

import (
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/media-link/media-link/internal/auth"
	"github.com/media-link/media-link/internal/httpx"
	"github.com/media-link/media-link/internal/model"
	"github.com/media-link/media-link/internal/oidc"
	"github.com/media-link/media-link/internal/store"
)

const oidcRedirectCookie = "oidc_redirect"

// OIDCHandlers implements the browser-facing OIDC sign-in/out endpoints. They
// are mounted without the auth middleware; the OIDC client validates state,
// nonce and the ID token before a session is ever created.
type OIDCHandlers struct {
	h    *Handler
	oidc *oidc.Client
}

// NewOIDCHandlers constructs the OIDC handlers.
func NewOIDCHandlers(h *Handler, oidcClient *oidc.Client) *OIDCHandlers {
	return &OIDCHandlers{h: h, oidc: oidcClient}
}

// Login starts the flow: it creates PKCE state and nonce in the OIDC client,
// remembers a sanitized return path in a short-lived cookie and redirects to
// the provider's authorization endpoint.
func (o *OIDCHandlers) Login(w http.ResponseWriter, r *http.Request) {
	state, err := oidc.RandomString(32)
	if err != nil {
		httpx.WriteProblem(w, http.StatusInternalServerError, "Sign-in failed", "Could not start the sign-in flow")
		return
	}
	nonce, err := oidc.RandomString(32)
	if err != nil {
		httpx.WriteProblem(w, http.StatusInternalServerError, "Sign-in failed", "Could not start the sign-in flow")
		return
	}

	http.SetCookie(w, &http.Cookie{
		Name:     oidcRedirectCookie,
		Value:    safeRedirect(r.URL.Query().Get("redirect")),
		Path:     "/",
		HttpOnly: true,
		Secure:   o.h.cfg.SessionSecure,
		SameSite: auth.SameSiteMode(o.h.cfg.SessionSameSite),
		MaxAge:   600,
	})

	authURL, err := o.oidc.AuthCodeURL(state, nonce)
	if err != nil {
		o.audit(r, "oidc_login", "error", "error", err)
		httpx.WriteProblem(w, http.StatusInternalServerError, "Sign-in failed", "Could not build the authorization URL")
		return
	}
	o.audit(r, "oidc_login", "redirect")
	http.Redirect(w, r, authURL, http.StatusSeeOther)
}

// Callback completes the flow. It consumes the one-time state, exchanges the
// code with PKCE, verifies the ID token (signature, issuer, audience, expiry,
// nonce), creates a server-side session and sets its cookie.
func (o *OIDCHandlers) Callback(w http.ResponseWriter, r *http.Request) {
	query := r.URL.Query()
	if providerError := query.Get("error"); providerError != "" {
		o.audit(r, "oidc_callback", "denied", "provider_error", providerError)
		httpx.WriteProblem(w, http.StatusBadRequest, "Sign-in failed", "The identity provider rejected the sign-in request: "+providerError)
		return
	}
	code, state := query.Get("code"), query.Get("state")
	if code == "" || state == "" {
		o.audit(r, "oidc_callback", "error", "reason", "missing parameters")
		httpx.WriteProblem(w, http.StatusBadRequest, "Sign-in failed", "Authorization code and state are required")
		return
	}

	result, err := o.oidc.Exchange(r.Context(), code, state)
	if err != nil {
		o.audit(r, "oidc_callback", "error", "reason", "exchange", "error", err)
		httpx.WriteProblem(w, http.StatusBadRequest, "Sign-in failed", "The authorization code or state is invalid")
		return
	}
	claims, err := o.oidc.VerifyIDToken(r.Context(), result.IDToken, result.Nonce)
	if err != nil {
		o.audit(r, "oidc_callback", "error", "reason", "id_token", "error", err)
		httpx.WriteProblem(w, http.StatusBadRequest, "Sign-in failed", "The identity token could not be verified")
		return
	}

	// Userinfo is optional: the verified ID token already carries the identity.
	// When available, prefer its email/name for display.
	subject := claims.Subject
	if claims.Email != "" {
		subject = claims.Email
	} else if claims.Name != "" {
		subject = claims.Name
	}
	if info, err := o.oidc.UserInfo(r.Context(), result.Token.AccessToken, claims.Subject); err != nil {
		o.h.logger.Warn("oidc userinfo unavailable", "error", err)
	} else {
		if info.Email != "" {
			subject = info.Email
		} else if info.Name != "" {
			subject = info.Name
		}
	}

	now := time.Now().UTC()
	session := &model.Session{
		ID:          uuid.NewString(),
		Subject:     subject,
		PrincipalID: claims.Subject,
		CreatedAt:   now.Format(time.RFC3339Nano),
		ExpiresAt:   now.Add(o.h.cfg.SessionDuration).Format(time.RFC3339Nano),
		IDTokenHint: claims.Raw,
	}
	if err := o.h.store.CreateSession(r.Context(), session); err != nil {
		o.audit(r, "oidc_callback", "error", "reason", "session", "error", err)
		httpx.WriteProblem(w, http.StatusInternalServerError, "Sign-in failed", "Could not create a session")
		return
	}

	http.SetCookie(w, &http.Cookie{
		Name:     o.h.cfg.SessionCookieName,
		Value:    session.ID,
		Path:     "/",
		HttpOnly: true,
		Secure:   o.h.cfg.SessionSecure,
		SameSite: auth.SameSiteMode(o.h.cfg.SessionSameSite),
		MaxAge:   int(o.h.cfg.SessionDuration.Seconds()),
	})
	o.clearRedirectCookie(w)

	target := o.returnTo(r)
	o.audit(r, "oidc_callback", "success", "subject", subject, "principal_id", claims.Subject)
	http.Redirect(w, r, target, http.StatusSeeOther)
}

// Logout deletes the local session, clears its cookie and sends the browser to
// the provider's end-session endpoint (when discovered) so the passkey session
// at Pocket ID is ended as well.
func (o *OIDCHandlers) Logout(w http.ResponseWriter, r *http.Request) {
	var hint string
	if cookie, err := r.Cookie(o.h.cfg.SessionCookieName); err == nil && cookie.Value != "" {
		if session, err := o.h.store.GetSession(r.Context(), cookie.Value); err == nil {
			hint = session.IDTokenHint
		} else if !store.IsNotFound(err) {
			o.h.logger.Warn("oidc logout session lookup failed", "error", err)
		}
		if _, err := o.h.store.DeleteSession(r.Context(), cookie.Value); err != nil {
			o.audit(r, "oidc_logout", "error", "reason", "delete session", "error", err)
			httpx.WriteProblem(w, http.StatusInternalServerError, "Sign-out failed", "Could not end the session")
			return
		}
	}

	http.SetCookie(w, &http.Cookie{
		Name:     o.h.cfg.SessionCookieName,
		Value:    "",
		Path:     "/",
		MaxAge:   -1,
		HttpOnly: true,
		Secure:   o.h.cfg.SessionSecure,
		SameSite: auth.SameSiteMode(o.h.cfg.SessionSameSite),
	})

	postLogout := appOrigin(r) + strings.TrimSuffix(o.h.cfg.UIBasePath, "/") + "/"
	target := postLogout
	if hint != "" {
		if endSession := o.oidc.EndSessionURL(hint, postLogout); endSession != "" {
			target = endSession
		}
	}
	o.audit(r, "oidc_logout", "success")
	http.Redirect(w, r, target, http.StatusSeeOther)
}

// returnTo reads the return path set at login. Only local paths are ever
// accepted, so the callback cannot be used as an open redirect.
func (o *OIDCHandlers) returnTo(r *http.Request) string {
	if cookie, err := r.Cookie(oidcRedirectCookie); err == nil {
		if target := safeRedirect(cookie.Value); target != "" {
			return target
		}
	}
	return strings.TrimSuffix(o.h.cfg.UIBasePath, "/") + "/"
}

func (o *OIDCHandlers) clearRedirectCookie(w http.ResponseWriter) {
	http.SetCookie(w, &http.Cookie{
		Name:     oidcRedirectCookie,
		Value:    "",
		Path:     "/",
		MaxAge:   -1,
		HttpOnly: true,
		Secure:   o.h.cfg.SessionSecure,
		SameSite: auth.SameSiteMode(o.h.cfg.SessionSameSite),
	})
}

func safeRedirect(value string) string {
	if value == "" {
		return ""
	}
	if !strings.HasPrefix(value, "/") || strings.HasPrefix(value, "//") || strings.ContainsAny(value, "\\\r\n") {
		return ""
	}
	u, err := url.Parse(value)
	if err != nil || u.Scheme != "" || u.Host != "" || u.User != nil {
		return ""
	}
	return value
}

func appOrigin(r *http.Request) string {
	scheme := "http"
	if r.TLS != nil {
		scheme = "https"
	}
	if proto := r.Header.Get("X-Forwarded-Proto"); proto != "" {
		if first := strings.TrimSpace(strings.Split(proto, ",")[0]); first != "" {
			scheme = first
		}
	}
	return scheme + "://" + r.Host
}

func (o *OIDCHandlers) audit(r *http.Request, event, outcome string, extra ...any) {
	args := []any{"event", event, "outcome", outcome, "ip", clientIP(r)}
	args = append(args, extra...)
	o.h.logger.Info("auth", args...)
}

func clientIP(r *http.Request) string {
	if forwarded := r.Header.Get("X-Forwarded-For"); forwarded != "" {
		if first := strings.TrimSpace(strings.Split(forwarded, ",")[0]); first != "" {
			return first
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}
