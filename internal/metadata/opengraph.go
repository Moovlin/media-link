package metadata

import (
	"bytes"
	"encoding/json"
	"net/url"
	"strings"

	"github.com/media-link/media-link/internal/model"
	"golang.org/x/net/html"
)

const (
	maxTitleChars       = 500
	maxDescriptionChars = 5000
)

// parseHTML extracts title and description from JSON-LD, OpenGraph/Twitter
// cards, standard meta tags and finally the document itself. Each strategy is
// collected separately so precedence does not depend on document order.
func parseHTML(body []byte, pageURL *url.URL) *model.Metadata {
	values := map[string]string{}
	sources := map[string]string{}
	set := func(key, value, source string) {
		value = cleanText(value)
		if value != "" {
			if _, exists := values[key]; !exists {
				values[key] = value
				sources[key] = source
			}
		}
	}

	var jsonldTitle, jsonldDescription string
	tokenizer := html.NewTokenizer(bytes.NewReader(body))
	inTitle, inHeading, inParagraph := false, false, false
	titleParts, headingParts, paragraphParts := []string{}, []string{}, []string{}
	baseURL := pageURL

	for {
		tokenType := tokenizer.Next()
		if tokenType == html.ErrorToken {
			break
		}
		token := tokenizer.Token()

		switch tokenType {
		case html.StartTagToken:
			attrs := attributes(token.Attr)
			switch token.Data {
			case "base":
				if href := attrs["href"]; href != "" {
					if parsed, err := url.Parse(href); err == nil {
						if resolved := pageURL.ResolveReference(parsed); resolved.Scheme == "http" || resolved.Scheme == "https" {
							baseURL = resolved
						}
					}
				}
			case "meta":
				key := strings.ToLower(attrs["property"])
				source := "opengraph"
				if key == "" {
					key = strings.ToLower(attrs["name"])
					source = "meta"
				}
				if key == "" {
					key = strings.ToLower(attrs["itemprop"])
					source = "meta"
				}
				if strings.HasPrefix(key, "twitter:") {
					source = "twitter"
				}
				if key != "" {
					set(key, attrs["content"], source)
				}
			case "title":
				if _, exists := values["#title"]; !exists {
					inTitle = true
				}
			case "h1":
				if _, exists := values["#h1"]; !exists {
					inHeading = true
				}
			case "p":
				if _, exists := values["#p"]; !exists {
					inParagraph = true
				}
			}
		case html.TextToken:
			if inTitle {
				titleParts = append(titleParts, token.Data)
			}
			if inHeading {
				headingParts = append(headingParts, token.Data)
			}
			if inParagraph {
				paragraphParts = append(paragraphParts, token.Data)
			}
		case html.EndTagToken:
			switch token.Data {
			case "title":
				if inTitle {
					set("#title", stripTags(strings.Join(titleParts, " ")), "html")
					inTitle = false
				}
			case "h1":
				if inHeading {
					set("#h1", stripTags(strings.Join(headingParts, " ")), "html")
					inHeading = false
				}
			case "p":
				if inParagraph {
					text := cleanText(stripTags(strings.Join(paragraphParts, " ")))
					if len([]rune(text)) >= 40 {
						set("#p", text, "html")
					}
					inParagraph = false
				}
			}
		}
	}

	// JSON-LD lives in script bodies and needs its own pass so it can take
	// precedence over tags that may appear earlier in the document.
	jsonldTitle, jsonldDescription = extractJSONLD(body)

	first := func(keys ...string) (string, string) {
		for _, key := range keys {
			if value := values[key]; value != "" {
				return value, sources[key]
			}
		}
		return "", ""
	}

	title, source := first("og:title", "twitter:title", "#title", "#h1")
	description, descSource := first("og:description", "twitter:description", "description", "#p")
	if jsonldTitle != "" {
		title, source = jsonldTitle, "jsonld"
	}
	if jsonldDescription != "" {
		description, descSource = jsonldDescription, "jsonld"
	}
	if source == "" {
		source = descSource
	}

	return &model.Metadata{
		Title:         truncate(title, maxTitleChars),
		Description:   truncate(description, maxDescriptionChars),
		ThumbnailURL:  absoluteURL(baseURL, firstValue(values, "og:image", "twitter:image", "twitter:image:src")),
		SiteName:      firstValue(values, "og:site_name", "twitter:domain"),
		EmbedURL:      absoluteURL(baseURL, firstValue(values, "og:video:secure_url", "og:video", "twitter:player")),
		SuggestedType: suggestType(pageURL.Hostname()),
		Source:        source,
	}
}

