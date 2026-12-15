package api_test

import (
	"encoding/json"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/media-link/media-link/internal/config"
	"github.com/media-link/media-link/internal/model"
)

// queueListResponse mirrors the list body the web UI is coded against.
type queueListResponse struct {
	Entries []model.QueueEntry `json:"entries"`
	Count   int                `json:"count"`
}

// problemResponse is the subset of an RFC 9457 body the tests assert on.
type problemResponse struct {
	Title  string `json:"title"`
	Detail string `json:"detail"`
	Status int    `json:"status"`
}

// queueTestConfig builds a config like newTestEnv does, but lets a test choose
// the QueueMarkDone option it needs to exercise.
func queueTestConfig(t *testing.T, markDone bool) *config.Config {
	t.Helper()
	return &config.Config{
		DBDriver:             "sqlite",
		DBDSN:                filepath.Join(tempDir(t), "test.db"),
		AuthStrategies:       []string{"token"},
		MetadataFetchEnabled: false,
		MetadataFetchTimeout: time.Second,
		MetadataMaxBodyBytes: 1 << 20,
		QueueMarkDone:        markDone,
	}
}

// createQueueItem creates an item through the API and returns it.
func createQueueItem(t *testing.T, env *testEnv, title string) model.Item {
	t.Helper()
	rec := env.do(t, http.MethodPost, "/api/v1/items",
		`{"title":"`+title+`","url":"https://example.com/`+strings.ToLower(title)+`"}`, true)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create item %q status = %d: %s", title, rec.Code, rec.Body.String())
	}
	return decode[model.Item](t, rec)
}

// enqueueItem adds an item to the queue and returns the entry.
func enqueueItem(t *testing.T, env *testEnv, itemID string) model.QueueEntry {
	t.Helper()
	rec := env.do(t, http.MethodPost, "/api/v1/queue", `{"item_id":"`+itemID+`"}`, true)
	if rec.Code != http.StatusCreated {
		t.Fatalf("enqueue status = %d: %s", rec.Code, rec.Body.String())
	}
	return decode[model.QueueEntry](t, rec)
}

// listQueue reads the queue, optionally including the consumed history.
func listQueue(t *testing.T, env *testEnv, includeConsumed bool) queueListResponse {
	t.Helper()
	path := "/api/v1/queue"
	if includeConsumed {
		path += "?include_consumed=true"
	}
	rec := env.do(t, http.MethodGet, path, "", true)
	if rec.Code != http.StatusOK {
		t.Fatalf("list queue status = %d: %s", rec.Code, rec.Body.String())
	}
	return decode[queueListResponse](t, rec)
}

// TestQueueAuthRequired pins that no queue endpoint is reachable anonymously.
func TestQueueAuthRequired(t *testing.T) {
	env := newTestEnv(t)
	cases := []struct{ method, path string }{
		{http.MethodGet, "/api/v1/queue"},
		{http.MethodPost, "/api/v1/queue"},
		{http.MethodPost, "/api/v1/queue/next"},
		{http.MethodPatch, "/api/v1/queue/some-id"},
		{http.MethodDelete, "/api/v1/queue/some-id"},
		{http.MethodPost, "/api/v1/queue/some-id/restore"},
	}
	for _, tc := range cases {
		if code := env.do(t, tc.method, tc.path, "", false).Code; code != http.StatusUnauthorized {
			t.Errorf("%s %s without a token: status = %d, want 401", tc.method, tc.path, code)
		}
	}
}

