package netguard_test

import (
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/media-link/media-link/internal/netguard"
)

func TestNormalizeURL(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want string
	}{
		{"bare hostname", "example.com/a", "https://example.com/a"},
		{"full URL", "http://example.com/a?b=c", "http://example.com/a?b=c"},
		{"whitespace", "  https://example.com  ", "https://example.com"},
		{"empty", "   ", ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := netguard.NormalizeURL(tc.in); got != tc.want {
				t.Fatalf("NormalizeURL(%q) = %q, want %q", tc.in, got, tc.want)
			}
		})
	}
}

func TestIsPublicIP(t *testing.T) {
	blocked := []struct {
		ip  string
		why string
	}{
		{"127.0.0.1", "IPv4 loopback"},
		{"::1", "IPv6 loopback"},
		{"10.0.0.1", "RFC1918 10/8"},
		{"172.16.0.1", "RFC1918 172.16/12"},
		{"192.168.1.1", "RFC1918 192.168/16"},
		{"169.254.1.1", "IPv4 link-local"},
		{"fe80::1", "IPv6 link-local"},
		{"100.64.0.1", "CGNAT"},
		{"100.127.255.254", "CGNAT upper bound"},
		{"fc00::1", "IPv6 unique local"},
		{"fd12:3456::1", "IPv6 unique local fd00::/8"},
		{"224.0.0.1", "IPv4 multicast"},
		{"ff02::1", "IPv6 multicast"},
		{"0.0.0.0", "IPv4 unspecified"},
		{"::", "IPv6 unspecified"},
	}
	for _, tc := range blocked {
		if netguard.IsPublicIP(net.ParseIP(tc.ip)) {
			t.Errorf("%s (%s) should be blocked", tc.ip, tc.why)
		}
	}

	public := []string{"1.1.1.1", "8.8.8.8", "2606:4700:4700::1111"}
	for _, value := range public {
		if !netguard.IsPublicIP(net.ParseIP(value)) {
			t.Errorf("%s should be allowed", value)
		}
	}
}

func TestValidatePublicURLAcceptsStandardPorts(t *testing.T) {
	for _, raw := range []string{
		"https://1.1.1.1/feed",
		"http://1.1.1.1:80/feed",
		"https://1.1.1.1:443/feed",
	} {
		if _, err := netguard.ValidatePublicURL(raw, netguard.StandardPorts); err != nil {
			t.Errorf("ValidatePublicURL(%q, StandardPorts) = %v, want nil", raw, err)
		}
	}
}

func TestValidatePublicURLRejectsInvalid(t *testing.T) {
	cases := []struct {
		name string
		raw  string
		why  string
	}{
		{"non-http scheme", "ftp://example.com/feed", "scheme"},
		{"embedded credentials", "https://user:pass@1.1.1.1/feed", "credentials"},
		{"missing host", "https:///feed", "host"},
		{"non-standard port", "http://1.1.1.1:8080/feed", "port"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := netguard.ValidatePublicURL(tc.raw, netguard.StandardPorts)
			if !errors.Is(err, netguard.ErrInvalidURL) {
				t.Fatalf("ValidatePublicURL(%q) = %v, want ErrInvalidURL (%s)", tc.raw, err, tc.why)
			}
		})
	}
}

func TestValidatePublicURLPortPolicy(t *testing.T) {
	// The same explicit port is rejected under StandardPorts and accepted
	// under AllowAnyPort. Using a literal public IP avoids a DNS lookup.
	const raw = "http://1.1.1.1:8080/feed"

	if _, err := netguard.ValidatePublicURL(raw, netguard.StandardPorts); !errors.Is(err, netguard.ErrInvalidURL) {
		t.Fatalf("StandardPorts: err = %v, want ErrInvalidURL", err)
	}
	if _, err := netguard.ValidatePublicURL(raw, netguard.AllowAnyPort); err != nil {
		t.Fatalf("AllowAnyPort: err = %v, want nil", err)
	}
}

func TestValidatePublicURLRejectsPrivateHost(t *testing.T) {
	// localhost resolves to 127.0.0.1 (and ::1), so the guard must block it
	// for both port policies.
	cases := []struct {
		raw   string
		ports netguard.Ports
	}{
		{"https://localhost/feed", netguard.StandardPorts},
		{"https://localhost:8080/feed", netguard.AllowAnyPort},
	}
	for _, tc := range cases {
		_, err := netguard.ValidatePublicURL(tc.raw, tc.ports)
		if !errors.Is(err, netguard.ErrBlocked) {
			t.Fatalf("ValidatePublicURL(%q, %v) = %v, want ErrBlocked", tc.raw, tc.ports, err)
		}
	}
}

func TestPublicDialControl(t *testing.T) {
	blocked := []string{"127.0.0.1:80", "[::1]:443", "10.0.0.1:80", "100.64.0.1:80"}
	for _, address := range blocked {
		if err := netguard.PublicDialControl("tcp", address, nil); !errors.Is(err, netguard.ErrBlocked) {
			t.Errorf("PublicDialControl(%q) = %v, want ErrBlocked", address, err)
		}
	}
	allowed := []string{"1.1.1.1:443", "[2606:4700:4700::1111]:443"}
	for _, address := range allowed {
		if err := netguard.PublicDialControl("tcp", address, nil); err != nil {
			t.Errorf("PublicDialControl(%q) = %v, want nil", address, err)
		}
	}
}

func TestCheckRedirect(t *testing.T) {
	request := func(raw string) *http.Request {
		return httptest.NewRequest(http.MethodGet, raw, nil)
	}
	chain := func(hops int) []*http.Request {
		via := make([]*http.Request, hops)
		for i := range via {
			via[i] = request("https://1.1.1.1/feed")
		}
		return via
	}

	check := netguard.CheckRedirect(3, netguard.StandardPorts)

	// The first three hops are allowed; the fourth is not.
	for hops := 0; hops < 3; hops++ {
		if err := check(request("https://1.1.1.1/feed"), chain(hops)); err != nil {
			t.Fatalf("hop %d: err = %v, want nil", hops+1, err)
		}
	}
	if err := check(request("https://1.1.1.1/feed"), chain(3)); err == nil {
		t.Fatal("fourth hop allowed, want redirect limit error")
	}

	// Every hop is re-validated, not just the hop limit.
	if err := check(request("https://localhost/feed"), chain(1)); !errors.Is(err, netguard.ErrBlocked) {
		t.Fatalf("private redirect target: err = %v, want ErrBlocked", err)
	}
	if err := check(request("http://1.1.1.1:8080/feed"), chain(1)); !errors.Is(err, netguard.ErrInvalidURL) {
		t.Fatalf("standard-port policy: err = %v, want ErrInvalidURL", err)
	}

	anyPort := netguard.CheckRedirect(3, netguard.AllowAnyPort)
	if err := anyPort(request("http://1.1.1.1:8080/feed"), chain(1)); err != nil {
		t.Fatalf("AllowAnyPort: err = %v, want nil", err)
	}
}
