package sqlstore_test

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/media-link/media-link/internal/model"
	"github.com/media-link/media-link/internal/store"
	"github.com/media-link/media-link/internal/store/sqlite"
	"github.com/media-link/media-link/internal/store/sqlstore"
	"github.com/media-link/media-link/migrations"
)

// syncStoreTempDir returns a scratch directory for a test database under
// /tmp/media-link, the project-wide location for scratch files (see the root
// AGENT.md and tempdir_test.go).
func syncStoreTempDir(t *testing.T) string {
	t.Helper()
	return tempDir(t)
}

// newSyncStore opens a temp SQLite database with every embedded migration
// applied, mirroring what store/opener does at startup.
func newSyncStore(t *testing.T) *sqlstore.SQLStore {
	t.Helper()
	db, err := sqlite.Open(filepath.Join(syncStoreTempDir(t), "test.db"))
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	if err := store.Migrate(context.Background(), db, store.SQLite, nil); err != nil {
		t.Fatalf("migrate: %v", err)
	}
	st := sqlstore.New(db, store.SQLite)
	t.Cleanup(func() { _ = st.Close() })
	return st
}

func readToken(t *testing.T, st *sqlstore.SQLStore) string {
	t.Helper()
	value, err := st.ChangeToken(context.Background())
	if err != nil {
		t.Fatalf("change token: %v", err)
	}
	if value == "" {
		t.Fatal("change token is empty")
	}
	return value
}

// assertMoved fails when a mutation left the token untouched, which is the one
// thing the cross-tab poller cannot survive.
func assertMoved(t *testing.T, st *sqlstore.SQLStore, before, what string) string {
	t.Helper()
	after := readToken(t, st)
	if after == before {
		t.Fatalf("%s did not change the token (%q)", what, after)
	}
	return after
}

func assertUnmoved(t *testing.T, st *sqlstore.SQLStore, before, what string) {
	t.Helper()
	if after := readToken(t, st); after != before {
		t.Fatalf("%s changed the token: %q -> %q", what, before, after)
	}
}

func sampleItem(title string) *model.Item {
	return &model.Item{Title: title, URL: "https://example.com/" + title, MediaType: "article"}
}

// TestChangeTokenTracksEveryMutation is the contract the cross-tab poller needs:
// every mutation that a reader could notice must move the token, and nothing else
// may. A token that fails to move is a tab that shows stale data indefinitely.
func TestChangeTokenTracksEveryMutation(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	current := readToken(t, st)

	// Nothing has happened yet, so the empty database must report a stable value.
	assertUnmoved(t, st, current, "polling an empty database twice")

	// --- create item ---
	dune := sampleItem("dune")
	if err := st.CreateItem(ctx, dune); err != nil {
		t.Fatalf("create item: %v", err)
	}
	current = assertMoved(t, st, current, "CreateItem")

	// --- update item (same values: only updated_at moves) ---
	// Cleared so the store stamps a fresh timestamp, exactly as the HTTP
	// handlers do; passing the struct back with its old updated_at would be a
	// no-op write and is not what a real update looks like.
	dune.UpdatedAt = ""
	dune.Tags = []string{}
	if err := st.UpdateItem(ctx, dune); err != nil {
		t.Fatalf("update item: %v", err)
	}
	current = assertMoved(t, st, current, "UpdateItem")

	// --- reads must never move the token ---
	for _, read := range []func(){
		func() { _, _ = st.GetItem(ctx, dune.ID) },
		func() { _, _ = st.ListItems(ctx, model.ItemFilter{Limit: 10}) },
		func() { _, _ = st.ListTags(ctx) },
		func() { _, _ = st.Stats(ctx) },
	} {
		read()
	}
	assertUnmoved(t, st, current, "read-only queries")

	// --- create tag ---
	tag, err := st.CreateTag(ctx, "Sci-Fi")
	if err != nil {
		t.Fatalf("create tag: %v", err)
	}
	current = assertMoved(t, st, current, "CreateTag")

	// Re-creating the same normalized name is a no-op: the row already exists
	// and nothing a reader can see changes.
	if again, err := st.CreateTag(ctx, " sci-fi "); err != nil {
		t.Fatalf("re-create tag: %v", err)
	} else if again.ID != tag.ID {
		t.Fatalf("re-create returned a different tag: %q != %q", again.ID, tag.ID)
	}
	assertUnmoved(t, st, current, "CreateTag with an existing name")

	// --- rename tag: the case the tags.updated_at column exists for ---
	if _, err := st.RenameTag(ctx, tag.ID, "classics"); err != nil {
		t.Fatalf("rename tag: %v", err)
	}
	current = assertMoved(t, st, current, "RenameTag")

	// --- delete tag ---
	deleted, err := st.DeleteTag(ctx, tag.ID)
	if err != nil || !deleted {
		t.Fatalf("delete tag: deleted=%v err=%v", deleted, err)
	}
	current = assertMoved(t, st, current, "DeleteTag")

	// --- delete a row that is NOT the newest ---
	// Deleting dune would move MAX(updated_at) on its own; deleting the older
	// second item leaves the aggregate untouched, so only COUNT(*) reveals it.
	older := sampleItem("neuromancer")
	if err := st.CreateItem(ctx, older); err != nil {
		t.Fatalf("create second item: %v", err)
	}
	current = assertMoved(t, st, current, "CreateItem (second)")
	dune.UpdatedAt = ""
	if err := st.UpdateItem(ctx, dune); err != nil {
		t.Fatalf("touch newest item: %v", err)
	}
	current = assertMoved(t, st, current, "UpdateItem (newest item touched last)")
	if _, err := st.DeleteItem(ctx, older.ID); err != nil {
		t.Fatalf("delete older item: %v", err)
	}
	assertMoved(t, st, current, "DeleteItem of a non-newest row")

	// --- delete the newest row ---
	if _, err := st.DeleteItem(ctx, dune.ID); err != nil {
		t.Fatalf("delete newest item: %v", err)
	}
	assertMoved(t, st, current, "DeleteItem of the newest row")
}

func TestChangeTokenOnEmptyDatabase(t *testing.T) {
	st := newSyncStore(t)
	// Both tables empty: a deterministic value, not the zero-string that would
	// make every "did it change" comparison ambiguous.
	if got, want := readToken(t, st), "i:0:|t:0:|q:0:"; got != want {
		t.Fatalf("empty token = %q, want %q", got, want)
	}
}

// TestTagsUpdatedAtBackfill covers the point of migration 0003: tags written
// before it existed have no updated_at, and a token built on a column full of
// empty strings would ignore them entirely.
func TestTagsUpdatedAtBackfill(t *testing.T) {
	db, err := sqlite.Open(filepath.Join(syncStoreTempDir(t), "legacy.db"))
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()

	initSQL, err := migrations.Read("sqlite/0001_init.up.sql")
	if err != nil {
		t.Fatalf("read initial migration: %v", err)
	}
	if _, err := db.Exec(initSQL); err != nil {
		t.Fatalf("apply initial migration: %v", err)
	}

	const (
		legacyID   = "tag-legacy"
		legacyName = "legacy"
		legacyAt   = "2026-01-01T00:00:00.000001Z"
	)
	if _, err := db.Exec(
		"INSERT INTO tags (id, name, created_at) VALUES (?, ?, ?)", legacyID, legacyName, legacyAt,
	); err != nil {
		t.Fatalf("insert legacy tag: %v", err)
	}

	// Migrate() re-runs 0001/0002 harmlessly (everything is IF NOT EXISTS) and
	// then applies 0003, which is the one under test.
	if err := store.Migrate(context.Background(), db, store.SQLite, nil); err != nil {
		t.Fatalf("migrate: %v", err)
	}

	var updatedAt string
	if err := db.QueryRow("SELECT updated_at FROM tags WHERE id = ?", legacyID).Scan(&updatedAt); err != nil {
		t.Fatalf("read backfilled tag: %v", err)
	}
	if updatedAt != legacyAt {
		t.Fatalf("backfilled updated_at = %q, want %q", updatedAt, legacyAt)
	}

	st := sqlstore.New(db, store.SQLite)
	if got := readToken(t, st); !strings.Contains(got, legacyAt) {
		t.Fatalf("token %q does not reflect the backfilled tag", got)
	}

	// A rename of that pre-existing tag must still move the token.
	before := readToken(t, st)
	if _, err := st.RenameTag(context.Background(), legacyID, "renamed"); err != nil {
		t.Fatalf("rename legacy tag: %v", err)
	}
	if after := readToken(t, st); after == before {
		t.Fatalf("renaming a backfilled tag did not change the token (%q)", after)
	}
}

