// Package migrations embeds the versioned SQL migration files for each
// supported database dialect.
package migrations

import (
	"embed"
	"fmt"
	"io/fs"
	"sort"
	"strconv"
	"strings"
)

//go:embed sqlite/*.sql postgres/*.sql
var embedded embed.FS

// File describes one migration file.
type File struct {
	Version int
	Name    string
	Path    string
}

// ForDriver returns the migrations for driver, ordered by version.
func ForDriver(driver string) ([]File, error) {
	dir := strings.ToLower(driver)
	if dir != "sqlite" && dir != "postgres" {
		return nil, fmt.Errorf("migrations: unknown driver %q", driver)
	}

	names, err := fs.Glob(embedded, dir+"/*.up.sql")
	if err != nil {
		return nil, err
	}

	out := make([]File, 0, len(names))
	for _, name := range names {
		base := strings.TrimSuffix(strings.TrimPrefix(name, dir+"/"), ".up.sql")
		version, err := strconv.Atoi(strings.SplitN(base, "_", 2)[0])
		if err != nil {
			return nil, fmt.Errorf("migrations: invalid version in %q: %w", name, err)
		}
		out = append(out, File{Version: version, Name: base, Path: name})
	}

	sort.Slice(out, func(i, j int) bool { return out[i].Version < out[j].Version })
	return out, nil
}

// Read returns the SQL contents of a migration file.
func Read(path string) (string, error) {
	b, err := embedded.ReadFile(path)
	if err != nil {
		return "", err
	}
	return string(b), nil
}
