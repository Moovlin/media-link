package metadata

import "github.com/media-link/media-link/internal/model"

// Apply fills an item's descriptive fields from fetched metadata.
//
// It lives here rather than in the HTTP handlers so that the fetch endpoint
// and the bulk `medialink re-enrich` command share exactly one implementation.
// New fields therefore behave the same whether they arrive through a request
// or through a maintenance run.
//
// When overwrite is false only empty fields are filled, which preserves a
// title or description the user edited by hand. The site name and embed URL
// are different: they are derived values used by the tag-suggestion scorer, so
// a non-empty fetched value always replaces the stored one. The media type is
// only suggested while the item is still "other", so an explicit choice is
// never downgraded.
func Apply(item *model.Item, meta *model.Metadata, overwrite bool) {
	if item == nil || meta == nil {
		return
	}
	if meta.Title != "" && (overwrite || item.Title == "") {
		item.Title = meta.Title
	}
	if meta.Description != "" && (overwrite || item.Description == "") {
		item.Description = meta.Description
	}
	if meta.ThumbnailURL != "" && (overwrite || item.ThumbnailURL == "") {
		item.ThumbnailURL = meta.ThumbnailURL
	}
	if item.MediaType == "other" && meta.SuggestedType != "" {
		item.MediaType = meta.SuggestedType
	}
	if item.Metadata == nil {
		item.Metadata = map[string]any{}
	}
	for key, value := range map[string]string{
		"site_name": meta.SiteName,
		"embed_url": meta.EmbedURL,
	} {
		if value != "" {
			item.Metadata[key] = value
		}
	}
}
