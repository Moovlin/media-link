package sqlstore

import (
	"regexp"
	"strings"
	"testing"
)

// The candidate queries are multi-line raw strings, so the clause separators are
// newlines and tabs rather than spaces.
var (
	fromClause    = regexp.MustCompile(`(?is)\sfrom\s`)
	orderByClause = regexp.MustCompile(`(?is)\sorder\s+by\s`)
	limitClause   = regexp.MustCompile(`(?is)\slimit\s`)
)

// TestCandidateQueriesAreValidPostgres pins the shape of the tag-suggestion
// candidate queries against the one rule that separates SQLite from Postgres: a
// SELECT DISTINCT query may only ORDER BY expressions that also appear in the
// select list. Postgres rejects the violation with SQLSTATE 42P10 ("for SELECT
// DISTINCT, ORDER BY expressions must appear in select list"); SQLite accepts
// it silently. A live-Postgres test is out of scope for the default suite, so
// this byte-level shape check is what keeps the defect from coming back.
func TestCandidateQueriesAreValidPostgres(t *testing.T) {
	cases := []struct {
		name     string
		query    string
		distinct bool
	}{
		// The type/host query has no DISTINCT, so ordering by a column that is
		// not selected is legal on both engines.
		{"typeHost", typeHostCandidateQuery, false},
		{"coTag", coTagCandidateQuery, true},
		{"text", textCandidateQuery, true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := strings.Contains(tc.query, "SELECT DISTINCT"); got != tc.distinct {
				t.Fatalf("SELECT DISTINCT present = %v, want %v", got, tc.distinct)
			}
			if !tc.distinct {
				return
			}

			selected := make(map[string]bool)
			for _, col := range splitSQLList(selectList(tc.query)) {
				selected[columnReference(col)] = true
			}
			orderBy := orderByExpressions(tc.query)
			if len(orderBy) == 0 {
				t.Fatal("no ORDER BY found; the query shape this test guards has changed")
			}
			for _, expr := range orderBy {
				col := columnReference(expr)
				if !selected[col] {
					t.Errorf("ORDER BY %q is not in the SELECT list; Postgres rejects this with SQLSTATE 42P10", expr)
				}
			}
		})
	}
}

// selectList returns the text between "SELECT DISTINCT" and the FROM clause.
func selectList(query string) string {
	const prefix = "SELECT DISTINCT"
	s := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(query), prefix))
	if loc := fromClause.FindStringIndex(s); loc != nil {
		return s[:loc[0]]
	}
	return s
}

// orderByExpressions returns the comma-separated expressions in the last ORDER
// BY clause, up to the LIMIT clause.
func orderByExpressions(query string) []string {
	matches := orderByClause.FindAllStringIndex(query, -1)
	if len(matches) == 0 {
		return nil
	}
	s := query[matches[len(matches)-1][1]:]
	if loc := limitClause.FindStringIndex(s); loc != nil {
		s = s[:loc[0]]
	}
	return splitSQLList(s)
}

// splitSQLList splits a comma-separated SQL list, trimming the whitespace and
// newlines that the multi-line query literals introduce.
func splitSQLList(list string) []string {
	parts := strings.Split(list, ",")
	out := make([]string, 0, len(parts))
	for _, p := range parts {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

// columnReference reduces a select-list entry or an ORDER BY expression to the
// column reference both must share, so "i.updated_at DESC" and "i.updated_at"
// compare equal, as do "i.metadata AS type_match" and "i.metadata".
func columnReference(expr string) string {
	expr = strings.TrimSpace(expr)
	if i := strings.Index(strings.ToUpper(expr), " AS "); i >= 0 {
		expr = expr[:i]
	}
	fields := strings.Fields(expr)
	if len(fields) > 0 {
		switch strings.ToUpper(fields[len(fields)-1]) {
		case "ASC", "DESC":
			fields = fields[:len(fields)-1]
		}
	}
	return strings.ToLower(strings.Join(fields, " "))
}
