package metadata

import (
	"bytes"
	"net/url"
	"strings"

	"github.com/media-link/media-link/internal/model"
	"golang.org/x/net/html"
)

// parseHTML extracts OpenGraph, Twitter card and <title> metadata.
func parseHTML(body []byte, pageURL *url.URL) *model.Metadata {
	values := map[string]string{}
	tokenizer := html.NewTokenizer(bytes.NewReader(body))
	inTitle := false

	for {
		tokenType := tokenizer.Next()
		if tokenType == html.ErrorToken {
			break
		}
		token := tokenizer.Token()

		switch tokenType {
		case html.StartTagToken:
			switch token.Data {
			case "meta":
				attrs := attributes(token.Attr)
				key := strings.ToLower(attrs["property"])
				if key == "" {
					key = strings.ToLower(attrs["name"])
				}
				content := strings.TrimSpace(attrs["content"])
				if key != "" && content != "" {
					values[key] = content
				}
			case "title":
				inTitle = true
			}
		case html.TextToken:
			if inTitle {
				text := strings.TrimSpace(token.Data)
				if text != "" && values["#title"] == "" {
					values["#title"] = text
				}
				inTitle = false
			}
		}
	}

	first := func(keys ...string) string {
		for _, key := range keys {
			if value := strings.TrimSpace(values[key]); value != "" {
				return value
			}
		}
		return ""
	}

	return &model.Metadata{
		Title:         first("og:title", "twitter:title", "#title"),
		Description:   first("og:description", "twitter:description", "description"),
		ThumbnailURL:  absoluteURL(pageURL, first("og:image", "twitter:image", "twitter:image:src")),
		SiteName:      first("og:site_name", "twitter:domain"),
		EmbedURL:      absoluteURL(pageURL, first("og:video:secure_url", "og:video", "twitter:player")),
		SuggestedType: suggestType(pageURL.Hostname()),
	}
}

func attributes(attrs []html.Attribute) map[string]string {
	out := make(map[string]string, len(attrs))
	for _, attr := range attrs {
		out[strings.ToLower(attr.Key)] = attr.Val
	}
	return out
}

func absoluteURL(base *url.URL, reference string) string {
	if reference == "" {
		return ""
	}
	parsed, err := url.Parse(reference)
	if err != nil {
		return ""
	}
	resolved := base.ResolveReference(parsed)
	if resolved.Scheme != "http" && resolved.Scheme != "https" {
		return ""
	}
	return resolved.String()
}

func suggestType(hostname string) string {
	host := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(hostname), "www."))
	switch {
	case strings.Contains(host, "youtube.com"), host == "youtu.be":
		return "youtube_video"
	case strings.Contains(host, "vimeo.com"):
		return "video"
	case strings.Contains(host, "imdb.com"):
		return "movie"
	case strings.Contains(host, "goodreads.com"):
		return "book"
	default:
		return "article"
	}
}
