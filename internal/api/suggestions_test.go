package api_test

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/media-link/media-link/internal/model"
)

// tagSuggestionsResponse mirrors the JSON body of both suggestion endpoints.
type tagSuggestionsResponse struct {
	Suggestions []model.TagSuggestion `json:"suggestions"`
	BasedOn     int                   `json:"based_on"`
}

func TestSuggestItemTags(t *testing.T) {
	env := newTestEnv(t)

	target := decode[model.Item](t, env.do(t, http.MethodPost, "/api/v1/items", `{
		"title":"target","url":"https://example.com/target","media_type":"article"
	}`, true))
	for _, body := range []string{
		`{"title":"a","url":"https://example.com/a","media_type":"article","tags":["tech"]}`,
		`{"title":"b","url":"https://example.com/b","media_type":"article","tags":["tech"]}`,
	} {
		if code := env.do(t, http.MethodPost, "/api/v1/items", body, true).Code; code != http.StatusCreated {
			t.Fatalf("create seed item status = %d", code)
		}
	}

	rec := env.do(t, http.MethodGet, "/api/v1/items/"+target.ID+"/tag-suggestions", "", true)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", rec.Code, rec.Body.String())
	}

	var resp tagSuggestionsResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if len(resp.Suggestions) != 1 || resp.Suggestions[0].Name != "tech" {
		t.Fatalf("suggestions = %+v, want [tech]", resp.Suggestions)
	}
	if resp.Suggestions[0].BasedOn != 2 {
		t.Errorf("suggestion based_on = %d, want 2", resp.Suggestions[0].BasedOn)
	}
	if resp.BasedOn != 2 {
		t.Errorf("top-level based_on = %d, want 2", resp.BasedOn)
	}
}

func TestSuggestItemTagsEmpty(t *testing.T) {
	env := newTestEnv(t)
	target := decode[model.Item](t, env.do(t, http.MethodPost, "/api/v1/items", `{
		"title":"target","url":"https://example.com/target","media_type":"article"
	}`, true))

	rec := env.do(t, http.MethodGet, "/api/v1/items/"+target.ID+"/tag-suggestions", "", true)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", rec.Code, rec.Body.String())
	}

	var resp tagSuggestionsResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if resp.Suggestions == nil {
		t.Fatal("suggestions is null, want empty slice")
	}
	if len(resp.Suggestions) != 0 {
		t.Fatalf("suggestions = %+v, want empty", resp.Suggestions)
	}
	if resp.BasedOn != 0 {
		t.Errorf("based_on = %d, want 0", resp.BasedOn)
	}
}

func TestSuggestItemTagsUnknownItem(t *testing.T) {
	env := newTestEnv(t)
	rec := env.do(t, http.MethodGet, "/api/v1/items/does-not-exist/tag-suggestions", "", true)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", rec.Code)
	}
}

func TestSuggestTagsQueryEndpoint(t *testing.T) {
	env := newTestEnv(t)

	for _, body := range []string{
		`{"title":"a","url":"https://youtube.com/a","media_type":"video","tags":["watch-later"]}`,
		`{"title":"b","url":"https://youtube.com/b","media_type":"video","tags":["watch-later"]}`,
	} {
		if code := env.do(t, http.MethodPost, "/api/v1/items", body, true).Code; code != http.StatusCreated {
			t.Fatalf("create seed item status = %d", code)
		}
	}

	rec := env.do(t, http.MethodGet, "/api/v1/tag-suggestions?url=https://youtube.com/new&type=video", "", true)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", rec.Code, rec.Body.String())
	}

	var resp tagSuggestionsResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if len(resp.Suggestions) != 1 || resp.Suggestions[0].Name != "watch-later" {
		t.Fatalf("suggestions = %+v, want [watch-later]", resp.Suggestions)
	}
	if resp.BasedOn != 2 {
		t.Errorf("top-level based_on = %d, want 2", resp.BasedOn)
	}
}

func TestSuggestTagsQueryEndpointEmpty(t *testing.T) {
	env := newTestEnv(t)

	// No url and no type is not an error: there is simply no signal.
	rec := env.do(t, http.MethodGet, "/api/v1/tag-suggestions", "", true)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", rec.Code, rec.Body.String())
	}

	var resp tagSuggestionsResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if resp.Suggestions == nil {
		t.Fatal("suggestions is null, want empty slice")
	}
	if len(resp.Suggestions) != 0 {
		t.Fatalf("suggestions = %+v, want empty", resp.Suggestions)
	}
}

func TestSuggestTagsRequiresAuth(t *testing.T) {
	env := newTestEnv(t)
	target := decode[model.Item](t, env.do(t, http.MethodPost, "/api/v1/items", `{
		"title":"target","url":"https://example.com/target","media_type":"article"
	}`, true))

	if code := env.do(t, http.MethodGet, "/api/v1/items/"+target.ID+"/tag-suggestions", "", false).Code; code != http.StatusUnauthorized {
		t.Errorf("item suggestions status = %d, want 401", code)
	}
	if code := env.do(t, http.MethodGet, "/api/v1/tag-suggestions?url=https://example.com", "", false).Code; code != http.StatusUnauthorized {
		t.Errorf("query suggestions status = %d, want 401", code)
	}
}
