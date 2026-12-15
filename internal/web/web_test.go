package web_test

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"reflect"
	"regexp"
	"strings"
	"testing"

	"github.com/media-link/media-link/internal/auth"
	"github.com/media-link/media-link/internal/config"
	"github.com/media-link/media-link/internal/web"
)

// render serves the handler and returns the response body.
func render(t *testing.T, h *web.Handler, path string, withPrincipal bool) string {
	t.Helper()
	principal := auth.Principal{Subject: "alice", Source: "token", Scopes: []string{"read", "write"}}
	ctx := context.Background()
	if withPrincipal {
		ctx = auth.WithPrincipal(ctx, &principal)
	}
	req := httptest.NewRequest(http.MethodGet, path, nil)
	req = req.WithContext(ctx)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("%s: status = %d (%s)", path, rec.Code, rec.Body.String())
	}
	return rec.Body.String()
}

// TestRenderPages ensures every UI page parses and renders without error and
// that server-rendered content matches its route.
func TestRenderPages(t *testing.T) {
	cfg := &config.Config{AuthStrategies: []string{"token"}}
	h, err := web.New(cfg, "test")
	if err != nil {
		t.Fatalf("web.New: %v", err)
	}

	cases := []struct {
		path     string
		mustHave []string
		mustNot  []string
	}{
		{"/", []string{"Media Link", "Items", "Tags", "Stats", "Sign in"}, nil},
		// Item and stats bodies are populated client-side from the API, so the
		// server only renders the container and its loading state.
		{"/item/", []string{"Loading item…", "item-view"}, nil},
		{"/tags", []string{"Loading tags…", "New tag"}, nil},
		{"/stats", []string{"Loading stats…", "stats-view"}, nil},
		// The inbox queue is populated client-side from the API, so the server
		// only renders the container and its loading state.
		{"/inbox", []string{"Loading inbox…", "inbox-queue", "inbox-review"}, nil},
		// The queue is populated client-side from the API; the server renders
		// the player, the waiting list and the (hidden) history containers.
		{"/queue", []string{"Loading queue…", "queue-player", "queue-list", "queue-history"}, nil},
		// The feeds page is populated client-side from the API, so the server
		// only renders the table and its loading state.
		{"/feeds", []string{"Loading feeds…", "New feed"}, nil},
		{"/session", []string{"Sign in", "medialink token create"}, nil},
	}
	// Render without a principal so the auth-dependent "Sign in" link is
	// present; signed-in behavior is covered by TestRenderWithPrincipal.
	for _, tc := range cases {
		body := render(t, h, tc.path, false)
		for _, want := range tc.mustHave {
			if !strings.Contains(body, want) {
				t.Errorf("%s: missing %q", tc.path, want)
			}
		}
		for _, no := range tc.mustNot {
			if strings.Contains(body, no) {
				t.Errorf("%s: unexpected %q", tc.path, no)
			}
		}
	}
}

// TestRenderWithPrincipal verifies the signed-in subject is rendered.
func TestRenderWithPrincipal(t *testing.T) {
	cfg := &config.Config{AuthStrategies: []string{"token"}}
	h, err := web.New(cfg, "test")
	if err != nil {
		t.Fatalf("web.New: %v", err)
	}
	body := render(t, h, "/", true)
	if !strings.Contains(body, "alice") {
		t.Errorf("expected signed-in subject to render, got %q", body)
	}
}

// TestRenderWithoutTokenAuth hides the sign-in link when no token strategy is
// configured (e.g. proxy/OIDC auth), matching server-driven behavior.
func TestRenderWithoutTokenAuth(t *testing.T) {
	cfg := &config.Config{AuthStrategies: []string{"proxy"}}
	h, err := web.New(cfg, "test")
	if err != nil {
		t.Fatalf("web.New: %v", err)
	}
	body := render(t, h, "/", true)
	if strings.Contains(body, "Sign in") {
		t.Errorf("sign-in link should be hidden without token auth, got %q", body)
	}
	if !strings.Contains(body, "alice") {
		t.Errorf("expected proxy-supplied subject to render, got %q", body)
	}
}

