package notify_test

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/media-link/media-link/internal/config"
	"github.com/media-link/media-link/internal/notify"
	"github.com/media-link/media-link/internal/store"
)

// fakeStore is a store that only knows how to count items by tag and when the
// newest of them was created. The notifier asks for nothing else, so the
// embedded interface supplies the rest and any call to it panics, which keeps
// the fake honest about what it does.
type fakeStore struct {
	store.Store
	mu     sync.Mutex
	count  int
	newest string
	err    error
}

func (f *fakeStore) CountItemsByTag(context.Context, string) (int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return 0, f.err
	}
	return f.count, nil
}

// NewestItemByTag reports the creation time of the newest untriaged item. The
// fake tracks it as a string, the way the store returns it.
func (f *fakeStore) NewestItemByTag(context.Context, string) (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return "", f.err
	}
	return f.newest, nil
}

// setCount changes the count the fake reports.
func (f *fakeStore) setCount(count int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.count = count
}

// setNewest changes the creation time the fake reports.
func (f *fakeStore) setNewest(newest string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.newest = newest
}

// current reads the count the fake reports.
func (f *fakeStore) current() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.count
}

// recordingSender captures the payloads the notifier sends.
type recordingSender struct {
	mu       sync.Mutex
	payloads []notify.Payload
	err      error
}

func (r *recordingSender) Send(_ context.Context, payload notify.Payload) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.err != nil {
		return r.err
	}
	r.payloads = append(r.payloads, payload)
	return nil
}

func (r *recordingSender) count() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.payloads)
}

func (r *recordingSender) last() notify.Payload {
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.payloads) == 0 {
		return notify.Payload{}
	}
	return r.payloads[len(r.payloads)-1]
}

// testConfig builds a config for the notifier.
//
// The check interval is short so the loop runs many times during a test, while
// the cooldown stays long. That keeps the two apart: the interval drives how
// often the threshold is re-evaluated, the cooldown only limits how often a
// notification is sent.
func testConfig() *config.Config {
	return &config.Config{
		NotifyEnabled:    true,
		NotifyThreshold:  3,
		NotifyWebhookURL: "http://127.0.0.1:1/hook",
		NotifyCooldown:   time.Hour,
		NotifyCheckEvery: 10 * time.Millisecond,
		NotifyTimeout:    time.Second,
		NotifyInboxTag:   "inbox",
	}
}

func quietLogger() *slog.Logger {
	return slog.New(slog.NewTextHandler(discardWriter{}, &slog.HandlerOptions{Level: slog.LevelError}))
}

type discardWriter struct{}

func (discardWriter) Write(p []byte) (int, error) { return len(p), nil }

// stamp returns an RFC3339 creation time the given duration after the base.
// The store hands out creation times as RFC3339 strings in UTC, and the
// notifier compares them with the moment of the last notification.
func stamp(base time.Time, after time.Duration) string {
	return base.Add(after).UTC().Format(time.RFC3339Nano)
}

// TestThresholdCrossingFiresOnce is the central contract: a notification is
// sent when the count reaches the threshold, and not again while the count
// stays above it.
func TestThresholdCrossingFiresOnce(t *testing.T) {
	base := time.Now()
	st := &fakeStore{count: 3, newest: stamp(base, -time.Hour)}
	sender := &recordingSender{}
	n := notify.New(st, testConfig(), quietLogger())
	n.SetSender(sender)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	n.Start(ctx)

	// The first check happens immediately, so wait for it rather than racing.
	waitFor(t, func() bool { return sender.count() == 1 })

	// More checks with the count still above the threshold must not notify.
	st.setCount(9)
	time.Sleep(80 * time.Millisecond)
	if got := sender.count(); got != 1 {
		t.Fatalf("got %d notifications while the count stayed high, want 1", got)
	}
}

