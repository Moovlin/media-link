package metadata

import (
	"net/url"
	"testing"
)

func TestParseOpenGraph(t *testing.T) {
	pageURL, _ := url.Parse("https://example.com/post/1")
	body := []byte(`<html><head><title>Fallback</title>
		<meta property="og:title" content="A Great Article">
		<meta name="description" content="Summary text">
		<meta property="og:image" content="/img/cover.jpg">
		<meta property="og:site_name" content="Example">
		</head></html>`)

	meta := parseHTML(body, pageURL)
	if meta.Title != "A Great Article" || meta.Description != "Summary text" {
		t.Fatalf("metadata = %+v", meta)
	}
	if meta.ThumbnailURL != "https://example.com/img/cover.jpg" {
		t.Fatalf("thumbnail = %q", meta.ThumbnailURL)
	}
	if meta.SuggestedType != "article" {
		t.Fatalf("type = %q", meta.SuggestedType)
	}
}

func TestParseFallbackTitle(t *testing.T) {
	pageURL, _ := url.Parse("https://example.com/x")
	meta := parseHTML([]byte("<html><head><title>Only Title</title></head></html>"), pageURL)
	if meta.Title != "Only Title" {
		t.Fatalf("title = %q", meta.Title)
	}
}

func TestYouTubeDetection(t *testing.T) {
	u, _ := url.Parse("https://www.youtube.com/watch?v=dQw4w9WgXcQ")
	if !isYouTube(u) || videoID(u) != "dQw4w9WgXcQ" {
		t.Fatalf("youtube detection failed: %v %q", isYouTube(u), videoID(u))
	}
}
