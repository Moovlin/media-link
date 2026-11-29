package sqlstore_test

import (
	"os"
	"testing"
)

// tempDir returns a temporary directory rooted under /tmp/media-link, the
// project-wide location for scratch files (see the root AGENT.md). The
// directory is removed when the test finishes.
func tempDir(t *testing.T) string {
	t.Helper()
	root := "/tmp/media-link"
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatalf("create temp root %s: %v", root, err)
	}
	dir, err := os.MkdirTemp(root, "sqlstore-test-")
	if err != nil {
		t.Fatalf("create temp dir under %s: %v", root, err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return dir
}
