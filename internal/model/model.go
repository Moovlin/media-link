// Package model contains the domain types shared by the store, API and auth
// layers. Timestamps are RFC3339Nano strings in UTC so both SQLite and
// Postgres can store them as plain TEXT.
package model

// Item is a saved link to an arbitrary piece of media.
type Item struct {
	ID           string         `json:"id"`
	Title        string         `json:"title"`
	URL          string         `json:"url"`
	MediaType    string         `json:"media_type"`
	Status       string         `json:"status"`
	Queued       bool           `json:"queued"`
	Rating       *int           `json:"rating"`
	Notes        string         `json:"notes"`
	Description  string         `json:"description"`
	ThumbnailURL string         `json:"thumbnail_url"`
	Metadata     map[string]any `json:"metadata"`
	FetchedAt    *string        `json:"fetched_at"`
	CreatedAt    string         `json:"created_at"`
	UpdatedAt    string         `json:"updated_at"`
	Tags         []string       `json:"tags"`
	TagIDs       []string       `json:"tag_ids"`
}

// Tag is a normalized label attached to items.
type Tag struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	CreatedAt string `json:"created_at"`
}

// TagWithCount adds usage information to a tag.
type TagWithCount struct {
	Tag
	ItemCount int `json:"item_count"`
}

// TagSuggestion is a tag proposed for an item, derived from the tags of
// similar items.
type TagSuggestion struct {
	Name    string  `json:"name"`
	Score   float64 `json:"score"`
	BasedOn int     `json:"based_on"`
}

// TagSuggestions is the result of a suggestion query: the proposed tags and
// the number of similar items that contributed to them.
type TagSuggestions struct {
	Suggestions []TagSuggestion `json:"suggestions"`
	BasedOn     int             `json:"based_on"`
}

// Token is an API credential. TokenHash is never serialized.
type Token struct {
	ID         string   `json:"id"`
	Name       string   `json:"name"`
	Prefix     string   `json:"prefix"`
	Subject    string   `json:"subject"`
	Scopes     []string `json:"scopes"`
	CreatedAt  string   `json:"created_at"`
	LastUsedAt *string  `json:"last_used_at"`
	RevokedAt  *string  `json:"revoked_at"`

	TokenHash string `json:"-"`
}

// Session is a server-side OIDC session. ID is the opaque value stored in the
// session cookie; IDTokenHint is kept so logout can ask the provider to end
// its own session too. Neither the cookie value nor the ID token hint is
// serialized in an API response.
type Session struct {
	ID          string  `json:"-"`
	Subject     string  `json:"subject"`
	PrincipalID string  `json:"principal_id"`
	CreatedAt   string  `json:"created_at"`
	ExpiresAt   string  `json:"expires_at"`
	LastUsedAt  *string `json:"last_used_at"`
	IDTokenHint string  `json:"-"`
}

// CountByValue is one bucket in a statistics response.
type CountByValue struct {
	Value string `json:"value"`
	Count int    `json:"count"`
}

// Stats is the response of the statistics endpoint.
type Stats struct {
	TotalItems     int            `json:"total_items"`
	TotalTags      int            `json:"total_tags"`
	ByType         []CountByValue `json:"by_type"`
	ByStatus       []CountByValue `json:"by_status"`
	ByTag          []CountByValue `json:"by_tag"`
	AverageRating  float64        `json:"average_rating"`
	RatedItems     int            `json:"rated_items"`
	AddedLast7Days int            `json:"added_last_7_days"`
	AddedLast30Day int            `json:"added_last_30_days"`
}

// Page is a cursor-paginated list result.
type Page[T any] struct {
	Items      []T    `json:"items"`
	NextCursor string `json:"next_cursor,omitempty"`
	HasMore    bool   `json:"has_more"`
	Limit      int    `json:"limit"`
}

// ItemFilter holds all list-query options.
type ItemFilter struct {
	Query     string
	Types     []string
	Statuses  []string
	Tags      []string
	MinRating *int
	MaxRating *int
	Sort      string
	Order     string
	Cursor    string
	Limit     int
}

// StatsFilter narrows the set of items a statistics response is computed over.
// An empty filter means "every item", which is what the unfiltered statistics
// page asks for.
type StatsFilter struct {
	Query     string
	Types     []string
	Statuses  []string
	Tags      []string
	MinRating *int
	MaxRating *int
}

