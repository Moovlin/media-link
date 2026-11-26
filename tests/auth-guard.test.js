/* Behavioral tests for the page auth guard: anonymous visitors are sent to
   the sign-in page, and a signed-in visitor sees Sign out instead of Sign in.
   Run with `npm run test:js`. */
"use strict";

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const { JSDOM } = require("jsdom");

const APP_JS = fs.readFileSync(
  path.join(__dirname, "..", "internal", "web", "web", "static", "js", "app.js"),
  "utf8"
);
// jsdom's Location.replace is unforgeable, so observe navigation by swapping
// the two calls in a copy of the script for a spy.
const TEST_JS = APP_JS.replace(/location\.replace\((url|target)\)/g, "window.__navigate($1)");

const SHELL =
  '<!DOCTYPE html><body>' +
    '<nav id="drawer">' +
      '<div class="drawer-user" id="drawer-user" hidden>' +
        '<strong class="drawer-subject"></strong><span class="drawer-source"></span>' +
      '</div>' +
      '<a href="/session" data-sign-in-link>Sign in with token</a>' +
      '<a href="/auth/oidc/login" data-sign-in-link data-oidc-link>Sign in with Pocket ID</a>' +
      '<div class="drawer-auth" id="drawer-auth" hidden></div>' +
    '</nav>' +
    '<div class="auth-bar"><div class="auth"><a class="btn" href="/session">Sign in</a></div></div>' +
    '<div id="toast-container"></div>' +
    '<form id="session-form"><input id="session-form-token"></form>' +
  '</body>';

function boot(url, state) {
  var dom = new JSDOM(SHELL, { runScripts: "outside-only", url: url });
  var w = dom.window;
  var replaced = [];
  w.__navigate = function (u) { replaced.push(u); };
  w.MediaLink = { UIBase: "", ShowSignIn: true, OIDCEnabled: false };
  w.MediaLinkToken = function () { return w.localStorage.getItem("medialink-token") || ""; };
  w.MediaLinkAPI = {
    me: function () {
      return Promise.resolve(state.authed
        ? { ok: true, status: 200, data: { subject: "alice", source: "token" } }
        : { ok: false, status: 401, data: null });
    },
    listItems: function () { return Promise.resolve({ ok: true, data: { items: [], cursor: "" } }); },
    listTags: function () { return Promise.resolve({ ok: true, data: [] }); }
  };
  w.eval(TEST_JS);
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  return { window: w, replaced: replaced };
}

function flush() {
  return new Promise(function (resolve) { setImmediate(resolve); });
}

function click(w, el) {
  el.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
}

(async function () {
  console.log("auth guard behavioral tests:");

  // Anonymous on a protected page: redirect to /session with a return URL.
  var env = boot("http://localhost/tags", { authed: false });
  await flush();
  assert.deepStrictEqual(env.replaced, ["/session?redirect=%2Ftags"],
    "anonymous page should redirect to the sign-in page with a return URL");
  assert.ok(!env.window.document.querySelector(".auth").textContent.includes("Sign out"),
    "anonymous page must not offer Sign out");
  console.log("  ok - anonymous visitor is redirected to the sign-in page");

  // Signed in on /session: the form is skipped and controls flip to Sign out.
  env = boot("http://localhost/session", { authed: true });
  env.window.localStorage.setItem("medialink-token", "ml_test");
  await flush();
  var w = env.window;
  assert.strictEqual(w.location.pathname, "/", "signed-in visitor leaves the sign-in page");
  assert.ok(w.document.querySelector("#drawer-auth [data-clear-token]"), "Sign out lives in the drawer");
  assert.ok(w.document.querySelector("#drawer-auth").textContent.includes("Sign out"));
  assert.ok(!w.document.querySelector(".auth").textContent.includes("Sign out"),
    "the header no longer shows Sign out");
  assert.strictEqual(w.document.querySelector(".auth-bar").hidden, true,
    "the header auth bar is hidden when signed in");
  assert.strictEqual(w.document.querySelector("[data-sign-in-link]").hidden, true,
    "drawer sign-in links are hidden while signed in");
  assert.strictEqual(w.document.getElementById("drawer-user").hidden, false,
    "signed-in drawer label is shown");
  assert.strictEqual(w.document.querySelector(".drawer-subject").textContent, "alice");
  assert.deepStrictEqual(env.replaced, [], "post-login navigation uses history, not a document request");
  console.log("  ok - signed-in visitor sees Sign out and skips the sign-in form");

  // Signing in honors the ?redirect= return URL.
  var state = { authed: false };
  env = boot("http://localhost/session?redirect=%2Ftags", state);
  await flush();
  w = env.window;
  assert.ok(w.document.querySelector("[data-oidc-link]").getAttribute("href").includes("redirect=%2Ftags"),
    "OIDC sign-in link carries the return URL");
  w.document.getElementById("session-form-token").value = "ml_good";
  state.authed = true;
  w.document.getElementById("session-form").dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
  await flush();
  assert.strictEqual(w.location.pathname, "/tags", "sign-in returns to the requested page");
  assert.ok(w.document.querySelector("#drawer-auth").textContent.includes("Sign out"),
    "drawer flips to Sign out immediately after sign-in");
  assert.strictEqual(w.document.querySelector(".auth-bar").hidden, true,
    "header auth bar hides immediately after sign-in");
  console.log("  ok - sign-in returns to the original page and flips the buttons");

  // Signing out clears the token and restores the Sign in controls.
  click(w, w.document.querySelector("[data-clear-token]"));
  await flush();
  assert.strictEqual(w.localStorage.getItem("medialink-token"), null, "token is cleared");
  assert.ok(w.document.querySelector(".auth").textContent.includes("Sign in"),
    "Sign in button is restored");
  assert.strictEqual(w.document.querySelector(".auth-bar").hidden, false,
    "header auth bar is restored");
  assert.strictEqual(w.document.getElementById("drawer-auth").hidden, true,
    "drawer sign out is hidden again");
  assert.strictEqual(w.document.querySelector("[data-sign-in-link]").hidden, false,
    "drawer sign-in links are shown again");
  assert.strictEqual(w.document.getElementById("drawer-user").hidden, true,
    "signed-in drawer label is hidden again");
  console.log("  ok - sign out clears the token and restores the Sign in buttons");

  console.log("done.");
})().catch(function (err) {
  console.error(err);
  process.exitCode = 1;
});
