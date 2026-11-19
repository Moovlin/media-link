package web_test

import (
	"fmt"
	"os"
	"strings"
	"testing"

	"github.com/media-link/media-link/internal/config"
	"github.com/media-link/media-link/internal/web"
)

func TestDumpIndex2(t *testing.T) {
	cfg := &config.Config{AuthStrategies: []string{"token"}}
	h, _ := web.New(cfg, "test")
	body := render(t, h, "/", false)
	os.WriteFile("/tmp/index.html", []byte(body), 0644)
	fmt.Println("=== hidden count:", strings.Count(body, "hidden"))
	fmt.Println("=== modal-overlay count:", strings.Count(body, "modal-overlay"))
	fmt.Println("=== create-modal line:", strings.TrimSpace(strings.SplitN(body, "create-modal", 2)[1][:120]))
	fmt.Println("=== total length:", len(body))
}
