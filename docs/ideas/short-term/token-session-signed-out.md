# Token sessions show as signed out

**Window:** Short term
**Rough size:** a few hours

## Goal

A user who signs in with an API token — the default, and the only mode
described in the README's quick start — currently sees the signed-out UI:
the header offers "Sign in", the drawer hides the account row, and the
sign-out button is missing, even though every API call is authenticated and
works.

The cause is that the UI decides "am I signed in?" by testing whether
`principal.subject` is a non-empty string. For a token session `subject` is
the empty string, so the test answers "signed out" for a session that is
very much signed in.

## The bug

`GET /api/v1/me` answers with the principal:

```json
{"subject": "", "source": "token", "scopes": ["read", "write"]}
```

`subject` is empty because it is the *optional* `--subject` flag on
`medialink token create` (`cmd/medialink/main.go`), and it defaults to `""`.
The `api_tokens.subject` column is `TEXT NOT NULL DEFAULT ''`. A token
created without `--subject` — which is what the README's quick start does,
and what anyone copying it does — carries an empty subject for its whole
life.

The UI then asks the wrong question in three places:

| Location | Code | Effect |
|---|---|---|
| `renderPrincipal()`, `app.js` | `var signedIn = !!(principal && principal.subject);` | Hides the sign-in link, shows the auth bar and drawer-auth, hides the drawer user row — the whole header is built on the wrong answer. |
| `renderSession()`, `app.js` | `if (principal && principal.subject) goFromSignIn();` | The sign-in page never skips its own form, so a token session that lands on `/session` is shown the form again. |
| `drawer-subject`, `app.js` | `subject.textContent = principal.subject;` | Would render an empty string next to the token's source, even once the visibility bug is fixed. |

The correct question is "did `/me` succeed?", not "does the subject have
text?". The server already answers it: a successful `/me` returns a
principal, and an unauthenticated one returns 401. `source` is always
populated (`token`, `oidc` or `proxy`), so it is also a reliable fallback
signal when `subject` is empty.

## Shape

| Area | Change |
|---|---|
| UI | Introduce one helper — e.g. `function isSignedIn() { return !!(principal && principal.source); }` — and use it at all three sites. `principal.source` is set for every strategy, so it is non-empty exactly when `/me` succeeded. |
| UI | The drawer user row should show something meaningful when `subject` is empty: fall back to the token's `source` (`token`), or to the token name if `/me` can report it. A blank label looks like a bug even after the visibility is fixed. |
| API (optional) | Have `/me` report something to identify the session even without a subject — e.g. the token's `name` field (`api_tokens.name`) or its `prefix`. The prefix already exists for the CLI listing and is not a secret. This makes the drawer able to say *which* token is in use. |
| Tests | A JS test that boots with `/me` returning `{"subject": "", "source": "token"}` and asserts the header shows the signed-in state and the sign-in link is hidden. The existing `tests/auth-guard.test.js` boots with `subject: "alice"`, so it covers a token session that *has* a subject; it needs a counterpart without one. |

## Open questions

1. Should the fix be client-side only, or should `/me` stop returning an
   empty `subject` at all? Recommend keeping `/me` honest (an empty subject
   *is* the truth for a token without `--subject`) and fixing the client.
2. Should `medialink token create` default `--subject` to the token's name
   rather than leaving it empty? That would make the subject meaningful
   everywhere, but it changes existing tokens' semantics — tokens created
   before the change still have an empty subject, so the client fix is
   required either way. Recommend: do the client fix; optionally default the
   subject to the token name for new tokens.
3. Should the UI offer a way to edit the subject from the drawer? Out of
   scope — there is no API for it, and it is not what makes the header
   wrong.

## Notes from the codebase

- The cross-tab sync poller already got this right and is the model to
  follow: `startChangePolling()` in `app.js` checks `if (!principal) return;`
  — presence of the principal, not a non-empty subject. It was written that
  way from the start, and its comment says why: the check is for a principal
  rather than a subject because `/api/v1/me` answers `subject: ""` for a
  plain API token, and those sessions must sync too. The signed-in checks
  elsewhere were never aligned with that reasoning, which is why the poller
  works while the header does not.
- `internal/api/handlers/me.go` returns `subject`, `source` and `scopes`
  straight from `auth.Principal`. `source` is set by every strategy in
  `internal/auth/middleware.go`: `"token"` in `tokenPrincipal()`, `"oidc"`
  in `oidcPrincipal()`, `"proxy"` in `proxyPrincipal()`.
- `auth.Principal.Subject` is set from `token.Subject` for token auth, and
  from the session row for OIDC — an OIDC session always has a real subject,
  which is why the bug only shows up for token sessions.
- `internal/web/web/static/js/app.js` is the only place that needs to change;
  no Go change is required for the client-side fix.
