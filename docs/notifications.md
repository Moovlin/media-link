# Webhook notifications: inbox threshold

Media Link can call a webhook when the inbox grows past a threshold, so the
triage queue does not sit unnoticed. The intended target is a Home Assistant
automation, but any endpoint that accepts a JSON `POST` works.

```
Ticker (MEDIALINK_NOTIFY_CHECK_INTERVAL)
   │
   ├── count items tagged `inbox`
   │
   └── count >= threshold and count crossed it upward?
          └── yes → POST {"count": 12} to MEDIALINK_NOTIFY_WEBHOOK_URL
```

Notifications are disabled by default. Setting `MEDIALINK_NOTIFY_ENABLED=true`
makes `MEDIALINK_NOTIFY_WEBHOOK_URL` mandatory: startup fails fast if it is
missing or not a valid `http://`/`https://` URL with a host.

## 1. How it works

A background ticker counts the items carrying the inbox tag (the same queue the
`/inbox` page shows) every `CHECK_INTERVAL`. A notification fires when the count
is at or above `THRESHOLD` and the inbox has been **refilled** since the last
notification — either because it was drained back below the threshold, or
because untriaged items were added after the last notification.

While the count stays high and nothing new arrives, the check stays quiet: the
inbox growing from 25 to 40 items is the same crossing, not a new one.

`COOLDOWN` applies on top of that: no second notification within the cooldown
window, even if the inbox is refilled again in between. A single ticker run
therefore needs all three — enabled, threshold reached, and cooldown elapsed.

The refill is detected from the creation time of the newest untriaged item
rather than from the count, because the count is only a sample. A check that
lands after the inbox was drained and refilled sees a count that never dipped
below the threshold, so a count-only rule would read that as "still crossed"
and stay silent. The creation time says plainly whether the queue was filled
after the last notification.

Tag matching is configurable with `MEDIALINK_NOTIFY_TAG` (default `inbox`).

## 2. Configuration

All Media Link variables are prefixed `MEDIALINK_`.

| Variable | Default | Notes |
|---|---|---|
| `NOTIFY_ENABLED` | `false` | Master switch |
| `NOTIFY_THRESHOLD` | `20` | Minimum untriaged count to fire |
| `NOTIFY_WEBHOOK_URL` | — | Required when enabled; `http://` or `https://` URL with a host |
| `NOTIFY_COOLDOWN` | `1h` | Minimum interval between notifications |
| `NOTIFY_CHECK_INTERVAL` | `5m` | How often the inbox count is checked |
| `NOTIFY_TIMEOUT` | `10s` | Per-request timeout for the webhook `POST` |
| `NOTIFY_TAG` | `inbox` | Tag marking the untriaged items |

`THRESHOLD` must be at least 1; the durations must be positive. Values are plain
Go duration strings (`5m`, `1h`, `90s`). `.env.example` carries the same keys as
a secret-free template.

A minimal `.env` for a Home Assistant target:

```bash
MEDIALINK_NOTIFY_ENABLED=true
MEDIALINK_NOTIFY_WEBHOOK_URL=http://homeassistant.local:8123/api/webhook/medialink-inbox
```

## 3. Payload

The request is a plain `POST`:

```
POST /api/webhook/<id> HTTP/1.1
Content-Type: application/json

{"count": 12}
```

Only the count is sent — no item IDs, titles or tokens. Treat the webhook URL
as trusted operator configuration: Media Link does not apply the metadata
fetcher's SSRF rules to it, so it may point at a host on the local network.

Any 2xx response counts as delivered. A timeout, connection error or non-2xx
status is logged, and the delivery is retried on the next check: a failed
notification has not been sent, so the next tick tries again. The crossing and
cooldown state live in memory: the first check runs immediately on startup, and
a restart re-arms both.

The cooldown delays a notification, it does not discard it. A refill that
happens inside the cooldown window is still delivered once the window has
passed, as long as the count is still above the threshold.

## 4. Home Assistant setup

1. **Settings → Automations & scenes → Create automation → Create new
   automation**, then switch the editor to YAML.
2. Give the automation a **Webhook** trigger. Home Assistant generates a
   webhook ID (or you choose one); the URL becomes
   `http://<host>:8123/api/webhook/<webhook_id>`. The trigger accepts only
   `POST` and `PUT` by default, and the ID itself is the secret — anyone who
   knows it can invoke the automation.
3. Copy that URL into `MEDIALINK_NOTIFY_WEBHOOK_URL`. From another container,
   the host is the service name (`http://homeassistant:8123/...`); from the
   host's shell it is `http://homeassistant.local:8123/...`.
4. Set the action to whatever you want on the threshold: a mobile
   notification, a persistent notification, a light or a TTS message.

A complete automation:

```yaml
automation:
  - alias: Media Link inbox threshold
    triggers:
      - trigger: webhook
        webhook_id: medialink-inbox
        allowed_methods:
          - POST
    actions:
      - action: notify.notify
        data:
          message: "Media Link inbox has {{ trigger.json.count }} untriaged items"
```

The JSON body is exposed to templates as `trigger.json`, so
`{{ trigger.json.count }}` is the number of untriaged items at the moment the
notification fired. Because the trigger only fires on an upward crossing, the
automation is not re-run on every tick while the inbox stays full.

## 5. Security notes

- The webhook ID acts as the credential. Pick a long random one and keep the URL
  out of public repositories; `.env` is gitignored.
- Home Assistant's webhook endpoint is unauthenticated by design; do not expose
  it to the internet without a proxy in front of it.
- The URL is operator-supplied and may target a private address, so it bypasses
  the metadata fetcher's public-address checks. Only trusted operators can set
  it (environment variables, not API input).
- The payload contains a count only, so a leaked URL does not leak library
  contents.

## 6. Verification checklist

- [ ] `grep -n 'NOTIFY' internal/config/config.go` — every documented variable
      is read and validated by `config.Load`.
- [ ] `MEDIALINK_NOTIFY_ENABLED=true` with no URL fails startup with
      `MEDIALINK_NOTIFY_WEBHOOK_URL must be set when notifications are enabled`.
- [ ] Point the URL at a local listener (`python3 -m http.server` will not do —
      use a request echo such as `nc -l 9000`) and create enough items to cross
      the threshold; expect one `POST` with `{"count": ...}`.
- [ ] Add more inbox items while above the threshold and confirm no second
      `POST`; drain the inbox below the threshold and cross it again to see it
      re-arm.
- [ ] `docker compose config` and `go build ./...` still succeed.
