package metadata

import (
	"net"

	"github.com/media-link/media-link/internal/netguard"
)

// The SSRF guard itself lives in netguard because the feed fetcher needs the
// same protections with a different port policy. These wrappers keep the
// package-local names that the fetcher and ssrf_test.go use.

// normalizeURL adds a scheme when the user pasted a bare hostname.
func normalizeURL(raw string) string {
	return netguard.NormalizeURL(raw)
}

// isPublicIP reports whether ip is safe to fetch from.
func isPublicIP(ip net.IP) bool {
	return netguard.IsPublicIP(ip)
}
