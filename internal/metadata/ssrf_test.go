package metadata

import (
	"net"
	"testing"
)

func TestIsPublicIP(t *testing.T) {
	private := []string{"127.0.0.1", "10.0.0.1", "192.168.1.1", "172.16.0.1", "169.254.1.1", "100.64.0.1", "::1", "fc00::1"}
	for _, value := range private {
		if isPublicIP(net.ParseIP(value)) {
			t.Errorf("%s should be blocked", value)
		}
	}
	public := []string{"1.1.1.1", "8.8.8.8", "2606:4700:4700::1111"}
	for _, value := range public {
		if !isPublicIP(net.ParseIP(value)) {
			t.Errorf("%s should be allowed", value)
		}
	}
}

func TestNormalizeURL(t *testing.T) {
	if got := normalizeURL("example.com/a"); got != "https://example.com/a" {
		t.Fatalf("normalizeURL = %q", got)
	}
	if got := normalizeURL(" http://example.com "); got != "http://example.com" {
		t.Fatalf("normalizeURL = %q", got)
	}
}
