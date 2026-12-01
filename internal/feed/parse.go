// Package feed subscribes to RSS and Atom feeds and turns their new entries
// into items.
//
// A feed is polled with a conditional GET, so an unchanged document costs a
// 304 and no body. What a poll turns into items is the hard part, and the
// rules live in this package:
//
//   - A subscription starts empty. On the first successful fetch every entry
//     the feed offers is recorded as seen and none of it becomes an item, so
//     subscribing does not backfill the library with years of archives.
//   - Dedupe is per feed by the feed's own GUID and global by URL. An entry
//     whose URL already exists is skipped, even when it came from a different
//     feed, and recorded as seen so it is not retried on every poll.
//   - The entry carries its own metadata. There is no per-entry page fetch:
//     the feed already says what the item is, and fetching every linked page
//     would turn one poll into hundreds of requests.
//
// The package is deliberately separate from the HTTP API. The poller is the
// only writer that acts on its own, and keeping it out of the request path
// means a slow feed cannot slow down a user.
package feed

import (
	"bytes"
	"encoding/xml"
	"fmt"
	"net/url"
	"strings"

	"golang.org/x/net/html"
	"golang.org/x/net/html/charset"
)

const (
	// maxTitleChars and maxSummaryChars mirror the item limits the API
	// enforces, so a feed cannot produce an item that the edit form would
	// refuse to save.
	maxTitleChars   = 500
	maxSummaryChars = 20000
)

// Entry is one item offered by a feed.
type Entry struct {
	GUID        string
	URL         string
	Title       string
	Summary     string
	ImageURL    string
	PublishedAt string
	Enclosure   string
}

// Feed is a parsed feed document.
type Feed struct {
	Title   string
	Link    string
	Entries []Entry
}

// Parse reads an RSS 2.0 or Atom document.
//
// It detects the format from the root element and parses both. Entries
// without a usable link are skipped, since an item without a URL cannot be
// saved.
func Parse(data []byte) (*Feed, error) {
	root, err := rootElement(data)
	if err != nil {
		return nil, err
	}
	switch root {
	case "rss":
		return parseRSS(data)
	case "feed":
		return parseAtom(data)
	default:
		return nil, fmt.Errorf("unsupported feed root element %q", root)
	}
}

// rootElement reads far enough into the document to name its root. The type
// has to be known before the body is decoded, because RSS and Atom disagree
// on almost every element name.
func rootElement(data []byte) (string, error) {
	decoder := xml.NewDecoder(bytes.NewReader(data))
	for {
		token, err := decoder.Token()
		if err != nil {
			return "", fmt.Errorf("read feed: %w", err)
		}
		if start, ok := token.(xml.StartElement); ok {
			return start.Name.Local, nil
		}
	}
}

type rssDocument struct {
	XMLName xml.Name   `xml:"rss"`
	Channel rssChannel `xml:"channel"`
}

type rssChannel struct {
	Title string    `xml:"title"`
	Link  string    `xml:"link"`
	Items []rssItem `xml:"item"`
}

type rssItem struct {
	GUID        string     `xml:"guid"`
	Title       string     `xml:"title"`
	Link        string     `xml:"link"`
	Description string     `xml:"description"`
	PubDate     string     `xml:"pubDate"`
	Enclosures  []rssMedia `xml:"enclosure"`
	Media       []rssMedia `xml:"http://search.yahoo.com/mrss/ content"`
}

type rssMedia struct {
	URL  string `xml:"url,attr"`
	Type string `xml:"type,attr"`
}

func parseRSS(data []byte) (*Feed, error) {
	var document rssDocument
	if err := unmarshal(data, &document); err != nil {
		return nil, err
	}

	out := &Feed{
		Title: cleanText(document.Channel.Title),
		Link:  strings.TrimSpace(document.Channel.Link),
	}

	for _, item := range document.Channel.Items {
		link := strings.TrimSpace(item.Link)
		guid := strings.TrimSpace(item.GUID)
		// A permalink GUID is the URL when no <link> is present. Feeding the
		// GUID back in here keeps an old-style feed usable instead of
		// dropping every entry for lack of a link.
		if link == "" && isHTTPURL(guid) {
			link = guid
		}
		if !isHTTPURL(link) {
			continue
		}
		if guid == "" {
			guid = link
		}

		image, audio := selectMedia(item.Enclosures)
		if image == "" {
			image, _ = selectMedia(item.Media)
		}

		out.Entries = append(out.Entries, Entry{
			GUID:        guid,
			URL:         link,
			Title:       truncate(cleanText(item.Title), maxTitleChars),
			Summary:     truncate(cleanText(item.Description), maxSummaryChars),
			ImageURL:    image,
			PublishedAt: strings.TrimSpace(item.PubDate),
			Enclosure:   audio,
		})
	}

	return out, nil
}

type atomDocument struct {
	XMLName xml.Name    `xml:"feed"`
	Title   atomText    `xml:"title"`
	Links   []atomLink  `xml:"link"`
	Entries []atomEntry `xml:"entry"`
}

type atomEntry struct {
	ID        string     `xml:"id"`
	Title     atomText   `xml:"title"`
	Summary   atomText   `xml:"summary"`
	Content   atomText   `xml:"content"`
	Published string     `xml:"published"`
	Updated   string     `xml:"updated"`
	Links     []atomLink `xml:"link"`
}