// TestQueueLifecycle covers the add-and-list flow: positions are dense from
// zero, each entry carries its item, and the list shape is entries + count.
func TestQueueLifecycle(t *testing.T) {
	env := newTestEnv(t)

	first := createQueueItem(t, env, "Alpha")
	second := createQueueItem(t, env, "Beta")

	entry := enqueueItem(t, env, first.ID)
	if entry.Position != 0 {
		t.Errorf("first entry position = %d, want 0", entry.Position)
	}
	if entry.ItemID != first.ID {
		t.Errorf("entry item_id = %q, want %q", entry.ItemID, first.ID)
	}
	if entry.Item == nil || entry.Item.Title != "Alpha" || entry.Item.URL != "https://example.com/alpha" {
		t.Fatalf("entry item = %+v, want the populated Alpha item", entry.Item)
	}
	if entry.ConsumedAt != nil {
		t.Errorf("consumed_at = %v, want null for a new entry", *entry.ConsumedAt)
	}
	if entry.ID == "" {
		t.Fatal("entry is missing its id")
	}

	secondEntry := enqueueItem(t, env, second.ID)
	if secondEntry.Position != 1 {
		t.Errorf("second entry position = %d, want 1", secondEntry.Position)
	}

	list := listQueue(t, env, false)
	if list.Count != 2 || len(list.Entries) != 2 {
		t.Fatalf("list = %+v, want 2 entries", list)
	}
	if list.Entries[0].ItemID != first.ID || list.Entries[1].ItemID != second.ID {
		t.Errorf("list order = [%q %q], want [%q %q]",
			list.Entries[0].ItemID, list.Entries[1].ItemID, first.ID, second.ID)
	}

	// The web UI reads exactly this shape; a bare array would break it.
	raw := env.do(t, http.MethodGet, "/api/v1/queue", "", true).Body.String()
	if !strings.Contains(raw, `"entries":`) || !strings.Contains(raw, `"count":2`) {
		t.Errorf("list body = %s, want entries and count", raw)
	}
}

// TestItemQueuedFlag proves list and detail report the ACTIVE queue state: a
// fresh item is not queued, enqueueing marks it, and consuming the entry clears
// the flag even though the consumed row stays in the history.
func TestItemQueuedFlag(t *testing.T) {
	env := newTestEnv(t)
	item := createQueueItem(t, env, "Queued")

	assertQueued := func(step string, want bool) {
		t.Helper()
		page := decode[model.Page[model.Item]](t, env.do(t, http.MethodGet, "/api/v1/items", "", true))
		if len(page.Items) != 1 {
			t.Fatalf("%s: list items = %d, want 1", step, len(page.Items))
		}
		if page.Items[0].Queued != want {
			t.Errorf("%s: list queued = %v, want %v", step, page.Items[0].Queued, want)
		}
		detail := decode[model.Item](t, env.do(t, http.MethodGet, "/api/v1/items/"+item.ID, "", true))
		if detail.Queued != want {
			t.Errorf("%s: detail queued = %v, want %v", step, detail.Queued, want)
		}
	}

	assertQueued("fresh item", false)

	enqueueItem(t, env, item.ID)
	assertQueued("after enqueue", true)

	consumed := env.do(t, http.MethodPost, "/api/v1/queue/next", "", true)
	if consumed.Code != http.StatusOK {
		t.Fatalf("consume status = %d: %s", consumed.Code, consumed.Body.String())
	}
	assertQueued("after consume", false)

	// The history row survives, so the cleared flag above proves only an active
	// entry counts.
	history := listQueue(t, env, true)
	if len(history.Entries) != 1 || history.Entries[0].ConsumedAt == nil {
		t.Fatalf("queue history = %+v, want the one consumed entry", history)
	}
}

// TestItemQueuedFlagOnWrite proves the write responses carry the flag too.
// A replace or a patch answers with the item it just wrote, so that answer
// must describe the item as it is now rather than as it was before the write.
func TestItemQueuedFlagOnWrite(t *testing.T) {
	env := newTestEnv(t)
	item := createQueueItem(t, env, "Queued")
	enqueueItem(t, env, item.ID)

	patched := decode[model.Item](t, env.do(t, http.MethodPatch, "/api/v1/items/"+item.ID,
		`{"notes":"a note"}`, true))
	if !patched.Queued {
		t.Error("patch response queued = false, want true for a queued item")
	}

	replaced := decode[model.Item](t, env.do(t, http.MethodPut, "/api/v1/items/"+item.ID,
		`{"title":"Queued","url":"https://example.com/queued"}`, true))
	if !replaced.Queued {
		t.Error("replace response queued = false, want true for a queued item")
	}

	// Once the entry is consumed the write answers have to say so as well.
	consumed := env.do(t, http.MethodPost, "/api/v1/queue/next", "", true)
	if consumed.Code != http.StatusOK {
		t.Fatalf("consume status = %d: %s", consumed.Code, consumed.Body.String())
	}
	patched = decode[model.Item](t, env.do(t, http.MethodPatch, "/api/v1/items/"+item.ID,
		`{"notes":"another note"}`, true))
	if patched.Queued {
		t.Error("patch response queued = true, want false after the entry was consumed")
	}
}

