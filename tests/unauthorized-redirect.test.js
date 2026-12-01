/* Behavioral tests for the 401 redirect: a 401 from any API call clears the
   stored token and sends the browser to the sign-in page with a return URL,
   exactly once, without bouncing the sign-in page itself and without firing on
   a 403, a 500 or a network error. Run with `npm run test:js`. */
"use strict";

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const { JSDOM } = require("jsdom");

const JS_DIR = path.join(__dirname, "..", "internal", "web", "web", "static", "js");
const API_JS = fs.readFileSync(path.join(JS_DIR, "api.js"), "utf8");
const APP_JS = fs.readFileSync(path.join(JS_DIR, "app.js"), "utf8");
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

function respond(status, body, changeToken) {
  var text = body === undefined || body === null ? "" : JSON.stringify(body);
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status: status,
    headers: {
      get: function (name) {
        name = String(name).toLowerCase();
        if (name === "content-type") return "application/json";
        if (name === "x-change-token") return changeToken || "";
        return "";
      }
    },
    text: function () { return Promise.resolve(text); }
  });
}

// The endpoints app.js touches during boot, answered as a healthy signed-in
// session unless a test overrides them by path.
function fetchFor(overrides) {
  return function (input) {
    var key = String(input).split("?")[0];
    if (Object.prototype.hasOwnProperty.call(overrides, key)) return overrides[key](key);
    if (key === "/me") return respond(200, { subject: "alice", source: "token" });
    if (key === "/stats") return respond(200, { by_type: [], by_status: {} });
    if (key === "/changes") return respond(200, { token: "t1" });
    if (key === "/tags") return respond(200, []);
    return respond(200, { items: [], cursor: "" });
  };
}

function boot(url, overrides) {
  var dom = new JSDOM(SHELL, { runScripts: "outside-only", url: url });
  var w = dom.window;
  var replaced = [];
  var routes = overrides || {};
  w.__navigate = function (u) { replaced.push(u); };
  w.MediaLink = { UIBase: "", APIBase: "", ShowSignIn: true, OIDCEnabled: false };
  w.fetch = fetchFor(routes);
  w.eval(API_JS);
  w.eval(TEST_JS);
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  return {
    window: w,
    replaced: replaced,
    override: function (p, fn) { routes[p] = fn; }
  };
}

function respondWith(status, body) {
  return function () { return respond(status, body); };
}

function flush() {
  return new Promise(function (resolve) { setImmediate(resolve); }).then(function () {
    return new Promise(function (resolve) { setImmediate(resolve); });
  });
}