// TestStylesheetIsCacheBusted ensures the stylesheet URL carries a content
// hash so CSS updates are not served from the browser cache.
func TestStylesheetIsCacheBusted(t *testing.T) {
	cfg := &config.Config{AuthStrategies: []string{"token"}}
	h, err := web.New(cfg, "test")
	if err != nil {
		t.Fatalf("web.New: %v", err)
	}
	body := render(t, h, "/", false)
	if !regexp.MustCompile(`href="/static/css/app\.css\?v=[0-9a-f]{8}"`).MatchString(body) {
		t.Fatalf("stylesheet URL is not cache-busted in rendered HTML")
	}
}

// TestHiddenElementsAreStyled ensures the stylesheet overrides the UA default
// for [hidden]. Without this, author `display` rules (e.g. .modal-overlay's
// `display: flex`) win over the user-agent [hidden] rule and every modal and
// hidden panel is shown on page load.
func TestHiddenElementsAreStyled(t *testing.T) {
	css, err := web.WebFS.ReadFile("web/static/css/app.css")
	if err != nil {
		t.Fatalf("read embedded CSS: %v", err)
	}
	if !strings.Contains(string(css), "[hidden]") || !strings.Contains(string(css), "display: none") {
		t.Errorf("CSS must hide [hidden] elements (modals, panels) to avoid showing them on load")
	}
}

// TestCloseButtonsHaveTargets ensures every modal/dismiss button carries a
// non-empty data-close attribute whose target id exists in a rendered template.
// A bare `data-close` (empty value) means the shared app.js close handler has
// nothing to hide, so the modal never closes.
func TestCloseButtonsHaveTargets(t *testing.T) {
	entries, err := web.WebFS.ReadDir("web/templates")
	if err != nil {
		t.Fatalf("list templates: %v", err)
	}

	// Collect every template body to resolve target ids.
	bodies := map[string]string{}
	var names []string
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".html") {
			continue
		}
		names = append(names, e.Name())
	}
	for _, name := range names {
		raw, err := web.WebFS.ReadFile("web/templates/" + name)
		if err != nil {
			t.Fatalf("read %s: %v", name, err)
		}
		bodies[name] = string(raw)
	}

	// Set of all id="..." values across templates.
	ids := map[string]bool{}
	for _, body := range bodies {
		for _, m := range regexp.MustCompile(`id="([^"]*)"`).FindAllStringSubmatch(body, -1) {
			ids[m[1]] = true
		}
	}

	// Every data-close attribute must have a non-empty value that is a known id.
	re := regexp.MustCompile(`data-close="([^"]*)"`)
	count := 0
	for name, body := range bodies {
		for _, m := range re.FindAllStringSubmatch(body, -1) {
			count++
			target := m[1]
			if target == "" {
				t.Errorf("%s: bare data-close attribute does not close any modal", name)
				continue
			}
			if !ids[target] {
				t.Errorf("%s: data-close target %q is not an id in any template", name, target)
			}
		}
	}
	if count == 0 {
		t.Error("expected at least one data-close button in the templates")
	}
}
func TestConfigInjected(t *testing.T) {
	cfg := &config.Config{UIBasePath: "/app"}
	h, err := web.New(cfg, "1.2.3")
	if err != nil {
		t.Fatalf("web.New: %v", err)
	}
	body := render(t, h, "/", false)
	if !strings.Contains(body, "/app/api/v1") {
		t.Errorf("expected base-path-prefixed API base, got %q", body)
	}
	if !strings.Contains(body, "1.2.3") {
		t.Errorf("expected version in footer, got %q", body)
	}
	if !strings.Contains(body, "/static/css/app.css") {
		t.Errorf("expected static asset link, got %q", body)
	}
}