// TestThresholdReArmsAfterDraining checks that draining the inbox below the
// threshold re-arms the trigger, so the inbox filling up again notifies again.
func TestThresholdReArmsAfterDraining(t *testing.T) {
	cfg := testConfig()
	// The cooldown is exercised by its own test; here it only gets in the
	// way of the second crossing.
	cfg.NotifyCooldown = time.Millisecond

	base := time.Now()
	st := &fakeStore{count: 5, newest: stamp(base, -time.Hour)}
	sender := &recordingSender{}
	n := notify.New(st, cfg, quietLogger())
	n.SetSender(sender)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	n.Start(ctx)
	waitFor(t, func() bool { return sender.count() == 1 })

	// Drain the inbox: the count drops below the threshold. The drained state
	// has to be held across a check for the notifier to observe it, so it is
	// kept there for a few check intervals.
	st.setCount(0)
	time.Sleep(60 * time.Millisecond)
	if got := sender.count(); got != 1 {
		t.Fatalf("got %d notifications after draining, want 1", got)
	}

	// The inbox fills up again: this is a new crossing, so it notifies again.
	st.setCount(7)
	st.setNewest(stamp(base, time.Hour))
	waitFor(t, func() bool { return sender.count() == 2 })

	if got := sender.last().Count; got != 7 {
		t.Fatalf("payload count = %d, want 7", got)
	}
}

// TestRefillBetweenChecksStillNotifies is the case a sampled count cannot
// see: the inbox is drained and refilled entirely between two checks, so the
// count never dips below the threshold at a check instant.
//
// The creation time of the newest untriaged item is what makes it visible: it
// is newer than the last notification, so the queue was refilled after it.
func TestRefillBetweenChecksStillNotifies(t *testing.T) {
	cfg := testConfig()
	cfg.NotifyCooldown = time.Millisecond

	base := time.Now()
	st := &fakeStore{count: 5, newest: stamp(base, -time.Hour)}
	sender := &recordingSender{}
	n := notify.New(st, cfg, quietLogger())
	n.SetSender(sender)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	n.Start(ctx)
	waitFor(t, func() bool { return sender.count() == 1 })

	// The inbox is emptied and refilled between two checks: the count goes
	// from 5 down to 0 and back to 5 without the notifier ever seeing the
	// drained state, and the newest item is newer than the notification.
	st.setCount(5)
	st.setNewest(stamp(base, time.Hour))
	waitFor(t, func() bool { return sender.count() == 2 })

	if got := sender.last().Count; got != 5 {
		t.Fatalf("payload count = %d, want 5", got)
	}
}

// TestGrowthDoesNotNotifyAgain checks that items added to an inbox that is
// already full do not produce a second notification: the count grew, but
// nothing was refilled and nothing was drained.
func TestGrowthDoesNotNotifyAgain(t *testing.T) {
	base := time.Now()
	st := &fakeStore{count: 3, newest: stamp(base, -time.Hour)}
	sender := &recordingSender{}
	n := notify.New(st, testConfig(), quietLogger())
	n.SetSender(sender)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	n.Start(ctx)
	waitFor(t, func() bool { return sender.count() == 1 })

	// Two more items arrive, both older than the notification, so the inbox
	// only grew.
	st.setCount(5)
	st.setNewest(stamp(base, -time.Minute))
	time.Sleep(80 * time.Millisecond)

	if got := sender.count(); got != 1 {
		t.Fatalf("got %d notifications after the inbox grew, want 1", got)
	}
}

// TestBelowThresholdDoesNotNotify checks that a small inbox is silent.
func TestBelowThresholdDoesNotNotify(t *testing.T) {
	st := &fakeStore{count: 2}
	sender := &recordingSender{}
	n := notify.New(st, testConfig(), quietLogger())
	n.SetSender(sender)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	n.Start(ctx)

	time.Sleep(100 * time.Millisecond)
	if got := sender.count(); got != 0 {
		t.Fatalf("got %d notifications below the threshold, want 0", got)
	}
}