// TestQueueCreateErrors pins the three rejection paths of a queue add.
func TestQueueCreateErrors(t *testing.T) {
	env := newTestEnv(t)
	item := createQueueItem(t, env, "Alpha")
	enqueueItem(t, env, item.ID)

	dup := env.do(t, http.MethodPost, "/api/v1/queue", `{"item_id":"`+item.ID+`"}`, true)
	if dup.Code != http.StatusConflict {
		t.Fatalf("duplicate status = %d, want 409: %s", dup.Code, dup.Body.String())
	}
	if !strings.Contains(dup.Body.String(), "already") {
		t.Errorf("duplicate problem = %s, want a clear message", dup.Body.String())
	}

	unknown := env.do(t, http.MethodPost, "/api/v1/queue", `{"item_id":"does-not-exist"}`, true)
	if unknown.Code != http.StatusNotFound {
		t.Fatalf("unknown item status = %d, want 404: %s", unknown.Code, unknown.Body.String())
	}

	for _, body := range []string{`{}`, `{"item_id":""}`, `{"item_id":"   "}`} {
		missing := env.do(t, http.MethodPost, "/api/v1/queue", body, true)
		if missing.Code != http.StatusBadRequest {
			t.Errorf("body %s: status = %d, want 400", body, missing.Code)
		}
	}

	if st := env.do(t, http.MethodPost, "/api/v1/queue", `not json`, true).Code; st != http.StatusBadRequest {
		t.Errorf("malformed body status = %d, want 400", st)
	}
}

// TestQueueNext drains the queue in order: each call consumes the head and a
// second call moves on rather than returning the consumed entry again.
func TestQueueNext(t *testing.T) {
	env := newTestEnv(t)
	first := createQueueItem(t, env, "Alpha")
	second := createQueueItem(t, env, "Beta")
	enqueueItem(t, env, first.ID)
	enqueueItem(t, env, second.ID)

	rec := env.do(t, http.MethodPost, "/api/v1/queue/next", "", true)
	if rec.Code != http.StatusOK {
		t.Fatalf("next status = %d, want 200: %s", rec.Code, rec.Body.String())
	}
	played := decode[model.QueueEntry](t, rec)
	if played.ItemID != first.ID {
		t.Fatalf("next returned item %q, want the head %q", played.ItemID, first.ID)
	}
	if played.ConsumedAt == nil {
		t.Fatal("consumed_at is null after next")
	}
	if played.Item == nil || played.Item.Title != "Alpha" {
		t.Fatalf("next entry item = %+v, want the populated Alpha item", played.Item)
	}

	// POST /api/v1/queue/next must reach the next handler, not a {id} one.
	if played.ID == "next" {
		t.Fatal(`"next" was routed as an entry id`)
	}

	secondRec := env.do(t, http.MethodPost, "/api/v1/queue/next", "", true)
	if secondRec.Code != http.StatusOK {
		t.Fatalf("second next status = %d: %s", secondRec.Code, secondRec.Body.String())
	}
	if again := decode[model.QueueEntry](t, secondRec); again.ItemID != second.ID {
		t.Fatalf("second next returned %q, want %q", again.ItemID, second.ID)
	}

	empty := env.do(t, http.MethodPost, "/api/v1/queue/next", "", true)
	if empty.Code != http.StatusNotFound {
		t.Fatalf("next on an empty queue status = %d, want 404: %s", empty.Code, empty.Body.String())
	}
	problem := decode[problemResponse](t, empty)
	if problem.Title != "Queue is empty" {
		t.Errorf("empty-queue title = %q", problem.Title)
	}
	if problem.Detail != "There is nothing in the queue to play" {
		t.Errorf("empty-queue detail = %q", problem.Detail)
	}
}

