// Package oidc implements the OIDC authorization-code flow with PKCE used by
// Media Link's browser sign-in. Discovery, JWKS caching and ID token signature
// validation are delegated to coreos/go-oidc; this package owns the short-lived
// PKCE state and the small amount of glue around oauth2.
package oidc

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/coreos/go-oidc/v3/oidc"
	"golang.org/x/oauth2"
)

const stateTTL = 10 * time.Minute

var (
	// ErrInvalidState means the callback's state was never issued, was already
	// used, or has expired.
	ErrInvalidState = errors.New("oidc: invalid or expired state")
	// ErrNonceMismatch means the ID token was not issued for this login attempt.
	ErrNonceMismatch = errors.New("oidc: nonce mismatch")
)

// Client is a single OIDC relying party. It is safe for concurrent use.
type Client struct {
	provider     *oidc.Provider
	oauth2Config *oauth2.Config
	issuer       string
	states       *stateStore
	done         chan struct{}
	closeOnce    sync.Once
}

type stateStore struct {
	mu   sync.Mutex
	data map[string]authState
}

type authState struct {
	verifier string
	nonce    string
	expires  time.Time
}

// NewClient performs discovery against issuer and builds the OIDC client.
// A background goroutine prunes expired PKCE states; call Close on shutdown.
func NewClient(ctx context.Context, issuer, clientID, clientSecret, redirectURL string, scopes []string) (*Client, error) {
	provider, err := oidc.NewProvider(ctx, issuer)
	if err != nil {
		return nil, fmt.Errorf("oidc discovery: %w", err)
	}
	if len(scopes) == 0 {
		scopes = []string{"openid", "profile", "email"}
	}
	hasOpenID := false
	for _, scope := range scopes {
		if scope == "openid" {
			hasOpenID = true
			break
		}
	}
	if !hasOpenID {
		scopes = append([]string{"openid"}, scopes...)
	}

	c := &Client{
		provider: provider,
		issuer:   strings.TrimSuffix(issuer, "/"),
		oauth2Config: &oauth2.Config{
			ClientID:     clientID,
			ClientSecret: clientSecret,
			Endpoint:     provider.Endpoint(),
			RedirectURL:  redirectURL,
			Scopes:       scopes,
		},
		states: &stateStore{data: make(map[string]authState)},
		done:   make(chan struct{}),
	}
	go c.cleanupLoop()
	return c, nil
}

// Close stops the background state cleanup goroutine.
func (c *Client) Close() {
	if c == nil {
		return
	}
	c.closeOnce.Do(func() { close(c.done) })
}

func (c *Client) cleanupLoop() {
	ticker := time.NewTicker(time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-ticker.C:
			c.states.prune()
		case <-c.done:
			return
		}
	}
}

// AuthCodeURL generates a PKCE verifier, remembers it keyed by state and
// returns the provider's authorization URL. The nonce is sent to the provider
// so it is included in the ID token and can be checked on the callback.
func (c *Client) AuthCodeURL(state, nonce string) (string, error) {
	verifier, err := RandomString(32)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256([]byte(verifier))
	challenge := base64.RawURLEncoding.EncodeToString(sum[:])

	c.states.put(state, authState{
		verifier: verifier,
		nonce:    nonce,
		expires:  time.Now().Add(stateTTL),
	})

	return c.oauth2Config.AuthCodeURL(state,
		oauth2.SetAuthURLParam("nonce", nonce),
		oauth2.SetAuthURLParam("code_challenge", challenge),
		oauth2.SetAuthURLParam("code_challenge_method", "S256"),
	), nil
}

// TokenResult is the outcome of a successful code exchange. Nonce is the
// nonce from the original authorization request, returned so callers do not
// have to trust a client-side cookie during the callback.
type TokenResult struct {
	Token   *oauth2.Token
	IDToken string
	Nonce   string
}

// Exchange consumes state (single use), exchanges the code with PKCE and
// returns the raw ID token. Failure to find unconsumed state fails the login.
func (c *Client) Exchange(ctx context.Context, code, state string) (*TokenResult, error) {
	st, ok := c.states.take(state)
	if !ok || time.Now().After(st.expires) {
		return nil, ErrInvalidState
	}

	token, err := c.oauth2Config.Exchange(ctx, code,
		oauth2.SetAuthURLParam("code_verifier", st.verifier))
	if err != nil {
		return nil, fmt.Errorf("oidc token exchange: %w", err)
	}
	rawIDToken, ok := token.Extra("id_token").(string)
	if !ok || rawIDToken == "" {
		return nil, errors.New("oidc: token response contained no id_token")
	}
	return &TokenResult{Token: token, IDToken: rawIDToken, Nonce: st.nonce}, nil
}