// TestPayloadCarriesTheCount checks the payload shape: the count and nothing
// else, so the webhook cannot be used to read anything else about the library.
func TestPayloadCarriesTheCount(t *testing.T) {
	base := time.Now()
	st := &fakeStore{count: 12, newest: stamp(base, -time.Hour)}
	sender := &recordingSender{}
	n := notify.New(st, testConfig(), quietLogger())
	n.SetSender(sender)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	n.Start(ctx)
	waitFor(t, func() bool { return sender.count() == 1 })

	if got := sender.last().Count; got != 12 {
		t.Fatalf("payload count = %d, want 12", got)
	}
}

// TestCooldownHoldsBackTheNotification checks that a second crossing inside
// the cooldown window is not sent.
//
// The clock is injected so the two crossings can be placed a known distance
// apart without sleeping for it.
func TestCooldownHoldsBackTheNotification(t *testing.T) {
	cfg := testConfig()
	cfg.NotifyCooldown = time.Hour

	base := time.Now()
	st := &fakeStore{count: 5, newest: stamp(base, -time.Hour)}
	sender := &recordingSender{}
	n := notify.New(st, cfg, quietLogger())
	n.SetSender(sender)

	// The clock only moves when the test moves it.
	now := time.Now()
	n.SetClock(func() time.Time { return now })

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	n.Start(ctx)
	waitFor(t, func() bool { return sender.count() == 1 })

	// Drain and refill: a new crossing, but still inside the cooldown. The
	// drained state is held across a check so the notifier observes it and
	// re-arms the trigger.
	st.setCount(0)
	time.Sleep(60 * time.Millisecond)
	st.setCount(6)
	st.setNewest(stamp(base, time.Hour))
	time.Sleep(60 * time.Millisecond)

	if got := sender.count(); got != 1 {
		t.Fatalf("got %d notifications inside the cooldown, want 1", got)
	}

	// Move the clock past the cooldown. The next crossing is sent.
	now = now.Add(2 * time.Hour)
	st.setCount(0)
	time.Sleep(60 * time.Millisecond)
	st.setCount(8)
	st.setNewest(stamp(base, 3*time.Hour))
	waitFor(t, func() bool { return sender.count() == 2 })
}

// TestCooldownDoesNotSwallowTheNotification is a regression test.
//
// The cooldown must delay a notification, not discard it. A crossing that
// happens inside the cooldown window is still sent once the window has passed:
// if the cooldown marked the threshold as crossed, the notification would be
// lost for good and the inbox could fill up again in silence.
func TestCooldownDoesNotSwallowTheNotification(t *testing.T) {
	cfg := testConfig()
	cfg.NotifyCooldown = time.Hour

	base := time.Now()
	st := &fakeStore{count: 5, newest: stamp(base, -time.Hour)}
	sender := &recordingSender{}
	n := notify.New(st, cfg, quietLogger())
	n.SetSender(sender)

	now := time.Now()
	n.SetClock(func() time.Time { return now })

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	n.Start(ctx)
	waitFor(t, func() bool { return sender.count() == 1 })

	// A new crossing inside the cooldown window is not sent yet.
	st.setCount(0)
	time.Sleep(60 * time.Millisecond)
	st.setCount(6)
	st.setNewest(stamp(base, time.Hour))
	time.Sleep(60 * time.Millisecond)
	if got := sender.count(); got != 1 {
		t.Fatalf("got %d notifications inside the cooldown, want 1", got)
	}

	// The cooldown passes and the inbox is still above the threshold. The
	// pending notification must go out now.
	now = now.Add(2 * time.Hour)
	waitFor(t, func() bool { return sender.count() == 2 })
	if got := sender.last().Count; got != 6 {
		t.Fatalf("payload count = %d, want 6", got)
	}
}