// TestQueueListIncludeConsumed pins the two list variants: active only, and
// active followed by the consumed history.
func TestQueueListIncludeConsumed(t *testing.T) {
	env := newTestEnv(t)
	first := createQueueItem(t, env, "Alpha")
	second := createQueueItem(t, env, "Beta")
	firstEntry := enqueueItem(t, env, first.ID)
	enqueueItem(t, env, second.ID)

	if code := env.do(t, http.MethodPost, "/api/v1/queue/next", "", true).Code; code != http.StatusOK {
		t.Fatalf("next status = %d", code)
	}

	active := listQueue(t, env, false)
	if active.Count != 1 || len(active.Entries) != 1 {
		t.Fatalf("active list = %+v, want only the unconsumed entry", active)
	}
	if active.Entries[0].ItemID != second.ID {
		t.Errorf("active entry = %q, want %q", active.Entries[0].ItemID, second.ID)
	}

	all := listQueue(t, env, true)
	if all.Count != 2 || len(all.Entries) != 2 {
		t.Fatalf("full list = %+v, want active then consumed", all)
	}
	if all.Entries[0].ItemID != second.ID || all.Entries[1].ID != firstEntry.ID {
		t.Errorf("full list order = [%q %q], want the consumed entry last",
			all.Entries[0].ItemID, all.Entries[1].ItemID)
	}
	if all.Entries[1].ConsumedAt == nil {
		t.Error("consumed entry has a null consumed_at")
	}

	// The other truthy spellings the handler documents.
	for _, value := range []string{"1", "yes"} {
		if got := listQueue(t, env, false); got.Count != 1 {
			t.Errorf("baseline count = %d", got.Count)
		}
		rec := env.do(t, http.MethodGet, "/api/v1/queue?include_consumed="+value, "", true)
		if rec.Code != http.StatusOK {
			t.Fatalf("include_consumed=%s status = %d", value, rec.Code)
		}
		if body := decode[queueListResponse](t, rec); body.Count != 2 {
			t.Errorf("include_consumed=%s count = %d, want 2", value, body.Count)
		}
	}
}

// TestQueueReorder covers moving an active entry, the negative-position
// rejection and the refusal to reorder history.
func TestQueueReorder(t *testing.T) {
	env := newTestEnv(t)
	first := createQueueItem(t, env, "Alpha")
	second := createQueueItem(t, env, "Beta")
	enqueueItem(t, env, first.ID)
	secondEntry := enqueueItem(t, env, second.ID)

	rec := env.do(t, http.MethodPatch, "/api/v1/queue/"+secondEntry.ID, `{"position":0}`, true)
	if rec.Code != http.StatusOK {
		t.Fatalf("reorder status = %d: %s", rec.Code, rec.Body.String())
	}
	moved := decode[model.QueueEntry](t, rec)
	if moved.ID != secondEntry.ID || moved.Position != 0 {
		t.Fatalf("reorder result = %+v, want Beta at position 0", moved)
	}

	list := listQueue(t, env, false)
	if list.Entries[0].ItemID != second.ID || list.Entries[1].ItemID != first.ID {
		t.Errorf("order after reorder = [%q %q], want [%q %q]",
			list.Entries[0].ItemID, list.Entries[1].ItemID, second.ID, first.ID)
	}

	if code := env.do(t, http.MethodPatch, "/api/v1/queue/"+secondEntry.ID, `{"position":-1}`, true).Code; code != http.StatusBadRequest {
		t.Errorf("negative position status = %d, want 400", code)
	}
	if code := env.do(t, http.MethodPatch, "/api/v1/queue/does-not-exist", `{"position":0}`, true).Code; code != http.StatusNotFound {
		t.Errorf("reorder missing entry status = %d, want 404", code)
	}

	// A consumed entry is history: reordering it is a validation error.
	if code := env.do(t, http.MethodPost, "/api/v1/queue/next", "", true).Code; code != http.StatusOK {
		t.Fatalf("next status = %d", code)
	}
	consumed := env.do(t, http.MethodPatch, "/api/v1/queue/"+secondEntry.ID, `{"position":0}`, true)
	if consumed.Code != http.StatusBadRequest {
		t.Fatalf("reorder consumed status = %d, want 400: %s", consumed.Code, consumed.Body.String())
	}
	problem := decode[problemResponse](t, consumed)
	if problem.Title != "Invalid request" {
		t.Errorf("consumed-reorder title = %q", problem.Title)
	}
	if !strings.Contains(problem.Detail, "consumed") {
		t.Errorf("consumed-reorder detail = %q, want it to mention consumption", problem.Detail)
	}
}

