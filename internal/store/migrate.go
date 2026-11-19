package store

import (
	"context"
	"database/sql"
	"fmt"

	"github.com/media-link/media-link/migrations"
)

const createMigrationsTable = `
CREATE TABLE IF NOT EXISTS schema_migrations (
    version    INTEGER PRIMARY KEY,
    name       TEXT NOT NULL,
    applied_at TEXT NOT NULL
)`

// Migrate applies all embedded migrations that have not yet been recorded.
func Migrate(ctx context.Context, db *sql.DB, d Dialect, logger interface{ Info(string, ...any) }) error {
	if _, err := db.ExecContext(ctx, d.Query(createMigrationsTable)); err != nil {
		return fmt.Errorf("create migrations table: %w", err)
	}

	files, err := migrations.ForDriver(d.Name())
	if err != nil {
		return err
	}

	for _, file := range files {
		var applied int
		err := db.QueryRowContext(ctx, d.Query("SELECT COUNT(*) FROM schema_migrations WHERE version = ?"), file.Version).Scan(&applied)
		if err != nil {
			return fmt.Errorf("check migration %d: %w", file.Version, err)
		}
		if applied > 0 {
			continue
		}

		sqlText, err := migrations.Read(file.Path)
		if err != nil {
			return err
		}

		tx, err := db.BeginTx(ctx, nil)
		if err != nil {
			return fmt.Errorf("begin migration %d: %w", file.Version, err)
		}
		if _, err := tx.ExecContext(ctx, d.Query(sqlText)); err != nil {
			_ = tx.Rollback()
			return fmt.Errorf("apply migration %d (%s): %w", file.Version, file.Name, err)
		}
		if _, err := tx.ExecContext(ctx,
			d.Query("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)"),
			file.Version, file.Name, nowString(),
		); err != nil {
			_ = tx.Rollback()
			return fmt.Errorf("record migration %d: %w", file.Version, err)
		}
		if err := tx.Commit(); err != nil {
			return fmt.Errorf("commit migration %d: %w", file.Version, err)
		}
		if logger != nil {
			logger.Info("applied migration", "version", file.Version, "name", file.Name)
		}
	}
	return nil
}