// Claims are the verified identity claims Media Link uses to build a session.
type Claims struct {
	Subject  string
	Issuer   string
	Audience []string
	Expiry   time.Time
	Email    string
	Name     string
	Raw      string
}

// VerifyIDToken verifies signature, issuer, audience, expiry and nonce, then
// extracts the display claims. It never trusts unverified ID token contents.
func (c *Client) VerifyIDToken(ctx context.Context, rawIDToken, nonce string) (*Claims, error) {
	verifier := c.provider.Verifier(&oidc.Config{ClientID: c.oauth2Config.ClientID})
	idToken, err := verifier.Verify(ctx, rawIDToken)
	if err != nil {
		return nil, fmt.Errorf("oidc id token verification: %w", err)
	}
	var extra struct {
		Nonce string `json:"nonce"`
		Email string `json:"email"`
		Name  string `json:"name"`
	}
	if err := idToken.Claims(&extra); err != nil {
		return nil, fmt.Errorf("oidc id token claims: %w", err)
	}
	if nonce == "" || extra.Nonce != nonce {
		return nil, ErrNonceMismatch
	}
	return &Claims{
		Subject:  idToken.Subject,
		Issuer:   idToken.Issuer,
		Audience: idToken.Audience,
		Expiry:   idToken.Expiry,
		Email:    extra.Email,
		Name:     extra.Name,
		Raw:      rawIDToken,
	}, nil
}

// UserInfo holds the optional profile claims fetched from the userinfo endpoint.
type UserInfo struct {
	Subject string
	Email   string
	Name    string
}

// UserInfo fetches profile claims using the access token. A subject returned
// by the provider must match the verified ID token subject; mismatches are
// rejected so a stolen access token cannot be paired with another identity.
func (c *Client) UserInfo(ctx context.Context, accessToken, subject string) (*UserInfo, error) {
	info, err := c.provider.UserInfo(ctx, oauth2.StaticTokenSource(&oauth2.Token{AccessToken: accessToken}))
	if err != nil {
		return nil, fmt.Errorf("oidc userinfo: %w", err)
	}
	if subject != "" && info.Subject != "" && info.Subject != subject {
		return nil, errors.New("oidc: userinfo subject does not match id token")
	}
	var extra struct {
		Name string `json:"name"`
	}
	if err := info.Claims(&extra); err != nil {
		return nil, fmt.Errorf("oidc userinfo claims: %w", err)
	}
	return &UserInfo{Subject: info.Subject, Email: info.Email, Name: extra.Name}, nil
}

// EndSessionURL builds the provider's logout URL using its discovered
// end_session_endpoint, falling back to Pocket ID's well-known path.
func (c *Client) EndSessionURL(idTokenHint, postLogoutRedirectURI string) string {
	endpoint := ""
	var discovery struct {
		EndSessionEndpoint string `json:"end_session_endpoint"`
	}
	if err := c.provider.Claims(&discovery); err == nil {
		endpoint = discovery.EndSessionEndpoint
	}
	if endpoint == "" {
		endpoint = c.issuer + "/api/oidc/end-session"
	}
	u, err := url.Parse(endpoint)
	if err != nil {
		return ""
	}
	q := u.Query()
	q.Set("id_token_hint", idTokenHint)
	if postLogoutRedirectURI != "" {
		q.Set("post_logout_redirect_uri", postLogoutRedirectURI)
	}
	u.RawQuery = q.Encode()
	return u.String()
}

// RandomString returns n cryptographically random bytes as base64url text.
func RandomString(n int) (string, error) {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", fmt.Errorf("random bytes: %w", err)
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

func (s *stateStore) put(state string, value authState) {
	s.prune()
	s.mu.Lock()
	defer s.mu.Unlock()
	s.data[state] = value
}

func (s *stateStore) take(state string) (authState, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	value, ok := s.data[state]
	delete(s.data, state)
	return value, ok
}

func (s *stateStore) prune() {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	for key, value := range s.data {
		if now.After(value.expires) {
			delete(s.data, key)
		}
	}
}
