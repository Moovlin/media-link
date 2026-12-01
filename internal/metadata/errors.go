package metadata

import (
	"errors"

	"github.com/media-link/media-link/internal/netguard"
)

// Sentinel errors let the HTTP layer map fetch failures to meaningful status
// codes instead of treating every failure as a bad gateway.
var (
	ErrDisabled = errors.New("metadata fetching is disabled")
	// ErrInvalidURL and ErrBlocked are the shared guard's values: callers
	// (the HTTP handlers) must be able to match them with errors.Is against
	// either package.
	ErrInvalidURL         = netguard.ErrInvalidURL
	ErrBlocked            = netguard.ErrBlocked
	ErrUnsupportedContent = errors.New("unsupported content type")
	ErrNoMetadata         = errors.New("no metadata found at URL")
	ErrUpstream           = errors.New("upstream request failed")
	ErrTimeout            = errors.New("metadata fetch timed out")
)