func firstValue(values map[string]string, keys ...string) string {
	for _, key := range keys {
		if value := values[key]; value != "" {
			return value
		}
	}
	return ""
}

// cleanText collapses whitespace so tag fragments and HTML indentation do not
// leak into stored titles/descriptions.
func cleanText(value string) string {
	return strings.Join(strings.Fields(value), " ")
}

// stripTags removes markup that appears literally inside raw-text elements
// such as <title>, where the outer tokenizer reports nested tags as text.
func stripTags(value string) string {
	tokenizer := html.NewTokenizer(strings.NewReader(value))
	parts := []string{}
	for {
		tokenType := tokenizer.Next()
		if tokenType == html.ErrorToken {
			break
		}
		if tokenType == html.TextToken {
			parts = append(parts, tokenizer.Token().Data)
		}
	}
	return strings.Join(parts, " ")
}

func truncate(value string, max int) string {
	runes := []rune(value)
	if len(runes) > max {
		return string(runes[:max])
	}
	return value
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

// jsonLDTypeRank orders structured-data node types by how likely they are to
// describe the page's content rather than its publisher or layout.
func jsonLDTypeRank(types []string) int {
	best := 3
	for _, name := range types {
		switch strings.ToLower(strings.TrimSpace(name)) {
		case "videoobject", "movie", "book", "article", "newsarticle", "blogposting", "podcastepisode":
			if best > 0 {
				best = 0
			}
		case "creativework", "product", "audioobject", "musicrecording":
			if best > 1 {
				best = 1
			}
		case "webpage", "itempage":
			if best > 2 {
				best = 2
			}
		}
	}
	return best
}

func jsonLDTypes(value any) []string {
	switch typed := value.(type) {
	case string:
		return []string{typed}
	case []any:
		out := make([]string, 0, len(typed))
		for _, item := range typed {
			if name, ok := item.(string); ok {
				out = append(out, name)
			}
		}
		return out
	default:
		return nil
	}
}

func jsonLDString(node map[string]any, keys ...string) string {
	for _, key := range keys {
		if value, ok := node[key].(string); ok {
			if text := cleanText(value); text != "" {
				return text
			}
		}
	}
	return ""
}

type jsonLDCandidate struct {
	title string
	desc  string
	rank  int
}

// extractJSONLD walks application/ld+json blocks (including @graph) and picks
// the most content-like node. It returns a title and description only.
func extractJSONLD(body []byte) (string, string) {
	tokenizer := html.NewTokenizer(bytes.NewReader(body))
	var candidates []jsonLDCandidate
	inScript := false

	for {
		tokenType := tokenizer.Next()
		if tokenType == html.ErrorToken {
			break
		}
		switch tokenType {
		case html.StartTagToken:
			attrs := attributes(tokenizer.Token().Attr)
			inScript = strings.EqualFold(attrs["type"], "application/ld+json")
		case html.EndTagToken:
			if tokenizer.Token().Data == "script" {
				inScript = false
			}
		case html.TextToken:
			if !inScript {
				continue
			}
			var document any
			token := tokenizer.Token()
			if err := json.Unmarshal([]byte(token.Data), &document); err != nil {
				continue
			}
			var walk func(value any, depth int)
			walk = func(value any, depth int) {
				if depth > 10 {
					return
				}
				switch node := value.(type) {
				case []any:
					for _, item := range node {
						walk(item, depth+1)
					}
				case map[string]any:
					title := jsonLDString(node, "headline", "name")
					desc := jsonLDString(node, "description", "summary")
					if title != "" || desc != "" {
						candidates = append(candidates, jsonLDCandidate{
							title: title,
							desc:  desc,
							rank:  jsonLDTypeRank(jsonLDTypes(node["@type"])),
						})
					}
					for _, key := range []string{"@graph", "mainEntity", "item", "about"} {
						if child, ok := node[key]; ok {
							walk(child, depth+1)
						}
					}
				}
			}
			walk(document, 0)
		}
	}

	best := jsonLDCandidate{rank: 99}
	for _, candidate := range candidates {
		if candidate.rank < best.rank ||
			(candidate.rank == best.rank && best.title == "" && candidate.title != "") {
			best = candidate
		}
		if best.desc == "" && candidate.desc != "" && candidate.rank <= best.rank {
			best.desc = candidate.desc
		}
	}
	return truncate(best.title, maxTitleChars), truncate(best.desc, maxDescriptionChars)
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