// TestTagsUpdatedAtIndexExists pins the index the aggregate is meant to use.
func TestTagsUpdatedAtIndexExists(t *testing.T) {
	db, err := sqlite.Open(filepath.Join(syncStoreTempDir(t), "index.db"))
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()
	if err := store.Migrate(context.Background(), db, store.SQLite, nil); err != nil {
		t.Fatalf("migrate: %v", err)
	}

	var name string
	err = db.QueryRow("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'tags' AND name = 'idx_tags_updated_at'").Scan(&name)
	if err != nil && err != sql.ErrNoRows {
		t.Fatalf("look up index: %v", err)
	}
	if err == sql.ErrNoRows {
		t.Fatal("idx_tags_updated_at is missing from the tags table")
	}
}

// makeItem is a helper that creates a fully populated item for suggestion
// tests. Fields left empty get sensible defaults from CreateItem.
func makeItem(st *sqlstore.SQLStore, title, itemURL, mediaType string, tags []string) *model.Item {
	item := &model.Item{
		Title:     title,
		URL:       itemURL,
		MediaType: mediaType,
		Tags:      tags,
	}
	if err := st.CreateItem(context.Background(), item); err != nil {
		panic(err)
	}
	return item
}

func TestSuggestTagsSameMediaType(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	target := makeItem(st, "target", "https://example.com/target", "article", nil)
	makeItem(st, "a", "https://example.com/a", "article", []string{"tech"})
	makeItem(st, "b", "https://example.com/b", "article", []string{"tech"})

	result, err := st.SuggestTags(ctx, target)
	if err != nil {
		t.Fatalf("SuggestTags: %v", err)
	}
	suggestions := result.Suggestions
	if len(suggestions) != 1 {
		t.Fatalf("suggestions = %+v, want 1", suggestions)
	}
	if suggestions[0].Name != "tech" {
		t.Errorf("name = %q, want tech", suggestions[0].Name)
	}
	if suggestions[0].BasedOn != 2 {
		t.Errorf("based_on = %d, want 2", suggestions[0].BasedOn)
	}
	if result.BasedOn != 2 {
		t.Errorf("top-level based_on = %d, want 2", result.BasedOn)
	}
}

func TestSuggestTagsMinimumSupport(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	target := makeItem(st, "target", "https://example.com/target", "article", nil)
	makeItem(st, "a", "https://example.com/a", "article", []string{"rare"})

	result, err := st.SuggestTags(ctx, target)
	if err != nil {
		t.Fatalf("SuggestTags: %v", err)
	}
	suggestions := result.Suggestions
	if len(suggestions) != 0 {
		t.Fatalf("suggestions = %+v, want empty", suggestions)
	}
}

func TestSuggestTagsExcludesExistingTags(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	target := makeItem(st, "target", "https://example.com/target", "article", []string{"tech"})
	makeItem(st, "a", "https://example.com/a", "article", []string{"tech", "news"})
	makeItem(st, "b", "https://example.com/b", "article", []string{"news"})

	result, err := st.SuggestTags(ctx, target)
	if err != nil {
		t.Fatalf("SuggestTags: %v", err)
	}
	suggestions := result.Suggestions
	if len(suggestions) != 1 || suggestions[0].Name != "news" {
		t.Fatalf("suggestions = %+v, want [news]", suggestions)
	}
}

func TestSuggestTagsCapsAtFour(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	target := makeItem(st, "target", "https://example.com/target", "article", nil)
	for i := 1; i <= 5; i++ {
		tag := fmt.Sprintf("t%d", i)
		makeItem(st, fmt.Sprintf("a%d", i), "https://example.com/"+tag, "article", []string{tag})
		makeItem(st, fmt.Sprintf("b%d", i), "https://example.com/b"+tag, "article", []string{tag})
	}

	result, err := st.SuggestTags(ctx, target)
	if err != nil {
		t.Fatalf("SuggestTags: %v", err)
	}
	suggestions := result.Suggestions
	if len(suggestions) != 4 {
		t.Fatalf("len(suggestions) = %d, want 4", len(suggestions))
	}
}

func TestSuggestTagsOrdering(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	target := makeItem(st, "target", "https://youtube.com/target", "video", nil)
	makeItem(st, "a", "https://youtube.com/a", "video", []string{"tech"})
	makeItem(st, "b", "https://youtube.com/b", "video", []string{"tech"})
	makeItem(st, "c", "https://youtube.com/c", "video", []string{"fun"})
	makeItem(st, "d", "https://vimeo.com/d", "video", []string{"fun"})

	result, err := st.SuggestTags(ctx, target)
	if err != nil {
		t.Fatalf("SuggestTags: %v", err)
	}
	suggestions := result.Suggestions
	if len(suggestions) != 2 {
		t.Fatalf("suggestions = %+v, want 2", suggestions)
	}
	if suggestions[0].Name != "tech" {
		t.Errorf("first = %q, want tech", suggestions[0].Name)
	}
	if suggestions[1].Name != "fun" {
		t.Errorf("second = %q, want fun", suggestions[1].Name)
	}
	if suggestions[0].Score <= suggestions[1].Score {
		t.Errorf("scores not descending: %v then %v", suggestions[0].Score, suggestions[1].Score)
	}
}

func TestSuggestTagsNoSimilarItems(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	target := makeItem(st, "target", "https://example.com/target", "article", nil)
	makeItem(st, "other", "https://example.com/other", "book", []string{"x"})

	result, err := st.SuggestTags(ctx, target)
	if err != nil {
		t.Fatalf("SuggestTags: %v", err)
	}
	suggestions := result.Suggestions
	if suggestions == nil {
		t.Fatal("suggestions is nil, want empty slice")
	}
	if len(suggestions) != 0 {
		t.Fatalf("suggestions = %+v, want empty", suggestions)
	}
}

func TestSuggestTagsHostSignal(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	target := makeItem(st, "target", "https://youtube.com/target", "video", nil)
	makeItem(st, "a", "https://youtube.com/a", "book", []string{"yt"})
	makeItem(st, "b", "https://youtube.com/b", "book", []string{"yt"})
	makeItem(st, "c", "https://vimeo.com/c", "book", []string{"vimeo"})

	result, err := st.SuggestTags(ctx, target)
	if err != nil {
		t.Fatalf("SuggestTags: %v", err)
	}
	suggestions := result.Suggestions
	if len(suggestions) != 1 || suggestions[0].Name != "yt" {
		t.Fatalf("suggestions = %+v, want [yt]", suggestions)
	}
	if suggestions[0].BasedOn != 2 {
		t.Errorf("based_on = %d, want 2", suggestions[0].BasedOn)
	}
}

func TestSuggestTagsCoOccurrence(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	target := makeItem(st, "target", "https://a.com/target", "book", []string{"shared"})
	makeItem(st, "a", "https://b.com/a", "article", []string{"shared", "co"})
	makeItem(st, "b", "https://c.com/b", "movie", []string{"shared", "co"})

	result, err := st.SuggestTags(ctx, target)
	if err != nil {
		t.Fatalf("SuggestTags: %v", err)
	}
	suggestions := result.Suggestions
	if len(suggestions) != 1 || suggestions[0].Name != "co" {
		t.Fatalf("suggestions = %+v, want [co]", suggestions)
	}
	if suggestions[0].BasedOn != 2 {
		t.Errorf("based_on = %d, want 2", suggestions[0].BasedOn)
	}
}

func TestSuggestTagsTextSimilarity(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	target := makeItem(st, "golang concurrency patterns", "https://a.com/target", "article", nil)
	makeItem(st, "golang concurrency best practices", "https://b.com/a", "book", []string{"go"})
	makeItem(st, "golang concurrency advanced guide", "https://c.com/b", "movie", []string{"go"})

	result, err := st.SuggestTags(ctx, target)
	if err != nil {
		t.Fatalf("SuggestTags: %v", err)
	}
	suggestions := result.Suggestions
	if len(suggestions) != 1 || suggestions[0].Name != "go" {
		t.Fatalf("suggestions = %+v, want [go]", suggestions)
	}
}

// TestSuggestTagsHostCaseInsensitive pins the host signal against a URL whose
// host is stored with uppercase letters.
//
// The host patterns are lowercase, SQLite's LIKE ignores case but Postgres's
// does not, so the query has to lowercase the url column itself. Without that
// the host signal silently stops working on Postgres.
func TestSuggestTagsHostCaseInsensitive(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	makeItem(st, "target", "https://example.com/target", "video", nil)
	makeItem(st, "upper", "https://YouTube.com/a", "video", []string{"yt"})
	makeItem(st, "lower", "https://youtube.com/b", "video", []string{"yt"})

	result, err := st.SuggestTags(ctx, makeItem(st, "t2", "https://example.com/t2", "video", nil))
	if err != nil {
		t.Fatalf("SuggestTags: %v", err)
	}
	// The uppercase-host item must be found too, so the tag is supported by 2.
	var yt *model.TagSuggestion
	for i := range result.Suggestions {
		if result.Suggestions[i].Name == "yt" {
			yt = &result.Suggestions[i]
		}
	}
	if yt == nil {
		t.Fatalf("suggestions = %+v, want yt", result.Suggestions)
	}
	if yt.BasedOn != 2 {
		t.Errorf("based_on = %d, want 2 (the uppercase host must count too)", yt.BasedOn)
	}
}

