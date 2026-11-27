"use strict";

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const { JSDOM } = require("jsdom");

const APP_JS = fs.readFileSync(
  path.join(__dirname, "..", "internal", "web", "web", "static", "js", "app.js"),
  "utf8"
);

const TEST_JS = APP_JS.replace(/location\.replace\((url|target)\)/g, "window.__navigate($1)");

const SHELL =
  '<!DOCTYPE html><body>' +
    '<button class="menu-toggle" id="menu-toggle" type="button' +
    ' aria-expanded="false" aria-controls="drawer" aria-label="Open menu">' +
    '  <span class="menu-bars" aria-hidden="true">' +
    '    <span></span><span></span><span></span>' +
    '  </span>' +
    '</button>' +
    '<div id="drawer-backdrop"></div>' +
    '<nav class="nav-panel" id="drawer" aria-label="Main" aria-hidden="true" inert>' +
    '  <div class="nav-inner">' +
    '    <div class="nav-links">' +
    '      <a href="/items">Items</a>' +
    '      <a href="/tags">Tags</a>' +
    '    </div>' +
    '  </div>' +
    '</nav>' +
    '<div class="auth-bar"><div class="auth"><a class="btn" href="/session">Sign in</a></div></div>' +
    '<div id="toast-container"></div>' +
    '<div id="filter-advanced" hidden></div>' +
  '</body>';

function boot(url) {
  var dom = new JSDOM(SHELL, { runScripts: "outside-only", url: url });
  var w = dom.window;
  w.MediaLink = { UIBase: "", ShowSignIn: false, OIDCEnabled: false };
  w.MediaLinkToken = function () { return ""; };
  w.__navigate = function (u) { /* no-op */ };
  w.MediaLinkAPI = {
    me: function () {
      return Promise.resolve({ ok: false, status: 401, data: null });
    },
    listItems: function () { return Promise.resolve({ ok: true, data: { items: [], cursor: "" } }); },
    listTags: function () { return Promise.resolve({ ok: true, data: [] }); }
  };
  w.eval(TEST_JS);
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  return { window: w };
}

function flush() {
  return new Promise(function (resolve) { setImmediate(resolve); });
}

function click(w, el) {
  el.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
}

(async function () {
  console.log("top-nav behavioral tests:");

  var env = boot("http://localhost/");
  await flush();
  var w = env.window;

  // Click the toggle to open the drawer
  click(w, w.document.getElementById("menu-toggle"));
  await flush();

  var drawer = w.document.getElementById("drawer");
  var toggle = w.document.getElementById("menu-toggle");

  assert.ok(drawer.classList.contains("open"), "drawer should have class 'open'");
  assert.strictEqual(toggle.getAttribute("aria-expanded"), "true", "toggle aria-expanded should be 'true'");
  assert.strictEqual(toggle.getAttribute("aria-label"), "Close menu", "toggle aria-label should be 'Close menu'");
  assert.strictEqual(drawer.hasAttribute("inert"), false, "drawer should not have 'inert' attribute");
  assert.strictEqual(drawer.getAttribute("aria-hidden"), "false", "drawer aria-hidden should be 'false'");
  assert.strictEqual(w.document.activeElement, drawer.querySelector("a"), "focus should move to first link in drawer");
  console.log("  ok - drawer opens correctly on click");

  // Press Escape to close the drawer
  w.document.dispatchEvent(new w.KeyboardEvent("keydown", {
    key: "Escape",
    bubbles: true,
    cancelable: true
  }));
  await flush();

  assert.ok(!drawer.classList.contains("open"), "drawer should no longer have class 'open'");
  assert.strictEqual(toggle.getAttribute("aria-expanded"), "false", "toggle aria-expanded should be 'false'");
  assert.strictEqual(toggle.getAttribute("aria-label"), "Open menu", "toggle aria-label should be 'Open menu'");
  assert.ok(drawer.hasAttribute("inert"), "drawer should have 'inert' attribute again");
  assert.strictEqual(drawer.getAttribute("aria-hidden"), "true", "drawer aria-hidden should be 'true'");
  assert.strictEqual(w.document.activeElement, toggle, "focus should return to the toggle");
  console.log("  ok - drawer closes correctly on Escape");

  console.log("done.");
})().catch(function (err) {
  console.error(err);
  process.exitCode = 1;
});