// TestClientScriptsIncluded ensures every page loads the client JS from the
// shared shellFoot. Without these tags app.js never binds the sign-in form (or
// any other dynamic behavior), so the UI is inert even though it renders.
//
// The scripts are referenced through the asset helper, which appends a content
// hash. That is not cosmetic: the static handler sends no Cache-Control, so a
// browser heuristically caches /static/js/app.js and keeps running the copy it
// already has. Without the hash a redeploy leaves every open tab on the old
// JavaScript, and the cross-tab change poller never starts. The test therefore
// asserts the hash is present and matches the embedded file.
func TestClientScriptsIncluded(t *testing.T) {
	cfg := &config.Config{AuthStrategies: []string{"token"}}
	h, err := web.New(cfg, "test")
	if err != nil {
		t.Fatalf("web.New: %v", err)
	}
	for _, path := range []string{"/", "/item/", "/tags", "/stats", "/inbox", "/queue", "/session"} {
		body := render(t, h, path, false)
		for _, script := range []string{"/static/js/api.js", "/static/js/app.js"} {
			if !strings.Contains(body, `<script src="`+script+`?v=`) {
				t.Errorf("%s: missing cache-busted client script %q", path, script)
			}
		}
	}
}

// TestClientScriptHashMatchesEmbeddedFile pins the asset hash to the bytes
// actually embedded in the binary. If the two ever disagree, the browser
// refetches the old file under the new URL and the fix silently stops working.
func TestClientScriptHashMatchesEmbeddedFile(t *testing.T) {
	cfg := &config.Config{AuthStrategies: []string{"token"}}
	h, err := web.New(cfg, "test")
	if err != nil {
		t.Fatalf("web.New: %v", err)
	}
	body := render(t, h, "/", false)
	for _, name := range []string{"api.js", "app.js"} {
		data, err := web.WebFS.ReadFile("web/static/js/" + name)
		if err != nil {
			t.Fatalf("read embedded %s: %v", name, err)
		}
		sum := sha256.Sum256(data)
		want := "?v=" + hex.EncodeToString(sum[:])[:8]
		if !strings.Contains(body, `src="/static/js/`+name+want+`"`) {
			t.Errorf("%s: rendered page does not reference the embedded file's hash %q", name, want)
		}
	}
}

// TestMediaTypeSelectMatchesFilterSelect ensures the media_type selects in the
// create/edit modals offer exactly the same categories as the "Media type"
// filter select (same order), and that the old free-text media type field is gone.
func TestMediaTypeSelectMatchesFilterSelect(t *testing.T) {
	cfg := &config.Config{AuthStrategies: []string{"token"}}
	h, err := web.New(cfg, "test")
	if err != nil {
		t.Fatalf("web.New: %v", err)
	}
	body := render(t, h, "/", false)

	// The free-text media type input is replaced by a <select>.
	if strings.Contains(body, `id="c-media-type" type="text"`) {
		t.Error("c-media-type is still a free-text input, not a <select>")
	}
	for _, id := range []string{"c-media-type", "e-media-type"} {
		if !strings.Contains(body, `<select id="`+id+`">`) {
			t.Errorf("missing <select id=%q>", id)
		}
	}

	// The "Media type" filter select and the create select must agree on the
	// category list, in the same order. The status selects also carry <option>
	// elements, so compare only the two selects' blocks.
	selectRe := regexp.MustCompile(`<option value="([^"]*)">`)

	start := strings.Index(body, `<select id="c-media-type">`)
	if start < 0 {
		t.Fatal(`missing <select id="c-media-type">`)
	}
	end := start + strings.Index(body[start:], `</select>`) + len(`</select>`)
	selectValues := unique(selectRe.FindAllStringSubmatch(body[start:end], -1), 1)

	filterStart := strings.Index(body, `<select id="f-type">`)
	if filterStart < 0 {
		t.Fatal(`missing <select id="f-type">`)
	}
	filterEnd := filterStart + strings.Index(body[filterStart:], `</select>`) + len(`</select>`)
	filterValues := unique(selectRe.FindAllStringSubmatch(body[filterStart:filterEnd], -1), 1)
	// Drop the leading "All media types" option with an empty value.
	if len(filterValues) > 0 && filterValues[0] == "" {
		filterValues = filterValues[1:]
	}

	if !reflect.DeepEqual(filterValues, selectValues) {
		t.Errorf("filter select (%v) != create-select options (%v)", filterValues, selectValues)
	}
}

