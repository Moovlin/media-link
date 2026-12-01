package metadata

import (
	"context"
	"log/slog"
	"sync"
	"time"

	"github.com/media-link/media-link/internal/config"
	"github.com/media-link/media-link/internal/model"
	"github.com/media-link/media-link/internal/netguard"
	"golang.org/x/sync/singleflight"
)

const (
	defaultCacheTTL       = 10 * time.Minute
	defaultMaxConcurrency = 4
	maxCacheEntries       = 512
)

type cacheEntry struct {
	meta      *model.Metadata
	expiresAt time.Time
}

// CachedFetcher adds a TTL cache, request coalescing and a concurrency limit
// around a Fetcher. Errors are never cached so a transient failure can be
// retried immediately.
type CachedFetcher struct {
	next   Fetcher
	ttl    time.Duration
	sem    chan struct{}
	group  singleflight.Group
	logger *slog.Logger

	mu    sync.Mutex
	cache map[string]cacheEntry
}

// NewService wraps next with the limits configured on cfg. Zero values (for
// example in tests that build Config by hand) fall back to safe defaults.
func NewService(cfg *config.Config, logger *slog.Logger, next Fetcher) Fetcher {
	ttl := cfg.MetadataCacheTTL
	if ttl <= 0 {
		ttl = defaultCacheTTL
	}
	max := cfg.MetadataMaxConcurrency
	if max <= 0 {
		max = defaultMaxConcurrency
	}
	return &CachedFetcher{
		next:   next,
		ttl:    ttl,
		sem:    make(chan struct{}, max),
		logger: logger,
		cache:  make(map[string]cacheEntry),
	}
}

// Fetch returns cached metadata when available, otherwise it performs one
// fetch per URL even when several requests arrive at the same time.
func (s *CachedFetcher) Fetch(ctx context.Context, rawURL string) (*model.Metadata, error) {
	key := netguard.NormalizeURL(rawURL)
	if meta, ok := s.lookup(key); ok {
		return meta, nil
	}

	value, err, _ := s.group.Do(key, func() (any, error) {
		if meta, ok := s.lookup(key); ok {
			return meta, nil
		}
		select {
		case s.sem <- struct{}{}:
		case <-ctx.Done():
			return nil, ctx.Err()
		}
		defer func() { <-s.sem }()

		started := time.Now()
		meta, err := s.next.Fetch(ctx, rawURL)
		if err != nil {
			return nil, err
		}
		s.store(key, meta)
		if s.logger != nil {
			s.logger.Debug("metadata fetched",
				"url", key,
				"source", meta.Source,
				"duration_ms", time.Since(started).Milliseconds(),
			)
		}
		return cloneMetadata(meta), nil
	})
	if err != nil {
		return nil, err
	}
	meta, ok := value.(*model.Metadata)
	if !ok {
		return nil, ErrNoMetadata
	}
	return meta, nil
}

func (s *CachedFetcher) lookup(key string) (*model.Metadata, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	entry, ok := s.cache[key]
	if !ok {
		return nil, false
	}
	if time.Now().After(entry.expiresAt) {
		delete(s.cache, key)
		return nil, false
	}
	return cloneMetadata(entry.meta), true
}

func (s *CachedFetcher) store(key string, meta *model.Metadata) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.cache) >= maxCacheEntries {
		now := time.Now()
		for cachedKey, entry := range s.cache {
			if now.After(entry.expiresAt) {
				delete(s.cache, cachedKey)
			}
		}
		for len(s.cache) >= maxCacheEntries {
			for cachedKey := range s.cache {
				delete(s.cache, cachedKey)
				break
			}
		}
	}
	s.cache[key] = cacheEntry{meta: cloneMetadata(meta), expiresAt: time.Now().Add(s.ttl)}
}

func cloneMetadata(meta *model.Metadata) *model.Metadata {
	if meta == nil {
		return nil
	}
	clone := *meta
	return &clone
}
