// Package netguard is the shared SSRF guard used by the metadata fetcher and
// the feed fetcher. Both fetch URLs supplied by users, so both must refuse
// anything that could reach a private network.
//
// The guard resolves DNS once when a URL is validated and again at connect
// time through net.Dialer's Control hook, which closes the DNS-rebinding
// window between the check and the connection. Only the port policy differs
// between the two callers: the metadata path keeps the historical 80/443 rule
// (StandardPorts), while feeds allow any explicit port (AllowAnyPort) because
// feeds are commonly served from high ports.
package netguard

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strings"
	"syscall"
)

// ErrInvalidURL is returned when a URL cannot be used for a guarded fetch.
var ErrInvalidURL = errors.New("invalid URL")

// ErrBlocked is returned when a URL resolves to a non-public address.
var ErrBlocked = errors.New("address is not public")

// cgNAT is the carrier-grade NAT range, which netip does not treat as private
// but is never routable from the public internet.
var cgNAT = netip.MustParsePrefix("100.64.0.0/10")

// Ports is the port policy used by ValidatePublicURL.
type Ports int

const (
	// StandardPorts allows only 80 and 443.
	StandardPorts Ports = iota
	// AllowAnyPort allows any explicit port.
	AllowAnyPort
)

// NormalizeURL adds a scheme when the input has none. Users paste bare
// hostnames often enough that rejecting them would be hostile.
func NormalizeURL(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return raw
	}
	if !strings.Contains(raw, "://") {
		return "https://" + raw
	}
	return raw
}

// ValidatePublicURL parses raw and rejects anything that could reach a
// non-public network. It resolves DNS once and rejects the URL if any
// resolved address is not public.
//
// allowedPorts selects which explicit ports are acceptable. The zero value
// (StandardPorts) allows only 80 and 443; AllowAnyPort allows any port.
func ValidatePublicURL(raw string, allowedPorts Ports) (*url.URL, error) {
	u, err := url.Parse(NormalizeURL(raw))
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidURL, err)
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return nil, fmt.Errorf("%w: must use http or https", ErrInvalidURL)
	}
	if u.User != nil {
		return nil, fmt.Errorf("%w: must not contain credentials", ErrInvalidURL)
	}
	if u.Hostname() == "" {
		return nil, fmt.Errorf("%w: missing host", ErrInvalidURL)
	}
	if port := u.Port(); port != "" && allowedPorts != AllowAnyPort && port != "80" && port != "443" {
		return nil, fmt.Errorf("%w: port must be 80 or 443", ErrInvalidURL)
	}

	addresses, err := net.DefaultResolver.LookupIPAddr(context.Background(), u.Hostname())
	if err != nil {
		return nil, fmt.Errorf("%w: could not resolve %q: %v", ErrInvalidURL, u.Hostname(), err)
	}
	if len(addresses) == 0 {
		return nil, fmt.Errorf("%w: could not resolve %q", ErrInvalidURL, u.Hostname())
	}
	for _, address := range addresses {
		if !IsPublicIP(address.IP) {
			return nil, fmt.Errorf("%w: URL resolves to a non-public address", ErrBlocked)
		}
	}
	return u, nil
}

// IsPublicIP reports whether ip is a routable public address.
func IsPublicIP(ip net.IP) bool {
	addr, ok := netip.AddrFromSlice(ip)
	if !ok {
		return false
	}
	addr = addr.Unmap()
	if !addr.IsValid() || addr.IsLoopback() || addr.IsPrivate() ||
		addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() ||
		addr.IsMulticast() || addr.IsUnspecified() || cgNAT.Contains(addr) {
		return false
	}
	if addr.Is6() {
		bytes := addr.As16()
		if bytes[0]&0xfe == 0xfc { // unique local fc00::/7
			return false
		}
	}
	return true
}

// PublicDialControl is a net.Dialer Control hook that re-checks the resolved
// address at connect time, closing the DNS-rebinding window.
func PublicDialControl(network, address string, _ syscall.RawConn) error {
	host, _, err := net.SplitHostPort(address)
	if err != nil {
		return err
	}
	ip := net.ParseIP(strings.Trim(host, "[]"))
	if ip == nil {
		return fmt.Errorf("dial target %q is not an IP address", address)
	}
	if !IsPublicIP(ip) {
		return ErrBlocked
	}
	return nil
}

// CheckRedirect returns an http.Client CheckRedirect function that allows at
// most maxRedirects hops and re-validates every hop with ValidatePublicURL.
// The hop-limit error is deliberately not wrapped in a sentinel, so callers
// keep mapping it to their generic upstream-failure status.
func CheckRedirect(maxRedirects int, allowedPorts Ports) func(req *http.Request, via []*http.Request) error {
	return func(req *http.Request, via []*http.Request) error {
		if len(via) >= maxRedirects {
			return fmt.Errorf("too many redirects (max %d)", maxRedirects)
		}
		if _, err := ValidatePublicURL(req.URL.String(), allowedPorts); err != nil {
			return err
		}
		return nil
	}
}