// TestFeedMediaTypeSelect pins the feed modal's media type select: an empty
// "infer per entry" option plus every feed-eligible category, once each. The
// six names are literal because the server-rendered markup is under test;
// reading model.FeedMediaTypes here would also pass when that list itself
// empties. The link-free types are absent by design, and the test pins that.
func TestFeedMediaTypeSelect(t *testing.T) {
	cfg := &config.Config{AuthStrategies: []string{"token"}}
	h, err := web.New(cfg, "test")
	if err != nil {
		t.Fatalf("web.New: %v", err)
	}
	body := render(t, h, "/feeds", false)

	start := strings.Index(body, `<select id="feed-media-type">`)
	if start < 0 {
		t.Fatal(`missing <select id="feed-media-type">`)
	}
	end := start + strings.Index(body[start:], `</select>`) + len(`</select>`)
	block := body[start:end]

	// The infer option's label is copy, but its empty value is the contract with
	// app.js, so only the value is pinned.
	if !strings.Contains(block, `<option value="">`) {
		t.Error("feed media type select is missing the empty-value infer option")
	}

	optionRe := regexp.MustCompile(`<option value="([^"]*)"`)
	var types []string
	infer := 0
	for _, m := range optionRe.FindAllStringSubmatch(block, -1) {
		if m[1] == "" {
			infer++
			continue
		}
		types = append(types, m[1])
	}
	if infer != 1 {
		t.Errorf("empty-value infer options = %d, want exactly 1", infer)
	}

	want := []string{"youtube_video", "article", "podcast", "audio", "website", "other"}
	if len(types) != len(want) {
		t.Errorf("feed media type options = %d (%v), want %d", len(types), types, len(want))
	}
	if !reflect.DeepEqual(types, want) {
		t.Errorf("feed media type options = %v, want %v", types, want)
	}
}

// TestNoURLTypesInClientConfig ensures the client receives the canonical list
// of media types that don't need a link, and that both modals render a
// toggleable URL field wrapper.
func TestNoURLTypesInClientConfig(t *testing.T) {
	cfg := &config.Config{AuthStrategies: []string{"token"}}
	h, err := web.New(cfg, "test")
	if err != nil {
		t.Fatalf("web.New: %v", err)
	}
	body := render(t, h, "/", false)
	for _, snippet := range []string{
		`"NoURLTypes":["book","movie","tv_show"]`,
		`id="c-url-field"`,
		`id="e-url-field"`,
	} {
		if !strings.Contains(body, snippet) {
			t.Errorf("dashboard missing %q", snippet)
		}
	}
}

// unique de-duplicates the captured groups from a regexp submatch list,
// preserving first-seen order.
func unique(vals [][]string, idx int) []string {
	seen := map[string]bool{}
	out := []string{}
	for _, m := range vals {
		if !seen[m[idx]] {
			seen[m[idx]] = true
			out = append(out, m[idx])
		}
	}
	return out
}

// TestSingleMainPerPage ensures the page shell wraps all body content in exactly
// one <main class="content"> and no template nests its own <main>. The previous
// bug rendered page content *after* </html>, so the container never applied.

