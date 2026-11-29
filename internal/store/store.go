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

	// SuggestTags proposes tags for an item, derived from the tags of similar
	// items. The similarity signals are the item's media type and URL host, the
	// tags the item already carries, and the words in its title, description and
	// notes.
	SuggestTags(ctx context.Context, item *model.Item) (*model.TagSuggestions, error)

	// ChangeToken returns a token that changes whenever an item or a tag is
	// created, updated, renamed or deleted. Clients poll it so that a write in
	// one browser tab can be picked up by the others.
	ChangeToken(ctx context.Context) (string, error)
}

// ErrNotFound is returned when a requested row does not exist.
var ErrNotFound = errors.New("not found")

// IsNotFound reports whether err means a row was not found.
func IsNotFound(err error) bool { return errors.Is(err, ErrNotFound) }
