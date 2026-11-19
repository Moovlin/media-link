package store

import "testing"

func TestDialectQueryRewritesPlaceholders(t *testing.T) {
	query := "SELECT * FROM t WHERE a = ? AND b = ? AND note = 'why?'"
	if got := SQLite.Query(query); got != query {
		t.Fatalf("sqlite query changed: %s", got)
	}
	want := "SELECT * FROM t WHERE a = $1 AND b = $2 AND note = 'why?'"
	if got := Postgres.Query(query); got != want {
		t.Fatalf("postgres query = %s, want %s", got, want)
	}
}