// TestSuggestTagsHostWithoutPath pins the host signal for a URL that has no
// path at all ("https://youtube.com"). The wildcard form of the pattern
// ("https://youtube.com/%") does not match it, so the exact form has to.
func TestSuggestTagsHostWithoutPath(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	target := makeItem(st, "target", "https://example.com/target", "video", nil)
	makeItem(st, "nopath", "https://youtube.com", "video", []string{"yt"})
	makeItem(st, "other", "https://youtube.com/x", "video", []string{"yt"})

	result, err := st.SuggestTags(ctx, target)
	if err != nil {
		t.Fatalf("SuggestTags: %v", err)
	}
	if len(result.Suggestions) != 1 || result.Suggestions[0].Name != "yt" {
		t.Fatalf("suggestions = %+v, want [yt]", result.Suggestions)
	}
	if result.Suggestions[0].BasedOn != 2 {
		t.Errorf("based_on = %d, want 2", result.Suggestions[0].BasedOn)
	}
}

// TestCountItemsByTagEmptyAndUnknown covers the two "nothing matches" cases:
// an item with no tags, and a tag name that was never created. Neither is an
// error, both count zero.
func TestCountItemsByTagEmptyAndUnknown(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	if got, err := st.CountItemsByTag(ctx, "inbox"); err != nil {
		t.Fatalf("CountItemsByTag on empty database: %v", err)
	} else if got != 0 {
		t.Fatalf("count on empty database = %d, want 0", got)
	}

	untagged := sampleItem("untagged")
	if err := st.CreateItem(ctx, untagged); err != nil {
		t.Fatalf("create untagged item: %v", err)
	}
	if got, err := st.CountItemsByTag(ctx, "inbox"); err != nil {
		t.Fatalf("CountItemsByTag untagged item: %v", err)
	} else if got != 0 {
		t.Fatalf("count for item without tags = %d, want 0", got)
	}

	if got, err := st.CountItemsByTag(ctx, "never-created"); err != nil {
		t.Fatalf("CountItemsByTag unknown tag: %v", err)
	} else if got != 0 {
		t.Fatalf("count for unknown tag = %d, want 0", got)
	}
}

func TestCountItemsByTagCountsItems(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	for _, tc := range []struct {
		title string
		tags  []string
	}{
		{"first", []string{"inbox"}},
		{"second", []string{"inbox", "later"}},
		{"third", []string{"archive"}},
	} {
		item := sampleItem(tc.title)
		item.Tags = tc.tags
		if err := st.CreateItem(ctx, item); err != nil {
			t.Fatalf("create item %q: %v", tc.title, err)
		}
	}

	if got, err := st.CountItemsByTag(ctx, "inbox"); err != nil {
		t.Fatalf("CountItemsByTag: %v", err)
	} else if got != 2 {
		t.Fatalf("count = %d, want 2", got)
	}
}

func TestCountItemsByTagFollowsTagRemoval(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	a := sampleItem("a")
	a.Tags = []string{"inbox"}
	if err := st.CreateItem(ctx, a); err != nil {
		t.Fatalf("create item a: %v", err)
	}
	b := sampleItem("b")
	b.Tags = []string{"inbox"}
	if err := st.CreateItem(ctx, b); err != nil {
		t.Fatalf("create item b: %v", err)
	}

	if got, err := st.CountItemsByTag(ctx, "inbox"); err != nil {
		t.Fatalf("CountItemsByTag before removal: %v", err)
	} else if got != 2 {
		t.Fatalf("count before removal = %d, want 2", got)
	}

	a.Tags = nil
	a.UpdatedAt = ""
	if err := st.UpdateItem(ctx, a); err != nil {
		t.Fatalf("update item a: %v", err)
	}

	if got, err := st.CountItemsByTag(ctx, "inbox"); err != nil {
		t.Fatalf("CountItemsByTag after removal: %v", err)
	} else if got != 1 {
		t.Fatalf("count after removal = %d, want 1", got)
	}
}

// TestCountItemsByTagNormalizesTagName pins the same normalization the list
// filter applies: tags are stored lowercase, and the query is normalized too.
func TestCountItemsByTagNormalizesTagName(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	mixed := sampleItem("mixed")
	mixed.Tags = []string{"Inbox"}
	if err := st.CreateItem(ctx, mixed); err != nil {
		t.Fatalf("create item with mixed-case tag: %v", err)
	}

	if got, err := st.CountItemsByTag(ctx, "inbox"); err != nil {
		t.Fatalf("CountItemsByTag lower query: %v", err)
	} else if got != 1 {
		t.Fatalf("count for lower query = %d, want 1", got)
	}
	if got, err := st.CountItemsByTag(ctx, "  INBOX  "); err != nil {
		t.Fatalf("CountItemsByTag upper query: %v", err)
	} else if got != 1 {
		t.Fatalf("count for upper query = %d, want 1", got)
	}
}

// createdOf reads an item back and returns the creation time the store
// persisted for it, which is what NewestItemByTag reports.
func createdOf(t *testing.T, st *sqlstore.SQLStore, id string) string {
	t.Helper()
	item, err := st.GetItem(context.Background(), id)
	if err != nil {
		t.Fatalf("get item %q: %v", id, err)
	}
	if item.CreatedAt == "" {
		t.Fatalf("item %q has an empty created_at", id)
	}
	return item.CreatedAt
}

// TestNewestItemByTagEmptyDatabase pins the "nothing carries the tag" answer for
// an empty database: an empty string, not an error and not a zero timestamp.
func TestNewestItemByTagEmptyDatabase(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	got, err := st.NewestItemByTag(ctx, "inbox")
	if err != nil {
		t.Fatalf("NewestItemByTag on empty database: %v", err)
	}
	if got != "" {
		t.Fatalf("newest on empty database = %q, want %q", got, "")
	}
}

// TestNewestItemByTagUntaggedAndUnknown covers the two ways a tag can match no
// item: the item exists but carries no tags, and the tag name was never used.
func TestNewestItemByTagUntaggedAndUnknown(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	untagged := sampleItem("untagged")
	if err := st.CreateItem(ctx, untagged); err != nil {
		t.Fatalf("create untagged item: %v", err)
	}
	if got, err := st.NewestItemByTag(ctx, "inbox"); err != nil {
		t.Fatalf("NewestItemByTag untagged item: %v", err)
	} else if got != "" {
		t.Fatalf("newest for item without tags = %q, want %q", got, "")
	}

	if got, err := st.NewestItemByTag(ctx, "never-created"); err != nil {
		t.Fatalf("NewestItemByTag unknown tag: %v", err)
	} else if got != "" {
		t.Fatalf("newest for unknown tag = %q, want %q", got, "")
	}
}

// TestNewestItemByTagReturnsCreationTime pins the value itself: the item's own
// created_at, which the store stamped at insert time.
func TestNewestItemByTagReturnsCreationTime(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	item := sampleItem("solo")
	item.Tags = []string{"inbox"}
	if err := st.CreateItem(ctx, item); err != nil {
		t.Fatalf("create item: %v", err)
	}

	want := createdOf(t, st, item.ID)
	got, err := st.NewestItemByTag(ctx, "inbox")
	if err != nil {
		t.Fatalf("NewestItemByTag: %v", err)
	}
	if got != want {
		t.Fatalf("newest = %q, want the item's created_at %q", got, want)
	}
}

// TestNewestItemByTagReturnsNewestNotOldest is the notifier's core question:
// when several items carry the tag, the answer is the newest creation time.
func TestNewestItemByTagReturnsNewestNotOldest(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	older := sampleItem("older")
	older.Tags = []string{"inbox"}
	if err := st.CreateItem(ctx, older); err != nil {
		t.Fatalf("create older item: %v", err)
	}
	// The store stamps created_at from the wall clock, so the timestamps only
	// differ if the two inserts are not in the same instant.
	time.Sleep(2 * time.Millisecond)

	newer := sampleItem("newer")
	newer.Tags = []string{"inbox"}
	if err := st.CreateItem(ctx, newer); err != nil {
		t.Fatalf("create newer item: %v", err)
	}

	olderAt := createdOf(t, st, older.ID)
	newerAt := createdOf(t, st, newer.ID)
	if newerAt == olderAt {
		t.Fatalf("both items share created_at %q; the test needs distinct timestamps", newerAt)
	}

	got, err := st.NewestItemByTag(ctx, "inbox")
	if err != nil {
		t.Fatalf("NewestItemByTag: %v", err)
	}
	if got != newerAt {
		t.Fatalf("newest = %q, want the later item's created_at %q", got, newerAt)
	}
	if got == olderAt {
		t.Fatalf("newest = %q, which is the older item; want the newest", got)
	}
}

