package web_test

import (
	"context"
	"net/http"
	"net/http/httptest"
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
		{"/item/", []string{"Loading item", "Edit", "Delete"}, nil},
		{"/tags", []string{"Loading tags", "New tag"}, nil},
		{"/stats", []string{"Loading stats", "Total items"}, nil},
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
