package metadata

import "errors"

// Sentinel errors let the HTTP layer map fetch failures to meaningful status
// codes instead of treating every failure as a bad gateway.
var (
	ErrDisabled           = errors.New("metadata fetching is disabled")
	ErrInvalidURL         = errors.New("invalid URL")
	ErrBlocked            = errors.New("address is not public")
	ErrUnsupportedContent = errors.New("unsupported content type")
	ErrNoMetadata         = errors.New("no metadata found at URL")
	ErrUpstream           = errors.New("upstream request failed")
	ErrTimeout            = errors.New("metadata fetch timed out")
)
