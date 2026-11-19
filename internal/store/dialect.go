package store

import "strings"

// Dialect adapts shared SQL to a specific database driver.
type Dialect interface {
	Name() string
	// Query rewrites '?' placeholders to the driver's placeholder syntax.
	Query(sql string) string
}

type dialect struct {
	name     string
	postgres bool
}

// SQLite is the pure-Go SQLite dialect.
var SQLite Dialect = dialect{name: "sqlite"}

// Postgres is the pgx dialect.
var Postgres Dialect = dialect{name: "postgres", postgres: true}

func (d dialect) Name() string { return d.name }

func (d dialect) Query(sql string) string {
	if !d.postgres {
		return sql
	}

	var b strings.Builder
	b.Grow(len(sql))
	index := 0
	inString := false
	for i := 0; i < len(sql); i++ {
		ch := sql[i]
		if ch == '\'' {
			inString = !inString
			b.WriteByte(ch)
			continue
		}
		if ch == '?' && !inString {
			index++
			b.WriteByte('$')
			b.WriteString(itoa(index))
			continue
		}
		b.WriteByte(ch)
	}
	return b.String()
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	return string(buf[i:])
}
