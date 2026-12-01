package feed_test

import (
	"fmt"
	"strings"
	"testing"

	"github.com/media-link/media-link/internal/feed"
)

const rssDocument = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:media="http://search.yahoo.com/mrss/">
  <channel>
    <title>Example Feed</title>
    <link>https://example.com/</link>
    <item>
      <guid>post-1</guid>
      <title>First post</title>
      <link>https://example.com/posts/1</link>
      <description>Hello &lt;b&gt;world&lt;/b&gt;</description>
      <pubDate>Mon, 02 Jan 2006 15:04:05 GMT</pubDate>
      <enclosure url="https://example.com/cover.jpg" type="image/jpeg" length="1234"/>
    </item>
    <item>
      <guid>episode-1</guid>
      <title>Episode 1</title>
      <link>https://example.com/podcast/1</link>
      <description>An audio episode</description>
      <enclosure url="https://example.com/episode.mp3" type="audio/mpeg" length="999"/>
    </item>
    <item>
      <guid>post-3</guid>
      <title>Third post</title>
      <link>https://example.com/posts/3</link>
      <media:content url="https://example.com/media.jpg" type="image/jpeg"/>
    </item>
    <item>
      <guid>no-link</guid>
      <title>Cannot be saved</title>
      <description>No link at all</description>
    </item>
  </channel>
</rss>`

func TestParseRSS(t *testing.T) {
	parsed, err := feed.Parse([]byte(rssDocument))
	if err != nil {
		t.Fatalf("Parse: %v", err)
	}

	if parsed.Title != "Example Feed" {
		t.Fatalf("feed title = %q, want Example Feed", parsed.Title)
	}
	if parsed.Link != "https://example.com/" {
		t.Fatalf("feed link = %q, want https://example.com/", parsed.Link)
	}
	if len(parsed.Entries) != 3 {
		t.Fatalf("got %d entries, want 3 (the entry without a link is skipped)", len(parsed.Entries))
	}

	first := parsed.Entries[0]
	if first.GUID != "post-1" {
		t.Fatalf("GUID = %q, want post-1", first.GUID)
	}
	if first.URL != "https://example.com/posts/1" {
		t.Fatalf("URL = %q, want https://example.com/posts/1", first.URL)
	}
	if first.Title != "First post" {
		t.Fatalf("title = %q, want First post", first.Title)
	}
	if first.Summary != "Hello world" {
		t.Fatalf("summary = %q, want Hello world", first.Summary)
	}
	if first.PublishedAt != "Mon, 02 Jan 2006 15:04:05 GMT" {
		t.Fatalf("published = %q", first.PublishedAt)
	}
	if first.ImageURL != "https://example.com/cover.jpg" {
		t.Fatalf("image = %q, want the image enclosure", first.ImageURL)
	}
	if first.Enclosure != "" {
		t.Fatalf("enclosure = %q, want empty for an image-only entry", first.Enclosure)
	}

	second := parsed.Entries[1]
	if second.Enclosure != "https://example.com/episode.mp3" {
		t.Fatalf("enclosure = %q, want the audio enclosure", second.Enclosure)
	}
	if second.ImageURL != "" {
		t.Fatalf("image = %q, want empty for an audio-only entry", second.ImageURL)
	}

	if third := parsed.Entries[2]; third.ImageURL != "https://example.com/media.jpg" {
		t.Fatalf("image = %q, want the media:content image", third.ImageURL)
	}
}

func TestParseRSSGUIDFallsBackToLink(t *testing.T) {
	document := `<?xml version="1.0"?>
<rss version="2.0"><channel><title>T</title>
  <item><title>Post</title><link>https://example.com/posts/42</link></item>
</channel></rss>`

	parsed, err := feed.Parse([]byte(document))
	if err != nil {
		t.Fatalf("Parse: %v", err)
	}
	if len(parsed.Entries) != 1 {
		t.Fatalf("got %d entries, want 1", len(parsed.Entries))
	}
	if got := parsed.Entries[0].GUID; got != "https://example.com/posts/42" {
		t.Fatalf("GUID = %q, want the link as fallback", got)
	}
}

func TestParseStripsHTMLFromTitleAndSummary(t *testing.T) {
	document := `<?xml version="1.0"?>
<rss version="2.0"><channel><title>T</title>
  <item>
    <guid>g</guid>
    <title>&lt;em&gt;Hello&lt;/em&gt; &amp; welcome</title>
    <link>https://example.com/posts/1</link>
    <description>&lt;p&gt;One &lt;strong&gt;two&lt;/strong&gt;&lt;/p&gt;</description>
  </item>
