package clientip

import (
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
)

func parseCIDRs(t *testing.T, cidrs []string) []*net.IPNet {
	t.Helper()
	networks := make([]*net.IPNet, 0, len(cidrs))
	for _, cidr := range cidrs {
		_, network, err := net.ParseCIDR(cidr)
		if err != nil {
			t.Fatalf("ParseCIDR(%q): %v", cidr, err)
		}
		networks = append(networks, network)
	}
	return networks
}

func TestResolve(t *testing.T) {
	tests := []struct {
		name       string
		remoteAddr string
		forwarded  string
		trusted    []string
		wantPeer   string
		wantClient string
		wantFwd    string
		wantTrust  bool
	}{
		{
			name:       "no forwarded header and no trusted proxies",
			remoteAddr: "192.0.2.1:1234",
			wantPeer:   "192.0.2.1",
			wantClient: "192.0.2.1",
			wantFwd:    "",
			wantTrust:  false,
		},
		{
			// The key security case: a client-supplied header from an
			// untrusted peer must be recorded but never believed.
			name:       "forwarded header from untrusted peer is not believed",
			remoteAddr: "192.0.2.1:1234",
			forwarded:  "203.0.113.7",
			trusted:    []string{"10.0.0.0/8"},
			wantPeer:   "192.0.2.1",
			wantClient: "192.0.2.1",
			wantFwd:    "203.0.113.7",
			wantTrust:  false,
		},
		{
			name:       "forwarded header from trusted peer is believed",
			remoteAddr: "10.0.0.5:8080",
			forwarded:  "203.0.113.7",
			trusted:    []string{"10.0.0.0/8"},
			wantPeer:   "10.0.0.5",
			wantClient: "203.0.113.7",
			wantFwd:    "203.0.113.7",
			wantTrust:  true,
		},
		{
			name:       "multi hop chain from trusted peer uses left-most entry",
			remoteAddr: "10.0.0.5:8080",
			forwarded:  "203.0.113.7, 198.51.100.1",
			trusted:    []string{"10.0.0.0/8"},
			wantPeer:   "10.0.0.5",
			wantClient: "203.0.113.7",
			wantFwd:    "203.0.113.7, 198.51.100.1",
			wantTrust:  true,
		},
		{
			name:       "empty trusted list never believes header",
			remoteAddr: "10.0.0.5:8080",
			forwarded:  "203.0.113.7",
			trusted:    nil,
			wantPeer:   "10.0.0.5",
			wantClient: "10.0.0.5",
			wantFwd:    "203.0.113.7",
			wantTrust:  false,
		},
		{
			name:       "ipv6 peer with port parses to bare address",
			remoteAddr: "[2001:db8::1]:443",
			trusted:    nil,
			wantPeer:   "2001:db8::1",
			wantClient: "2001:db8::1",
			wantFwd:    "",
			wantTrust:  false,
		},
		{
			name:       "ipv6 trusted peer believes forwarded header",
			remoteAddr: "[2001:db8::1]:443",
			forwarded:  "203.0.113.7",
			trusted:    []string{"2001:db8::/32"},
			wantPeer:   "2001:db8::1",
			wantClient: "203.0.113.7",
			wantFwd:    "203.0.113.7",
			wantTrust:  true,
		},
		{
			name:       "remote address without port falls back to raw value",
			remoteAddr: "192.0.2.1",
			trusted:    nil,
			wantPeer:   "192.0.2.1",
			wantClient: "192.0.2.1",
			wantFwd:    "",
			wantTrust:  false,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			resolver := New(parseCIDRs(t, tc.trusted))
			req := httptest.NewRequest(http.MethodGet, "/", nil)
			req.RemoteAddr = tc.remoteAddr
			if tc.forwarded != "" {
				req.Header.Set(ForwardedForHeader, tc.forwarded)
			}

			got := resolver.Resolve(req)
			if got.Peer != tc.wantPeer {
				t.Errorf("Peer = %q, want %q", got.Peer, tc.wantPeer)
			}
			if got.Client != tc.wantClient {
				t.Errorf("Client = %q, want %q", got.Client, tc.wantClient)
			}
			if got.Forwarded != tc.wantFwd {
				t.Errorf("Forwarded = %q, want %q", got.Forwarded, tc.wantFwd)
			}
			if got.Trusted != tc.wantTrust {
				t.Errorf("Trusted = %v, want %v", got.Trusted, tc.wantTrust)
			}
		})
	}
}

func TestTrustsPeer(t *testing.T) {
	tests := []struct {
		name       string
		remoteAddr string
		trusted    []string
		want       bool
	}{
		{
			name:       "peer inside trusted CIDR",
			remoteAddr: "10.0.0.5:1234",
			trusted:    []string{"10.0.0.0/8"},
			want:       true,
		},
		{
			name:       "peer outside trusted CIDR",
			remoteAddr: "192.0.2.1:1234",
			trusted:    []string{"10.0.0.0/8"},
			want:       false,
		},
		{
			name:       "empty trusted list trusts nobody",
			remoteAddr: "10.0.0.5:1234",
			trusted:    nil,
			want:       false,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			resolver := New(parseCIDRs(t, tc.trusted))
			req := httptest.NewRequest(http.MethodGet, "/", nil)
			req.RemoteAddr = tc.remoteAddr
			if got := resolver.TrustsPeer(req); got != tc.want {
				t.Errorf("TrustsPeer = %v, want %v", got, tc.want)
			}
		})
	}
}
