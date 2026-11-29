# Home Assistant integration

**Window:** Long term
**Likely a separate repository**

## Goal

Expose Media Link as a Home Assistant integration, so the library is
queryable and controllable from the house.

## Server-side cost: almost none

The API is already token-authenticated JSON over HTTP, so a Home Assistant
integration can call it directly with no new server endpoints. This is the
strongest argument for the API being the contract.

The one thing worth adding server-side is an **events or webhook** mechanism
(already sketched in the notifications idea), so Home Assistant can react to
new items instead of polling.

## Entities to expose

| Entity | Type | Notes |
|---|---|---|
| Item count | `sensor` | Total, and optionally by type/status |
| Untriaged count | `sensor` | The inbox depth — useful for automations |
| Random item | `button` / `service` | Calls the random-item endpoint |
| Add to queue | `service` | Adds a URL to the watch queue |
| Next in queue | `sensor` / `button` | The watch-next item, for a media player |

An `event` entity (fed by the webhook) would let automations trigger on
"a new item was added" rather than polling.

## Repository split

The note that this belongs in a different repo is right. A HACS custom
component has its own release cycle, its own manifest, and its own audience.
The shared contract is the API — which argues for finishing and versioning the
API surface before starting.

## Open questions

- HACS custom component, or a Core-quality integration? (Core requires a much
  larger review bar.)
- Does it run against the local instance over the LAN, or against the public
  tunnel URL? The tunnel is already behind Pocket ID, so the integration would
  need a token, not a session cookie.
- Which automations matter in practice — "a new item arrived, announce it" or
  "show me something to watch"?