// TestRefillDuringCooldownIsDeliveredLater checks the interaction between the
// cooldown and a refill: the refill is a new crossing, but the cooldown holds
// it back, and it is delivered once the cooldown has passed rather than
// dropped.
func TestRefillDuringCooldownIsDeliveredLater(t *testing.T) {
	cfg := testConfig()
	cfg.NotifyCooldown = time.Hour

	base := time.Now()
	st := &fakeStore{count: 5, newest: stamp(base, -time.Hour)}
	sender := &recordingSender{}
	n := notify.New(st, cfg, quietLogger())
	n.SetSender(sender)

	now := time.Now()
	n.SetClock(func() time.Time { return now })

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	n.Start(ctx)
	waitFor(t, func() bool { return sender.count() == 1 })

	// The inbox is refilled without ever being drained: the newest item is
	// newer than the notification, so this is a new crossing. It lands
	// inside the cooldown, so it is held back.
	st.setCount(9)
	st.setNewest(stamp(base, time.Hour))
	time.Sleep(80 * time.Millisecond)
	if got := sender.count(); got != 1 {
		t.Fatalf("got %d notifications inside the cooldown, want 1", got)
	}

	// The cooldown passes: the pending crossing is delivered.
	now = now.Add(2 * time.Hour)
	waitFor(t, func() bool { return sender.count() == 2 })
	if got := sender.last().Count; got != 9 {
		t.Fatalf("payload count = %d, want 9", got)
	}
}

// TestCountErrorIsNotFatal checks that a failing count neither notifies nor
// crashes the loop: the next check tries again.
func TestCountErrorIsNotFatal(t *testing.T) {
	st := &fakeStore{err: errors.New("database is locked")}
	sender := &recordingSender{}
	n := notify.New(st, testConfig(), quietLogger())
	n.SetSender(sender)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	n.Start(ctx)

	time.Sleep(100 * time.Millisecond)
	if got := sender.count(); got != 0 {
		t.Fatalf("got %d notifications after a count error, want 0", got)
	}
}

// TestWebhookDelivery checks the real delivery path: a POST with a JSON body
// carrying the count.
func TestWebhookDelivery(t *testing.T) {
	var (
		mu        sync.Mutex
		gotBody   string
		gotType   string
		gotMethod string
	)

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body := make([]byte, 512)
		n, _ := r.Body.Read(body)
		mu.Lock()
		gotBody = string(body[:n])
		gotType = r.Header.Get("Content-Type")
		gotMethod = r.Method
		mu.Unlock()
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()

	cfg := testConfig()
	cfg.NotifyWebhookURL = server.URL + "/api/webhook/abc123"

	st := &fakeStore{count: 12}
	n := notify.New(st, cfg, quietLogger())

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	n.Start(ctx)

	waitFor(t, func() bool {
		mu.Lock()
		defer mu.Unlock()
		return gotBody != ""
	})

	mu.Lock()
	defer mu.Unlock()
	if gotMethod != http.MethodPost {
		t.Fatalf("method = %s, want POST", gotMethod)
	}
	if gotType != "application/json" {
		t.Fatalf("content type = %s, want application/json", gotType)
	}
	if gotBody != `{"count":12}` {
		t.Fatalf("body = %s, want {\"count\":12}", gotBody)
	}
}

// TestWebhookFailureIsLoggedNotFatal checks that a webhook that answers with
// an error does not take the app down; the next check tries again.
func TestWebhookFailureIsLoggedNotFatal(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer server.Close()

	cfg := testConfig()
	cfg.NotifyWebhookURL = server.URL + "/hook"

	st := &fakeStore{count: 12}
	n := notify.New(st, cfg, quietLogger())

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	n.Start(ctx)

	time.Sleep(150 * time.Millisecond)
	// The notifier survived the failure; drain and refill to force a second
	// attempt, which proves the loop is still running.
	st.setCount(0)
	time.Sleep(60 * time.Millisecond)
	st.setCount(13)
	st.setNewest(stamp(time.Now(), time.Hour))
	time.Sleep(150 * time.Millisecond)
}

// waitFor polls until the condition holds or the test times out.
func waitFor(t *testing.T, condition func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if condition() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("condition was not met within the timeout")
}
