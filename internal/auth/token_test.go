package auth

import (
	"strings"
	"testing"
)

func TestGenerateAndHash(t *testing.T) {
	raw, hash, prefix, err := Generate()
	if err != nil {
		t.Fatalf("Generate: %v", err)
	}
	if !strings.HasPrefix(raw, Prefix) || len(raw) < 40 {
		t.Fatalf("unexpected token %q", raw)
	}
	if prefix != raw[:8] {
		t.Fatalf("prefix = %q", prefix)
	}
	if hash != Hash(raw) || hash == raw {
		t.Fatal("hash must be a stable SHA-256 of the raw token")
	}

	other, _, _, err := Generate()
	if err != nil || raw == other {
		t.Fatal("tokens must be unique")
	}
}
