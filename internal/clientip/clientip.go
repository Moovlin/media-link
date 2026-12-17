// Package clientip resolves the network identity of an HTTP request.
//
// Two distinct facts are exposed, because they answer different questions:
//
//   - RequestIP.Peer is the address of the machine that opened the TCP
//     connection. It is only as trustworthy as the network path between that
//     machine and this process.
//   - RequestIP.Forwarded is the raw X-Forwarded-For header, i.e. the chain
//     of proxies that claim to have handled the request.
//
// The header is set by the client and is trivially forged, so a client IP
// derived from it is only believed when the peer itself is a trusted proxy.
// Otherwise the header is recorded verbatim and the peer address is used, so
// a spoofed value shows up in the logs instead of silently replacing the
// truth.
package clientip

import (
	"net"
	"net/http"
	"strings"
)

// ForwardedForHeader is the header carrying the proxy chain.
const ForwardedForHeader = "X-Forwarded-For"

// Resolver derives request IPs given a set of trusted proxy networks.
type Resolver struct {
	trusted []*net.IPNet
}

// New creates a Resolver. Trusted networks are the CIDRs of proxies whose
// X-Forwarded-For header may be believed; an empty list means no proxy is
// trusted and forwarded headers are only ever recorded, never believed.
func New(trusted []*net.IPNet) *Resolver {
	return &Resolver{trusted: trusted}
}

// RequestIP holds the network identity of a request.
//
// Peer is the socket address of the connection. Forwarded is the raw
// X-Forwarded-For header. Client is the address to attribute the request to:
// the first entry of the forwarded chain when the peer is a trusted proxy,
// and the peer address otherwise.
type RequestIP struct {
	// Peer is the address of the connection's direct peer.
	Peer string
	// Forwarded is the raw X-Forwarded-For header, empty when absent.
	Forwarded string
	// Client is the attributed client address.
	Client string
	// Trusted reports whether Forwarded was believed, i.e. whether the peer
	// is a trusted proxy and the header was present.
	Trusted bool
}

// Resolve derives the request IPs for r.
func (res *Resolver) Resolve(r *http.Request) RequestIP {
	peer := peerIP(r)
	forwarded := strings.TrimSpace(r.Header.Get(ForwardedForHeader))
	out := RequestIP{Peer: peer, Forwarded: forwarded, Client: peer}
	if forwarded == "" {
		return out
	}
	if !res.trusts(peer) {
		return out
	}
	if first := firstForwarded(forwarded); first != "" {
		out.Client = first
		out.Trusted = true
	}
	return out
}

// TrustsPeer reports whether the peer address of r falls in a trusted proxy
// network, independent of whether a forwarded header is present. Proxy
// authentication uses this: the identity headers come from the proxy itself,
// so only the peer's address decides whether they may be read.
func (res *Resolver) TrustsPeer(r *http.Request) bool {
	return res.trusts(peerIP(r))
}

// trusts reports whether the peer address falls in a trusted proxy network.
func (res *Resolver) trusts(peer string) bool {
	if peer == "" {
		return false
	}
	ip := net.ParseIP(strings.Trim(peer, "[]"))
	if ip == nil {
		return false
	}
	for _, network := range res.trusted {
		if network.Contains(ip) {
			return true
		}
	}
	return false
}

// firstForwarded returns the first entry of an X-Forwarded-For chain. The
// left-most entry is the original client, as appended by each proxy.
func firstForwarded(forwarded string) string {
	for _, part := range strings.Split(forwarded, ",") {
		if first := strings.TrimSpace(part); first != "" {
			return first
		}
	}
	return ""
}

// AuditAttrs returns the log attributes describing where a request came
// from, for use with slog.
//
// peer_ip is the address of the direct peer, the only value the client cannot
// forge. xff is the raw X-Forwarded-For chain, recorded verbatim so a
// spoofed value is visible instead of silently believed. client_ip is the
// address to attribute the request to: the first entry of the forwarded chain
// when the peer is a trusted proxy, the peer address otherwise. xff_trusted
// says which of the two applied.
//
// The optional extras (user_agent, referer, origin) are only included when
// the header is present, so a log line never carries empty placeholders.
func (res *Resolver) AuditAttrs(r *http.Request) []any {
	ip := res.resolve(r)
	attrs := []any{
		"peer_ip", ip.Peer,
		"client_ip", ip.Client,
		"xff_trusted", ip.Trusted,
	}
	attrs = append(attrs, headerAttrs(ip, r)...)
	if referer := r.Header.Get("Referer"); referer != "" {
		attrs = append(attrs, "referer", referer)
	}
	if origin := r.Header.Get("Origin"); origin != "" {
		attrs = append(attrs, "origin", origin)
	}
	return attrs
}

// AuthAuditAttrs returns the log attributes for an authentication event. It
// mirrors AuditAttrs but names the attributed address "ip", the field the
// auth audit events have always used.
func (res *Resolver) AuthAuditAttrs(r *http.Request) []any {
	ip := res.resolve(r)
	attrs := []any{
		"ip", ip.Client,
		"peer_ip", ip.Peer,
		"xff_trusted", ip.Trusted,
	}
	return append(attrs, headerAttrs(ip, r)...)
}

// resolve is Resolve with a nil-receiver guard, so the attribute helpers
// work on a zero-value Resolver.
func (res *Resolver) resolve(r *http.Request) RequestIP {
	if res == nil {
		res = New(nil)
	}
	return res.Resolve(r)
}

// headerAttrs returns the attributes shared by every audit line: the raw
// forwarded chain and the client-supplied user agent, each only when present.
func headerAttrs(ip RequestIP, r *http.Request) []any {
	var attrs []any
	if ip.Forwarded != "" {
		attrs = append(attrs, "xff", ip.Forwarded)
	}
	if ua := r.Header.Get("User-Agent"); ua != "" {
		attrs = append(attrs, "user_agent", ua)
	}
	return attrs
}

// peerIP returns the host part of the request's remote address.
func peerIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return strings.Trim(r.RemoteAddr, "[]")
	}
	return host
}