</channel></rss>`

	parsed, err := feed.Parse([]byte(document))
	if err != nil {
		t.Fatalf("Parse: %v", err)
	}
	if got := parsed.Entries[0].Title; got != "Hello & welcome" {
		t.Fatalf("title = %q, want Hello & welcome", got)
	}
	if got := parsed.Entries[0].Summary; got != "One two" {
		t.Fatalf("summary = %q, want One two", got)
	}
}

const atomDocument = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Atom Example</title>
  <link href="https://example.org/" rel="alternate"/>
  <link href="https://example.org/feed.xml" rel="self"/>
  <entry>
    <id>urn:uuid:1234</id>
    <title>Atom entry</title>
    <link rel="alternate" href="https://example.org/posts/1"/>
    <link rel="enclosure" type="image/png" href="https://example.org/cover.png"/>
    <summary>Summary text</summary>
    <published>2024-05-01T12:00:00Z</published>
    <updated>2024-05-02T12:00:00Z</updated>
  </entry>
  <entry>
    <id>urn:uuid:5678</id>
    <title>Rel-less link</title>
    <link href="https://example.org/posts/2"/>
    <content>Content only</content>
    <updated>2024-05-03T12:00:00Z</updated>
  </entry>
  <entry>
    <id>urn:uuid:9012</id>
    <title>No link</title>
    <summary>Skipped</summary>
  </entry>
</feed>`

func TestParseAtom(t *testing.T) {
	parsed, err := feed.Parse([]byte(atomDocument))
	if err != nil {
		t.Fatalf("Parse: %v", err)
	}

	if parsed.Title != "Atom Example" {
		t.Fatalf("feed title = %q", parsed.Title)
	}
	if parsed.Link != "https://example.org/" {
		t.Fatalf("feed link = %q, want the alternate link", parsed.Link)
	}
	if len(parsed.Entries) != 2 {
		t.Fatalf("got %d entries, want 2 (the entry without a link is skipped)", len(parsed.Entries))
	}

	first := parsed.Entries[0]
	if first.GUID != "urn:uuid:1234" {
		t.Fatalf("GUID = %q, want urn:uuid:1234", first.GUID)
	}
	if first.URL != "https://example.org/posts/1" {
		t.Fatalf("URL = %q, want the alternate link", first.URL)
	}
	if first.Summary != "Summary text" {
		t.Fatalf("summary = %q", first.Summary)
	}
	if first.ImageURL != "https://example.org/cover.png" {
		t.Fatalf("image = %q, want the enclosure image", first.ImageURL)
	}
	if first.PublishedAt != "2024-05-01T12:00:00Z" {
		t.Fatalf("published = %q, want <published> over <updated>", first.PublishedAt)
	}

	second := parsed.Entries[1]
	if second.URL != "https://example.org/posts/2" {
		t.Fatalf("URL = %q, want the rel-less link", second.URL)
	}
	if second.Summary != "Content only" {
		t.Fatalf("summary = %q, want the content fallback", second.Summary)
	}
	if second.PublishedAt != "2024-05-03T12:00:00Z" {
		t.Fatalf("published = %q, want the updated fallback", second.PublishedAt)
	}
}

func TestParseRejectsUnknownRoot(t *testing.T) {
	document := `<?xml version="1.0"?><html><body><p>Not a feed</p></body></html>`
	if _, err := feed.Parse([]byte(document)); err == nil {
		t.Fatal("Parse accepted an HTML document, want an error")
	}

	opml := `<?xml version="1.0"?><opml version="2.0"></opml>`
	if _, err := feed.Parse([]byte(opml)); err == nil {
		t.Fatal("Parse accepted an OPML document, want an error")
	}
}

func TestParseRejectsNonXML(t *testing.T) {
	if _, err := feed.Parse([]byte("this is not a feed")); err == nil {
		t.Fatal("Parse accepted a non-XML document, want an error")
	}
}

func TestParseTruncatesTitleAndSummary(t *testing.T) {
	document := fmt.Sprintf(`<?xml version="1.0"?>
<rss version="2.0"><channel><title>T</title>
  <item>
    <guid>g</guid>
    <title>%s</title>
    <link>https://example.com/posts/1</link>
    <description>%s</description>
  </item>
</channel></rss>`, strings.Repeat("t", 600), strings.Repeat("s", 20050))

	parsed, err := feed.Parse([]byte(document))
	if err != nil {
		t.Fatalf("Parse: %v", err)
	}
	if got := len(parsed.Entries[0].Title); got != 500 {
		t.Fatalf("title length = %d, want 500", got)
	}
	if got := len(parsed.Entries[0].Summary); got != 20000 {
		t.Fatalf("summary length = %d, want 20000", got)
	}
}
