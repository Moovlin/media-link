// Package auth authenticates requests and exposes a Principal to handlers.
package auth

import "context"

// Principal is the authenticated caller. Handlers depend on this type rather
// than on a specific auth mechanism so tokens, proxy headers and OIDC can all
// be used without changing handlers.
type Principal struct {
	ID      string
	Subject string
	Source  string
	Scopes  []string
}

type principalKey struct{}

// WithPrincipal attaches a principal to a context.
func WithPrincipal(ctx context.Context, p *Principal) context.Context {
	return context.WithValue(ctx, principalKey{}, p)
}

// FromContext returns the principal attached to ctx, if any.
func FromContext(ctx context.Context) (*Principal, bool) {
	p, ok := ctx.Value(principalKey{}).(*Principal)
	return p, ok
}