// TestQueueDelete covers the 204 and the second-delete 404.
func TestQueueDelete(t *testing.T) {
	env := newTestEnv(t)
	item := createQueueItem(t, env, "Alpha")
	entry := enqueueItem(t, env, item.ID)

	deleted := env.do(t, http.MethodDelete, "/api/v1/queue/"+entry.ID, "", true)
	if deleted.Code != http.StatusNoContent {
		t.Fatalf("delete status = %d: %s", deleted.Code, deleted.Body.String())
	}
	if deleted.Body.Len() != 0 {
		t.Errorf("delete should carry no body, got %q", deleted.Body.String())
	}

	if code := env.do(t, http.MethodDelete, "/api/v1/queue/"+entry.ID, "", true).Code; code != http.StatusNotFound {
		t.Errorf("second delete status = %d, want 404", code)
	}
	if list := listQueue(t, env, true); list.Count != 0 {
		t.Errorf("queue after delete = %+v, want empty", list)
	}
	// An empty queue serializes entries as [] rather than null; the web UI
	// iterates it without a guard.
	if body := env.do(t, http.MethodGet, "/api/v1/queue", "", true).Body.String(); !strings.Contains(body, `"entries":[]`) {
		t.Errorf("empty list body = %s, want an empty entries array", body)
	}
}

// TestQueueRestore checks that a consumed entry rejoins the end of the queue.
func TestQueueRestore(t *testing.T) {
	env := newTestEnv(t)
	first := createQueueItem(t, env, "Alpha")
	second := createQueueItem(t, env, "Beta")
	firstEntry := enqueueItem(t, env, first.ID)
	enqueueItem(t, env, second.ID)

	if code := env.do(t, http.MethodPost, "/api/v1/queue/next", "", true).Code; code != http.StatusOK {
		t.Fatalf("next status = %d", code)
	}

	rec := env.do(t, http.MethodPost, "/api/v1/queue/"+firstEntry.ID+"/restore", "", true)
	if rec.Code != http.StatusOK {
		t.Fatalf("restore status = %d: %s", rec.Code, rec.Body.String())
	}
	restored := decode[model.QueueEntry](t, rec)
	if restored.ConsumedAt != nil {
		t.Errorf("consumed_at = %v after restore, want null", *restored.ConsumedAt)
	}

	list := listQueue(t, env, false)
	if list.Count != 2 {
		t.Fatalf("count after restore = %d, want 2", list.Count)
	}
	if list.Entries[0].ItemID != second.ID || list.Entries[1].ID != firstEntry.ID {
		t.Errorf("restored entry is not at the end: [%q %q]", list.Entries[0].ItemID, list.Entries[1].ItemID)
	}

	if code := env.do(t, http.MethodPost, "/api/v1/queue/does-not-exist/restore", "", true).Code; code != http.StatusNotFound {
		t.Errorf("restore missing entry status = %d, want 404", code)
	}
}

// TestQueueMarkDone pins the QUEUE_MARK_DONE option: consuming sets the item's
// status to done only when it is enabled.
func TestQueueMarkDone(t *testing.T) {
	t.Run("enabled", func(t *testing.T) {
		env := newTestEnvWithFetcher(t, queueTestConfig(t, true), nil)
		item := createQueueItem(t, env, "Alpha")
		enqueueItem(t, env, item.ID)

		rec := env.do(t, http.MethodPost, "/api/v1/queue/next", "", true)
		if rec.Code != http.StatusOK {
			t.Fatalf("next status = %d: %s", rec.Code, rec.Body.String())
		}
		played := decode[model.QueueEntry](t, rec)
		if played.Item == nil || played.Item.Status != "done" {
			t.Fatalf("returned item status = %+v, want done", played.Item)
		}

		got := decode[model.Item](t, env.do(t, http.MethodGet, "/api/v1/items/"+item.ID, "", true))
		if got.Status != "done" {
			t.Errorf("persisted status = %q, want done", got.Status)
		}
		if got.Title != item.Title || got.URL != item.URL {
			t.Errorf("item changed beyond its status: %+v", got)
		}
	})

	t.Run("enabled by default", func(t *testing.T) {
		defaultMarkDone := defaultQueueMarkDone(t)
		if !defaultMarkDone {
			t.Fatal("QueueMarkDone shipped default = false, want true")
		}
		env := newTestEnvWithFetcher(t, queueTestConfig(t, defaultMarkDone), nil)
		item := createQueueItem(t, env, "Alpha")
		enqueueItem(t, env, item.ID)

		rec := env.do(t, http.MethodPost, "/api/v1/queue/next", "", true)
		if rec.Code != http.StatusOK {
			t.Fatalf("next status = %d: %s", rec.Code, rec.Body.String())
		}
		played := decode[model.QueueEntry](t, rec)
		if played.Item == nil || played.Item.Status != "done" {
			t.Fatalf("returned item status = %+v, want done by default", played.Item)
		}

		got := decode[model.Item](t, env.do(t, http.MethodGet, "/api/v1/items/"+item.ID, "", true))
		if got.Status != "done" {
			t.Errorf("persisted status = %q, want done by default", got.Status)
		}
	})

	t.Run("disabled explicitly", func(t *testing.T) {
		env := newTestEnvWithFetcher(t, queueTestConfig(t, false), nil)
		item := createQueueItem(t, env, "Alpha")
		enqueueItem(t, env, item.ID)

		rec := env.do(t, http.MethodPost, "/api/v1/queue/next", "", true)
		if rec.Code != http.StatusOK {
			t.Fatalf("next status = %d: %s", rec.Code, rec.Body.String())
		}
		played := decode[model.QueueEntry](t, rec)
		if played.Item == nil || played.Item.Status != "planned" {
			t.Fatalf("returned item status = %+v, want the untouched planned status", played.Item)
		}

		got := decode[model.Item](t, env.do(t, http.MethodGet, "/api/v1/items/"+item.ID, "", true))
		if got.Status != "planned" {
			t.Errorf("status = %q, want planned when QueueMarkDone is explicitly off", got.Status)
		}
	})
}

