# iOS application, widget and share sheet

**Window:** Long term

## Goal

Get Media Link onto iOS in the three forms that are useful: a share sheet
extension for saving links, a widget for glancing at the inbox, and a full app
for browsing and tagging.

## Three pieces, in increasing order of effort

### 1. Native share sheet extension (highest value per effort)

An app extension that captures the shared URL and posts it into Media Link.
This is the piece that removes the copy-paste loop entirely, and it needs
almost nothing from the server beyond what exists:

- `POST /api/v1/items` with the shared URL, optionally with a title scraped
  from the shared page (the extension can read `NSExtensionItem` attachments).
- A **dedicated API token** for the extension, so it can be revoked
  independently of a personal token. The token currently carries a `subject`
  and `scopes` field but scopes are not enforced anywhere — enforcing them
  (or at least a read/write distinction) would be needed before handing a
  long-lived token to an app extension.

### 2. Widget

Shows the random item or the top of the inbox. Needs the random-item endpoint
(short-term) and a read-only token. Widgets refresh on a schedule, so the
random-item endpoint must be cheap and cacheable.

### 3. Full app

Browse, tag, queue. This is where the real cost is: it needs the API surface
to be stable and complete first, and it duplicates the web UI's interaction
design in a native idiom.

## Prerequisites

- The API surface stabilises and is versioned (the app cannot ship against a
  moving target).
- Token scopes are actually enforced, so the extension and the widget can hold
  restricted credentials.
- The queue and random-item endpoints exist, or the app ships without those
  features.

## Open questions

- Native SwiftUI app, or a wrapped web view? (A wrapper is much cheaper but
  loses the share sheet, which is the whole point.)
- Does the extension need to work offline — queue captures locally and sync
  later?
- Is the app for one user (personal, sideloaded) or distributed?
