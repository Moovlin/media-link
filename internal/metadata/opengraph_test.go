package metadata

import (
	"net/url"
	"testing"

	"github.com/media-link/media-link/internal/model"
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
	if meta.Source != "opengraph" {
		t.Fatalf("source = %q", meta.Source)
	}
}

func TestParseFallbackTitle(t *testing.T) {
	pageURL, _ := url.Parse("https://example.com/x")
	meta := parseHTML([]byte("<html><head><title>Only Title</title></head></html>"), pageURL)
	if meta.Title != "Only Title" {
		t.Fatalf("title = %q", meta.Title)
	}
}

func TestParseNestedTitleAndFirstMetaWins(t *testing.T) {
	pageURL, _ := url.Parse("https://example.com/x")
	body := []byte(`<html><head>
		<title>  A <em>nested</em> title  </title>
		<meta property="og:description" content="First summary">
		<meta property="og:description" content="Second summary">
		</head></html>`)
	meta := parseHTML(body, pageURL)
	if meta.Title != "A nested title" {
		t.Fatalf("title = %q", meta.Title)
	}
	if meta.Description != "First summary" {
		t.Fatalf("description = %q", meta.Description)
	}
}

func TestParseJSONLDPrecedenceAndGraph(t *testing.T) {
	pageURL, _ := url.Parse("https://example.com/x")
	body := []byte(`<html><head>
		<meta property="og:title" content="Social Title">
		<script type="application/ld+json">{"@graph":[
			{"@type":"Organization","name":"ACME"},
			{"@type":"NewsArticle","headline":"Structured Title","description":"Structured summary"}
		]}</script>
		</head></html>`)
	meta := parseHTML(body, pageURL)
	if meta.Title != "Structured Title" || meta.Description != "Structured summary" {
		t.Fatalf("metadata = %+v", meta)
	}
	if meta.Source != "jsonld" {
		t.Fatalf("source = %q", meta.Source)
	}
}

func TestParseBaseHrefAndHTMLFallback(t *testing.T) {
	pageURL, _ := url.Parse("https://example.com/articles/x")
	body := []byte(`<html><head><base href="/assets/"></head><body>
		<h1>Heading title</h1>
		<p>A long enough paragraph that should be used as the fallback description when no meta tags are present at all.</p>
		<img src="cover.jpg">
		</body></html>`)
	meta := parseHTML(body, pageURL)
	if meta.Title != "Heading title" {
		t.Fatalf("title = %q", meta.Title)
	}
	if len(meta.Description) < 40 {
		t.Fatalf("description = %q", meta.Description)
	}
	if meta.Source != "html" {
		t.Fatalf("source = %q", meta.Source)
	}
}

func TestParseBaseHrefForImage(t *testing.T) {
	pageURL, _ := url.Parse("https://example.com/articles/x")
	body := []byte(`<html><head>
		<base href="https://cdn.example.net/media/">
		<meta property="og:title" content="Title">
		<meta property="og:image" content="cover.jpg">
		</head></html>`)
	meta := parseHTML(body, pageURL)
	if meta.ThumbnailURL != "https://cdn.example.net/media/cover.jpg" {
		t.Fatalf("thumbnail = %q", meta.ThumbnailURL)
	}
}

func TestMergeMetadataProviderWins(t *testing.T) {
	provider := &model.Metadata{Title: "YouTube title", ThumbnailURL: "https://img.example/thumb.jpg", Source: "youtube"}
	page := &model.Metadata{Title: "Page title", Description: "Page description", SuggestedType: "youtube_video", Source: "html"}
	merged := mergeMetadata(provider, page)
	if merged.Title != "YouTube title" || merged.Description != "Page description" {
		t.Fatalf("merged = %+v", merged)
	}
	if merged.Source != "youtube" || merged.ThumbnailURL != "https://img.example/thumb.jpg" {
		t.Fatalf("merged provider fields = %+v", merged)
	}
}

func TestYouTubeDetection(t *testing.T) {
	u, _ := url.Parse("https://www.youtube.com/watch?v=dQw4w9WgXcQ")
	if !isYouTube(u) || videoID(u) != "dQw4w9WgXcQ" {
		t.Fatalf("youtube detection failed: %v %q", isYouTube(u), videoID(u))
	}
}
