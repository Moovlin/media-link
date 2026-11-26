package auth

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"fmt"
	"strings"
)

// Prefix identifies a Media Link API token and makes it recognizable in logs
// and secret scanners (only the prefix is ever stored in plaintext).
const Prefix = "ml_"

// Generate creates a new random token and returns its raw value, its hash and
// a short display prefix. The raw value is shown to the user exactly once.
func Generate() (raw, hash, prefix string, err error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", "", "", fmt.Errorf("generate token: %w", err)
	}
	raw = Prefix + base64.RawURLEncoding.EncodeToString(buf)
	return raw, Hash(raw), raw[:8], nil
}

// Hash hashes a raw token for storage and lookup.
func Hash(raw string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(raw)))
	return hex.EncodeToString(sum[:])
}