// TestIndexFilterMarkup ensures the new search filter UI is present and correctly
// hidden by default. It also verifies that old IDs like f-apply are gone.
func TestIndexFilterMarkup(t *testing.T) {
	cfg := &config.Config{AuthStrategies: []string{"token"}}
	h, err := web.New(cfg, "test")
	if err != nil {
		t.Fatalf("web.New: %v", err)
	}
	body := render(t, h, "/", false)

	expectedIDs := []string{
		`id="f-status"`,
		`id="f-toggle"`,
		`id="filter-advanced"`,
		`id="f-type"`,
		`id="f-sort"`,
		`id="f-clear"`,
	}
	for _, want := range expectedIDs {
		if !strings.Contains(body, want) {
			t.Errorf("body missing %q", want)
		}
	}

	// Assert id="filter-advanced" is followed by hidden before its closing >
	// Using a regex to ensure "hidden" is in the opening tag.
	if !regexp.MustCompile(`id="filter-advanced"[^>]*hidden[^>]*>`).MatchString(body) {
		t.Errorf("id=\"filter-advanced\" is not followed by hidden in its opening tag")
	}

	forbidden := []string{
		`id="f-apply"`,
		`data-filter="status"`,
	}
	for _, no := range forbidden {
		if strings.Contains(body, no) {
			t.Errorf("body contains forbidden markup %q", no)
		}
	}
}

// TestIndexStatusFilterDefaultsToPlanned ensures the Items page opens on
// "Planned" rather than listing every status. A <select> with no option marked
// selected shows its first option, so the option order is the default; "All
// statuses" keeps its own value because an empty one is what the client reads
// as "unset" and maps back to the default.
func TestIndexStatusFilterDefaultsToPlanned(t *testing.T) {
	cfg := &config.Config{AuthStrategies: []string{"token"}}
	h, err := web.New(cfg, "test")
	if err != nil {
		t.Fatalf("web.New: %v", err)
	}
	body := render(t, h, "/", false)

	start := strings.Index(body, `<select id="f-status">`)
	if start < 0 {
		t.Fatal(`missing <select id="f-status">`)
	}
	end := start + strings.Index(body[start:], `</select>`) + len(`</select>`)
	block := body[start:end]

	optionRe := regexp.MustCompile(`<option value="([^"]*)"([^>]*)>([^<]*)</option>`)
	options := optionRe.FindAllStringSubmatch(block, -1)
	if len(options) != 5 {
		t.Fatalf("f-status options = %d, want 5 (%q)", len(options), block)
	}

	// The first option is what an unselected <select> displays; an explicit
	// `selected` attribute would override it.
	wantValues := []string{"planned", "in_progress", "done", "archived", "all"}
	defaultValue := options[0][1]
	for i, opt := range options {
		if opt[1] != wantValues[i] {
			t.Errorf("status option %d = %q, want %q", i, opt[1], wantValues[i])
		}
		if strings.Contains(opt[2], "selected") {
			defaultValue = opt[1]
		}
	}
	if defaultValue != "planned" {
		t.Errorf("default status = %q, want %q", defaultValue, "planned")
	}
	if options[4][3] != "All statuses" {
		t.Errorf(`"all" option label = %q, want "All statuses"`, options[4][3])
	}
}

// TestIndexTypeBarMarkup ensures the media-type composition bar containers are
// rendered on the Items page.
func TestIndexTypeBarMarkup(t *testing.T) {
	cfg := &config.Config{AuthStrategies: []string{"token"}}
	h, err := web.New(cfg, "test")
	if err != nil {
		t.Fatalf("web.New: %v", err)
	}
	body := render(t, h, "/", false)

	for _, want := range []string{`id="type-bar"`, `id="type-bar-legend"`, `id="type-bar-empty"`, `id="f-type-filter"`} {
		if !strings.Contains(body, want) {
			t.Errorf("body missing %q", want)
		}
	}
}

