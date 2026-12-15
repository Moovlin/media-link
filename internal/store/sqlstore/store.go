// Package sqlstore implements store.Store on top of database/sql. SQLite and
// Postgres differ only in their Dialect, so all query logic lives here.
package sqlstore

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/media-link/media-link/internal/model"
	"github.com/media-link/media-link/internal/store"
)

// SQLStore is a shared implementation for SQL databases.
type SQLStore struct {
	db      *sql.DB
	dialect store.Dialect
}

// New creates a store over an open database connection.
func New(db *sql.DB, dialect store.Dialect) *SQLStore {
	return &SQLStore{db: db, dialect: dialect}
}

func (s *SQLStore) Close() error { return s.db.Close() }

func (s *SQLStore) Ping(ctx context.Context) error { return s.db.PingContext(ctx) }

// itemColumns lists the media_items columns selected for list/detail queries.
// Tag IDs are not a column: they are derived from the media_tags join via
// loadTags, which returns both names and IDs per item.
const itemColumns = `i.id, i.title, i.url, i.media_type, i.status, i.rating,
	i.notes, i.description, i.thumbnail_url, i.metadata, i.fetched_at,
	i.created_at, i.updated_at`

type scanner interface {
	Scan(dest ...any) error
}

type tagRow struct {
	IDs   []string
	Names []string
}

func scanItem(row scanner) (*model.Item, error) {
	var item model.Item
	var rating sql.NullInt64
	var fetched sql.NullString
	var metadata string

	err := row.Scan(
		&item.ID, &item.Title, &item.URL, &item.MediaType, &item.Status,
		&rating, &item.Notes, &item.Description, &item.ThumbnailURL,
		&metadata, &fetched, &item.CreatedAt, &item.UpdatedAt,
	)
	if err != nil {
		return nil, err
	}
	if rating.Valid {
		r := int(rating.Int64)
		item.Rating = &r
	}
	if fetched.Valid {
		v := fetched.String
		item.FetchedAt = &v
	}
	item.Metadata = decodeMetadata(metadata)
	item.Tags = []string{}
	// TagIDs are populated by the caller from loadTags (which returns IDs),
	// so a newly-scanned item starts with no tag IDs until enrichment.
	item.TagIDs = []string{}
	return &item, nil
}

func decodeMetadata(metadata string) map[string]any {
	out := map[string]any{}
	if metadata != "" {
		if err := json.Unmarshal([]byte(metadata), &out); err != nil {
			return map[string]any{}
		}
	}
	if out == nil {
		out = map[string]any{}
	}
	return out
}

func encodeMetadata(metadata map[string]any) string {
	if len(metadata) == 0 {
		return "{}"
	}
	b, err := json.Marshal(metadata)
	if err != nil {
		return "{}"
	}
	return string(b)
}

func normalizeTag(name string) string {
	return strings.ToLower(strings.TrimSpace(name))
}