// atomText is an element whose content is human-readable text, possibly with
// HTML entities escaped inside it. Only the character data is wanted; any
// nested markup is stripped later by cleanText.
type atomText struct {
	Text string `xml:",chardata"`
}

type atomLink struct {
	Href string `xml:"href,attr"`
	Rel  string `xml:"rel,attr"`
	Type string `xml:"type,attr"`
}

func parseAtom(data []byte) (*Feed, error) {
	var document atomDocument
	if err := unmarshal(data, &document); err != nil {
		return nil, err
	}

	out := &Feed{
		Title: cleanText(atomTextValue(document.Title)),
		Link:  alternateLink(document.Links),
	}

	for _, entry := range document.Entries {
		link := alternateLink(entry.Links)
		if !isHTTPURL(link) {
			continue
		}
		guid := strings.TrimSpace(entry.ID)
		if guid == "" {
			guid = link
		}

		summary := atomTextValue(entry.Summary)
		if summary == "" {
			summary = atomTextValue(entry.Content)
		}
		published := strings.TrimSpace(entry.Published)
		if published == "" {
			published = strings.TrimSpace(entry.Updated)
		}

		image, audio := atomEnclosures(entry.Links)
		out.Entries = append(out.Entries, Entry{
			GUID:        guid,
			URL:         link,
			Title:       truncate(cleanText(atomTextValue(entry.Title)), maxTitleChars),
			Summary:     truncate(cleanText(summary), maxSummaryChars),
			ImageURL:    image,
			PublishedAt: published,
			Enclosure:   audio,
		})
	}

	return out, nil
}

// alternateLink picks the entry's page: an explicit rel="alternate", or the
// first link without a rel, which Atom defines as alternate.
func alternateLink(links []atomLink) string {
	var fallback string
	for _, link := range links {
		href := strings.TrimSpace(link.Href)
		if href == "" {
			continue
		}
		switch strings.ToLower(strings.TrimSpace(link.Rel)) {
		case "alternate":
			return href
		case "":
			if fallback == "" {
				fallback = href
			}
		}
	}
	return fallback
}

// atomEnclosures splits rel="enclosure" links into an image and an audio URL.
// Atom podcast feeds put the episode file here, so the media type inference
// can see it the same way it sees an RSS <enclosure>.
func atomEnclosures(links []atomLink) (image, audio string) {
	for _, link := range links {
		if !strings.EqualFold(strings.TrimSpace(link.Rel), "enclosure") {
			continue
		}
		href := strings.TrimSpace(link.Href)
		if href == "" {
			continue
		}
		kind := strings.ToLower(strings.TrimSpace(link.Type))
		switch {
		case image == "" && strings.HasPrefix(kind, "image/"):
			image = href
		case audio == "" && strings.HasPrefix(kind, "audio/"):
			audio = href
		}
	}
	return image, audio
}

// selectMedia returns the first image and the first audio URL among the given
// enclosures, in document order.
func selectMedia(enclosures []rssMedia) (image, audio string) {
	for _, enclosure := range enclosures {
		href := strings.TrimSpace(enclosure.URL)
		if href == "" {
			continue
		}
		kind := strings.ToLower(strings.TrimSpace(enclosure.Type))
		switch {
		case image == "" && strings.HasPrefix(kind, "image/"):
			image = href
		case audio == "" && strings.HasPrefix(kind, "audio/"):
			audio = href
		}
	}
	return image, audio
}

func atomTextValue(value atomText) string {
	return value.Text
}

// unmarshal decodes a feed document. The charset reader follows the XML
// declaration, because feeds in the wild are still served as windows-1252 or
// ISO-8859-1 and would otherwise decode into mojibake.
func unmarshal(data []byte, target any) error {
	decoder := xml.NewDecoder(bytes.NewReader(data))
	decoder.CharsetReader = charset.NewReaderLabel
	if err := decoder.Decode(target); err != nil {
		return fmt.Errorf("parse feed: %w", err)
	}
	return nil
}

// cleanText strips markup a feed embeds in a title or summary and collapses
// whitespace. Feeds routinely put HTML in these elements, and the item should
// store the text, not the markup.
func cleanText(value string) string {
	return strings.Join(strings.Fields(stripHTML(value)), " ")
}

func stripHTML(value string) string {
	if !strings.Contains(value, "<") {
		return value
	}
	tokenizer := html.NewTokenizer(strings.NewReader(value))
	parts := []string{}
	for {
		switch tokenizer.Next() {
		case html.ErrorToken:
			return strings.Join(parts, " ")
		case html.TextToken:
			parts = append(parts, tokenizer.Token().Data)
		}
	}
}

// truncate counts characters rather than bytes, so a multi-byte title is cut
// at the same visible length as an ASCII one.
func truncate(value string, max int) string {
	runes := []rune(value)
	if len(runes) > max {
		return string(runes[:max])
	}
	return value
}

func isHTTPURL(raw string) bool {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return false
	}
	if parsed.Scheme != "http" && parsed.Scheme != "https" {
		return false
	}
	return parsed.Host != ""
}