// Metadata is the result of enriching a URL. Source identifies which
// extraction strategy produced the title (jsonld, opengraph, twitter, meta,
// html or a provider such as youtube).
type Metadata struct {
	Title         string `json:"title,omitempty"`
	Description   string `json:"description,omitempty"`
	ThumbnailURL  string `json:"thumbnail_url,omitempty"`
	SiteName      string `json:"site_name,omitempty"`
	SuggestedType string `json:"suggested_type,omitempty"`
	EmbedURL      string `json:"embed_url,omitempty"`
	Source        string `json:"source,omitempty"`
}

// Feed is a subscribed RSS or Atom source.
type Feed struct {
	ID            string   `json:"id"`
	URL           string   `json:"url"`
	Title         string   `json:"title"`
	Tags          []string `json:"tags"`
	MediaType     string   `json:"media_type"`
	IntervalSecs  int      `json:"interval_seconds"`
	ETag          string   `json:"etag"`
	LastModified  string   `json:"last_modified"`
	LastFetchedAt *string  `json:"last_fetched_at"`
	LastError     string   `json:"last_error"`
	EntryCount    int      `json:"entry_count"`
	CreatedAt     string   `json:"created_at"`
	UpdatedAt     string   `json:"updated_at"`
}

// FeedItem records that a feed entry was seen, and which item it became.
//
// The GUID is the feed's own identifier for the entry (RSS <guid>, Atom
// <id>). It is the dedupe key within a feed. The URL is stored too because
// it is the dedupe key across the whole library.
type FeedItem struct {
	FeedID    string `json:"feed_id"`
	GUID      string `json:"guid"`
	ItemID    string `json:"item_id"`
	URL       string `json:"url"`
	FetchedAt string `json:"fetched_at"`
}

// QueueEntry is one item in the watch queue.
//
// Position is the rank among the active entries: 0 is the next one to play.
// A consumed entry keeps its row but carries a consumed_at timestamp, so the
// queue doubles as a history of what was already worked through.
type QueueEntry struct {
	ID         string  `json:"id"`
	ItemID     string  `json:"item_id"`
	Position   int     `json:"position"`
	ConsumedAt *string `json:"consumed_at"`
	AddedAt    string  `json:"added_at"`
	UpdatedAt  string  `json:"updated_at"`
	Item       *Item   `json:"item,omitempty"`
}

// MediaTypes is the single source of truth for the media type categories. It
// is shared by the filter chips on the dashboard and the media_type selects in
// the create/edit modals. FeedMediaTypes derives the subset a subscription may
// pin, because a feed entry always has a URL.
var MediaTypes = []string{
	"book", "movie", "tv_show", "youtube_video",
	"article", "podcast", "audio", "website", "other",
}

// IsValidMediaType reports whether value is one of the canonical MediaTypes.
func IsValidMediaType(value string) bool {
	for _, candidate := range MediaTypes {
		if candidate == value {
			return true
		}
	}
	return false
}

// MediaTypesWithoutURL are categories whose items don't require a link.
var MediaTypesWithoutURL = []string{"book", "movie", "tv_show"}

// MediaTypeNeedsURL returns true if the given media type requires a URL link.
func MediaTypeNeedsURL(mediaType string) bool {
	for _, t := range MediaTypesWithoutURL {
		if t == mediaType {
			return false
		}
	}
	return true
}

// FeedMediaTypes are the categories a feed may pin: the canonical types minus
// the link-free ones. A feed entry always carries a URL, so assigning `book`,
// `movie` or `tv_show` would create an item unlike a hand-created one. The list
// is filtered from MediaTypes through MediaTypeNeedsURL so the canonical set
// stays defined once.
var FeedMediaTypes = mediaTypesWithURL(MediaTypes)

func mediaTypesWithURL(types []string) []string {
	out := make([]string, 0, len(types))
	for _, candidate := range types {
		if MediaTypeNeedsURL(candidate) {
			out = append(out, candidate)
		}
	}
	return out
}

// IsValidFeedMediaType reports whether value is one of the feed-eligible
// FeedMediaTypes.
func IsValidFeedMediaType(value string) bool {
	for _, candidate := range FeedMediaTypes {
		if candidate == value {
			return true
		}
	}
	return false
}
