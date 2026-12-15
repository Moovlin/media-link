// Package store defines the persistence contract used by the rest of the app.
package store

import (
	"context"
	"errors"
	"time"

	"github.com/media-link/media-link/internal/model"
)

// Store is the full persistence surface of Media Link. Both the SQLite and
// Postgres backends implement it.
type Store interface {
	Close() error
	Ping(ctx context.Context) error

	CreateItem(ctx context.Context, item *model.Item) error
	GetItem(ctx context.Context, id string) (*model.Item, error)
	UpdateItem(ctx context.Context, item *model.Item) error
	DeleteItem(ctx context.Context, id string) (bool, error)
	ListItems(ctx context.Context, filter model.ItemFilter) (*model.Page[model.Item], error)

	ListTags(ctx context.Context) ([]model.TagWithCount, error)
	GetTag(ctx context.Context, id string) (*model.Tag, error)
	CreateTag(ctx context.Context, name string) (*model.Tag, error)
	RenameTag(ctx context.Context, id, name string) (*model.Tag, error)
	DeleteTag(ctx context.Context, id string) (bool, error)

	// CountItemsByTag returns how many items carry the named tag. An unknown
	// tag counts as zero rather than being an error: the count is a question
	// about the current state of the library, not about a resource's existence.
	CountItemsByTag(ctx context.Context, tag string) (int, error)

	// NewestItemByTag returns the creation time of the most recently created
	// item carrying the named tag. It is empty when no item carries the tag.
	//
	// It is what tells a drained inbox apart from a growing one: the creation
	// time of the newest untriaged item says whether the queue was refilled
	// after a given moment.
	NewestItemByTag(ctx context.Context, tag string) (string, error)

	CreateToken(ctx context.Context, token *model.Token) error
	GetTokenByHash(ctx context.Context, hash string) (*model.Token, error)
	ListTokens(ctx context.Context) ([]model.Token, error)
	RevokeToken(ctx context.Context, id string) (bool, error)
	TouchToken(ctx context.Context, id string, at time.Time) error

	CreateSession(ctx context.Context, session *model.Session) error
	GetSession(ctx context.Context, id string) (*model.Session, error)
	DeleteSession(ctx context.Context, id string) (bool, error)
	TouchSession(ctx context.Context, id string, at time.Time) error

	Stats(ctx context.Context) (*model.Stats, error)

	// StatsFiltered computes aggregate counts over the items that match the
	// filter. An empty filter gives the same numbers as Stats.
	StatsFiltered(ctx context.Context, filter model.StatsFilter) (*model.Stats, error)

	// SuggestTags proposes tags for an item, derived from the tags of similar
	// items. The similarity signals are the item's channel/site name
	// (metadata["site_name"], the strongest), its URL host, its media type, the
	// tags it already carries, and the words in its title, description and
	// notes.
	SuggestTags(ctx context.Context, item *model.Item) (*model.TagSuggestions, error)

	// ChangeToken returns a token that changes whenever an item, a tag or a
	// queue entry is created, updated, renamed, deleted, consumed, restored or
	// reordered. Clients poll it so that a write in one browser tab can be
	// picked up by the others.
	ChangeToken(ctx context.Context) (string, error)

	CreateFeed(ctx context.Context, feed *model.Feed) error
	GetFeed(ctx context.Context, id string) (*model.Feed, error)
	GetFeedByURL(ctx context.Context, url string) (*model.Feed, error)
	ListFeeds(ctx context.Context) ([]model.Feed, error)
	UpdateFeed(ctx context.Context, feed *model.Feed) error
	DeleteFeed(ctx context.Context, id string) (bool, error)

	// RecordFeedFetch stores the outcome of a fetch: the validators for the next
	// conditional GET, when it happened and what went wrong.
	RecordFeedFetch(ctx context.Context, id, etag, lastModified string, fetchedAt string, errMessage string) error

	// SeenFeedEntries records feed entries that have been seen without turning
	// them into items, and reports which of the given GUIDs were already seen.
	//
	// The map is keyed by GUID and holds the entry URL. A GUID that is absent
	// from the returned map was not seen before.
	SeenFeedEntries(ctx context.Context, feedID string, guids map[string]string) (map[string]bool, error)

	// MarkFeedEntrySeen records that an entry of a feed was seen and became the
	// given item.
	MarkFeedEntrySeen(ctx context.Context, feedID, guid, itemID, url string) error

	// ItemExistsByURL reports whether an item with the given URL already exists.
	// It is the global dedupe rule: an entry whose URL is already in the library
	// is skipped.
	ItemExistsByURL(ctx context.Context, url string) (bool, error)

	// CreateQueueEntry adds an item to the end of the queue.
	//
	// An item can be in the queue at most once. Re-queueing an item that was
	// consumed earlier reactivates the existing entry and moves it to the
	// end. It returns ErrDuplicate when the item is already active.
	CreateQueueEntry(ctx context.Context, itemID string) (*model.QueueEntry, error)

	// GetQueueEntry returns a single queue entry, with its item.
	GetQueueEntry(ctx context.Context, id string) (*model.QueueEntry, error)

	// ListQueueEntries returns the queue in playing order, with each
	// entry's item.
	//
	// Active entries come first, ordered by position. When includeConsumed
	// is true the consumed entries follow, most recently consumed first.
	ListQueueEntries(ctx context.Context, includeConsumed bool) ([]model.QueueEntry, error)

	// DeleteQueueEntry removes an entry from the queue entirely, consumed
	// or not. It reports whether a row was removed.
	DeleteQueueEntry(ctx context.Context, id string) (bool, error)

	// ConsumeQueueEntry marks an entry as consumed and returns it. The
	// remaining active entries are renumbered so the positions stay dense.
	ConsumeQueueEntry(ctx context.Context, id string) (*model.QueueEntry, error)

	// RestoreQueueEntry clears the consumed timestamp and appends the entry
	// to the end of the queue.
	RestoreQueueEntry(ctx context.Context, id string) (*model.QueueEntry, error)

	// ReorderQueueEntry moves an active entry to the given position and
	// renumbers the queue. Positions outside the queue are clamped.
	ReorderQueueEntry(ctx context.Context, id string, position int) (*model.QueueEntry, error)
}

// ErrNotFound is returned when a requested row does not exist.
var ErrNotFound = errors.New("not found")

// ErrDuplicate is returned when a unique constraint would be violated.
var ErrDuplicate = errors.New("already exists")

// IsNotFound reports whether err means a row was not found.
func IsNotFound(err error) bool { return errors.Is(err, ErrNotFound) }
