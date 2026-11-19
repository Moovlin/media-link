// Package opener builds a configured Store, including migrations.
package opener

import (
	"context"
	"fmt"
	"log/slog"

	"github.com/media-link/media-link/internal/config"
	"github.com/media-link/media-link/internal/store"
	"github.com/media-link/media-link/internal/store/postgres"
	"github.com/media-link/media-link/internal/store/sqlite"
	"github.com/media-link/media-link/internal/store/sqlstore"
)

// Open opens the configured database, applies migrations and returns a Store.
func Open(ctx context.Context, cfg *config.Config, logger *slog.Logger) (store.Store, error) {
	switch cfg.DBDriver {
	case "sqlite":
		db, err := sqlite.Open(cfg.DBDSN)
		if err != nil {
			return nil, err
		}
		if err := db.PingContext(ctx); err != nil {
			_ = db.Close()
			return nil, fmt.Errorf("ping sqlite: %w", err)
		}
		if err := store.Migrate(ctx, db, store.SQLite, logger); err != nil {
			_ = db.Close()
			return nil, err
		}
		logger.Info("database ready", "driver", "sqlite", "path", cfg.DBDSN)
		return sqlstore.New(db, store.SQLite), nil

	case "postgres":
		dsn, err := cfg.PostgresDSN()
		if err != nil {
			return nil, err
		}
		logger.Info("connecting to database", "driver", "postgres", "dsn", config.RedactDSN(dsn))
		db, err := postgres.Open(ctx, dsn, cfg.DBMaxOpenConns, cfg.DBMaxIdleConns, cfg.DBConnMaxLifetime)
		if err != nil {
			return nil, err
		}
		if err := store.Migrate(ctx, db, store.Postgres, logger); err != nil {
			_ = db.Close()
			return nil, err
		}
		logger.Info("database ready", "driver", "postgres")
		return sqlstore.New(db, store.Postgres), nil

	default:
		return nil, fmt.Errorf("unsupported database driver %q", cfg.DBDriver)
	}
}
