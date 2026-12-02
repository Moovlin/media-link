package api_test

import (
	"encoding/json"
	"errors"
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

// TestSuggestTagsQueryEndpointMetadataFailureDegrades pins the contract of the
// create-modal endpoint: a metadata failure (unreachable host, timeout, any
// fetcher error) must never turn into a 4xx/5xx. It degrades to an empty
// suggestion list, because there is no other signal here.
func TestSuggestTagsQueryEndpointMetadataFailureDegrades(t *testing.T) {
	fetcher := &stubFetcher{err: errors.New("metadata unavailable")}
	env := newTestEnvWithFetcher(t, metadataTestConfig(t), fetcher)

	rec := env.do(t, http.MethodGet, "/api/v1/tag-suggestions?url=https://youtube.com/new&type=video", "", true)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", rec.Code, rec.Body.String())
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
	if fetcher.calls == 0 {
		t.Error("the fetcher was not called; the channel signal was never attempted")
	}
}

// TestSuggestTagsQueryEndpointUsesFetchedChannel pins the create-modal channel
// signal: the endpoint resolves the typed URL's channel through the fetcher and
// uses it to rank same-channel items above other-channel items on the same
// host.
func TestSuggestTagsQueryEndpointUsesFetchedChannel(t *testing.T) {
	fetcher := &stubFetcher{meta: &model.Metadata{SiteName: "Veritasium on YouTube"}}
	env := newTestEnvWithFetcher(t, metadataTestConfig(t), fetcher)

	for _, body := range []string{
		`{"title":"a","url":"https://youtube.com/a","media_type":"video","tags":["physics"],"metadata":{"site_name":"Veritasium on YouTube"}}`,
		`{"title":"b","url":"https://youtube.com/b","media_type":"video","tags":["physics"],"metadata":{"site_name":"Veritasium on YouTube"}}`,
		`{"title":"c","url":"https://youtube.com/c","media_type":"video","tags":["gaming"],"metadata":{"site_name":"Other Channel on YouTube"}}`,
		`{"title":"d","url":"https://youtube.com/d","media_type":"video","tags":["gaming"],"metadata":{"site_name":"Other Channel on YouTube"}}`,
	} {
		if code := env.do(t, http.MethodPost, "/api/v1/items", body, true).Code; code != http.StatusCreated {
			t.Fatalf("create seed item status = %d", code)
		}
	}

	rec := env.do(t, http.MethodGet, "/api/v1/tag-suggestions?url=https://youtube.com/new&type=video", "", true)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200: %s", rec.Code, rec.Body.String())
	}

	var resp tagSuggestionsResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if len(resp.Suggestions) < 2 {
		t.Fatalf("suggestions = %+v, want physics and gaming", resp.Suggestions)
	}
	if resp.Suggestions[0].Name != "physics" {
		t.Errorf("first = %q, want physics (the fetched channel must win)", resp.Suggestions[0].Name)
	}
	if resp.Suggestions[0].Score <= resp.Suggestions[1].Score {
		t.Errorf("scores not descending: %v then %v", resp.Suggestions[0].Score, resp.Suggestions[1].Score)
	}
}