(async function () {
  console.log("unauthorized redirect behavioral tests:");
  var env, w;

  // A 401 from a regular API call on an authenticated page: the token goes and
  // the browser is sent to the sign-in page with this page as the return URL.
  env = boot("http://localhost/tags");
  await flush();
  w = env.window;
  assert.deepStrictEqual(env.replaced, [], "a healthy page does not navigate");
  w.localStorage.setItem("medialink-token", "ml_revoked");
  var cleared = 0;
  var realClear = w.clearInterval;
  w.clearInterval = function (id) { cleared++; return realClear.call(w, id); };
  env.override("/items", respondWith(401, null));
  await w.MediaLinkAPI.listItems().catch(function () {});
  await flush();
  assert.deepStrictEqual(env.replaced, ["/session?redirect=%2Ftags"],
    "a 401 navigates to the sign-in page with a return URL");
  assert.strictEqual(cleared, 1, "the change poller is torn down, not left on a 401 endpoint");
  assert.strictEqual(w.localStorage.getItem("medialink-token"), null,
    "the rejected token is cleared");
  assert.ok(w.document.querySelector(".auth").textContent.includes("Sign in"),
    "the header flips back to signed out");
  w.close();
  console.log("  ok - a 401 from an API call redirects to sign-in and clears the token");

  // Several calls answering 401 at once produce one navigation, not a race.
  env = boot("http://localhost/tags");
  await flush();
  w = env.window;
  env.override("/items", respondWith(401, null));
  env.override("/tags", respondWith(401, null));
  env.override("/changes", respondWith(401, null));
  await Promise.all([
    w.MediaLinkAPI.listItems().catch(function () {}),
    w.MediaLinkAPI.listTags().catch(function () {}),
    w.MediaLinkAPI.changes().catch(function () {})
  ]);
  await flush();
  assert.deepStrictEqual(env.replaced, ["/session?redirect=%2Ftags"],
    "concurrent 401s navigate only once");
  w.close();
  console.log("  ok - concurrent 401s navigate exactly once");

  // The sign-in page itself never bounces: it is where the redirect would go.
  // This is not hypothetical — the page asks for /stats at boot, and an
  // anonymous visitor gets a 401 for it on every load, so the handler fires
  // while the user is already standing on /session.
  env = boot("http://localhost/session", {
    "/me": respondWith(401, null),
    "/stats": respondWith(401, { error: "unauthorized" })
  });
  w = env.window;
  w.localStorage.setItem("medialink-token", "ml_stale");
  await flush();
  env.override("/tags", respondWith(401, null));
  await w.MediaLinkAPI.listTags().catch(function () {});
  await flush();
  assert.deepStrictEqual(env.replaced, [],
    "a 401 on the sign-in page must not navigate (no loop)");
  assert.strictEqual(w.localStorage.getItem("medialink-token"), null,
    "the stale token is still dropped on the sign-in page");
  w.close();
  console.log("  ok - a 401 on the sign-in page does not loop");

  // Only 401 redirects. A 403 or a 500 keeps the page and its toast.
  env = boot("http://localhost/tags");
  await flush();
  w = env.window;
  env.override("/items", respondWith(403, { error: "forbidden" }));
  env.override("/tags", respondWith(500, { error: "boom" }));
  await w.MediaLinkAPI.listItems();
  await w.MediaLinkAPI.listTags();
  await flush();
  assert.deepStrictEqual(env.replaced, [],
    "a 403 or 500 must not navigate to the sign-in page");
  // The other tests stub window.MediaLinkAPI, so the handler itself is proven
  // here by dispatching the announcement api.js emits.
  w.dispatchEvent(new w.CustomEvent("medialink:unauthorized", {
    bubbles: true,
    detail: { status: 401, path: "/items" }
  }));
  await flush();
  assert.deepStrictEqual(env.replaced, ["/session?redirect=%2Ftags"],
    "the announced 401 is what triggers the redirect");
  w.close();
  console.log("  ok - a 403 or 500 does not navigate");

  // A network error is not an answer at all, so it is not a 401 either.
  env = boot("http://localhost/tags");
  await flush();
  w = env.window;
  w.localStorage.setItem("medialink-token", "ml_live");
  env.override("/items", function () { return Promise.reject(new Error("network down")); });
  await w.MediaLinkAPI.listItems().catch(function () {});
  await flush();
  assert.deepStrictEqual(env.replaced, [],
    "a rejected fetch must not navigate to the sign-in page");
  assert.strictEqual(w.localStorage.getItem("medialink-token"), "ml_live",
    "a network error leaves the stored token alone");
  w.close();
  console.log("  ok - a network error does not navigate");

  // The boot-time /me check: a 401 there reaches the redirect twice (the event
  // and the failure branch), but must navigate only once.
  env = boot("http://localhost/tags", { "/me": respondWith(401, null) });
  w = env.window;
  w.localStorage.setItem("medialink-token", "ml_revoked");
  await flush();
  assert.deepStrictEqual(env.replaced, ["/session?redirect=%2Ftags"],
    "the boot-time /me 401 redirects exactly once");
  assert.strictEqual(w.localStorage.getItem("medialink-token"), null,
    "the boot-time /me 401 clears the token");
  w.close();
  console.log("  ok - the boot-time /me 401 redirects exactly once");

  console.log("done.");
})().catch(function (err) {
  console.error(err);
  process.exitCode = 1;
});