// TestQueueMutationsStampChangeToken keeps the cross-tab sync working for every
// queue write, including the bodyless 204 delete.
func TestQueueMutationsStampChangeToken(t *testing.T) {
	env := newTestEnv(t)
	first := createQueueItem(t, env, "Alpha")
	second := createQueueItem(t, env, "Beta")
	entry := enqueueItem(t, env, first.ID)
	enqueueItem(t, env, second.ID)

	reordered := env.do(t, http.MethodPatch, "/api/v1/queue/"+entry.ID, `{"position":1}`, true)
	assertStamped(t, reordered, "reorder queue entry")

	consumed := env.do(t, http.MethodPost, "/api/v1/queue/next", "", true)
	assertStamped(t, consumed, "consume queue entry")

	restored := env.do(t, http.MethodPost, "/api/v1/queue/"+entry.ID+"/restore", "", true)
	assertStamped(t, restored, "restore queue entry")

	created := env.do(t, http.MethodPost, "/api/v1/queue", `{"item_id":"`+createQueueItem(t, env, "Gamma").ID+`"}`, true)
	assertStamped(t, created, "create queue entry")

	deleted := env.do(t, http.MethodDelete, "/api/v1/queue/"+entry.ID, "", true)
	if deleted.Code != http.StatusNoContent {
		t.Fatalf("delete status = %d", deleted.Code)
	}
	assertStamped(t, deleted, "delete queue entry")

	// A rejected write must not stamp: the tab that made it would otherwise
	// swallow the change another tab really made.
	failed := env.do(t, http.MethodPost, "/api/v1/queue", `{}`, true)
	if failed.Code != http.StatusBadRequest {
		t.Fatalf("invalid create status = %d, want 400", failed.Code)
	}
	if stamped := failed.Header().Get("X-Change-Token"); stamped != "" {
		t.Errorf("rejected create stamped a change token: %q", stamped)
	}
}

// TestQueueEntryPayloadFields is a light guard that the entry payload carries
// the fields the queue page sorts and draws.
func TestQueueEntryPayloadFields(t *testing.T) {
	env := newTestEnv(t)
	item := createQueueItem(t, env, "Alpha")
	entry := enqueueItem(t, env, item.ID)

	raw, err := json.Marshal(entry)
	if err != nil {
		t.Fatalf("marshal entry: %v", err)
	}
	for _, field := range []string{`"id"`, `"item_id"`, `"position"`, `"consumed_at"`, `"added_at"`, `"updated_at"`, `"item"`} {
		if !strings.Contains(string(raw), field) {
			t.Errorf("entry JSON %s is missing %s", raw, field)
		}
	}
	if entry.AddedAt == "" || entry.UpdatedAt == "" {
		t.Errorf("timestamps = added_at %q, updated_at %q, want both set", entry.AddedAt, entry.UpdatedAt)
	}
}
