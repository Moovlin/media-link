package metadata

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"strings"

	"github.com/media-link/media-link/internal/model"
)

func isYouTube(u *url.URL) bool {
	host := strings.ToLower(strings.TrimPrefix(u.Hostname(), "www."))
	return host == "youtube.com" || host == "m.youtube.com" || host == "youtu.be"
}

type oEmbedResponse struct {
	Title        string `json:"title"`
	AuthorName   string `json:"author_name"`
	ThumbnailURL string `json:"thumbnail_url"`
	ProviderName string `json:"provider_name"`
}

// fetchYouTube uses YouTube's public oEmbed endpoint, which needs no API key.
func fetchYouTube(ctx context.Context, client *http.Client, pageURL *url.URL) (*model.Metadata, error) {
	endpoint := "https://www.youtube.com/oembed?url=" +
		url.QueryEscape(pageURL.String()) + "&format=json"

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "MediaLink/1.0")

	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("%w: youtube oembed: %v", ErrUpstream, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%w: youtube oembed returned %s", ErrUpstream, resp.Status)
	}

	var result oEmbedResponse
	if err := json.NewDecoder(resp.Body).Decode(&result); err != nil {
		return nil, fmt.Errorf("%w: youtube oembed: %v", ErrUpstream, err)
	}
	if result.Title == "" {
		return nil, fmt.Errorf("%w: youtube oembed returned no title", ErrNoMetadata)
	}

	meta := &model.Metadata{
		Title:         result.Title,
		ThumbnailURL:  result.ThumbnailURL,
		SiteName:      "YouTube",
		SuggestedType: "youtube_video",
		EmbedURL:      "https://www.youtube.com/embed/" + videoID(pageURL),
		Source:        "youtube",
	}
	if result.AuthorName != "" {
		meta.SiteName = result.AuthorName + " on YouTube"
	}
	return meta, nil
}

func videoID(u *url.URL) string {
	host := strings.ToLower(strings.TrimPrefix(u.Hostname(), "www."))
	if host == "youtu.be" {
		return strings.Trim(u.Path, "/")
	}
	if id := u.Query().Get("v"); id != "" {
		return id
	}
	parts := strings.Split(strings.Trim(u.Path, "/"), "/")
	if len(parts) >= 2 && (parts[0] == "embed" || parts[0] == "shorts" || parts[0] == "live") {
		return parts[1]
	}
	return ""
}
