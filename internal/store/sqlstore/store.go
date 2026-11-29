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
	"sort"
	"strconv"
	"strings"
	"time"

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
	return tx.Commit()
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

// Stats computes aggregate counts for the statistics endpoint.
func (s *SQLStore) Stats(ctx context.Context) (*model.Stats, error) {
	stats := &model.Stats{
		ByType:   []model.CountByValue{},
		ByStatus: []model.CountByValue{},
		ByTag:    []model.CountByValue{},
	}

	if err := s.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM media_items").Scan(&stats.TotalItems); err != nil {
		return nil, err
	}
	if err := s.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM tags").Scan(&stats.TotalTags); err != nil {
		return nil, err
	}

	var avg sql.NullFloat64
	if err := s.db.QueryRowContext(ctx, "SELECT AVG(rating), COUNT(rating) FROM media_items").Scan(&avg, &stats.RatedItems); err != nil {
		return nil, err
	}
	if avg.Valid {
		stats.AverageRating = avg.Float64
	}

	if err := s.queryCounts(ctx, "SELECT media_type, COUNT(*) FROM media_items GROUP BY media_type ORDER BY COUNT(*) DESC, media_type", &stats.ByType); err != nil {
		return nil, err
	}
	if err := s.queryCounts(ctx, "SELECT status, COUNT(*) FROM media_items GROUP BY status ORDER BY COUNT(*) DESC, status", &stats.ByStatus); err != nil {
		return nil, err
	}
	if err := s.queryCounts(ctx, `SELECT t.name, COUNT(mt.media_item_id) FROM tags t
		JOIN media_tags mt ON mt.tag_id = t.id
		GROUP BY t.name ORDER BY COUNT(mt.media_item_id) DESC, t.name LIMIT 10`, &stats.ByTag); err != nil {
		return nil, err
	}

	now := time.Now().UTC()
	if err := s.db.QueryRowContext(ctx,
		"SELECT COUNT(*) FROM media_items WHERE created_at >= ?", timeString(now.AddDate(0, 0, -7)),
	).Scan(&stats.AddedLast7Days); err != nil {
		return nil, err
	}
	if err := s.db.QueryRowContext(ctx,
		"SELECT COUNT(*) FROM media_items WHERE created_at >= ?", timeString(now.AddDate(0, 0, -30)),
	).Scan(&stats.AddedLast30Day); err != nil {
		return nil, err
	}
	return stats, nil
}

func (s *SQLStore) queryCounts(ctx context.Context, query string, out *[]model.CountByValue) error {
	rows, err := s.db.QueryContext(ctx, s.dialect.Query(query))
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

// changeTokenQuery folds both mutable tables into one statement, so the poll
// costs a single round trip. Each MAX(updated_at) is an index seek (the DESC
// indexes put the newest value first) and each COUNT(*) walks the narrowest
// index instead of the table rows, which keeps the query cheap enough to run
// every few seconds from every open tab.
const changeTokenQuery = `SELECT
	(SELECT COUNT(*) FROM media_items),
	(SELECT COALESCE(MAX(updated_at), '') FROM media_items),
	(SELECT COUNT(*) FROM tags),
	(SELECT COALESCE(MAX(updated_at), '') FROM tags)`

// ChangeToken returns a token that changes whenever an item or a tag is
// created, updated, renamed or deleted.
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
// rewritten by CreateItem/UpdateItem, which bump media_items.updated_at.
func (s *SQLStore) ChangeToken(ctx context.Context) (string, error) {
	var itemCount int
	var itemUpdated string
	var tagCount int
	var tagUpdated string
	err := s.db.QueryRowContext(ctx, s.dialect.Query(changeTokenQuery)).
		Scan(&itemCount, &itemUpdated, &tagCount, &tagUpdated)
	if err != nil {
		return "", fmt.Errorf("change token: %w", err)
	}
	return fmt.Sprintf("i:%d:%s|t:%d:%s", itemCount, itemUpdated, tagCount, tagUpdated), nil
}
