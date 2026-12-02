package sqlstore

import (
	"regexp"
	"strings"
	"testing"
)

// likeMatches reports whether value matches a SQL LIKE pattern that uses
// backslash as the escape character, mirroring the ESCAPE '\' clauses in the
// candidate queries. It is a test-only helper so the pattern tests do not need
// a live database.
//
// The patterns and values exercised here are ASCII; the byte-wise scan is
// sufficient because every metacharacter is ASCII.
func likeMatches(pattern, value string) bool {
	var b strings.Builder
	b.WriteString("(?s)^")
	for i := 0; i < len(pattern); i++ {
		switch pattern[i] {
		case '\\':
			i++
			if i < len(pattern) {
				b.WriteString(regexp.QuoteMeta(string(pattern[i])))
			}
		case '%':
			b.WriteString(".*")
		case '_':
			b.WriteString(".")
		default:
			b.WriteString(regexp.QuoteMeta(string(pattern[i])))
		}
	}
	b.WriteString("$")
	return regexp.MustCompile(b.String()).MatchString(value)
}

// TestSiteNameValuePatternMatchesEncodedMetadata is the round-trip guard for
// the ASCII fast path: the pattern must match the exact bytes encodeMetadata
// writes, including JSON HTML escaping (& -> \u0026) and the escaping of quotes
// and backslashes. It also asserts that the probe-marshal fragment is byte
// identical to the fragment inside a real metadata object, rather than trusting
// that both encoders agree.
func TestSiteNameValuePatternMatchesEncodedMetadata(t *testing.T) {
	names := []string{
		"Veritasium on YouTube",
		`Foo & "Bar" \ Baz`,
		"100% real_thing",
		"a<b>c",
	}
	for _, name := range names {
		metadata := map[string]any{
			"site_name": name,
			"embed_url": "https://example.com/e",
			"zzz":       float64(1),
		}
		stored := encodeMetadata(metadata)

		fragment := siteNameFragment(name)
		if !strings.Contains(stored, fragment) {
			t.Fatalf("probe fragment %q does not appear in encoded metadata %q", fragment, stored)
		}

		pattern := siteNameValuePattern(name)
		if !likeMatches(pattern, strings.ToLower(stored)) {
			t.Errorf("pattern %q does not match encoded metadata %q", pattern, stored)
		}
	}
}

// TestSiteNameValuePatternNoPrefixFalsePositive pins that a site name is
// matched as a whole JSON value: the closing quote in the fragment means
// "Veritasium on YouTube" cannot match "Veritasium on YouTube Channel".
func TestSiteNameValuePatternNoPrefixFalsePositive(t *testing.T) {
	pattern := siteNameValuePattern("Veritasium on YouTube")
	stored := strings.ToLower(encodeMetadata(map[string]any{
		"site_name": "Veritasium on YouTube Channel",
	}))
	if likeMatches(pattern, stored) {
		t.Fatalf("pattern %q matched the longer site name %q", pattern, stored)
	}
}

// TestSiteNameKeyPatternMatchesNonASCII covers the non-ASCII fallback: the key
// pattern matches any metadata with a site_name key (so Go's EqualFold can make
// the decision), regardless of the value's case, and decodeMetadata returns the
// value unchanged.
func TestSiteNameKeyPatternMatchesNonASCII(t *testing.T) {
	for _, name := range []string{"Café Über", "CAFÉ ÜBER"} {
		stored := encodeMetadata(map[string]any{"site_name": name})
		if !likeMatches(siteNameKeyPattern(), strings.ToLower(stored)) {
			t.Errorf("key pattern does not match %q", stored)
		}
		if got := metadataSiteName(stored); got != name {
			t.Errorf("metadataSiteName(%q) = %q, want %q", stored, got, name)
		}
	}

	if !strings.EqualFold("Café Über", "CAFÉ ÜBER") {
		t.Fatal("strings.EqualFold must treat the non-ASCII case variant as equal")
	}
}

// TestSiteNameKeyPatternIgnoresMetadataWithoutSiteName makes sure the fallback
// prefilter does not select items that have no site_name at all.
func TestSiteNameKeyPatternIgnoresMetadataWithoutSiteName(t *testing.T) {
	stored := encodeMetadata(map[string]any{"embed_url": "https://example.com"})
	if likeMatches(siteNameKeyPattern(), stored) {
		t.Fatalf("key pattern matched metadata without site_name: %q", stored)
	}
}

// TestMetadataSiteNameNonString pins the defensive extraction: any JSON type
// other than string is treated as "no channel".
func TestMetadataSiteNameNonString(t *testing.T) {
	for _, metadata := range []map[string]any{
		{"site_name": float64(42)},
		{"site_name": true},
		{"site_name": map[string]any{"nested": true}},
		{"site_name": nil},
		{},
	} {
		if got := metadataSiteName(encodeMetadata(metadata)); got != "" {
			t.Errorf("metadataSiteName(%v) = %q, want empty", metadata, got)
		}
	}
}
