package sqlstore_test

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/media-link/media-link/internal/model"
	"github.com/media-link/media-link/internal/store"
	"github.com/media-link/media-link/internal/store/sqlite"
	"github.com/media-link/media-link/internal/store/sqlstore"
	"github.com/media-link/media-link/migrations"
)

// syncStoreTempDir returns a scratch directory for a test database. It is
// defined here rather than shared so this file stands on its own and does not
// depend on a helper defined in another test file.
func syncStoreTempDir(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "sqlstore-test-")
	if err != nil {
		t.Fatalf("create temp dir: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return dir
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
	if got, want := readToken(t, st), "i:0:|t:0:"; got != want {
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