// TestNewestItemByTagFollowsTagRemoval is the case the notifier depends on: when
// the newest item loses the tag, the answer must fall back to the previous
// item, not stay pinned to the one that no longer carries it.
func TestNewestItemByTagFollowsTagRemoval(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	previous := sampleItem("previous")
	previous.Tags = []string{"inbox"}
	if err := st.CreateItem(ctx, previous); err != nil {
		t.Fatalf("create previous item: %v", err)
	}
	time.Sleep(2 * time.Millisecond)

	newest := sampleItem("newest")
	newest.Tags = []string{"inbox"}
	if err := st.CreateItem(ctx, newest); err != nil {
		t.Fatalf("create newest item: %v", err)
	}

	previousAt := createdOf(t, st, previous.ID)
	newestAt := createdOf(t, st, newest.ID)
	if got, err := st.NewestItemByTag(ctx, "inbox"); err != nil {
		t.Fatalf("NewestItemByTag before removal: %v", err)
	} else if got != newestAt {
		t.Fatalf("newest before removal = %q, want %q", got, newestAt)
	}

	// UpdateItem replaces the whole tag set, so nil clears the tag; a cleared
	// updated_at makes the store stamp a fresh one, as the handlers do.
	newest.Tags = nil
	newest.UpdatedAt = ""
	if err := st.UpdateItem(ctx, newest); err != nil {
		t.Fatalf("update newest item: %v", err)
	}

	got, err := st.NewestItemByTag(ctx, "inbox")
	if err != nil {
		t.Fatalf("NewestItemByTag after removal: %v", err)
	}
	if got != previousAt {
		t.Fatalf("newest after removal = %q, want the previous item's created_at %q", got, previousAt)
	}
}

// TestNewestItemByTagNormalizesTagName mirrors
// TestCountItemsByTagNormalizesTagName: tags are stored lowercase and the query
// name is normalized the same way, so mixed case and surrounding spaces match.
func TestNewestItemByTagNormalizesTagName(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	mixed := sampleItem("mixed")
	mixed.Tags = []string{"InBox"}
	if err := st.CreateItem(ctx, mixed); err != nil {
		t.Fatalf("create item with mixed-case tag: %v", err)
	}
	want := createdOf(t, st, mixed.ID)

	if got, err := st.NewestItemByTag(ctx, "inbox"); err != nil {
		t.Fatalf("NewestItemByTag lower query: %v", err)
	} else if got != want {
		t.Fatalf("newest for lower query = %q, want %q", got, want)
	}
	if got, err := st.NewestItemByTag(ctx, "  INBOX  "); err != nil {
		t.Fatalf("NewestItemByTag upper query: %v", err)
	} else if got != want {
		t.Fatalf("newest for upper query = %q, want %q", got, want)
	}
}

// newFeedStore opens a migrated SQLite database and hands back both the store
// and the connection, so tests that care about the rows themselves (rather than
// only what the store reports) can query them directly.
func newFeedStore(t *testing.T) (*sqlstore.SQLStore, *sql.DB) {
	t.Helper()
	db, err := sqlite.Open(filepath.Join(tempDir(t), "feeds.db"))
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	if err := store.Migrate(context.Background(), db, store.SQLite, nil); err != nil {
		_ = db.Close()
		t.Fatalf("migrate: %v", err)
	}
	st := sqlstore.New(db, store.SQLite)
	t.Cleanup(func() { _ = st.Close() })
	return st, db
}

// TestFeedsMigrationObjectsExist pins the objects migration 0004 creates: both
// tables and the URL index the global dedupe lookup relies on.
func TestFeedsMigrationObjectsExist(t *testing.T) {
	db, err := sqlite.Open(filepath.Join(tempDir(t), "feeds-migration.db"))
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()
	if err := store.Migrate(context.Background(), db, store.SQLite, nil); err != nil {
		t.Fatalf("migrate: %v", err)
	}

	for _, tc := range []struct {
		kind string
		name string
		// tbl is only meaningful for indexes; empty for tables.
		tbl string
	}{
		{"table", "feeds", ""},
		{"table", "feed_items", ""},
		{"index", "idx_feed_items_url", "feed_items"},
	} {
		query := "SELECT name FROM sqlite_master WHERE type = ? AND name = ?"
		args := []any{tc.kind, tc.name}
		if tc.tbl != "" {
			query += " AND tbl_name = ?"
			args = append(args, tc.tbl)
		}
		var name string
		err := db.QueryRow(query, args...).Scan(&name)
		if err != nil && err != sql.ErrNoRows {
			t.Fatalf("look up %s %q: %v", tc.kind, tc.name, err)
		}
		if err == sql.ErrNoRows {
			t.Fatalf("%s %q is missing", tc.kind, tc.name)
		}
	}
}

// TestCreateFeedDefaults pins the values the store fills in for a brand-new
// subscription: identity, timestamps and a usable (non-nil) tag list.
func TestCreateFeedDefaults(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	feed := &model.Feed{URL: "https://example.com/feed.xml"}
	if err := st.CreateFeed(ctx, feed); err != nil {
		t.Fatalf("create feed: %v", err)
	}
	if feed.ID == "" {
		t.Fatal("create feed left the ID empty")
	}
	if feed.CreatedAt == "" || feed.UpdatedAt == "" {
		t.Fatalf("create feed left timestamps empty: created=%q updated=%q", feed.CreatedAt, feed.UpdatedAt)
	}
	if feed.Tags == nil {
		t.Fatal("create feed left tags nil")
	}

	read, err := st.GetFeed(ctx, feed.ID)
	if err != nil {
		t.Fatalf("get feed: %v", err)
	}
	if read.URL != feed.URL {
		t.Fatalf("url = %q, want %q", read.URL, feed.URL)
	}
	if read.Tags == nil {
		t.Fatal("stored tags are nil, want an empty slice")
	}
	if len(read.Tags) != 0 {
		t.Fatalf("tags = %v, want empty", read.Tags)
	}
	if read.EntryCount != 0 {
		t.Fatalf("entry_count = %d, want 0", read.EntryCount)
	}
	if read.LastFetchedAt != nil {
		t.Fatalf("last_fetched_at = %v, want nil", read.LastFetchedAt)
	}
	if read.MediaType != "" {
		t.Fatalf("media_type = %q, want an empty value that keeps per-entry inference", read.MediaType)
	}
}

// TestFeedMediaTypeRoundTrip covers the whole feed path for the optional media
// type: create, get, list and update. An empty value must survive unchanged so
// the poller keeps inferring each entry.
func TestFeedMediaTypeRoundTrip(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	feed := &model.Feed{URL: "https://example.com/feed.xml", MediaType: "podcast"}
	if err := st.CreateFeed(ctx, feed); err != nil {
		t.Fatalf("create feed: %v", err)
	}

	read, err := st.GetFeed(ctx, feed.ID)
	if err != nil {
		t.Fatalf("get feed: %v", err)
	}
	if read.MediaType != "podcast" {
		t.Fatalf("media_type = %q after create, want podcast", read.MediaType)
	}

	feeds, err := st.ListFeeds(ctx)
	if err != nil {
		t.Fatalf("list feeds: %v", err)
	}
	if len(feeds) != 1 || feeds[0].MediaType != "podcast" {
		t.Fatalf("list feeds media_type = %#v, want podcast", feeds)
	}

	feed.MediaType = "article"
	if err := st.UpdateFeed(ctx, feed); err != nil {
		t.Fatalf("update feed: %v", err)
	}
	if read, err = st.GetFeed(ctx, feed.ID); err != nil {
		t.Fatalf("get feed after update: %v", err)
	}
	if read.MediaType != "article" {
		t.Fatalf("media_type = %q after update, want article", read.MediaType)
	}

	// Clearing the type returns to inference; it must not fall back to "other".
	feed.MediaType = ""
	if err := st.UpdateFeed(ctx, feed); err != nil {
		t.Fatalf("update feed to auto: %v", err)
	}
	if read, err = st.GetFeed(ctx, feed.ID); err != nil {
		t.Fatalf("get feed after clearing: %v", err)
	}
	if read.MediaType != "" {
		t.Fatalf("media_type = %q after clearing, want empty", read.MediaType)
	}
}

// TestCreateFeedDuplicateURL is the handler's 409: a second subscription for a
// URL that is already subscribed must surface as store.ErrDuplicate.
func TestCreateFeedDuplicateURL(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	first := &model.Feed{URL: "https://example.com/feed.xml"}
	if err := st.CreateFeed(ctx, first); err != nil {
		t.Fatalf("create first feed: %v", err)
	}

	second := &model.Feed{URL: "https://example.com/feed.xml"}
	err := st.CreateFeed(ctx, second)
	if err == nil {
		t.Fatal("second create with the same URL succeeded, want ErrDuplicate")
	}
	if !errors.Is(err, store.ErrDuplicate) {
		t.Fatalf("error = %v, want store.ErrDuplicate", err)
	}
}

