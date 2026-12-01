// Package dto defines API request bodies and their validation rules.
package dto

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strings"

	"github.com/media-link/media-link/internal/model"
)

// Optional distinguishes an absent JSON field from an explicit null, which
// matters for PATCH requests that need to clear a rating or metadata.
type Optional[T any] struct {
	Set   bool
	Value T
}

func (o *Optional[T]) UnmarshalJSON(data []byte) error {
	o.Set = true
	if string(data) == "null" {
		var zero T
		o.Value = zero
		return nil
	}
	return json.Unmarshal(data, &o.Value)
}

// ValidationError carries per-field validation messages.
type ValidationError struct {
	Fields map[string]string
}

func (e *ValidationError) Error() string {
	parts := make([]string, 0, len(e.Fields))
	for field, message := range e.Fields {
		parts = append(parts, field+": "+message)
	}
	return strings.Join(parts, "; ")
}

// Combine returns a ValidationError when any message was recorded.
func Combine(fields map[string]string) error {
	if len(fields) == 0 {
		return nil
	}
	return &ValidationError{Fields: fields}
}

// CreateItemRequest is the body of POST and PUT /items.
type CreateItemRequest struct {
	Title       string         `json:"title"`
	URL         string         `json:"url"`
	MediaType   string         `json:"media_type"`
	Status      string         `json:"status"`
	Rating      *int           `json:"rating"`
	Notes       string         `json:"notes"`
	Description string         `json:"description"`
	Tags        []string       `json:"tags"`
	Metadata    map[string]any `json:"metadata"`
}

// PatchItemRequest is the body of PATCH /items/{id}.
type PatchItemRequest struct {
	Title       Optional[string]         `json:"title"`
	URL         Optional[string]         `json:"url"`
	MediaType   Optional[string]         `json:"media_type"`
	Status      Optional[string]         `json:"status"`
	Rating      Optional[*int]           `json:"rating"`
	Notes       Optional[string]         `json:"notes"`
	Description Optional[string]         `json:"description"`
	Tags        Optional[[]string]       `json:"tags"`
	Metadata    Optional[map[string]any] `json:"metadata"`
}

// CreateTagRequest is the body of POST /tags.
type CreateTagRequest struct {
	Name string `json:"name"`
}

// FetchMetadataRequest is the body of POST /metadata/fetch.
type FetchMetadataRequest struct {
	URL       string `json:"url"`
	ItemID    string `json:"item_id"`
	Overwrite bool   `json:"overwrite"`
}

// CreateFeedRequest is the body of POST /feeds.
type CreateFeedRequest struct {
	URL          string   `json:"url"`
	Tags         []string `json:"tags"`
	IntervalSecs int      `json:"interval_seconds"`
	MediaType    string   `json:"media_type"`
}

// UpdateFeedRequest is the body of PATCH /feeds/{id}.
type UpdateFeedRequest struct {
	Tags         Optional[[]string] `json:"tags"`
	IntervalSecs Optional[int]      `json:"interval_seconds"`
	MediaType    Optional[string]   `json:"media_type"`
}

// CreateQueueEntryRequest is the body of a queue-add request.
type CreateQueueEntryRequest struct {
	ItemID string `json:"item_id"`
}

// ReorderQueueEntryRequest is the body of a queue-reorder request.
type ReorderQueueEntryRequest struct {
	Position int `json:"position"`
}

var slugPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]*$`)

// ValidateURL requires an absolute http(s) URL.
func ValidateURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", errors.New("is required")
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Hostname() == "" {
		return "", errors.New("must be an absolute http or https URL")
	}
	return parsed.String(), nil
}

// ValidateFeedURL requires an absolute http(s) URL for a feed subscription. It
// reuses ValidateURL so a feed URL is subject to exactly the same rule as an
// item URL; the wrapper only makes the message read as a feed URL error.
func ValidateFeedURL(raw string) (string, error) {
	parsed, err := ValidateURL(raw)
	if err != nil {
		return "", fmt.Errorf("feed url %w", err)
	}
	return parsed, nil
}

// Feed interval bounds. Zero means "use the global interval"; a per-feed
// override below a minute would hammer the source, and one above 30 days would
// effectively stop the feed from ever updating.
const (
	minFeedInterval = 60
	maxFeedInterval = 30 * 24 * 60 * 60
)

// ValidateFeedInterval checks a per-feed poll interval in seconds.
func ValidateFeedInterval(secs int) (int, error) {
	if secs == 0 {
		return 0, nil
	}
	if secs < minFeedInterval || secs > maxFeedInterval {
		return 0, fmt.Errorf("must be 0 for the default or between %d and %d seconds", minFeedInterval, maxFeedInterval)
	}
	return secs, nil
}

// ValidateFeedMediaType checks the type a feed assigns to the items it creates.
// An empty value is valid and means "infer per entry", so unlike
// ValidateMediaType it never defaults to "other": that would turn off the
// inference for the whole feed. The link-free types are rejected because a feed
// entry always has a URL.
func ValidateFeedMediaType(value string) (string, error) {
	value = strings.ToLower(strings.TrimSpace(value))
	if value == "" {
		return "", nil
	}
	if !model.IsValidFeedMediaType(value) {
		if model.IsValidMediaType(value) {
			return "", fmt.Errorf("%s does not need a link and a feed entry always has one; use one of %s",
				value, strings.Join(model.FeedMediaTypes, ", "))
		}
		return "", fmt.Errorf("must be one of %s", strings.Join(model.FeedMediaTypes, ", "))
	}
	return value, nil
}

// ValidateQueueItemID checks that a queue-add request names an item.
func ValidateQueueItemID(itemID string) (string, error) {
	itemID = strings.TrimSpace(itemID)
	if itemID == "" {
		return "", errors.New("is required")
	}
	return itemID, nil
}

// ValidateQueuePosition checks the target position of a reorder request. The
// store clamps a position past the end of the queue, but a negative one is
// meaningless and is rejected rather than silently clamped to the front.
func ValidateQueuePosition(position int) error {
	if position < 0 {
		return errors.New("must be zero or greater")
	}
	return nil
}

// ValidateMediaType normalizes and checks a media type slug.
func ValidateMediaType(value string) (string, error) {
	value = strings.ToLower(strings.TrimSpace(value))
	if value == "" {
		return "other", nil
	}
	if len(value) > 40 || !slugPattern.MatchString(value) {
		return "", errors.New("must be a lowercase slug of at most 40 characters")
	}
	return value, nil
}

// ValidateStatus normalizes and checks an item status.
func ValidateStatus(value string) (string, error) {
	if strings.TrimSpace(value) == "" {
		return "planned", nil
	}
	value = strings.ToLower(strings.TrimSpace(value))
	switch value {
	case "planned", "in_progress", "done", "archived":
		return value, nil
	default:
		return "", errors.New("must be planned, in_progress, done or archived")
	}
}

// ValidateRating checks the 1-5 rating range.
func ValidateRating(rating *int) error {
	if rating != nil && (*rating < 1 || *rating > 5) {
		return errors.New("must be between 1 and 5")
	}
	return nil
}

// NormalizeTags trims, lowercases, deduplicates and bounds a tag list.
func NormalizeTags(values []string) ([]string, error) {
	if len(values) > 50 {
		return nil, errors.New("at most 50 tags are allowed")
	}
	seen := map[string]bool{}
	out := make([]string, 0, len(values))
	for _, value := range values {
		tag := strings.ToLower(strings.TrimSpace(value))
		if tag == "" {
			continue
		}
		if len(tag) > 40 {
			return nil, errors.New("tag names must be at most 40 characters")
		}
		if !seen[tag] {
			seen[tag] = true
			out = append(out, tag)
		}
	}
	return out, nil
}

// ValidateMetadata bounds the free-form metadata object.
func ValidateMetadata(metadata map[string]any) error {
	if len(metadata) == 0 {
		return nil
	}
	encoded, err := json.Marshal(metadata)
	if err != nil {
		return errors.New("must be JSON-serializable")
	}
	if len(encoded) > 16<<10 {
		return errors.New("must be at most 16 KiB")
	}
	return nil
}

// ValidateCreate checks a create/replace request.
func ValidateCreate(req *CreateItemRequest) (string, string, string, []string, error) {
	fields := map[string]string{}

	mediaType, err := ValidateMediaType(req.MediaType)
	if err != nil {
		fields["media_type"] = err.Error()
	}

	var itemURL string
	if !model.MediaTypeNeedsURL(mediaType) {
		itemURL = ""
	} else {
		itemURL, err = ValidateURL(req.URL)
		if err != nil {
			fields["url"] = err.Error()
		}
	}

	if strings.TrimSpace(req.Title) == "" {
		fields["title"] = "is required"
	} else if len(req.Title) > 500 {
		fields["title"] = "must be at most 500 characters"
	}
	if len(req.Notes) > 20000 {
		fields["notes"] = "must be at most 20000 characters"
	}
	if len(req.Description) > 20000 {
		fields["description"] = "must be at most 20000 characters"
	}

	status, err := ValidateStatus(req.Status)
	if err != nil {
		fields["status"] = err.Error()
	}
	if err := ValidateRating(req.Rating); err != nil {
		fields["rating"] = err.Error()
	}
	tags, err := NormalizeTags(req.Tags)
	if err != nil {
		fields["tags"] = err.Error()
	}
	if err := ValidateMetadata(req.Metadata); err != nil {
		fields["metadata"] = err.Error()
	}
	return itemURL, mediaType, status, tags, Combine(fields)
}

// ValidateTag checks a tag name.
func ValidateTag(name string) (string, error) {
	name = strings.ToLower(strings.TrimSpace(name))
	if name == "" {
		return "", errors.New("name is required")
	}
	if len(name) > 40 {
		return "", errors.New("name must be at most 40 characters")
	}
	if !slugPattern.MatchString(name) && !strings.ContainsAny(name, " .") {
		return "", errors.New("name must contain letters, numbers, spaces, dots, dashes or underscores")
	}
	return name, nil
}

// ParseListFilters validates and normalizes list query parameters.
func ParseListFilters(values url.Values) (map[string]any, error) {
	fields := map[string]string{}
	result := map[string]any{}

	limit := 20
	if raw := values.Get("limit"); raw != "" {
		if _, err := fmt.Sscan(raw, &limit); err != nil || limit < 1 || limit > 100 {
			fields["limit"] = "must be between 1 and 100"
		}
	}
	result["limit"] = limit

	sort := strings.ToLower(values.Get("sort"))
	if sort == "" {
		sort = "created_at"
	}
	switch sort {
	case "created_at", "updated_at", "title", "rating":
	default:
		fields["sort"] = "must be created_at, updated_at, title or rating"
	}
	result["sort"] = sort

	order := strings.ToLower(values.Get("order"))
	if order == "" {
		order = "desc"
	}
	if order != "asc" && order != "desc" {
		fields["order"] = "must be asc or desc"
	}
	result["order"] = order

	for _, name := range []string{"min_rating", "max_rating"} {
		if raw := values.Get(name); raw != "" {
			var rating int
			if _, err := fmt.Sscan(raw, &rating); err != nil || rating < 1 || rating > 5 {
				fields[name] = "must be between 1 and 5"
			} else {
				result[name] = rating
			}
		}
	}
	return result, Combine(fields)
}