// TestModalsAreAccessible ensures every modal carries role="dialog" and
// aria-modal="true" so assistive technology can announce it as a dialog.
func TestModalsAreAccessible(t *testing.T) {
	cfg := &config.Config{AuthStrategies: []string{"token"}}
	h, err := web.New(cfg, "test")
	if err != nil {
		t.Fatalf("web.New: %v", err)
	}
	body := render(t, h, "/", false)
	overlays := strings.Count(body, "modal-overlay")
	dialogs := strings.Count(body, `role="dialog"`)
	ariaModal := strings.Count(body, `aria-modal="true"`)
	if overlays != dialogs {
		t.Errorf("modal-overlay count %d != role=\"dialog\" count %d", overlays, dialogs)
	}
	if overlays != ariaModal {
		t.Errorf("modal-overlay count %d != aria-modal=\"true\" count %d", overlays, ariaModal)
	}
}

// TestInboxNavLink ensures the inbox is reachable from the nav on every page,
// and that the inbox page renders its queue and its (initially closed) review
// panel. The review panel is hidden until a pass changes something, so it must
// not be open on load.
func TestInboxNavLink(t *testing.T) {
	cfg := &config.Config{AuthStrategies: []string{"token"}}
	h, err := web.New(cfg, "test")
	if err != nil {
		t.Fatalf("web.New: %v", err)
	}

	for _, path := range []string{"/", "/tags", "/stats"} {
		body := render(t, h, path, false)
		if !strings.Contains(body, `href="/inbox"`) {
			t.Errorf("%s: nav is missing the /inbox link", path)
		}
	}

	body := render(t, h, "/inbox", false)
	if !strings.Contains(body, `id="inbox-queue"`) {
		t.Error("inbox page is missing the queue container")
	}
	if !strings.Contains(body, `id="inbox-review"`) {
		t.Error("inbox page is missing the review panel")
	}
	// The review panel starts closed.
	if !regexp.MustCompile(`id="inbox-review"[^>]*hidden[^>]*>`).MatchString(body) {
		t.Error("the inbox review panel should be hidden on load")
	}
	// The review toggle starts hidden too: there is nothing to review yet.
	if !regexp.MustCompile(`id="inbox-review-toggle"[^>]*hidden[^>]*>`).MatchString(body) {
		t.Error("the inbox review toggle should be hidden on load")
	}
}

// TestInboxHasDeleteModal ensures the inbox page carries the shared delete
// confirmation. An inbox card's "Ignore" button opens that modal, so without
// it the button would have nothing to show.
func TestInboxHasDeleteModal(t *testing.T) {
	cfg := &config.Config{AuthStrategies: []string{"token"}}
	h, err := web.New(cfg, "test")
	if err != nil {
		t.Fatalf("web.New: %v", err)
	}

	body := render(t, h, "/inbox", false)
	for _, want := range []string{`id="delete-modal"`, `id="delete-target"`, `id="delete-confirm"`} {
		if !strings.Contains(body, want) {
			t.Errorf("inbox page is missing %q", want)
		}
	}
}

// TestQueuePage ensures the queue is reachable from the nav and that GET /queue
// renders its player, waiting list and history containers. The page is filled
// client-side, so the server renders the shells and their loading states; the
// history starts hidden because it is empty until entries are consumed.
func TestQueuePage(t *testing.T) {
	cfg := &config.Config{AuthStrategies: []string{"token"}}
	h, err := web.New(cfg, "test")
	if err != nil {
		t.Fatalf("web.New: %v", err)
	}

	for _, path := range []string{"/", "/inbox", "/feeds"} {
		body := render(t, h, path, false)
		if !strings.Contains(body, `href="/queue"`) {
			t.Errorf("%s: nav is missing the /queue link", path)
		}
	}

	body := render(t, h, "/queue", false)
	for _, want := range []string{
		`id="queue-player"`,
		`id="queue-list"`,
		`id="queue-history"`,
		`id="queue-count"`,
		"Loading queue",
	} {
		if !strings.Contains(body, want) {
			t.Errorf("queue page is missing %q", want)
		}
	}
	// The history section is empty on load, so it must not be shown.
	if !regexp.MustCompile(`id="queue-history-section"[^>]*hidden[^>]*>`).MatchString(body) {
		t.Error("the queue history section should be hidden on load")
	}
}