// TestGetFeedMissing covers both lookup paths for a row that does not exist.
func TestGetFeedMissing(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	if _, err := st.GetFeed(ctx, "nope"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("GetFeed error = %v, want store.ErrNotFound", err)
	}
	if _, err := st.GetFeedByURL(ctx, "https://example.com/nope.xml"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("GetFeedByURL error = %v, want store.ErrNotFound", err)
	}
}

// TestGetFeedByURL finds the subscription by its URL, which is how the poller
// and the duplicate check look a feed up.
func TestGetFeedByURL(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	feed := &model.Feed{URL: "https://example.com/feed.xml", Title: "Example"}
	if err := st.CreateFeed(ctx, feed); err != nil {
		t.Fatalf("create feed: %v", err)
	}

	read, err := st.GetFeedByURL(ctx, feed.URL)
	if err != nil {
		t.Fatalf("get feed by url: %v", err)
	}
	if read.ID != feed.ID {
		t.Fatalf("id = %q, want %q", read.ID, feed.ID)
	}
}

// TestListFeedsOrdering pins the display order: title first, then URL as the
// tie-breaker, so feeds with the same title never swap between renders.
func TestListFeedsOrdering(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	for _, feed := range []*model.Feed{
		{URL: "https://example.com/zeta.xml", Title: "zeta"},
		{URL: "https://example.com/b.xml", Title: "same"},
		{URL: "https://example.com/a.xml", Title: "same"},
		{URL: "https://example.com/alpha.xml", Title: "alpha"},
	} {
		if err := st.CreateFeed(ctx, feed); err != nil {
			t.Fatalf("create feed %q: %v", feed.URL, err)
		}
	}

	feeds, err := st.ListFeeds(ctx)
	if err != nil {
		t.Fatalf("list feeds: %v", err)
	}
	want := []string{"alpha", "same", "same", "zeta"}
	if len(feeds) != len(want) {
		t.Fatalf("len(feeds) = %d, want %d", len(feeds), len(want))
	}
	for i := range want {
		if feeds[i].Title != want[i] {
			t.Fatalf("feeds[%d].Title = %q, want %q", i, feeds[i].Title, want[i])
		}
	}
	if feeds[1].URL != "https://example.com/a.xml" {
		t.Fatalf("same-title feeds out of URL order: %q then %q", feeds[1].URL, feeds[2].URL)
	}

	// The empty database is not an error and not a nil slice.
	empty := newSyncStore(t)
	none, err := empty.ListFeeds(ctx)
	if err != nil {
		t.Fatalf("list feeds on empty database: %v", err)
	}
	if none == nil {
		t.Fatal("list feeds returned nil, want an empty slice")
	}
	if len(none) != 0 {
		t.Fatalf("feeds on empty database = %v, want empty", none)
	}
}

// TestUpdateFeedReplacesFields covers the three editable fields. Tags move as a
// set, so replacing them must drop the old ones rather than merge.
func TestUpdateFeedReplacesFields(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	feed := &model.Feed{
		URL:          "https://example.com/feed.xml",
		Title:        "Old title",
		Tags:         []string{"old"},
		IntervalSecs: 3600,
	}
	if err := st.CreateFeed(ctx, feed); err != nil {
		t.Fatalf("create feed: %v", err)
	}

	feed.Title = "New title"
	feed.Tags = []string{"news", "tech"}
	feed.IntervalSecs = 900
	if err := st.UpdateFeed(ctx, feed); err != nil {
		t.Fatalf("update feed: %v", err)
	}

	read, err := st.GetFeed(ctx, feed.ID)
	if err != nil {
		t.Fatalf("get feed: %v", err)
	}
	if read.Title != "New title" {
		t.Errorf("title = %q, want %q", read.Title, "New title")
	}
	if read.IntervalSecs != 900 {
		t.Errorf("interval_seconds = %d, want 900", read.IntervalSecs)
	}
	if len(read.Tags) != 2 || read.Tags[0] != "news" || read.Tags[1] != "tech" {
		t.Errorf("tags = %v, want [news tech]", read.Tags)
	}

	// Clearing the tags stores an empty list, never nil.
	feed.Tags = nil
	if err := st.UpdateFeed(ctx, feed); err != nil {
		t.Fatalf("update feed without tags: %v", err)
	}
	if read, err = st.GetFeed(ctx, feed.ID); err != nil {
		t.Fatalf("get feed after tag clear: %v", err)
	}
	if read.Tags == nil || len(read.Tags) != 0 {
		t.Fatalf("tags = %v, want an empty slice", read.Tags)
	}

	// A missing row is not silently ignored.
	if err := st.UpdateFeed(ctx, &model.Feed{ID: "nope"}); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("UpdateFeed on missing row = %v, want store.ErrNotFound", err)
	}
}

// TestRecordFeedFetch pins the poll bookkeeping: validators and the fetch time
// land together, and a successful fetch clears the last error.
func TestRecordFeedFetch(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	feed := &model.Feed{URL: "https://example.com/feed.xml"}
	if err := st.CreateFeed(ctx, feed); err != nil {
		t.Fatalf("create feed: %v", err)
	}

	fetchedAt := "2026-11-30T10:00:00.000000001Z"
	if err := st.RecordFeedFetch(ctx, feed.ID, `"etag-1"`, "Mon, 30 Nov 2026 10:00:00 GMT", fetchedAt, ""); err != nil {
		t.Fatalf("record feed fetch: %v", err)
	}

	read, err := st.GetFeed(ctx, feed.ID)
	if err != nil {
		t.Fatalf("get feed: %v", err)
	}
	if read.ETag != `"etag-1"` {
		t.Errorf("etag = %q", read.ETag)
	}
	if read.LastModified != "Mon, 30 Nov 2026 10:00:00 GMT" {
		t.Errorf("last_modified = %q", read.LastModified)
	}
	if read.LastFetchedAt == nil || *read.LastFetchedAt != fetchedAt {
		t.Errorf("last_fetched_at = %v, want %q", read.LastFetchedAt, fetchedAt)
	}
	if read.LastError != "" {
		t.Errorf("last_error = %q, want empty", read.LastError)
	}

	// A failure keeps whatever validators the caller passes (the poller
	// preserves the old ones) and records the message.
	if err := st.RecordFeedFetch(ctx, feed.ID, `"etag-1"`, "Mon, 30 Nov 2026 10:00:00 GMT", fetchedAt, "boom"); err != nil {
		t.Fatalf("record failed fetch: %v", err)
	}
	if read, err = st.GetFeed(ctx, feed.ID); err != nil {
		t.Fatalf("get feed after failure: %v", err)
	}
	if read.LastError != "boom" {
		t.Fatalf("last_error = %q, want boom", read.LastError)
	}

	// The next success must clear it, or the UI keeps showing a stale failure.
	if err := st.RecordFeedFetch(ctx, feed.ID, "", "", fetchedAt, ""); err != nil {
		t.Fatalf("record recovery: %v", err)
	}
	if read, err = st.GetFeed(ctx, feed.ID); err != nil {
		t.Fatalf("get feed after recovery: %v", err)
	}
	if read.LastError != "" {
		t.Fatalf("last_error = %q, want empty after a successful fetch", read.LastError)
	}
}

// TestSeenFeedEntries covers the first-fetch backfill check: an empty batch is
// fine, unseen GUIDs are absent from the answer and seen ones are present.
func TestSeenFeedEntries(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	feed := &model.Feed{URL: "https://example.com/feed.xml"}
	if err := st.CreateFeed(ctx, feed); err != nil {
		t.Fatalf("create feed: %v", err)
	}

	seen, err := st.SeenFeedEntries(ctx, feed.ID, map[string]string{})
	if err != nil {
		t.Fatalf("SeenFeedEntries with no guids: %v", err)
	}
	if len(seen) != 0 {
		t.Fatalf("seen = %v, want empty", seen)
	}

	batch := map[string]string{
		"guid-1": "https://example.com/1",
		"guid-2": "https://example.com/2",
	}
	if seen, err = st.SeenFeedEntries(ctx, feed.ID, batch); err != nil {
		t.Fatalf("SeenFeedEntries before marking: %v", err)
	}
	if len(seen) != 0 {
		t.Fatalf("seen = %v, want empty before anything was marked", seen)
	}

	if err := st.MarkFeedEntrySeen(ctx, feed.ID, "guid-1", "item-1", batch["guid-1"]); err != nil {
		t.Fatalf("mark entry seen: %v", err)
	}

	if seen, err = st.SeenFeedEntries(ctx, feed.ID, batch); err != nil {
		t.Fatalf("SeenFeedEntries after marking: %v", err)
	}
	if len(seen) != 1 || !seen["guid-1"] {
		t.Fatalf("seen = %v, want only guid-1", seen)
	}

	// A GUID seen under another feed is not seen for this one.
	other := &model.Feed{URL: "https://example.com/other.xml"}
	if err := st.CreateFeed(ctx, other); err != nil {
		t.Fatalf("create other feed: %v", err)
	}
	if seen, err = st.SeenFeedEntries(ctx, other.ID, batch); err != nil {
		t.Fatalf("SeenFeedEntries for other feed: %v", err)
	}
	if len(seen) != 0 {
		t.Fatalf("seen = %v for a different feed, want empty", seen)
	}
}

