package handlers

import (
	"sync"
	"time"
)

// rateLimiter is a fixed-window per-principal limiter for metadata fetches.
// It is deliberately small and in-process: the limits protect a single server
// from accidental bursts, not coordinated distributed abuse.
type rateLimiter struct {
	mu      sync.Mutex
	windows map[string]*rateWindow
	limit   int
}

type rateWindow struct {
	start time.Time
	count int
}

func newRateLimiter(perMinute int) *rateLimiter {
	if perMinute < 1 {
		perMinute = 30
	}
	return &rateLimiter{
		windows: make(map[string]*rateWindow),
		limit:   perMinute,
	}
}

// allow reports whether a request is permitted and, when it is not, how many
// seconds remain in the current window.
func (l *rateLimiter) allow(key string) (bool, int) {
	l.mu.Lock()
	defer l.mu.Unlock()

	now := time.Now()
	window := l.windows[key]
	if window == nil || now.Sub(window.start) >= time.Minute {
		window = &rateWindow{start: now}
		l.windows[key] = window
	}
	if window.count >= l.limit {
		remaining := int((time.Minute - now.Sub(window.start)).Seconds()) + 1
		return false, remaining
	}
	window.count++
	if len(l.windows) > 1024 {
		for id, stale := range l.windows {
			if now.Sub(stale.start) >= time.Minute {
				delete(l.windows, id)
			}
		}
	}
	return true, 0
}