func (s *SQLStore) loadTags(ctx context.Context, ids []string) (map[string]*tagRow, error) {
	out := make(map[string]*tagRow, len(ids))
	if len(ids) == 0 {
		return out, nil
	}

	placeholders := make([]string, len(ids))
	args := make([]any, len(ids))
	for i, id := range ids {
		placeholders[i] = "?"
		args[i] = id
	}

	query := fmt.Sprintf(`SELECT mt.media_item_id, t.id, t.name
		FROM media_tags mt JOIN tags t ON t.id = mt.tag_id
		WHERE mt.media_item_id IN (%s) ORDER BY t.name`, strings.Join(placeholders, ","))

	rows, err := s.db.QueryContext(ctx, s.dialect.Query(query), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	for rows.Next() {
		var itemID, tagID, name string
		if err := rows.Scan(&itemID, &tagID, &name); err != nil {
			return nil, err
		}
		row, ok := out[itemID]
		if !ok {
			row = &tagRow{}
			out[itemID] = row
		}
		row.IDs = append(row.IDs, tagID)
		row.Names = append(row.Names, name)
	}
	return out, rows.Err()
}

func (s *SQLStore) ensureTagIDs(ctx context.Context, tx *sql.Tx, names []string) ([]string, error) {
	ids := make([]string, 0, len(names))
	now := nowString()

	for _, name := range names {
		var id string
		err := tx.QueryRowContext(ctx, s.dialect.Query(`
			INSERT INTO tags (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)
			ON CONFLICT(name) DO UPDATE SET name = excluded.name
			RETURNING id`), uuid.NewString(), normalizeTag(name), now, now).Scan(&id)
		if err != nil {
			return nil, fmt.Errorf("ensure tag %q: %w", name, err)
		}
		ids = append(ids, id)
	}
	return ids, nil
}

func replaceItemTags(ctx context.Context, s *SQLStore, tx *sql.Tx, itemID string, names []string) ([]string, error) {
	if _, err := tx.ExecContext(ctx, s.dialect.Query("DELETE FROM media_tags WHERE media_item_id = ?"), itemID); err != nil {
		return nil, fmt.Errorf("clear item tags: %w", err)
	}
	ids, err := s.ensureTagIDs(ctx, tx, names)
	if err != nil {
		return nil, err
	}
	for _, tagID := range ids {
		if _, err := tx.ExecContext(ctx,
			s.dialect.Query("INSERT INTO media_tags (media_item_id, tag_id) VALUES (?, ?)"),
			itemID, tagID,
		); err != nil {
			return nil, fmt.Errorf("attach tag: %w", err)
		}
	}
	return ids, nil
}

func normalizeTagList(names []string) []string {
	seen := map[string]bool{}
	out := make([]string, 0, len(names))
	for _, name := range names {
		n := normalizeTag(name)
		if n != "" && !seen[n] {
			seen[n] = true
			out = append(out, n)
		}
	}
	sort.Strings(out)
	return out
}

// CreateItem inserts a new item and its tags in one transaction.
func (s *SQLStore) CreateItem(ctx context.Context, item *model.Item) error {
	now := nowString()
	if item.ID == "" {
		item.ID = uuid.NewString()
	}
	if item.CreatedAt == "" {
		item.CreatedAt = now
	}
	if item.UpdatedAt == "" {
		item.UpdatedAt = item.CreatedAt
	}
	if item.Status == "" {
		item.Status = "planned"
	}
	if item.MediaType == "" {
		item.MediaType = "other"
	}
	if item.Tags == nil {
		item.Tags = []string{}
	}
	if item.Metadata == nil {
		item.Metadata = map[string]any{}
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	_, err = tx.ExecContext(ctx, s.dialect.Query(`
		INSERT INTO media_items
		(id, title, url, media_type, status, rating, notes, description,
		 thumbnail_url, metadata, fetched_at, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
		item.ID, item.Title, item.URL, item.MediaType, item.Status, item.Rating,
		item.Notes, item.Description, item.ThumbnailURL,
		encodeMetadata(item.Metadata), item.FetchedAt, item.CreatedAt, item.UpdatedAt,
	)
	if err != nil {
		return fmt.Errorf("insert item: %w", err)
	}

	item.Tags = normalizeTagList(item.Tags)
	tags, err := replaceItemTags(ctx, s, tx, item.ID, item.Tags)
	if err != nil {
		return err
	}
	// The persisted tag associations are joined back so the response includes
	// both tag names and their IDs (matching GetItem/ListItems behavior).
	item.TagIDs = tags
	if item.Tags == nil {
		item.Tags = []string{}
	}
	if item.TagIDs == nil {
		item.TagIDs = []string{}
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	return nil
}

// GetItem returns one item by ID with its tags.
func (s *SQLStore) GetItem(ctx context.Context, id string) (*model.Item, error) {
	row := s.db.QueryRowContext(ctx, s.dialect.Query(`
		SELECT `+itemColumns+` FROM media_items i WHERE i.id = ?`), id)
	item, err := scanItem(row)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	tags, err := s.loadTags(ctx, []string{id})
	if err != nil {
		return nil, err
	}
	if row := tags[id]; row != nil {
		item.Tags = row.Names
		item.TagIDs = row.IDs
	}
	if item.Tags == nil {
		item.Tags = []string{}
	}
	if item.TagIDs == nil {
		item.TagIDs = []string{}
	}
	queued, err := s.activeQueuedItemIDs(ctx, []string{id})
	if err != nil {
		return nil, err
	}
	item.Queued = queued[id]
	return item, nil
}

// UpdateItem replaces the mutable fields of an item.
func (s *SQLStore) UpdateItem(ctx context.Context, item *model.Item) error {
	if item.UpdatedAt == "" {
		item.UpdatedAt = nowString()
	}
	if item.CreatedAt == "" {
		// Full replacements do not carry created_at; preserve the original.
		if err := s.db.QueryRowContext(ctx,
			s.dialect.Query("SELECT created_at FROM media_items WHERE id = ?"), item.ID,
		).Scan(&item.CreatedAt); err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return store.ErrNotFound
			}
			return err
		}
	}
	if item.Tags == nil {
		item.Tags = []string{}
	}

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	result, err := tx.ExecContext(ctx, s.dialect.Query(`
		UPDATE media_items SET
			title = ?, url = ?, media_type = ?, status = ?, rating = ?,
			notes = ?, description = ?, thumbnail_url = ?, metadata = ?,
			fetched_at = ?, updated_at = ?
		WHERE id = ?`),
		item.Title, item.URL, item.MediaType, item.Status, item.Rating,
		item.Notes, item.Description, item.ThumbnailURL,
		encodeMetadata(item.Metadata), item.FetchedAt, item.UpdatedAt, item.ID,
	)
	if err != nil {
		return fmt.Errorf("update item: %w", err)
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if affected == 0 {
		return store.ErrNotFound
	}

	item.Tags = normalizeTagList(item.Tags)
	_, err = replaceItemTags(ctx, s, tx, item.ID, item.Tags)
	if err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	// The queued flag is derived, not stored, so the caller's copy of the item
	// has to be refreshed before it is handed back: a replace or patch
	// response must describe the item as it is now, not as it was before the
	// write.
	queued, err := s.activeQueuedItemIDs(ctx, []string{item.ID})
	if err != nil {
		return err
	}
	item.Queued = queued[item.ID]
	return nil
}

// DeleteItem removes an item and its tag links.
func (s *SQLStore) DeleteItem(ctx context.Context, id string) (bool, error) {
	result, err := s.db.ExecContext(ctx, s.dialect.Query("DELETE FROM media_items WHERE id = ?"), id)
	if err != nil {
		return false, err
	}
	affected, err := result.RowsAffected()
	return affected > 0, err
}

type cursorPayload struct {
	Value string `json:"v"`
	ID    string `json:"i"`
}

func encodeCursor(value, id string) string {
	b, _ := json.Marshal(cursorPayload{Value: value, ID: id})
	return base64.RawURLEncoding.EncodeToString(b)
}

func decodeCursor(raw string) (cursorPayload, error) {
	var payload cursorPayload
	b, err := base64.RawURLEncoding.DecodeString(raw)
	if err != nil {
		return payload, fmt.Errorf("invalid cursor: %w", err)
	}
	if err := json.Unmarshal(b, &payload); err != nil {
		return payload, fmt.Errorf("invalid cursor: %w", err)
	}
	if payload.ID == "" {
		return payload, fmt.Errorf("invalid cursor: missing id")
	}
	return payload, nil
}

func sortExpression(sort string) (expr, key string) {
	switch sort {
	case "updated_at":
		return "i.updated_at", "updated_at"
	case "title":
		return "LOWER(i.title)", "title"
	case "rating":
		return "COALESCE(i.rating, 0)", "rating"
	default:
		return "i.created_at", "created_at"
	}
}

func cursorValue(item *model.Item, key string) string {
	switch key {
	case "updated_at":
		return item.UpdatedAt
	case "title":
		return strings.ToLower(item.Title)
	case "rating":
		if item.Rating != nil {
			return strconv.Itoa(*item.Rating)
		}
		return "0"
	default:
		return item.CreatedAt
	}
}

func escapeLike(value string) string {
	replacer := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return replacer.Replace(strings.ToLower(value))
}

func inClause(values []string) (string, []any) {
	placeholders := make([]string, len(values))
	args := make([]any, len(values))
	for i, value := range values {
		placeholders[i] = "?"
		args[i] = value
	}
	return strings.Join(placeholders, ","), args
}

// itemFilterConditions builds the WHERE clauses shared by list and statistics
// queries, so both endpoints interpret a filter the same way. It references
// items through the "i" alias, which every caller must provide. Cursor
// pagination is deliberately not part of it: a cursor selects a page, not the
// set of items a filter describes.
func itemFilterConditions(f model.StatsFilter) ([]string, []any) {
	var conditions []string
	var args []any

	if strings.TrimSpace(f.Query) != "" {
		like := "%" + escapeLike(f.Query) + "%"
		conditions = append(conditions, `(LOWER(i.title) LIKE ? ESCAPE '\' OR LOWER(i.url) LIKE ? ESCAPE '\' OR LOWER(i.notes) LIKE ? ESCAPE '\' OR LOWER(i.description) LIKE ? ESCAPE '\')`)
		args = append(args, like, like, like, like)
	}
	if len(f.Types) > 0 {
		clause, values := inClause(f.Types)
		conditions = append(conditions, "i.media_type IN ("+clause+")")
		args = append(args, values...)
	}
	if len(f.Statuses) > 0 {
		clause, values := inClause(f.Statuses)
		conditions = append(conditions, "i.status IN ("+clause+")")
		args = append(args, values...)
	}
	for _, tag := range f.Tags {
		// The subquery aliases its tables with mt/t while callers may alias
		// media_items i only; the reference to i.id is the correlation to the
		// outer row.
		conditions = append(conditions, `EXISTS (
			SELECT 1 FROM media_tags mt JOIN tags t ON t.id = mt.tag_id
			WHERE mt.media_item_id = i.id AND t.name = ?)`)
		args = append(args, normalizeTag(tag))
	}
	if f.MinRating != nil {
		conditions = append(conditions, "i.rating >= ?")
		args = append(args, *f.MinRating)
	}
	if f.MaxRating != nil {
		conditions = append(conditions, "i.rating <= ?")
		args = append(args, *f.MaxRating)
	}
	return conditions, args
}

// ListItems returns a filtered, cursor-paginated page of items.
func (s *SQLStore) ListItems(ctx context.Context, f model.ItemFilter) (*model.Page[model.Item], error) {
	limit := f.Limit
	if limit <= 0 {
		limit = 20
	}
	if limit > 100 {
		limit = 100
	}

	expr, key := sortExpression(f.Sort)
	direction := strings.ToUpper(f.Order)
	if direction != "ASC" && direction != "DESC" {
		direction = "DESC"
	}

	conditions, args := itemFilterConditions(model.StatsFilter{
		Query:     f.Query,
		Types:     f.Types,
		Statuses:  f.Statuses,
		Tags:      f.Tags,
		MinRating: f.MinRating,
		MaxRating: f.MaxRating,
	})
	if f.Cursor != "" {
		cursor, err := decodeCursor(f.Cursor)
		if err != nil {
			return nil, err
		}
		op := "<"
		if direction == "ASC" {
			op = ">"
		}
		conditions = append(conditions, fmt.Sprintf("(%s %s ? OR (%s = ? AND i.id %s ?))", expr, op, expr, op))

		var value any = cursor.Value
		if key == "rating" {
			n, err := strconv.Atoi(cursor.Value)
			if err != nil {
				return nil, fmt.Errorf("invalid cursor: bad rating value")
			}
			value = n
		}
		args = append(args, value, value, cursor.ID)
	}

	query := "SELECT " + itemColumns + " FROM media_items i"
	if len(conditions) > 0 {
		query += " WHERE " + strings.Join(conditions, " AND ")
	}
	query += fmt.Sprintf(" ORDER BY %s %s, i.id %s LIMIT ?", expr, direction, direction)
	args = append(args, limit+1)

	rows, err := s.db.QueryContext(ctx, s.dialect.Query(query), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	items := make([]model.Item, 0, limit)
	for rows.Next() {
		item, err := scanItem(rows)
		if err != nil {
			return nil, err
		}
		items = append(items, *item)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	page := &model.Page[model.Item]{Items: items, Limit: limit}
	if len(items) > limit {
		page.HasMore = true
		page.Items = items[:limit]
		last := page.Items[len(page.Items)-1]
		page.NextCursor = encodeCursor(cursorValue(&last, key), last.ID)
	}

	ids := make([]string, 0, len(page.Items))
	for i := range page.Items {
		ids = append(ids, page.Items[i].ID)
	}
	tags, err := s.loadTags(ctx, ids)
	if err != nil {
		return nil, err
	}
	for i := range page.Items {
		id := page.Items[i].ID
		row, ok := tags[id]
		if ok {
			page.Items[i].Tags = row.Names
			page.Items[i].TagIDs = row.IDs
		}
		if page.Items[i].Tags == nil {
			page.Items[i].Tags = []string{}
		}
		if page.Items[i].TagIDs == nil {
			page.Items[i].TagIDs = []string{}
		}
	}
	queued, err := s.activeQueuedItemIDs(ctx, ids)
	if err != nil {
		return nil, err
	}
	for i := range page.Items {
		page.Items[i].Queued = queued[page.Items[i].ID]
	}
	return page, nil
}

// ListTags returns all tags with their item counts.
func (s *SQLStore) ListTags(ctx context.Context) ([]model.TagWithCount, error) {
	rows, err := s.db.QueryContext(ctx, s.dialect.Query(`
		SELECT t.id, t.name, t.created_at, COUNT(mt.media_item_id)
		FROM tags t LEFT JOIN media_tags mt ON mt.tag_id = t.id
		GROUP BY t.id, t.name, t.created_at
		ORDER BY t.name`))
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []model.TagWithCount{}
	for rows.Next() {
		var tag model.TagWithCount
		if err := rows.Scan(&tag.ID, &tag.Name, &tag.CreatedAt, &tag.ItemCount); err != nil {
			return nil, err
		}
		out = append(out, tag)
	}
	return out, rows.Err()
}

// CountItemsByTag returns how many items carry the named tag.
//
// The tag filter is the same one ListItems applies, so the two agree on what
// "carries the tag" means. An unknown tag counts zero: the join simply
// matches no rows, which is the right answer for a tag nobody has used yet.
func (s *SQLStore) CountItemsByTag(ctx context.Context, tag string) (int, error) {
	var count int
	err := s.db.QueryRowContext(ctx, s.dialect.Query(`
		SELECT COUNT(*) FROM media_tags mt JOIN tags t ON t.id = mt.tag_id
		WHERE t.name = ?`), normalizeTag(tag)).Scan(&count)
	if err != nil {
		return 0, fmt.Errorf("count items by tag: %w", err)
	}
	return count, nil
}

// NewestItemByTag returns the creation time of the most recently created item
// carrying the named tag, or an empty string when no item carries it.
func (s *SQLStore) NewestItemByTag(ctx context.Context, tag string) (string, error) {
	var newest sql.NullString
	err := s.db.QueryRowContext(ctx, s.dialect.Query(`
		SELECT MAX(i.created_at) FROM media_items i
		JOIN media_tags mt ON mt.media_item_id = i.id
		JOIN tags t ON t.id = mt.tag_id
		WHERE t.name = ?`), normalizeTag(tag)).Scan(&newest)
	if err != nil {
		return "", fmt.Errorf("newest item by tag: %w", err)
	}
	if !newest.Valid {
		return "", nil
	}
	return newest.String, nil
}

func scanTag(row scanner) (*model.Tag, error) {
	var tag model.Tag
	err := row.Scan(&tag.ID, &tag.Name, &tag.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, store.ErrNotFound
	}
	return &tag, err
}

// GetTag returns one tag by ID.
func (s *SQLStore) GetTag(ctx context.Context, id string) (*model.Tag, error) {
	row := s.db.QueryRowContext(ctx, s.dialect.Query(`
		SELECT id, name, created_at FROM tags WHERE id = ?`), id)
	return scanTag(row)
}

// CreateTag creates a tag or returns the existing one with the same name.
// Reusing an existing name is a no-op, so the ON CONFLICT branch deliberately
// leaves updated_at alone: nothing a reader can see has changed, and the change
// token must not move for it.
func (s *SQLStore) CreateTag(ctx context.Context, name string) (*model.Tag, error) {
	now := nowString()
	row := s.db.QueryRowContext(ctx, s.dialect.Query(`
		INSERT INTO tags (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)
		ON CONFLICT(name) DO UPDATE SET name = excluded.name
		RETURNING id, name, created_at`), uuid.NewString(), normalizeTag(name), now, now)
	return scanTag(row)
}

// RenameTag changes a tag's normalized name. updated_at is what makes the rename
// visible to the change token: created_at cannot move, and the row count does not.
func (s *SQLStore) RenameTag(ctx context.Context, id, name string) (*model.Tag, error) {
	row := s.db.QueryRowContext(ctx, s.dialect.Query(`
		UPDATE tags SET name = ?, updated_at = ? WHERE id = ?
		RETURNING id, name, created_at`), normalizeTag(name), nowString(), id)
	return scanTag(row)
}

// DeleteTag removes a tag and all of its item links.
func (s *SQLStore) DeleteTag(ctx context.Context, id string) (bool, error) {
	result, err := s.db.ExecContext(ctx, s.dialect.Query("DELETE FROM tags WHERE id = ?"), id)
	if err != nil {
		return false, err
	}
	affected, err := result.RowsAffected()
	return affected > 0, err
}

// CreateToken stores a new credential.
func (s *SQLStore) CreateToken(ctx context.Context, token *model.Token) error {
	if token.ID == "" {
		token.ID = uuid.NewString()
	}
	if token.CreatedAt == "" {
		token.CreatedAt = nowString()
	}
	if token.Scopes == nil {
		token.Scopes = []string{}
	}
	scopes, err := json.Marshal(token.Scopes)
	if err != nil {
		return err
	}
	_, err = s.db.ExecContext(ctx, s.dialect.Query(`
		INSERT INTO api_tokens (id, name, token_hash, prefix, subject, scopes, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?)`),
		token.ID, token.Name, token.TokenHash, token.Prefix, token.Subject, string(scopes), token.CreatedAt,
	)
	return err
}

func scanToken(row scanner) (*model.Token, error) {
	var token model.Token
	var scopes string
	var lastUsed, revoked sql.NullString
	err := row.Scan(&token.ID, &token.Name, &token.Prefix, &token.Subject, &scopes,
		&token.CreatedAt, &lastUsed, &revoked, &token.TokenHash)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if err := json.Unmarshal([]byte(scopes), &token.Scopes); err != nil {
		token.Scopes = []string{}
	}
	if token.Scopes == nil {
		token.Scopes = []string{}
	}
	if lastUsed.Valid {
		v := lastUsed.String
		token.LastUsedAt = &v
	}
	if revoked.Valid {
		v := revoked.String
		token.RevokedAt = &v
	}
	return &token, nil
}

const tokenColumns = `id, name, prefix, subject, scopes, created_at, last_used_at, revoked_at, token_hash`

// GetTokenByHash looks up a credential by the hash of its raw value.
func (s *SQLStore) GetTokenByHash(ctx context.Context, hash string) (*model.Token, error) {
	row := s.db.QueryRowContext(ctx, s.dialect.Query(
		"SELECT "+tokenColumns+" FROM api_tokens WHERE token_hash = ?"), hash)
	return scanToken(row)
}

// ListTokens returns all credentials, newest first.
func (s *SQLStore) ListTokens(ctx context.Context) ([]model.Token, error) {
	rows, err := s.db.QueryContext(ctx, s.dialect.Query(
		"SELECT "+tokenColumns+" FROM api_tokens ORDER BY created_at DESC"))
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []model.Token{}
	for rows.Next() {
		token, err := scanToken(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, *token)
	}
	return out, rows.Err()
}

// RevokeToken marks a credential as revoked.
func (s *SQLStore) RevokeToken(ctx context.Context, id string) (bool, error) {
	result, err := s.db.ExecContext(ctx, s.dialect.Query(`
		UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`), nowString(), id)
	if err != nil {
		return false, err
	}
	affected, err := result.RowsAffected()
	return affected > 0, err
}

// TouchToken records the last time a credential was used.
func (s *SQLStore) TouchToken(ctx context.Context, id string, at time.Time) error {
	_, err := s.db.ExecContext(ctx, s.dialect.Query(
		"UPDATE api_tokens SET last_used_at = ? WHERE id = ?"), timeString(at), id)
	return err
}

const sessionColumns = `id, subject, principal_id, created_at, expires_at, last_used_at, id_token_hint`

// CreateSession stores a new server-side session.
func (s *SQLStore) CreateSession(ctx context.Context, session *model.Session) error {
	if session.ID == "" {
		session.ID = uuid.NewString()
	}
	if session.CreatedAt == "" {
		session.CreatedAt = nowString()
	}
	_, err := s.db.ExecContext(ctx, s.dialect.Query(`
		INSERT INTO sessions (id, subject, principal_id, created_at, expires_at, id_token_hint)
		VALUES (?, ?, ?, ?, ?, ?)`),
		session.ID, session.Subject, session.PrincipalID, session.CreatedAt,
		session.ExpiresAt, session.IDTokenHint,
	)
	return err
}

func scanSession(row scanner) (*model.Session, error) {
	var session model.Session
	var lastUsed sql.NullString
	err := row.Scan(&session.ID, &session.Subject, &session.PrincipalID,
		&session.CreatedAt, &session.ExpiresAt, &lastUsed, &session.IDTokenHint)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if lastUsed.Valid {
		v := lastUsed.String
		session.LastUsedAt = &v
	}
	return &session, nil
}

// GetSession looks up a session by its cookie value.
func (s *SQLStore) GetSession(ctx context.Context, id string) (*model.Session, error) {
	row := s.db.QueryRowContext(ctx, s.dialect.Query(
		"SELECT "+sessionColumns+" FROM sessions WHERE id = ?"), id)
	return scanSession(row)
}

// DeleteSession removes a session, reporting whether one existed.
func (s *SQLStore) DeleteSession(ctx context.Context, id string) (bool, error) {
	result, err := s.db.ExecContext(ctx, s.dialect.Query(
		"DELETE FROM sessions WHERE id = ?"), id)
	if err != nil {
		return false, err
	}
	affected, err := result.RowsAffected()
	return affected > 0, err
}

// TouchSession records the last time a session was used.
func (s *SQLStore) TouchSession(ctx context.Context, id string, at time.Time) error {
	_, err := s.db.ExecContext(ctx, s.dialect.Query(
		"UPDATE sessions SET last_used_at = ? WHERE id = ?"), timeString(at), id)
	return err
}

// Stats computes aggregate counts for the statistics endpoint over the whole
// library. It delegates to StatsFiltered with an empty filter so that both
// endpoints share one query path.
func (s *SQLStore) Stats(ctx context.Context) (*model.Stats, error) {
	return s.StatsFiltered(ctx, model.StatsFilter{})
}

// StatsFiltered computes aggregate counts for the statistics endpoint over the
// items that match the filter. The filter conditions are the same ones
// ListItems applies, so a type bar built from these counts matches the list
// the user is looking at.
func (s *SQLStore) StatsFiltered(ctx context.Context, filter model.StatsFilter) (*model.Stats, error) {
	stats := &model.Stats{
		ByType:   []model.CountByValue{},
		ByStatus: []model.CountByValue{},
		ByTag:    []model.CountByValue{},
	}

	conditions, args := itemFilterConditions(filter)
	where := ""
	if len(conditions) > 0 {
		where = " WHERE " + strings.Join(conditions, " AND ")
	}

	if err := s.db.QueryRowContext(ctx,
		s.dialect.Query("SELECT COUNT(*) FROM media_items i"+where), args...,
	).Scan(&stats.TotalItems); err != nil {
		return nil, err
	}

	// total_tags counts only tags carried by an item in the filtered set, so
	// the overview agrees with the tags visible in the filtered list.
	if err := s.db.QueryRowContext(ctx,
		s.dialect.Query(`SELECT COUNT(DISTINCT mt.tag_id) FROM media_tags mt
			JOIN media_items i ON i.id = mt.media_item_id`+where), args...,
	).Scan(&stats.TotalTags); err != nil {
		return nil, err
	}

	var avg sql.NullFloat64
	if err := s.db.QueryRowContext(ctx,
		s.dialect.Query("SELECT AVG(i.rating), COUNT(i.rating) FROM media_items i"+where), args...,
	).Scan(&avg, &stats.RatedItems); err != nil {
		return nil, err
	}
	if avg.Valid {
		stats.AverageRating = avg.Float64
	}

	if err := s.queryCountsArgs(ctx,
		"SELECT i.media_type, COUNT(*) FROM media_items i"+where+" GROUP BY i.media_type ORDER BY COUNT(*) DESC, i.media_type",
		args, &stats.ByType); err != nil {
		return nil, err
	}
	if err := s.queryCountsArgs(ctx,
		"SELECT i.status, COUNT(*) FROM media_items i"+where+" GROUP BY i.status ORDER BY COUNT(*) DESC, i.status",
		args, &stats.ByStatus); err != nil {
		return nil, err
	}
	if err := s.queryCountsArgs(ctx, `SELECT t.name, COUNT(mt.media_item_id) FROM tags t
		JOIN media_tags mt ON mt.tag_id = t.id
		JOIN media_items i ON i.id = mt.media_item_id`+where+`
		GROUP BY t.name ORDER BY COUNT(mt.media_item_id) DESC, t.name LIMIT 10`,
		args, &stats.ByTag); err != nil {
		return nil, err
	}

	now := time.Now().UTC()
	recentWhere := "i.created_at >= ?"
	recentArgs := args
	if where != "" {
		recentWhere = strings.TrimPrefix(where, " WHERE ") + " AND " + recentWhere
	}
	recentArgs = append(append([]any{}, recentArgs...), timeString(now.AddDate(0, 0, -7)))
	if err := s.db.QueryRowContext(ctx,
		s.dialect.Query("SELECT COUNT(*) FROM media_items i WHERE "+recentWhere), recentArgs...,
	).Scan(&stats.AddedLast7Days); err != nil {
		return nil, err
	}
	recentArgs = append(append([]any{}, args...), timeString(now.AddDate(0, 0, -30)))
	if err := s.db.QueryRowContext(ctx,
		s.dialect.Query("SELECT COUNT(*) FROM media_items i WHERE "+recentWhere), recentArgs...,
	).Scan(&stats.AddedLast30Day); err != nil {
		return nil, err
	}
	return stats, nil
}

func (s *SQLStore) queryCounts(ctx context.Context, query string, out *[]model.CountByValue) error {
	return s.queryCountsArgs(ctx, query, nil, out)
}

func (s *SQLStore) queryCountsArgs(ctx context.Context, query string, args []any, out *[]model.CountByValue) error {
	rows, err := s.db.QueryContext(ctx, s.dialect.Query(query), args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var bucket model.CountByValue
		if err := rows.Scan(&bucket.Value, &bucket.Count); err != nil {
			return err
		}
		*out = append(*out, bucket)
	}
	return rows.Err()
}

// changeTokenQuery folds the mutable tables into one statement, so the poll
// costs a single round trip. Where a DESC updated_at index exists (media_items
// and tags) each MAX(updated_at) is an index seek; queue_entries is tiny, so
// scanning it for the same aggregate is negligible. Each COUNT(*) walks the
// narrowest index instead of the table rows, which keeps the query cheap enough
// to run every few seconds from every open tab.
const changeTokenQuery = `SELECT
	(SELECT COUNT(*) FROM media_items),
	(SELECT COALESCE(MAX(updated_at), '') FROM media_items),
	(SELECT COUNT(*) FROM tags),
	(SELECT COALESCE(MAX(updated_at), '') FROM tags),
	(SELECT COUNT(*) FROM queue_entries),
	(SELECT COALESCE(MAX(updated_at), '') FROM queue_entries)`

// ChangeToken returns a token that changes whenever an item, a tag or a queue
// entry is created, updated, renamed, deleted, consumed, restored or reordered.
//
// Neither aggregate covers everything on its own:
//
//   - MAX(updated_at) moves on every insert (the new row carries the freshest
//     timestamp) and on every update or rename, but not on a delete: removing a
//     row that is not the newest leaves MAX exactly where it was.
//   - COUNT(*) moves on every insert and delete, but not on an update.
//
// Together they detect all six mutations, and they cannot cancel out between two
// polls: a create or an update always pushes MAX to a strictly newer timestamp,
// and a delete-only interval always changes COUNT.
//
// Tag *usage* (which items carry a tag) is covered too: media_tags is only ever
// rewritten by CreateItem/UpdateItem, which bump media_items.updated_at. Queue
// entries are covered the same way: consuming, restoring and reordering leave
// the row count alone, so each stamps updated_at.
func (s *SQLStore) ChangeToken(ctx context.Context) (string, error) {
	var itemCount int
	var itemUpdated string
	var tagCount int
	var tagUpdated string
	var queueCount int
	var queueUpdated string
	err := s.db.QueryRowContext(ctx, s.dialect.Query(changeTokenQuery)).
		Scan(&itemCount, &itemUpdated, &tagCount, &tagUpdated, &queueCount, &queueUpdated)
	if err != nil {
		return "", fmt.Errorf("change token: %w", err)
	}
	return fmt.Sprintf("i:%d:%s|t:%d:%s|q:%d:%s", itemCount, itemUpdated, tagCount, tagUpdated, queueCount, queueUpdated), nil
}

// Suggestion signal weights. The channel/site name is the strongest single
// signal: a YouTube video from the same channel is a better guide than one that
// merely shares the youtube.com host. Host comes next, then media type, then
// co-occurrence when the item already has tags, and text overlap is the
// weakest, noisiest signal.
const (
	weightChannelMatch = 6.0 // same channel/site name (metadata["site_name"])
	weightHostMatch    = 4.0 // same URL host, same or unknown channel
	weightTypeMatch    = 3.0 // same media type
	weightCoTag        = 2.0 // shares a tag with the item
	weightText         = 1.0 // similar wording

	// weightHostOtherChannel is what a same-host item earns when it belongs to
	// a *different* channel. It is deliberately below weightHostMatch: the item
	// still contributes (common tags across every YouTube video stay
	// discoverable) but ranks below both same-channel and channel-less items.
	weightHostOtherChannel = 1.0

	minTextOverlap = 0.1
	maxTextTokens  = 10
	candidateLimit = 500
	minTagSupport  = 2
	maxSuggestions = 4
)

var stopwords = map[string]bool{
	"the": true, "a": true, "an": true, "and": true, "or": true, "but": true,
	"in": true, "on": true, "at": true, "to": true, "for": true, "of": true,
	"with": true, "by": true, "is": true, "are": true, "was": true, "were": true,
	"be": true, "been": true, "being": true, "have": true, "has": true, "had": true,
	"do": true, "does": true, "did": true, "will": true, "would": true, "could": true,
	"should": true, "may": true, "might": true, "can": true, "this": true, "that": true,
	"these": true, "those": true, "i": true, "you": true, "he": true, "she": true,
	"it": true, "we": true, "they": true, "my": true, "your": true, "his": true,
	"her": true, "its": true, "our": true, "their": true,
}

// deriveHost extracts the normalized host from an item URL. It strips the
// port, lowercases the result, and removes a leading "www." so that URLs
// written with or without it share the same host signal.
func deriveHost(raw string) string {
	parsed, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return ""
	}
	host := strings.ToLower(parsed.Hostname())
	if host == "" {
		return ""
	}
	return strings.TrimPrefix(host, "www.")
}

// tokenize extracts lowercase alphanumeric tokens from text, dropping tokens
// shorter than three runes and a small set of English stopwords.
func tokenize(text string) map[string]bool {
	tokens := make(map[string]bool)
	var buf strings.Builder
	for _, r := range strings.ToLower(text) {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			buf.WriteRune(r)
			continue
		}
		if buf.Len() > 0 {
			flushToken(buf.String(), tokens)
			buf.Reset()
		}
	}
	if buf.Len() > 0 {
		flushToken(buf.String(), tokens)
	}
	return tokens
}

func flushToken(token string, out map[string]bool) {
	if utf8.RuneCountInString(token) < 3 {
		return
	}
	if stopwords[token] {
		return
	}
	out[token] = true
}

func jaccardOverlap(a, b map[string]bool) float64 {
	if len(a) == 0 || len(b) == 0 {
		return 0
	}
	intersection := 0
	for t := range a {
		if b[t] {
			intersection++
		}
	}
	union := len(a) + len(b) - intersection
	if union == 0 {
		return 0
	}
	return float64(intersection) / float64(union)
}

// hostLikePatterns returns the URL-prefix patterns that match the given host
// with either scheme and with or without a leading "www.". The host is not
// stored as a separate column, so we use a portable LIKE prefix match against
// the raw url column instead of dialect-specific string functions.
//
// Two details matter for portability:
//
//   - The url column is compared with LOWER(...), because SQLite's LIKE is
//     case-insensitive for ASCII but Postgres's is not. Without the LOWER the
//     host signal would silently stop working on Postgres for any URL stored
//     with an uppercase host.
//   - Each pattern is matched with a trailing "/%" *or* an exact match, so a
//     URL with no path at all ("https://youtube.com") still counts. The exact
//     match is written as a separate OR arm rather than as a second pattern
//     because "https://youtube.com" is a prefix of "https://youtube.com/x" and
//     the wildcard form cannot express both.
func hostLikePatterns(host string) []string {
	escaped := escapeLike(host)
	patterns := make([]string, 0, 8)
	for _, scheme := range []string{"http://", "https://"} {
		for _, prefix := range []string{"", "www."} {
			base := scheme + prefix + escaped
			patterns = append(patterns, base+"/%")
			patterns = append(patterns, base)
		}
	}
	return patterns
}

// itemSiteName returns the channel/site name stored in an item's metadata, or
// an empty string when there is none.
//
// The value is free-form JSON: dto.ValidateMetadata only checks that the map is
// serializable, so a client can PUT a number, bool or nested object under
// "site_name". Anything that is not a string is treated as "no channel" rather
// than coerced, so a malformed value cannot invent a bogus channel signal.
func itemSiteName(item *model.Item) string {
	if item == nil || item.Metadata == nil {
		return ""
	}
	name, ok := item.Metadata["site_name"].(string)
	if !ok {
		return ""
	}
	return strings.TrimSpace(name)
}

// metadataSiteName extracts site_name from a raw metadata JSON value, using the
// same non-string guard as itemSiteName. Candidate rows are scanned as raw TEXT
// because comparing site names in SQL would need json_extract, which Postgres
// does not have.
func metadataSiteName(raw string) string {
	if raw == "" {
		return ""
	}
	name, ok := decodeMetadata(raw)["site_name"].(string)
	if !ok {
		return ""
	}
	return strings.TrimSpace(name)
}

// siteNameFragment returns the JSON fragment for "site_name":siteName as it
// appears inside a marshalled metadata object, without the surrounding braces.
//
// It is built by marshalling a probe map rather than by hand, so the escaping
// is byte-identical to what encodeMetadata writes: encoding/json sorts map keys
// and HTML-escapes <, > and & (so "&" becomes "\u0026"). Hand-building the
// fragment would miss those cases, and would not agree with a value containing
// a quote or a backslash.
func siteNameFragment(siteName string) string {
	probe, err := json.Marshal(map[string]any{"site_name": siteName})
	if err != nil {
		return ""
	}
	// probe is {"site_name":"<escaped value>"} — strip the braces and keep the
	// fragment.
	return strings.TrimSuffix(strings.TrimPrefix(string(probe), "{"), "}")
}

// siteNameValuePattern returns a LIKE pattern that matches the raw metadata
// JSON of an item whose "site_name" is exactly siteName, ignoring ASCII case.
//
// escapeLike escapes LIKE metacharacters (\ % _) inside the fragment. Without
// that, a site name containing a percent sign would turn into a wildcard and
// match unrelated rows. It also lowercases, which is why the query compares it
// against LOWER(i.metadata).
//
// This pattern is only safe for a pure-ASCII site name. SQLite's LOWER folds
// ASCII only, while Postgres folds full Unicode, so for a non-ASCII name the
// lowercased pattern would select different rows on the two engines. Callers
// must use siteNameKeyPattern for non-ASCII names instead; see
// addTypeHostCandidates.
//
// The fragment keeps its closing JSON quote, so "Veritasium on YouTube" does
// not match "Veritasium on YouTube Channel".
func siteNameValuePattern(siteName string) string {
	fragment := siteNameFragment(siteName)
	if fragment == "" {
		return ""
	}
	return "%" + escapeLike(fragment) + "%"
}

// siteNameKeyPattern is the portable prefilter for a non-ASCII site name: it
// matches any metadata JSON that has a "site_name" key, and leaves the value
// comparison to strings.EqualFold in Go. The key is ASCII and stored
// lowercase, so LOWER() on the column folds it identically on both engines —
// unlike the value, where SQLite and Postgres disagree.
//
// The pattern is deliberately broader than the ASCII one; it may select rows
// from other channels, but the Go re-check in addTypeHostCandidates is what
// awards the weight, so a broader prefilter cannot produce a false positive.
func siteNameKeyPattern() string {
	return `%"site_name":%`
}

// isASCII reports whether every byte of s is ASCII. It is used to decide
// whether the value-based LIKE pattern is safe: only ASCII names fold
// identically under SQLite's and Postgres's LOWER.
func isASCII(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= utf8.RuneSelf {
			return false
		}
	}
	return true
}

// SuggestTags proposes tags for an item based on the tags of similar items.
// The returned TagSuggestions also carries the number of distinct similar
// items that contributed, so the UI can report how strong the signal was.
func (s *SQLStore) SuggestTags(ctx context.Context, item *model.Item) (*model.TagSuggestions, error) {
	if item == nil {
		item = &model.Item{}
	}

	candidates := make(map[string]float64)

	if err := s.addTypeHostCandidates(ctx, item, candidates); err != nil {
		return nil, fmt.Errorf("type/host candidates: %w", err)
	}
	if err := s.addCoTagCandidates(ctx, item, candidates); err != nil {
		return nil, fmt.Errorf("co-tag candidates: %w", err)
	}
	if err := s.addTextCandidates(ctx, item, candidates); err != nil {
		return nil, fmt.Errorf("text candidates: %w", err)
	}

	out := &model.TagSuggestions{
		Suggestions: []model.TagSuggestion{},
		BasedOn:     len(candidates),
	}

	if len(candidates) == 0 {
		return out, nil
	}

	candidateIDs := make([]string, 0, len(candidates))
	for id := range candidates {
		candidateIDs = append(candidateIDs, id)
	}

	tagRows, err := s.loadTags(ctx, candidateIDs)
	if err != nil {
		return nil, fmt.Errorf("load candidate tags: %w", err)
	}

	existing := make(map[string]bool)
	for _, t := range item.Tags {
		existing[normalizeTag(t)] = true
	}

	type tagAgg struct {
		score   float64
		basedOn int
	}
	scores := make(map[string]*tagAgg)

	for id, weight := range candidates {
		row := tagRows[id]
		if row == nil {
			continue
		}
		for _, name := range row.Names {
			if existing[name] {
				continue
			}
			agg, ok := scores[name]
			if !ok {
				agg = &tagAgg{}
				scores[name] = agg
			}
			agg.score += weight
			agg.basedOn++
		}
	}

	result := make([]model.TagSuggestion, 0, len(scores))
	for name, agg := range scores {
		if agg.basedOn < minTagSupport {
			continue
		}
		result = append(result, model.TagSuggestion{
			Name:    name,
			Score:   agg.score,
			BasedOn: agg.basedOn,
		})
	}

	sort.Slice(result, func(i, j int) bool {
		if result[i].Score != result[j].Score {
			return result[i].Score > result[j].Score
		}
		return result[i].Name < result[j].Name
	})

	if len(result) > maxSuggestions {
		result = result[:maxSuggestions]
	}
	out.Suggestions = result
	return out, nil
}

// typeHostCandidateQuery selects the type/host/channel candidates. It is a
// package constant so the query-shape test can inspect it without a live
// database.
//
// It deliberately has no DISTINCT: it selects per-row CASE values and also
// i.metadata, and the row set is already unique by i.id. Without DISTINCT the
// Postgres DISTINCT/ORDER BY rule does not apply, so ordering by
// i.updated_at (which is not selected) is legal on both engines.
//
// Keep the SELECT list and the rows.Scan arity in addTypeHostCandidates in
// sync.
const typeHostCandidateQuery = `SELECT i.id, i.metadata, %s AS type_match, %s AS host_match
		FROM media_items i
		WHERE i.id != ? AND (%s)
		ORDER BY i.updated_at DESC, i.id DESC
		LIMIT ?`

// addTypeHostCandidates finds items that share the item's media type, URL host
// or channel and assigns the combined type/host/channel weights.
//
// The channel comparison happens in Go, not SQL: the channel lives inside the
// metadata JSON TEXT column and Postgres has no json_extract, so the query
// selects same-host (or same-channel) rows and the row loop compares
// metadata["site_name"] values. The selection predicate is widened with a
// portable LIKE arm on the metadata column so a same-channel item on a
// different host is still found. For an ASCII channel the arm matches the
// escaped JSON value (selective); for a non-ASCII one it matches only the
// "site_name" key, because SQLite's and Postgres's LOWER disagree on Unicode
// case folding. In both cases the arm is only a prefilter: raw-text matching
// could also hit a nested "site_name" key or the fragment inside an unrelated
// string value, so the real top-level site_name comparison is re-done in Go
// with strings.EqualFold before the channel weight is awarded.
//
// What "channel" means depends on the provider, and that is deliberate: for
// YouTube, site_name is "<Author> on YouTube" (or plain "YouTube" with no
// author) — a genuine per-channel signal. For other sites it is og:site_name /
// twitter:domain, a site-wide name. It is still finer than the host alone, so
// the same weight is used for both rather than special-casing a provider.
//
// Weights are additive:
//
//	+weightTypeMatch          same media type
//	+weightHostMatch          same host, same or unknown channel
//	+weightHostOtherChannel   same host, different non-empty channel (demoted)
//	+weightChannelMatch       same channel, independent of host
//
// A same-channel item on the same host therefore earns 6+4+3 = 13, while a
// different-channel item on the same host earns only 1+3 = 4, so the channel
// signal dominates without any subtraction from the shared additive map.
func (s *SQLStore) addTypeHostCandidates(ctx context.Context, item *model.Item, out map[string]float64) error {
	host := deriveHost(item.URL)
	channel := itemSiteName(item)
	hasType := strings.TrimSpace(item.MediaType) != ""
	if !hasType && host == "" && channel == "" {
		return nil
	}

	hostPatterns := hostLikePatterns(host)
	// The url column is lowercased on both sides of the comparison: the
	// patterns are lowercase, SQLite's LIKE ignores case but Postgres's does
	// not, so without LOWER the host signal would only work on SQLite.
	hostCondition := "(" + strings.Repeat("LOWER(url) LIKE ? ESCAPE '\\' OR ", len(hostPatterns))
	hostCondition = strings.TrimSuffix(hostCondition, " OR ") + ")"

	var typeCase, hostCase string
	var args []any

	if hasType {
		typeCase = "CASE WHEN i.media_type = ? THEN 1 ELSE 0 END"
		args = append(args, item.MediaType)
	} else {
		typeCase = "0"
	}

	if host != "" {
		hostCase = "CASE WHEN " + hostCondition + " THEN 1 ELSE 0 END"
		for _, p := range hostPatterns {
			args = append(args, p)
		}
	} else {
		hostCase = "0"
	}

	var conditions []string
	if hasType {
		conditions = append(conditions, "i.media_type = ?")
	}
	if host != "" {
		conditions = append(conditions, hostCondition)
	}
	channelPattern := ""
	if channel != "" {
		// SQLite's LOWER folds ASCII only; Postgres's folds full Unicode. A
		// lowercased value pattern therefore diverges between the two engines
		// for a non-ASCII channel name. For an ASCII name the fold is identical
		// on both, so the selective value pattern is safe and finds
		// same-channel items on other hosts. For a non-ASCII name we fall back
		// to matching only the "site_name" key and let strings.EqualFold make
		// the decision in Go.
		if isASCII(channel) {
			channelPattern = siteNameValuePattern(channel)
		} else {
			channelPattern = siteNameKeyPattern()
		}
		if channelPattern != "" {
			conditions = append(conditions, "LOWER(i.metadata) LIKE ? ESCAPE '\\'")
		}
	}
	if len(conditions) == 0 {
		return nil
	}

	// i.metadata is selected so the channel comparison can happen in Go; see the
	// function comment for why it cannot happen in SQL.
	query := fmt.Sprintf(typeHostCandidateQuery, typeCase, hostCase, strings.Join(conditions, " OR "))

	// Arguments must match the order of ? placeholders in the final query:
	// SELECT type/host cases, WHERE id exclusion, WHERE conditions, LIMIT. The
	// host patterns appear twice because the SELECT case and the WHERE arm are
	// separate placeholders.
	args = append(args, item.ID)
	if hasType {
		args = append(args, item.MediaType)
	}
	if host != "" {
		for _, p := range hostPatterns {
			args = append(args, p)
		}
	}
	if channelPattern != "" {
		args = append(args, channelPattern)
	}
	args = append(args, candidateLimit)

	rows, err := s.db.QueryContext(ctx, s.dialect.Query(query), args...)
	if err != nil {
		return err
	}
	defer rows.Close()

	for rows.Next() {
		var id, metadata string
		var typeMatch, hostMatch int
		if err := rows.Scan(&id, &metadata, &typeMatch, &hostMatch); err != nil {
			return err
		}
		candidateChannel := metadataSiteName(metadata)
		sameChannel := channel != "" && candidateChannel != "" &&
			strings.EqualFold(candidateChannel, channel)
		otherChannel := channel != "" && candidateChannel != "" && !sameChannel

		weight := 0.0
		if typeMatch != 0 {
			weight += weightTypeMatch
		}
		if hostMatch != 0 {
			if otherChannel {
				weight += weightHostOtherChannel
			} else {
				weight += weightHostMatch
			}
		}
		if sameChannel {
			weight += weightChannelMatch
		}
		// The LIKE arm is only a cheap prefilter and can over-match (a nested
		// "site_name" key, or the fragment appearing inside another string). A
		// row selected solely by that arm but failing the Go re-check above
		// earns nothing, and must not enter the candidate map with weight 0:
		// a zero-weight candidate would still inflate based_on in the tag
		// aggregation without contributing any score.
		if weight <= 0 {
			continue
		}
		out[id] += weight
	}
	return rows.Err()
}

// coTagCandidateQuery selects the items that share a tag with the target. It is
// a package constant so the query-shape test can inspect it without a live
// database.
//
// i.updated_at is selected because of the same Postgres rule as in
// textCandidateQuery: a DISTINCT query may only ORDER BY columns that appear in
// the select list (SQLSTATE 42P10). The extra column does not change the
// distinct rows, since i.updated_at is functionally dependent on i.id, the
// primary key.
//
// Keep the SELECT list and the rows.Scan arity in addCoTagCandidates in sync.
const coTagCandidateQuery = `SELECT DISTINCT i.id, i.updated_at
		FROM media_items i
		WHERE i.id != ? AND EXISTS (
			SELECT 1 FROM media_tags mt JOIN tags t ON t.id = mt.tag_id
			WHERE mt.media_item_id = i.id AND t.name IN (%s)
		)
		ORDER BY i.updated_at DESC, i.id DESC
		LIMIT ?`

// addCoTagCandidates finds items that share at least one tag with the item.
func (s *SQLStore) addCoTagCandidates(ctx context.Context, item *model.Item, out map[string]float64) error {
	if len(item.Tags) == 0 {
		return nil
	}

	tags := make([]string, 0, len(item.Tags))
	for _, t := range item.Tags {
		n := normalizeTag(t)
		if n != "" {
			tags = append(tags, n)
		}
	}
	if len(tags) == 0 {
		return nil
	}

	placeholders, inArgs := inClause(tags)
	args := append([]any{item.ID}, inArgs...)
	args = append(args, candidateLimit)

	query := fmt.Sprintf(coTagCandidateQuery, placeholders)

	rows, err := s.db.QueryContext(ctx, s.dialect.Query(query), args...)
	if err != nil {
		return err
	}
	defer rows.Close()

	for rows.Next() {
		var id, updatedAt string
		if err := rows.Scan(&id, &updatedAt); err != nil {
			return err
		}
		// updatedAt is selected only to satisfy Postgres's DISTINCT/ORDER BY
		// rule (see coTagCandidateQuery); the co-tag weight does not depend on it.
		_ = updatedAt
		out[id] += weightCoTag
	}
	return rows.Err()
}

// textCandidateQuery selects the text-similarity candidates. It is a package
// constant so the query-shape test can inspect it without a live database.
//
// i.updated_at is selected even though only its position matters to the scan:
// Postgres rejects a SELECT DISTINCT whose ORDER BY expression is not in the
// select list ("for SELECT DISTINCT, ORDER BY expressions must appear in
// select list", SQLSTATE 42P10), while SQLite accepts it. Selecting it changes
// no result rows because i.updated_at is functionally dependent on the primary
// key i.id, which is already selected.
//
// Keep the SELECT list and the rows.Scan arity in addTextCandidates in sync.
const textCandidateQuery = `SELECT DISTINCT i.id, i.title, i.description, i.notes, i.updated_at
		FROM media_items i
		WHERE i.id != ? AND (%s)
		ORDER BY i.updated_at DESC, i.id DESC
		LIMIT ?`

// addTextCandidates finds items whose title/description/notes overlap the
// item's tokens and assigns the text weight to those with a Jaccard overlap
// above the minimum threshold.
func (s *SQLStore) addTextCandidates(ctx context.Context, item *model.Item, out map[string]float64) error {
	itemTokens := tokenize(item.Title + " " + item.Description + " " + item.Notes)
	if len(itemTokens) == 0 {
		return nil
	}

	selected := selectTokens(itemTokens, maxTextTokens)

	var conditions []string
	var args []any
	for _, t := range selected {
		like := "%" + escapeLike(t) + "%"
		conditions = append(conditions,
			"(LOWER(i.title) LIKE ? ESCAPE '\\' OR LOWER(i.description) LIKE ? ESCAPE '\\' OR LOWER(i.notes) LIKE ? ESCAPE '\\')")
		args = append(args, like, like, like)
	}

	query := fmt.Sprintf(textCandidateQuery, strings.Join(conditions, " OR "))

	args = append([]any{item.ID}, args...)
	args = append(args, candidateLimit)

	rows, err := s.db.QueryContext(ctx, s.dialect.Query(query), args...)
	if err != nil {
		return err
	}
	defer rows.Close()

	for rows.Next() {
		var id, title, description, notes, updatedAt string
		if err := rows.Scan(&id, &title, &description, &notes, &updatedAt); err != nil {
			return err
		}
		// updatedAt is selected only to satisfy Postgres's DISTINCT/ORDER BY
		// rule (see textCandidateQuery); it is not part of the scoring.
		_ = updatedAt
		candidateTokens := tokenize(title + " " + description + " " + notes)
		if jaccardOverlap(itemTokens, candidateTokens) >= minTextOverlap {
			out[id] += weightText
		}
	}
	return rows.Err()
}

// selectTokens returns up to n tokens from the set in deterministic order.
func selectTokens(tokens map[string]bool, n int) []string {
	selected := make([]string, 0, len(tokens))
	for t := range tokens {
		selected = append(selected, t)
	}
	sort.Strings(selected)
	if len(selected) > n {
		selected = selected[:n]
	}
	return selected
}

// feedColumns lists the feeds columns selected for every feed query, in the
// order scanFeed expects them.
const feedColumns = `id, url, title, tags, media_type, interval_seconds, etag, last_modified,
	last_fetched_at, last_error, entry_count, created_at, updated_at`

// decodeFeedTags reads the JSON array stored in feeds.tags. A feed always
// carries a usable list, even when the column is empty or corrupt, so callers
// never have to nil-check it.
func decodeFeedTags(raw string) []string {
	out := []string{}
	if raw == "" {
		return out
	}
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return []string{}
	}
	if out == nil {
		out = []string{}
	}
	return out
}

func encodeFeedTags(tags []string) string {
	if len(tags) == 0 {
		return "[]"
	}
	b, err := json.Marshal(tags)
	if err != nil {
		return "[]"
	}
	return string(b)
}

// isUniqueViolation reports whether err is a unique-constraint failure.
//
// SQLite ("UNIQUE constraint failed") and Postgres ("duplicate key value
// violates unique constraint") phrase it differently and expose no common
// driver-independent type, so the message is the only portable signal.
func isUniqueViolation(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "unique") || strings.Contains(msg, "duplicate")
}

func scanFeed(row scanner) (*model.Feed, error) {
	var feed model.Feed
	var tags string
	var fetched sql.NullString

	err := row.Scan(
		&feed.ID, &feed.URL, &feed.Title, &tags, &feed.MediaType, &feed.IntervalSecs,
		&feed.ETag, &feed.LastModified, &fetched, &feed.LastError,
		&feed.EntryCount, &feed.CreatedAt, &feed.UpdatedAt,
	)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	feed.Tags = decodeFeedTags(tags)
	if fetched.Valid {
		v := fetched.String
		feed.LastFetchedAt = &v
	}
	return &feed, nil
}

// CreateFeed inserts a new subscription. A URL that is already subscribed is
// reported as store.ErrDuplicate so the API can answer 409 instead of leaking
// the constraint failure.
func (s *SQLStore) CreateFeed(ctx context.Context, feed *model.Feed) error {
	now := nowString()
	if feed.ID == "" {
		feed.ID = uuid.NewString()
	}
	if feed.CreatedAt == "" {
		feed.CreatedAt = now
	}
	if feed.UpdatedAt == "" {
		feed.UpdatedAt = feed.CreatedAt
	}
	if feed.Tags == nil {
		feed.Tags = []string{}
	}

	_, err := s.db.ExecContext(ctx, s.dialect.Query(`
		INSERT INTO feeds
		(id, url, title, tags, media_type, interval_seconds, etag, last_modified,
		 last_fetched_at, last_error, entry_count, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
		feed.ID, feed.URL, feed.Title, encodeFeedTags(feed.Tags), feed.MediaType, feed.IntervalSecs,
		feed.ETag, feed.LastModified, feed.LastFetchedAt, feed.LastError,
		feed.EntryCount, feed.CreatedAt, feed.UpdatedAt,
	)
	if err != nil {
		if isUniqueViolation(err) {
			return fmt.Errorf("feed %q: %w", feed.URL, store.ErrDuplicate)
		}
		return fmt.Errorf("insert feed: %w", err)
	}
	return nil
}

// GetFeed returns one subscription by ID.
func (s *SQLStore) GetFeed(ctx context.Context, id string) (*model.Feed, error) {
	row := s.db.QueryRowContext(ctx, s.dialect.Query(
		"SELECT "+feedColumns+" FROM feeds WHERE id = ?"), id)
	return scanFeed(row)
}

// GetFeedByURL returns the subscription for a URL, if any.
func (s *SQLStore) GetFeedByURL(ctx context.Context, rawURL string) (*model.Feed, error) {
	row := s.db.QueryRowContext(ctx, s.dialect.Query(
		"SELECT "+feedColumns+" FROM feeds WHERE url = ?"), rawURL)
	return scanFeed(row)
}

// ListFeeds returns every subscription in title order, which is the order the
// feeds page renders them in.
func (s *SQLStore) ListFeeds(ctx context.Context) ([]model.Feed, error) {
	rows, err := s.db.QueryContext(ctx, s.dialect.Query(
		"SELECT "+feedColumns+" FROM feeds ORDER BY title, url"))
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []model.Feed{}
	for rows.Next() {
		feed, err := scanFeed(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, *feed)
	}
	return out, rows.Err()
}

// UpdateFeed replaces the fields the user can edit: the tag set, the title the
// feed advertises, the media type its new items get and the poll interval
// override. updated_at is stamped here because the handlers load the existing
// row and pass it straight back; keeping the old value would make the feed look
// untouched.
func (s *SQLStore) UpdateFeed(ctx context.Context, feed *model.Feed) error {
	if feed.Tags == nil {
		feed.Tags = []string{}
	}
	feed.UpdatedAt = nowString()

	result, err := s.db.ExecContext(ctx, s.dialect.Query(`
		UPDATE feeds SET tags = ?, title = ?, media_type = ?, interval_seconds = ?, updated_at = ?
		WHERE id = ?`),
		encodeFeedTags(feed.Tags), feed.Title, feed.MediaType, feed.IntervalSecs, feed.UpdatedAt, feed.ID,
	)
	if err != nil {
		return fmt.Errorf("update feed: %w", err)
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if affected == 0 {
		return store.ErrNotFound
	}
	return nil
}

// DeleteFeed removes a subscription. Its seen-entry log goes with it through
// the ON DELETE CASCADE foreign key.
func (s *SQLStore) DeleteFeed(ctx context.Context, id string) (bool, error) {
	result, err := s.db.ExecContext(ctx, s.dialect.Query("DELETE FROM feeds WHERE id = ?"), id)
	if err != nil {
		return false, err
	}
	affected, err := result.RowsAffected()
	return affected > 0, err
}

// RecordFeedFetch stores the outcome of one poll. The validators are kept for
// the next conditional GET, and an empty errMessage clears a previous failure,
// since a successful fetch means there is nothing left to report.
func (s *SQLStore) RecordFeedFetch(ctx context.Context, id, etag, lastModified string, fetchedAt string, errMessage string) error {
	result, err := s.db.ExecContext(ctx, s.dialect.Query(`
		UPDATE feeds SET etag = ?, last_modified = ?, last_fetched_at = ?,
			last_error = ?, updated_at = ?
		WHERE id = ?`),
		etag, lastModified, fetchedAt, errMessage, nowString(), id,
	)
	if err != nil {
		return fmt.Errorf("record feed fetch: %w", err)
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if affected == 0 {
		return store.ErrNotFound
	}
	return nil
}

// SeenFeedEntries reports which of the given GUIDs this feed has already
// recorded. The lookup is one query over the feed's own primary-key prefix, so
// a poll asks about a whole batch at once instead of one round trip per entry.
func (s *SQLStore) SeenFeedEntries(ctx context.Context, feedID string, guids map[string]string) (map[string]bool, error) {
	seen := make(map[string]bool, len(guids))
	if len(guids) == 0 {
		return seen, nil
	}

	names := make([]string, 0, len(guids))
	for guid := range guids {
		names = append(names, guid)
	}
	placeholders, guidArgs := inClause(names)
	args := append([]any{feedID}, guidArgs...)

	rows, err := s.db.QueryContext(ctx, s.dialect.Query(
		"SELECT guid FROM feed_items WHERE feed_id = ? AND guid IN ("+placeholders+")"), args...)
	if err != nil {
		return nil, fmt.Errorf("seen feed entries: %w", err)
	}
	defer rows.Close()

	for rows.Next() {
		var guid string
		if err := rows.Scan(&guid); err != nil {
			return nil, err
		}
		if _, ok := guids[guid]; ok {
			seen[guid] = true
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return seen, nil
}

// MarkFeedEntrySeen records an entry as seen. It is idempotent: the same GUID
// of the same feed updates the row in place rather than failing, and the feed's
// entry_count only moves when a row is genuinely new.
//
// The read-then-write runs in one transaction because ON CONFLICT DO UPDATE
// cannot report which branch ran, and the counter must not double-count a retry.
func (s *SQLStore) MarkFeedEntrySeen(ctx context.Context, feedID, guid, itemID, entryURL string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	now := nowString()

	var existing string
	err = tx.QueryRowContext(ctx, s.dialect.Query(
		"SELECT guid FROM feed_items WHERE feed_id = ? AND guid = ?"), feedID, guid).Scan(&existing)
	switch {
	case errors.Is(err, sql.ErrNoRows):
		if _, err := tx.ExecContext(ctx, s.dialect.Query(`
			INSERT INTO feed_items (feed_id, guid, item_id, url, fetched_at)
			VALUES (?, ?, ?, ?, ?)`), feedID, guid, itemID, entryURL, now); err != nil {
			return fmt.Errorf("insert feed item: %w", err)
		}
		// The counter is a plain aggregate over this table, bumped in the same
		// transaction so it cannot drift from the rows it counts.
		if _, err := tx.ExecContext(ctx, s.dialect.Query(
			"UPDATE feeds SET entry_count = entry_count + 1 WHERE id = ?"), feedID); err != nil {
			return fmt.Errorf("bump feed entry count: %w", err)
		}
	case err != nil:
		return fmt.Errorf("look up feed item: %w", err)
	default:
		if _, err := tx.ExecContext(ctx, s.dialect.Query(`
			UPDATE feed_items SET item_id = ?, url = ?, fetched_at = ?
			WHERE feed_id = ? AND guid = ?`), itemID, entryURL, now, feedID, guid); err != nil {
			return fmt.Errorf("update feed item: %w", err)
		}
	}

	return tx.Commit()
}

// ItemExistsByURL reports whether the library already holds an item with this
// URL. It is the global dedupe check: the same article can appear in several
// feeds and must only be saved once.
func (s *SQLStore) ItemExistsByURL(ctx context.Context, itemURL string) (bool, error) {
	var one int
	err := s.db.QueryRowContext(ctx, s.dialect.Query(
		"SELECT 1 FROM media_items WHERE url = ? LIMIT 1"), itemURL).Scan(&one)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("item exists by url: %w", err)
	}
	return true, nil
}

// queueEntryColumns lists the queue_entries columns selected for every queue
// query, in the order scanQueueEntry expects them.
const queueEntryColumns = `id, item_id, position, consumed_at, added_at, updated_at`

func scanQueueEntry(row scanner) (*model.QueueEntry, error) {
	var entry model.QueueEntry
	var consumed sql.NullString
	err := row.Scan(&entry.ID, &entry.ItemID, &entry.Position, &consumed,
		&entry.AddedAt, &entry.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	if consumed.Valid {
		v := consumed.String
		entry.ConsumedAt = &v
	}
	return &entry, nil
}

// activeQueuedItemIDs returns the subset of ids that currently have an active
// watch-queue entry. The flag is derived in a separate batched query rather than
// a JOIN because itemColumns/scanItem are shared by every item query, and
// touching them would ripple into unrelated call sites. An item appears here at
// most once: queue_entries.item_id is unique, and a consumed row never
// coexists with an active one for the same item.
func (s *SQLStore) activeQueuedItemIDs(ctx context.Context, ids []string) (map[string]bool, error) {
	queued := make(map[string]bool, len(ids))
	if len(ids) == 0 {
		return queued, nil
	}
	clause, args := inClause(ids)
	rows, err := s.db.QueryContext(ctx, s.dialect.Query(
		"SELECT item_id FROM queue_entries WHERE consumed_at IS NULL AND item_id IN ("+clause+")"), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		queued[id] = true
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return queued, nil
}

// loadItemsByIDs loads a batch of items with their tags in two queries (one for
// the rows, one for the tags) instead of one round trip per entry. The result is
// keyed by item ID so callers can attach each item to its queue entry.
func (s *SQLStore) loadItemsByIDs(ctx context.Context, ids []string) (map[string]*model.Item, error) {
	out := make(map[string]*model.Item, len(ids))
	unique := make([]string, 0, len(ids))
	seen := make(map[string]bool, len(ids))
	for _, id := range ids {
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		unique = append(unique, id)
	}
	if len(unique) == 0 {
		return out, nil
	}

	clause, args := inClause(unique)
	rows, err := s.db.QueryContext(ctx, s.dialect.Query(
		"SELECT "+itemColumns+" FROM media_items i WHERE i.id IN ("+clause+")"), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	items := make([]*model.Item, 0, len(unique))
	for rows.Next() {
		item, err := scanItem(rows)
		if err != nil {
			return nil, err
		}
		out[item.ID] = item
		items = append(items, item)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	tags, err := s.loadTags(ctx, unique)
	if err != nil {
		return nil, err
	}
	for _, item := range items {
		if row := tags[item.ID]; row != nil {
			item.Tags = row.Names
			item.TagIDs = row.IDs
		}
		if item.Tags == nil {
			item.Tags = []string{}
		}
		if item.TagIDs == nil {
			item.TagIDs = []string{}
		}
	}
	queued, err := s.activeQueuedItemIDs(ctx, unique)
	if err != nil {
		return nil, err
	}
	for _, item := range items {
		item.Queued = queued[item.ID]
	}
	return out, nil
}

// attachQueueItems fills the Item field of every entry from one batched load.
func (s *SQLStore) attachQueueItems(ctx context.Context, entries []model.QueueEntry) error {
	ids := make([]string, 0, len(entries))
	for _, entry := range entries {
		ids = append(ids, entry.ItemID)
	}
	items, err := s.loadItemsByIDs(ctx, ids)
	if err != nil {
		return err
	}
	for i := range entries {
		entries[i].Item = items[entries[i].ItemID]
	}
	return nil
}

func (s *SQLStore) queryQueueEntries(ctx context.Context, query string) ([]model.QueueEntry, error) {
	rows, err := s.db.QueryContext(ctx, s.dialect.Query(query))
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	entries := []model.QueueEntry{}
	for rows.Next() {
		entry, err := scanQueueEntry(rows)
		if err != nil {
			return nil, err
		}
		entries = append(entries, *entry)
	}
	return entries, rows.Err()
}

// nextQueuePosition returns the position one past the last active entry. Active
// positions are kept dense (0..n-1), so this is also the active row count.
func (s *SQLStore) nextQueuePosition(ctx context.Context, tx *sql.Tx) (int, error) {
	var maxPosition sql.NullInt64
	err := tx.QueryRowContext(ctx, s.dialect.Query(
		"SELECT MAX(position) FROM queue_entries WHERE consumed_at IS NULL")).Scan(&maxPosition)
	if err != nil {
		return 0, fmt.Errorf("read queue position: %w", err)
	}
	if !maxPosition.Valid {
		return 0, nil
	}
	return int(maxPosition.Int64) + 1, nil
}

// renumberQueue rewrites the active entries to 0..n-1 in their current order.
//
// The queue is tiny and single-user, so a simple read-then-update loop in the
// caller's transaction is preferable to a dialect-specific window function: it
// cannot leave gaps or duplicate positions behind.
func (s *SQLStore) renumberQueue(ctx context.Context, tx *sql.Tx) error {
	rows, err := tx.QueryContext(ctx, s.dialect.Query(
		"SELECT id FROM queue_entries WHERE consumed_at IS NULL ORDER BY position, id"))
	if err != nil {
		return fmt.Errorf("read queue order: %w", err)
	}
	ids := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			_ = rows.Close()
			return err
		}
		ids = append(ids, id)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return err
	}
	if err := rows.Close(); err != nil {
		return err
	}
	return s.writeQueuePositions(ctx, tx, ids)
}

// writeQueuePositions assigns each id its slice index as its position. The
// rows must already be in the desired order.
func (s *SQLStore) writeQueuePositions(ctx context.Context, tx *sql.Tx, ids []string) error {
	for position, id := range ids {
		if _, err := tx.ExecContext(ctx, s.dialect.Query(
			"UPDATE queue_entries SET position = ? WHERE id = ?"), position, id); err != nil {
			return fmt.Errorf("renumber queue entry: %w", err)
		}
	}
	return nil
}

// CreateQueueEntry adds an item to the end of the queue.
//
// The operation runs in one transaction so the item lookup, the duplicate check
// and the position renumbering see the same state. A consumed entry for the
// same item is reactivated rather than duplicated: it keeps its id and added_at,
// loses consumed_at and moves to the end.
func (s *SQLStore) CreateQueueEntry(ctx context.Context, itemID string) (*model.QueueEntry, error) {
	now := nowString()

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	var one int
	err = tx.QueryRowContext(ctx, s.dialect.Query(
		"SELECT 1 FROM media_items WHERE id = ? LIMIT 1"), itemID).Scan(&one)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("look up queue item: %w", err)
	}

	var entryID string
	var consumed sql.NullString
	err = tx.QueryRowContext(ctx, s.dialect.Query(
		"SELECT id, consumed_at FROM queue_entries WHERE item_id = ?"), itemID).
		Scan(&entryID, &consumed)
	switch {
	case err == nil:
		if !consumed.Valid {
			return nil, fmt.Errorf("queue item %q: %w", itemID, store.ErrDuplicate)
		}
		position, err := s.nextQueuePosition(ctx, tx)
		if err != nil {
			return nil, err
		}
		if _, err := tx.ExecContext(ctx, s.dialect.Query(`
			UPDATE queue_entries SET consumed_at = NULL, position = ?, updated_at = ?
			WHERE id = ?`), position, now, entryID); err != nil {
			return nil, fmt.Errorf("reactivate queue entry: %w", err)
		}
	case errors.Is(err, sql.ErrNoRows):
		position, err := s.nextQueuePosition(ctx, tx)
		if err != nil {
			return nil, err
		}
		entryID = uuid.NewString()
		if _, err := tx.ExecContext(ctx, s.dialect.Query(`
			INSERT INTO queue_entries (id, item_id, position, consumed_at, added_at, updated_at)
			VALUES (?, ?, ?, NULL, ?, ?)`), entryID, itemID, position, now, now); err != nil {
			return nil, fmt.Errorf("insert queue entry: %w", err)
		}
	default:
		return nil, fmt.Errorf("look up queue entry: %w", err)
	}

	if err := s.renumberQueue(ctx, tx); err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return s.GetQueueEntry(ctx, entryID)
}

// GetQueueEntry returns one entry together with its item.
func (s *SQLStore) GetQueueEntry(ctx context.Context, id string) (*model.QueueEntry, error) {
	row := s.db.QueryRowContext(ctx, s.dialect.Query(
		"SELECT "+queueEntryColumns+" FROM queue_entries WHERE id = ?"), id)
	entry, err := scanQueueEntry(row)
	if err != nil {
		return nil, err
	}
	items, err := s.loadItemsByIDs(ctx, []string{entry.ItemID})
	if err != nil {
		return nil, err
	}
	entry.Item = items[entry.ItemID]
	return entry, nil
}

// ListQueueEntries returns the active entries in playing order, optionally
// followed by the consumed history, most recently consumed first.
func (s *SQLStore) ListQueueEntries(ctx context.Context, includeConsumed bool) ([]model.QueueEntry, error) {
	entries := []model.QueueEntry{}

	active, err := s.queryQueueEntries(ctx,
		"SELECT "+queueEntryColumns+" FROM queue_entries WHERE consumed_at IS NULL ORDER BY position, id")
	if err != nil {
		return nil, err
	}
	entries = append(entries, active...)

	if includeConsumed {
		consumed, err := s.queryQueueEntries(ctx,
			"SELECT "+queueEntryColumns+" FROM queue_entries WHERE consumed_at IS NOT NULL ORDER BY consumed_at DESC, id")
		if err != nil {
			return nil, err
		}
		entries = append(entries, consumed...)
	}

	if err := s.attachQueueItems(ctx, entries); err != nil {
		return nil, err
	}
	return entries, nil
}

// DeleteQueueEntry removes an entry, active or consumed, and renumbers the
// remaining active entries.
func (s *SQLStore) DeleteQueueEntry(ctx context.Context, id string) (bool, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer func() { _ = tx.Rollback() }()

	result, err := tx.ExecContext(ctx, s.dialect.Query(
		"DELETE FROM queue_entries WHERE id = ?"), id)
	if err != nil {
		return false, fmt.Errorf("delete queue entry: %w", err)
	}
	affected, err := result.RowsAffected()
	if err != nil {
		return false, err
	}
	if affected == 0 {
		return false, nil
	}
	if err := s.renumberQueue(ctx, tx); err != nil {
		return false, err
	}
	if err := tx.Commit(); err != nil {
		return false, err
	}
	return true, nil
}

// ConsumeQueueEntry marks an entry as consumed, then renumbers the entries that
// are still active so no position gap appears. Consuming an entry that is
// already consumed is a no-op that returns the entry unchanged.
func (s *SQLStore) ConsumeQueueEntry(ctx context.Context, id string) (*model.QueueEntry, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	var consumed sql.NullString
	err = tx.QueryRowContext(ctx, s.dialect.Query(
		"SELECT consumed_at FROM queue_entries WHERE id = ?"), id).Scan(&consumed)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("look up queue entry: %w", err)
	}

	if !consumed.Valid {
		now := nowString()
		if _, err := tx.ExecContext(ctx, s.dialect.Query(
			"UPDATE queue_entries SET consumed_at = ?, updated_at = ? WHERE id = ?"),
			now, now, id); err != nil {
			return nil, fmt.Errorf("consume queue entry: %w", err)
		}
		if err := s.renumberQueue(ctx, tx); err != nil {
			return nil, err
		}
	}

	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return s.GetQueueEntry(ctx, id)
}

// RestoreQueueEntry clears the consumed timestamp and appends the entry to the
// end of the active queue. Restoring an entry that is already active is a no-op.
func (s *SQLStore) RestoreQueueEntry(ctx context.Context, id string) (*model.QueueEntry, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	var consumed sql.NullString
	err = tx.QueryRowContext(ctx, s.dialect.Query(
		"SELECT consumed_at FROM queue_entries WHERE id = ?"), id).Scan(&consumed)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("look up queue entry: %w", err)
	}

	if consumed.Valid {
		position, err := s.nextQueuePosition(ctx, tx)
		if err != nil {
			return nil, err
		}
		now := nowString()
		if _, err := tx.ExecContext(ctx, s.dialect.Query(`
			UPDATE queue_entries SET consumed_at = NULL, position = ?, updated_at = ?
			WHERE id = ?`), position, now, id); err != nil {
			return nil, fmt.Errorf("restore queue entry: %w", err)
		}
		if err := s.renumberQueue(ctx, tx); err != nil {
			return nil, err
		}
	}

	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return s.GetQueueEntry(ctx, id)
}

// ReorderQueueEntry moves an active entry to position among the active entries,
// clamping the target to the ends of the queue, and renumbers the rest.
//
// A consumed entry cannot be reordered: it is history, not part of the playing
// order. That is a caller error rather than a missing row, so it is rejected
// with a plain error the API can map to a validation response.
func (s *SQLStore) ReorderQueueEntry(ctx context.Context, id string, position int) (*model.QueueEntry, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback() }()

	var consumed sql.NullString
	err = tx.QueryRowContext(ctx, s.dialect.Query(
		"SELECT consumed_at FROM queue_entries WHERE id = ?"), id).Scan(&consumed)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("look up queue entry: %w", err)
	}
	if consumed.Valid {
		return nil, fmt.Errorf("reorder queue entry %q: entry is consumed", id)
	}

	rows, err := tx.QueryContext(ctx, s.dialect.Query(
		"SELECT id FROM queue_entries WHERE consumed_at IS NULL ORDER BY position, id"))
	if err != nil {
		return nil, fmt.Errorf("read queue order: %w", err)
	}
	ids := []string{}
	current := -1
	for rows.Next() {
		var activeID string
		if err := rows.Scan(&activeID); err != nil {
			_ = rows.Close()
			return nil, err
		}
		if activeID == id {
			current = len(ids)
		}
		ids = append(ids, activeID)
	}
	if err := rows.Err(); err != nil {
		_ = rows.Close()
		return nil, err
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if current < 0 {
		return nil, store.ErrNotFound
	}

	if position < 0 {
		position = 0
	}
	if position > len(ids)-1 {
		position = len(ids) - 1
	}

	// Pull the entry out and splice it back in at the clamped position.
	ids = append(ids[:current], ids[current+1:]...)
	ids = append(ids, "")
	copy(ids[position+1:], ids[position:])
	ids[position] = id

	if err := s.writeQueuePositions(ctx, tx, ids); err != nil {
		return nil, err
	}
	// Renumbering changes no row count, so the change token needs this stamp.
	if _, err := tx.ExecContext(ctx, s.dialect.Query(
		"UPDATE queue_entries SET updated_at = ? WHERE id = ?"), nowString(), id); err != nil {
		return nil, fmt.Errorf("touch reordered queue entry: %w", err)
	}

	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return s.GetQueueEntry(ctx, id)
}