// TestMarkFeedEntrySeenIsIdempotent is the poller's retry safety net: replaying
// the same entry must not fail, must not duplicate the row and must not inflate
// the feed's entry count.
func TestMarkFeedEntrySeenIsIdempotent(t *testing.T) {
	ctx := context.Background()
	st, db := newFeedStore(t)

	feed := &model.Feed{URL: "https://example.com/feed.xml"}
	if err := st.CreateFeed(ctx, feed); err != nil {
		t.Fatalf("create feed: %v", err)
	}

	if err := st.MarkFeedEntrySeen(ctx, feed.ID, "guid-1", "item-1", "https://example.com/1"); err != nil {
		t.Fatalf("first mark: %v", err)
	}
	if err := st.MarkFeedEntrySeen(ctx, feed.ID, "guid-1", "item-1", "https://example.com/1"); err != nil {
		t.Fatalf("second mark: %v", err)
	}
	// A later poll that turns the same GUID into a different item updates the
	// row in place; it is still one row and still one entry.
	if err := st.MarkFeedEntrySeen(ctx, feed.ID, "guid-1", "item-2", "https://example.com/1b"); err != nil {
		t.Fatalf("third mark with new item: %v", err)
	}

	var rows int
	if err := db.QueryRow("SELECT COUNT(*) FROM feed_items WHERE feed_id = ?", feed.ID).Scan(&rows); err != nil {
		t.Fatalf("count feed_items: %v", err)
	}
	if rows != 1 {
		t.Fatalf("feed_items rows = %d, want 1", rows)
	}

	var itemID, entryURL string
	if err := db.QueryRow(
		"SELECT item_id, url FROM feed_items WHERE feed_id = ? AND guid = ?", feed.ID, "guid-1",
	).Scan(&itemID, &entryURL); err != nil {
		t.Fatalf("read feed_item: %v", err)
	}
	if itemID != "item-2" || entryURL != "https://example.com/1b" {
		t.Fatalf("feed_item = (%q, %q), want the latest mark", itemID, entryURL)
	}

	read, err := st.GetFeed(ctx, feed.ID)
	if err != nil {
		t.Fatalf("get feed: %v", err)
	}
	if read.EntryCount != 1 {
		t.Fatalf("entry_count = %d, want 1", read.EntryCount)
	}

	// A genuinely new GUID for the same feed still counts.
	if err := st.MarkFeedEntrySeen(ctx, feed.ID, "guid-2", "item-3", "https://example.com/2"); err != nil {
		t.Fatalf("mark second entry: %v", err)
	}
	if read, err = st.GetFeed(ctx, feed.ID); err != nil {
		t.Fatalf("get feed after second entry: %v", err)
	}
	if read.EntryCount != 2 {
		t.Fatalf("entry_count = %d, want 2", read.EntryCount)
	}
}

// TestItemExistsByURL pins the global dedupe question.
func TestItemExistsByURL(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	if exists, err := st.ItemExistsByURL(ctx, "https://example.com/missing"); err != nil {
		t.Fatalf("ItemExistsByURL on empty database: %v", err)
	} else if exists {
		t.Fatal("ItemExistsByURL reported a missing item as present")
	}

	item := sampleItem("dedupe")
	item.URL = "https://example.com/already-here"
	if err := st.CreateItem(ctx, item); err != nil {
		t.Fatalf("create item: %v", err)
	}

	if exists, err := st.ItemExistsByURL(ctx, "https://example.com/already-here"); err != nil {
		t.Fatalf("ItemExistsByURL for existing item: %v", err)
	} else if !exists {
		t.Fatal("ItemExistsByURL did not find the item it just saved")
	}
	if exists, err := st.ItemExistsByURL(ctx, "https://example.com/somewhere-else"); err != nil {
		t.Fatalf("ItemExistsByURL for other url: %v", err)
	} else if exists {
		t.Fatal("ItemExistsByURL matched a different URL")
	}
}

// TestDeleteFeed reports whether a row existed and, on success, removes the
// subscription.
func TestDeleteFeed(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	feed := &model.Feed{URL: "https://example.com/feed.xml"}
	if err := st.CreateFeed(ctx, feed); err != nil {
		t.Fatalf("create feed: %v", err)
	}

	removed, err := st.DeleteFeed(ctx, feed.ID)
	if err != nil || !removed {
		t.Fatalf("delete feed: removed=%v err=%v", removed, err)
	}
	if _, err := st.GetFeed(ctx, feed.ID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("GetFeed after delete = %v, want store.ErrNotFound", err)
	}

	removed, err = st.DeleteFeed(ctx, feed.ID)
	if err != nil || removed {
		t.Fatalf("delete missing feed: removed=%v err=%v, want false, nil", removed, err)
	}
}

// queueItem creates an item for a queue test and returns it.
func queueItem(t *testing.T, st *sqlstore.SQLStore, title string, tags []string) *model.Item {
	t.Helper()
	item := &model.Item{
		Title:     title,
		URL:       "https://example.com/" + title,
		MediaType: "article",
		Tags:      tags,
	}
	if err := st.CreateItem(context.Background(), item); err != nil {
		t.Fatalf("create item %q: %v", title, err)
	}
	return item
}

// TestQueueEntriesMigrationObjectsExist pins the objects migration 0005
// creates: the table, the unique item index and the position index.
func TestQueueEntriesMigrationObjectsExist(t *testing.T) {
	db, err := sqlite.Open(filepath.Join(tempDir(t), "queue-migration.db"))
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	defer db.Close()
	if err := store.Migrate(context.Background(), db, store.SQLite, nil); err != nil {
		t.Fatalf("migrate: %v", err)
	}

	for _, tc := range []struct {
		kind string
		name string
		// tbl is only meaningful for indexes; empty for tables.
		tbl string
	}{
		{"table", "queue_entries", ""},
		{"index", "idx_queue_entries_item", "queue_entries"},
		{"index", "idx_queue_entries_position", "queue_entries"},
	} {
		query := "SELECT name FROM sqlite_master WHERE type = ? AND name = ?"
		args := []any{tc.kind, tc.name}
		if tc.tbl != "" {
			query += " AND tbl_name = ?"
			args = append(args, tc.tbl)
		}
		var name string
		err := db.QueryRow(query, args...).Scan(&name)
		if err != nil && err != sql.ErrNoRows {
			t.Fatalf("look up %s %q: %v", tc.kind, tc.name, err)
		}
		if err == sql.ErrNoRows {
			t.Fatalf("%s %q is missing", tc.kind, tc.name)
		}
	}
}

// TestCreateQueueEntryAppendsToEnd covers the happy path: each new entry goes
// after the previous one, carries its item and tags, and reports its position.
func TestCreateQueueEntryAppendsToEnd(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	first := queueItem(t, st, "first", []string{"sci-fi"})
	second := queueItem(t, st, "second", nil)

	firstEntry, err := st.CreateQueueEntry(ctx, first.ID)
	if err != nil {
		t.Fatalf("create first queue entry: %v", err)
	}
	if firstEntry.Position != 0 {
		t.Fatalf("first position = %d, want 0", firstEntry.Position)
	}
	if firstEntry.ConsumedAt != nil {
		t.Fatalf("new entry consumed_at = %v, want nil", firstEntry.ConsumedAt)
	}
	if firstEntry.AddedAt == "" || firstEntry.UpdatedAt == "" {
		t.Fatalf("timestamps empty: added=%q updated=%q", firstEntry.AddedAt, firstEntry.UpdatedAt)
	}
	if firstEntry.Item == nil || firstEntry.Item.ID != first.ID {
		t.Fatalf("entry item = %+v, want item %q", firstEntry.Item, first.ID)
	}
	if len(firstEntry.Item.Tags) != 1 || firstEntry.Item.Tags[0] != "sci-fi" {
		t.Fatalf("entry item tags = %v, want [sci-fi]", firstEntry.Item.Tags)
	}

	secondEntry, err := st.CreateQueueEntry(ctx, second.ID)
	if err != nil {
		t.Fatalf("create second queue entry: %v", err)
	}
	if secondEntry.Position != 1 {
		t.Fatalf("second position = %d, want 1", secondEntry.Position)
	}

	entries, err := st.ListQueueEntries(ctx, false)
	if err != nil {
		t.Fatalf("list queue: %v", err)
	}
	if len(entries) != 2 {
		t.Fatalf("entries = %d, want 2", len(entries))
	}
	if entries[0].ID != firstEntry.ID || entries[0].Position != 0 {
		t.Fatalf("entries[0] = %+v, want first entry at position 0", entries[0])
	}
	if entries[1].ID != secondEntry.ID || entries[1].Position != 1 {
		t.Fatalf("entries[1] = %+v, want second entry at position 1", entries[1])
	}
	if entries[1].Item == nil || entries[1].Item.Title != "second" {
		t.Fatalf("entries[1].Item = %+v, want the second item", entries[1].Item)
	}
}

