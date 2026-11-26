package metadata

import (
	"context"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"strings"
	"syscall"
)

var (
	errBlockedAddress = ErrBlocked
	cgNAT             = netip.MustParsePrefix("100.64.0.0/10")
)

// normalizeURL adds a scheme when the user pasted a bare hostname.
func normalizeURL(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return raw
	}
	if !strings.Contains(raw, "://") {
		return "https://" + raw
	}
	return raw
}

// validatePublicURL parses a URL and rejects anything that could reach a
// non-public network (SSRF). DNS is resolved here and again at dial time.
func validatePublicURL(raw string) (*url.URL, error) {
	u, err := url.Parse(normalizeURL(raw))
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
	if port := u.Port(); port != "" && port != "80" && port != "443" {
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
		if !isPublicIP(address.IP) {
			return nil, fmt.Errorf("%w: URL resolves to a non-public address", ErrBlocked)
		}
	}
	return u, nil
}

func isPublicIP(ip net.IP) bool {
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

// publicDialControl is called by net.Dialer at connect time to prevent DNS
// rebinding between validation and the actual connection.
func publicDialControl(network, address string, _ syscall.RawConn) error {
	host, _, err := net.SplitHostPort(address)
	if err != nil {
		return err
	}
	ip := net.ParseIP(strings.Trim(host, "[]"))
	if ip == nil {
		return fmt.Errorf("dial target %q is not an IP address", address)
	}
	if !isPublicIP(ip) {
		return errBlockedAddress
	}
	return nil
}
