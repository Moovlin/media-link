package sqlstore

import "time"

func nowString() string {
	return time.Now().UTC().Format(time.RFC3339Nano)
}

func timeString(t time.Time) string {
	return t.UTC().Format(time.RFC3339Nano)
}