// TestCreateQueueEntryDuplicateActive is the conflict case: an item that is
// already waiting in the queue must not get a second row.
func TestCreateQueueEntryDuplicateActive(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	item := queueItem(t, st, "only", nil)
	if _, err := st.CreateQueueEntry(ctx, item.ID); err != nil {
		t.Fatalf("create queue entry: %v", err)
	}
	if _, err := st.CreateQueueEntry(ctx, item.ID); !errors.Is(err, store.ErrDuplicate) {
		t.Fatalf("duplicate create = %v, want store.ErrDuplicate", err)
	}
}

func TestCreateQueueEntryUnknownItem(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	if _, err := st.CreateQueueEntry(ctx, "does-not-exist"); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("create for unknown item = %v, want store.ErrNotFound", err)
	}
}

// TestCreateQueueEntryReactivatesConsumed pins one-row-per-item: re-queueing a
// consumed item reuses its entry, clears consumed_at and moves it to the end.
func TestCreateQueueEntryReactivatesConsumed(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	first := queueItem(t, st, "first", nil)
	second := queueItem(t, st, "second", nil)

	firstEntry, err := st.CreateQueueEntry(ctx, first.ID)
	if err != nil {
		t.Fatalf("create first entry: %v", err)
	}
	if _, err := st.CreateQueueEntry(ctx, second.ID); err != nil {
		t.Fatalf("create second entry: %v", err)
	}
	if _, err := st.ConsumeQueueEntry(ctx, firstEntry.ID); err != nil {
		t.Fatalf("consume first entry: %v", err)
	}

	again, err := st.CreateQueueEntry(ctx, first.ID)
	if err != nil {
		t.Fatalf("re-queue first item: %v", err)
	}
	if again.ID != firstEntry.ID {
		t.Fatalf("re-queued entry id = %q, want the original %q", again.ID, firstEntry.ID)
	}
	if again.ConsumedAt != nil {
		t.Fatalf("reactivated entry consumed_at = %v, want nil", again.ConsumedAt)
	}

	all, err := st.ListQueueEntries(ctx, true)
	if err != nil {
		t.Fatalf("list queue: %v", err)
	}
	if len(all) != 2 {
		t.Fatalf("entries = %d, want 2 (one row per item)", len(all))
	}
	active, err := st.ListQueueEntries(ctx, false)
	if err != nil {
		t.Fatalf("list active queue: %v", err)
	}
	if len(active) != 2 {
		t.Fatalf("active entries = %d, want 2", len(active))
	}
	if active[0].ItemID != second.ID || active[0].Position != 0 {
		t.Fatalf("active[0] = %+v, want the second item at position 0", active[0])
	}
	if active[1].ID != again.ID || active[1].Position != 1 {
		t.Fatalf("active[1] = %+v, want the re-queued entry at the end", active[1])
	}
}

// TestListQueueEntriesActiveThenConsumed checks the ordering contract: active
// entries by position, then history most recently consumed first.
func TestListQueueEntriesActiveThenConsumed(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	items := []*model.Item{
		queueItem(t, st, "a", nil),
		queueItem(t, st, "b", nil),
		queueItem(t, st, "c", nil),
		queueItem(t, st, "d", nil),
	}
	entries := make([]*model.QueueEntry, len(items))
	for i, item := range items {
		entry, err := st.CreateQueueEntry(ctx, item.ID)
		if err != nil {
			t.Fatalf("create entry %d: %v", i, err)
		}
		entries[i] = entry
	}

	if _, err := st.ConsumeQueueEntry(ctx, entries[0].ID); err != nil {
		t.Fatalf("consume a: %v", err)
	}
	time.Sleep(time.Millisecond)
	if _, err := st.ConsumeQueueEntry(ctx, entries[1].ID); err != nil {
		t.Fatalf("consume b: %v", err)
	}

	active, err := st.ListQueueEntries(ctx, false)
	if err != nil {
		t.Fatalf("list active: %v", err)
	}
	if len(active) != 2 || active[0].ItemID != items[2].ID || active[1].ItemID != items[3].ID {
		t.Fatalf("active queue = %+v, want c then d", active)
	}
	for i, entry := range active {
		if entry.Position != i {
			t.Fatalf("active[%d].Position = %d, want %d", i, entry.Position, i)
		}
		if entry.ConsumedAt != nil {
			t.Fatalf("active[%d].ConsumedAt = %v, want nil", i, entry.ConsumedAt)
		}
	}

	all, err := st.ListQueueEntries(ctx, true)
	if err != nil {
		t.Fatalf("list with consumed: %v", err)
	}
	if len(all) != 4 {
		t.Fatalf("entries = %d, want 4", len(all))
	}
	if all[0].ItemID != items[2].ID || all[1].ItemID != items[3].ID {
		t.Fatalf("consumed list does not start with the active entries: %+v", all)
	}
	if all[2].ItemID != items[1].ID || all[3].ItemID != items[0].ID {
		t.Fatalf("consumed history order = %q, %q; want b then a", all[2].ItemID, all[3].ItemID)
	}
	if all[2].ConsumedAt == nil || all[3].ConsumedAt == nil {
		t.Fatal("consumed entries are missing consumed_at")
	}
}

// TestItemQueuedFlagTracksActiveEntry keeps the item-level flag honest at the
// store layer: list and detail agree with the active queue, a consumed entry
// clears it, and the item attached to a history entry is not queued.
func TestItemQueuedFlagTracksActiveEntry(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	queued := queueItem(t, st, "queued", nil)
	idle := queueItem(t, st, "idle", nil)
	entry, err := st.CreateQueueEntry(ctx, queued.ID)
	if err != nil {
		t.Fatalf("create queue entry: %v", err)
	}

	page, err := st.ListItems(ctx, model.ItemFilter{Limit: 10})
	if err != nil {
		t.Fatalf("list items: %v", err)
	}
	flags := make(map[string]bool, len(page.Items))
	for _, item := range page.Items {
		flags[item.ID] = item.Queued
	}
	if !flags[queued.ID] {
		t.Error("ListItems queued flag = false for the enqueued item, want true")
	}
	if flags[idle.ID] {
		t.Error("ListItems queued flag = true for an unqueued item, want false")
	}

	for _, tc := range []struct {
		item *model.Item
		want bool
	}{{queued, true}, {idle, false}} {
		got, err := st.GetItem(ctx, tc.item.ID)
		if err != nil {
			t.Fatalf("get item %q: %v", tc.item.Title, err)
		}
		if got.Queued != tc.want {
			t.Errorf("GetItem(%q).Queued = %v, want %v", tc.item.Title, got.Queued, tc.want)
		}
	}

	active, err := st.ListQueueEntries(ctx, false)
	if err != nil {
		t.Fatalf("list active queue: %v", err)
	}
	if len(active) != 1 || active[0].Item == nil || !active[0].Item.Queued {
		t.Fatalf("active entry item = %+v, want a queued item", active)
	}

	if _, err := st.ConsumeQueueEntry(ctx, entry.ID); err != nil {
		t.Fatalf("consume entry: %v", err)
	}
	got, err := st.GetItem(ctx, queued.ID)
	if err != nil {
		t.Fatalf("get consumed item: %v", err)
	}
	if got.Queued {
		t.Error("GetItem queued = true after consuming, want false")
	}

	all, err := st.ListQueueEntries(ctx, true)
	if err != nil {
		t.Fatalf("list queue with history: %v", err)
	}
	if len(all) != 1 || all[0].ConsumedAt == nil {
		t.Fatalf("queue history = %+v, want the one consumed entry", all)
	}
	if all[0].Item == nil || all[0].Item.Queued {
		t.Errorf("consumed entry item = %+v, want queued=false", all[0].Item)
	}
}

