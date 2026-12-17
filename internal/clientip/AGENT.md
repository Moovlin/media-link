# internal/clientip

Resolves the network identity of an HTTP request for audit logging.

- `clientip.go` — `Resolver` derives `RequestIP{Peer, Forwarded, Client, Trusted}`
  from a request. `Peer` is the connection's direct peer (the socket address),
  `Forwarded` is the raw `X-Forwarded-For` header, and `Client` is the
  attributed client address: the first entry of the forwarded chain when the
  peer is a trusted proxy, otherwise the peer address.
  `AuditAttrs(r)` returns the slog attributes for the request log (`peer_ip`,
  `client_ip`, `xff_trusted`, plus `xff`, `user_agent`, `referer`, `origin`
  when present); `AuthAuditAttrs(r)` is the same for auth events but names the
  attributed address `ip` and omits `referer`/`origin`.
  `TrustsPeer(r)` reports only whether the peer is a trusted proxy,
  independently of any header — proxy authentication needs that, because the
  identity headers come from the proxy itself.

The forwarded header is client-controlled and trivially forged, so it is only
believed when the peer falls inside `MEDIALINK_TRUSTED_PROXIES`. Otherwise the
header is recorded verbatim and the peer address is used, which makes a
spoofed value visible in the logs rather than silently replacing the truth.

`New` takes the trusted CIDR list from `config.TrustedProxies`; an empty list
means no proxy is trusted and forwarded headers are only ever recorded.

Temporary files go under `/tmp/media-link/` — see the root `AGENT.md`.
