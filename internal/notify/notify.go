// Package notify watches the inbox and sends a webhook when it grows.
//
// The trigger is a threshold, not a per-item event: a burst of feed items
// should produce one notification, not one per item. The notifier counts the
// items that are still waiting to be triaged and fires when that count reaches
// the configured threshold.
//
// Two rules keep the notifications from turning into a stream:
//
//   - The trigger is a refill, not a level. A notification is sent when the
//     count is at or above the threshold and the inbox has been refilled since
//     the last notification: either because it was drained, or because new
//     untriaged items arrived. An inbox that only grows does not notify again,
//     so a full inbox does not produce a notification on every check.
//   - A cooldown puts a floor on the time between two notifications, so a
//     stream of short bursts cannot outrun the crossing. It delays a
//     notification rather than discarding it: a refill inside the window is
//     delivered once the window has passed.
//
// The count itself is one indexed COUNT over the tag join, which is the same
// filter the inbox page uses.
package notify

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/media-link/media-link/internal/config"
	"github.com/media-link/media-link/internal/store"
)

// Notifier polls the inbox count and sends a webhook when it grows too large.
type Notifier struct {
	store  store.Store
	cfg    *config.Config
	client *http.Client
	logger *slog.Logger
	now    func() time.Time
	send   Sender

	// drained records that the inbox has been seen without untriaged items
	// since the last notification. It is what re-arms the trigger: a count
	// that goes back up after that is a new crossing.
	drained bool

	// lastSent is when the last notification went out. It enforces the
	// cooldown and survives a restart only for the lifetime of the process.
	lastSent time.Time

	mu sync.Mutex
}

// Sender delivers one notification payload. It exists so the delivery can be
// observed in a test without standing up an HTTP server.
type Sender interface {
	Send(ctx context.Context, payload Payload) error
}

// Payload is the JSON document posted to the webhook.
//
// It carries the count and nothing else: the recipient is expected to build
// its own message from it. Keeping the payload minimal means the shape is
// stable and the webhook endpoint cannot be used to read anything about the
// library beyond how much is waiting in the inbox.
type Payload struct {
	// Count is the number of untriaged items.
	Count int `json:"count"`
}

// New creates a Notifier from configuration.
func New(st store.Store, cfg *config.Config, logger *slog.Logger) *Notifier {
	return &Notifier{
		store:  st,
		cfg:    cfg,
		client: &http.Client{Timeout: cfg.NotifyTimeout},
		logger: logger,
		now:    time.Now,
		send:   nil,
	}
}

// SetSender replaces the delivery mechanism. It is used by tests to observe
// the payload without making HTTP requests.
func (n *Notifier) SetSender(sender Sender) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.send = sender
}

// SetClock replaces the clock the cooldown is measured against. It is used by
// tests to place two notifications a known distance apart.
func (n *Notifier) SetClock(now func() time.Time) {
	n.mu.Lock()
	defer n.mu.Unlock()
	n.now = now
}

// Start runs the check loop until ctx is cancelled.
//
// The first check happens immediately, so a threshold that was already
// crossed before a restart is noticed without waiting for a full interval.
func (n *Notifier) Start(ctx context.Context) {
	go func() {
		n.check(ctx)
		ticker := time.NewTicker(n.cfg.NotifyCheckEvery)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				n.check(ctx)
			}
		}
	}()
}

// check runs one pass: it counts the untriaged items and decides whether the
// threshold has been crossed.
//
// The crossing is detected from the newest untriaged item rather than from
// the count alone. The count is a sample: a check that happens to land after
// the inbox was drained and refilled would see a count that never dipped
// below the threshold, and would read as "the threshold is still crossed"
// even though the queue was emptied in between. The creation time of the
// newest untriaged item says exactly that: if it is newer than the last
// notification, the queue was refilled after that notification, so this is a
// new crossing.
func (n *Notifier) check(ctx context.Context) {
	count, err := n.store.CountItemsByTag(ctx, n.cfg.NotifyInboxTag)
	if err != nil {
		if ctx.Err() == nil {
			n.logger.Error("count untriaged items", "error", err)
		}
		return
	}

	newest, err := n.store.NewestItemByTag(ctx, n.cfg.NotifyInboxTag)
	if err != nil {
		if ctx.Err() == nil {
			n.logger.Error("read newest untriaged item", "error", err)
		}
		return
	}

	threshold := n.cfg.NotifyThreshold
	if count < threshold {
		// The inbox is back under the threshold. This is the state that
		// re-arms the trigger: the next time the count reaches the
		// threshold, it is a new crossing.
		n.mu.Lock()
		n.drained = true
		n.mu.Unlock()
		return
	}

	n.mu.Lock()
	lastSent := n.lastSent
	drained := n.drained
	n.mu.Unlock()

	if !lastSent.IsZero() && !drained && !refilledAfter(newest, lastSent) {
		// The threshold was crossed before, the queue was never drained, and
		// nothing was added to it since the last notification. The count may
		// have grown, but the crossing happened once and notifying again
		// would only repeat the same message.
		return
	}

	if !lastSent.IsZero() && n.now().Sub(lastSent) < n.cfg.NotifyCooldown {
		// The crossing happened inside the cooldown window. The threshold is
		// deliberately not marked as crossed: the notification was never
		// sent, so the next check has to try again. Marking it here would
		// swallow the notification for good, since nothing else would ever
		// consider this crossing again.
		n.logger.Debug("notification suppressed by cooldown",
			"count", count, "since_last", n.now().Sub(lastSent).String())
		return
	}

	if err := n.deliver(ctx, count); err != nil {
		n.logger.Error("send notification", "count", count, "error", err)
		return
	}

	n.mu.Lock()
	n.lastSent = n.now()
	// The inbox is full again, so it is no longer drained. The next crossing
	// needs a drain or a refill to re-arm it.
	n.drained = false
	n.mu.Unlock()
	n.logger.Info("notification sent", "count", count, "threshold", threshold)
}

// refilledAfter reports whether the newest untriaged item was created after
// the given moment.
//
// The creation time is parsed rather than compared as a string. The stored
// timestamps are RFC3339 with trailing zeros trimmed, so a timestamp that
// lands exactly on the second has no fractional part and compares as a string
// *after* one with a fraction in the same second. Parsing avoids that.
func refilledAfter(newest string, moment time.Time) bool {
	if newest == "" {
		return false
	}
	created, err := time.Parse(time.RFC3339Nano, newest)
	if err != nil {
		// An unparseable timestamp is treated as "nothing new", so a bad
		// timestamp cannot cause a stream of notifications.
		return false
	}
	return created.After(moment)
}

// deliver posts the payload to the configured webhook.
func (n *Notifier) deliver(ctx context.Context, count int) error {
	payload := Payload{Count: count}

	n.mu.Lock()
	sender := n.send
	n.mu.Unlock()
	if sender != nil {
		return sender.Send(ctx, payload)
	}

	body, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("encode payload: %w", err)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, n.cfg.NotifyWebhookURL, bytes.NewReader(body))
	if err != nil {
		return fmt.Errorf("build request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "MediaLink/1.0 (+https://github.com/media-link/media-link)")

	resp, err := n.client.Do(req)
	if err != nil {
		return fmt.Errorf("post webhook: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("webhook returned %s", resp.Status)
	}
	return nil
}