// TestConsumeQueueEntryRenumbers checks that consuming leaves no position gap.
func TestConsumeQueueEntryRenumbers(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	items := []*model.Item{
		queueItem(t, st, "a", nil),
		queueItem(t, st, "b", nil),
		queueItem(t, st, "c", nil),
	}
	entries := make([]*model.QueueEntry, len(items))
	for i, item := range items {
		entry, err := st.CreateQueueEntry(ctx, item.ID)
		if err != nil {
			t.Fatalf("create entry %d: %v", i, err)
		}
		entries[i] = entry
	}

	consumed, err := st.ConsumeQueueEntry(ctx, entries[1].ID)
	if err != nil {
		t.Fatalf("consume middle entry: %v", err)
	}
	if consumed.ConsumedAt == nil {
		t.Fatal("consumed entry has no consumed_at")
	}

	active, err := st.ListQueueEntries(ctx, false)
	if err != nil {
		t.Fatalf("list active: %v", err)
	}
	if len(active) != 2 {
		t.Fatalf("active entries = %d, want 2", len(active))
	}
	if active[0].ID != entries[0].ID || active[0].Position != 0 {
		t.Fatalf("active[0] = %+v, want a at position 0", active[0])
	}
	if active[1].ID != entries[2].ID || active[1].Position != 1 {
		t.Fatalf("active[1] = %+v, want c at position 1", active[1])
	}
}

// TestRestoreQueueEntryAppendsToEnd checks that history re-enters at the back.
func TestRestoreQueueEntryAppendsToEnd(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	items := []*model.Item{
		queueItem(t, st, "a", nil),
		queueItem(t, st, "b", nil),
		queueItem(t, st, "c", nil),
	}
	entries := make([]*model.QueueEntry, len(items))
	for i, item := range items {
		entry, err := st.CreateQueueEntry(ctx, item.ID)
		if err != nil {
			t.Fatalf("create entry %d: %v", i, err)
		}
		entries[i] = entry
	}

	if _, err := st.ConsumeQueueEntry(ctx, entries[1].ID); err != nil {
		t.Fatalf("consume b: %v", err)
	}
	restored, err := st.RestoreQueueEntry(ctx, entries[1].ID)
	if err != nil {
		t.Fatalf("restore b: %v", err)
	}
	if restored.ConsumedAt != nil {
		t.Fatalf("restored entry consumed_at = %v, want nil", restored.ConsumedAt)
	}

	active, err := st.ListQueueEntries(ctx, false)
	if err != nil {
		t.Fatalf("list active: %v", err)
	}
	if len(active) != 3 {
		t.Fatalf("active entries = %d, want 3", len(active))
	}
	want := []string{items[0].ID, items[2].ID, items[1].ID}
	for i, entry := range active {
		if entry.ItemID != want[i] {
			t.Fatalf("active[%d].ItemID = %q, want %q", i, entry.ItemID, want[i])
		}
		if entry.Position != i {
			t.Fatalf("active[%d].Position = %d, want %d", i, entry.Position, i)
		}
	}
}

func TestReorderQueueEntry(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	items := []*model.Item{
		queueItem(t, st, "a", nil),
		queueItem(t, st, "b", nil),
		queueItem(t, st, "c", nil),
	}
	entries := make([]*model.QueueEntry, len(items))
	for i, item := range items {
		entry, err := st.CreateQueueEntry(ctx, item.ID)
		if err != nil {
			t.Fatalf("create entry %d: %v", i, err)
		}
		entries[i] = entry
	}

	assertOrder := func(want []*model.Item) {
		t.Helper()
		active, err := st.ListQueueEntries(ctx, false)
		if err != nil {
			t.Fatalf("list active: %v", err)
		}
		if len(active) != len(want) {
			t.Fatalf("active entries = %d, want %d", len(active), len(want))
		}
		for i, entry := range active {
			if entry.ItemID != want[i].ID {
				t.Fatalf("active[%d].ItemID = %q, want %q", i, entry.ItemID, want[i].ID)
			}
			if entry.Position != i {
				t.Fatalf("active[%d].Position = %d, want %d", i, entry.Position, i)
			}
		}
	}

	moved, err := st.ReorderQueueEntry(ctx, entries[2].ID, 0)
	if err != nil {
		t.Fatalf("reorder c to front: %v", err)
	}
	if moved.Position != 0 {
		t.Fatalf("moved position = %d, want 0", moved.Position)
	}
	assertOrder([]*model.Item{items[2], items[0], items[1]})

	// Beyond the end clamps to the last slot.
	moved, err = st.ReorderQueueEntry(ctx, entries[2].ID, 99)
	if err != nil {
		t.Fatalf("reorder c past the end: %v", err)
	}
	if moved.Position != 2 {
		t.Fatalf("clamped position = %d, want 2", moved.Position)
	}
	assertOrder([]*model.Item{items[0], items[1], items[2]})

	// A negative position clamps to the front.
	moved, err = st.ReorderQueueEntry(ctx, entries[2].ID, -5)
	if err != nil {
		t.Fatalf("reorder c to a negative position: %v", err)
	}
	if moved.Position != 0 {
		t.Fatalf("clamped position = %d, want 0", moved.Position)
	}
	assertOrder([]*model.Item{items[2], items[0], items[1]})
}

// TestReorderConsumedQueueEntryFails checks that history cannot be moved into
// the playing order: that is a caller error, not a missing row.
func TestReorderConsumedQueueEntryFails(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	first := queueItem(t, st, "a", nil)
	queueItem(t, st, "b", nil)
	entry, err := st.CreateQueueEntry(ctx, first.ID)
	if err != nil {
		t.Fatalf("create entry: %v", err)
	}
	if _, err := st.ConsumeQueueEntry(ctx, entry.ID); err != nil {
		t.Fatalf("consume entry: %v", err)
	}

	_, err = st.ReorderQueueEntry(ctx, entry.ID, 0)
	if err == nil {
		t.Fatal("reordering a consumed entry succeeded, want a validation error")
	}
	if errors.Is(err, store.ErrNotFound) {
		t.Fatalf("reordering a consumed entry = %v, want a non-ErrNotFound error", err)
	}
}

func TestDeleteQueueEntry(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	first := queueItem(t, st, "a", nil)
	second := queueItem(t, st, "b", nil)
	firstEntry, err := st.CreateQueueEntry(ctx, first.ID)
	if err != nil {
		t.Fatalf("create first entry: %v", err)
	}
	if _, err := st.CreateQueueEntry(ctx, second.ID); err != nil {
		t.Fatalf("create second entry: %v", err)
	}

	removed, err := st.DeleteQueueEntry(ctx, firstEntry.ID)
	if err != nil || !removed {
		t.Fatalf("delete entry: removed=%v err=%v, want true, nil", removed, err)
	}
	if _, err := st.GetQueueEntry(ctx, firstEntry.ID); !errors.Is(err, store.ErrNotFound) {
		t.Fatalf("GetQueueEntry after delete = %v, want store.ErrNotFound", err)
	}

	active, err := st.ListQueueEntries(ctx, false)
	if err != nil {
		t.Fatalf("list active: %v", err)
	}
	if len(active) != 1 || active[0].ItemID != second.ID || active[0].Position != 0 {
		t.Fatalf("remaining queue = %+v, want the second item renumbered to 0", active)
	}

	removed, err = st.DeleteQueueEntry(ctx, "missing")
	if err != nil || removed {
		t.Fatalf("delete missing entry: removed=%v err=%v, want false, nil", removed, err)
	}
}

// TestQueueChangeTokenMoves is the cross-tab contract for the queue: every
// queue write a reader could notice must move the token.
func TestQueueChangeTokenMoves(t *testing.T) {
	ctx := context.Background()
	st := newSyncStore(t)

	first := queueItem(t, st, "a", nil)
	second := queueItem(t, st, "b", nil)

	current := readToken(t, st)

	entry, err := st.CreateQueueEntry(ctx, first.ID)
	if err != nil {
		t.Fatalf("create entry: %v", err)
	}
	current = assertMoved(t, st, current, "CreateQueueEntry")

	time.Sleep(time.Millisecond)
	if _, err := st.ConsumeQueueEntry(ctx, entry.ID); err != nil {
		t.Fatalf("consume entry: %v", err)
	}
	current = assertMoved(t, st, current, "ConsumeQueueEntry")

	time.Sleep(time.Millisecond)
	if _, err := st.RestoreQueueEntry(ctx, entry.ID); err != nil {
		t.Fatalf("restore entry: %v", err)
	}
	current = assertMoved(t, st, current, "RestoreQueueEntry")

	time.Sleep(time.Millisecond)
	if _, err := st.CreateQueueEntry(ctx, second.ID); err != nil {
		t.Fatalf("create second entry: %v", err)
	}
	current = assertMoved(t, st, current, "CreateQueueEntry (second)")

	time.Sleep(time.Millisecond)
	if _, err := st.ReorderQueueEntry(ctx, entry.ID, 1); err != nil {
		t.Fatalf("reorder entry: %v", err)
	}
	current = assertMoved(t, st, current, "ReorderQueueEntry")

	if _, err := st.DeleteQueueEntry(ctx, entry.ID); err != nil {
		t.Fatalf("delete entry: %v", err)
	}
	assertMoved(t, st, current, "DeleteQueueEntry")
}
