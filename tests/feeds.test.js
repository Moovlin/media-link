/* Behavioral test: the feeds page renders the subscription list and its
   per-row actions reach the API with the right id.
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

const FEEDS = [
  {
    id: "feed-1", url: "https://example.com/feed.xml", title: "Example Feed",
    tags: ["tech", "news"], interval_seconds: 0,
    last_fetched_at: "2026-11-30T18:00:00Z", last_error: "",
    entry_count: 12
  },
  {
    id: "feed-2", url: "https://example.org/empty.xml", title: "",
    tags: [], interval_seconds: 600,
    last_fetched_at: null, last_error: "404 Not Found",
    entry_count: 0
  }
];

const PAGE_HTML =
  '<!DOCTYPE html><body>' +
    '<button id="new-feed"></button>' +
    '<table class="feeds-table"><tbody id="feeds-body">' +
      '<tr><td colspan="4" class="loading"><em>Loading feeds…</em></td></tr>' +
    '</tbody></table>' +
    '<div id="feed-modal" hidden>' +
      '<h2 id="feed-modal-title">New feed</h2>' +
      '<form id="feed-form">' +
        '<input id="feed-url">' +
        '<input id="feed-interval">' +
        '<input id="feed-tags">' +
        '<input id="feed-id" type="hidden">' +
      '</form>' +
    '</div>' +
    '<div id="toast-container"></div>' +
  '</body>';

function boot() {
  var dom = new JSDOM(PAGE_HTML, {
    runScripts: "outside-only",
    url: "http://localhost/feeds"
  });
  var w = dom.window;
  var deleted = [];
  var refreshed = [];
  var refreshPlan = [];
  w.MediaLink = { UIBase: "", MetaFetch: false };
  w.MediaLinkToken = function () { return ""; };
  w.MediaLinkAPI = {
    listFeeds: function () {
      return Promise.resolve({ ok: true, data: FEEDS.slice() });
    },
    createFeed: function () {
      return Promise.resolve({ ok: true, data: {} });
    },
    updateFeed: function () {
      return Promise.resolve({ ok: true, data: {} });
    },
    deleteFeed: function (id) {
      deleted.push(id);
      var i = FEEDS.findIndex(function (feed) { return feed.id === id; });
      if (i !== -1) FEEDS.splice(i, 1);
      return Promise.resolve({ ok: true });
    },
    refreshFeed: function (id) {
      refreshed.push(id);
      // Tests queue a one-off response to exercise failures; the default is a
      // successful poll that created three items.
      if (refreshPlan.length) {
        return Promise.resolve(refreshPlan.shift());
      }
      return Promise.resolve({ ok: true, data: { created: 3 } });
    },
    stats: function () {
      return Promise.resolve({ ok: true, data: { by_type: [], by_status: [] } });
    }
  };
  w.eval(APP_JS);
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  return {
    window: w,
    deleted: deleted,
    refreshed: refreshed,
    failRefresh: function (res) { refreshPlan.push(res); }
  };
}

function flush() {
  return new Promise(function (resolve) { setImmediate(resolve); });
}

function click(w, el) {
  el.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
}

(async function () {
  console.log("feeds behavioral tests:");

  var env = boot();
  var w = env.window;
  await flush();
  await flush();

  var body = w.document.getElementById("feeds-body");
  var rows = body.querySelectorAll("tr[data-feed-id]");
  assert.strictEqual(rows.length, 2, "one row per feed");

  // --- rows carry every server field, escaped into the table ---
  var first = rows[0].textContent;
  assert.ok(first.indexOf("Example Feed") !== -1, "feed title is rendered");
  assert.ok(first.indexOf("https://example.com/feed.xml") !== -1, "feed URL is rendered");
  assert.ok(first.indexOf("tech") !== -1 && first.indexOf("news") !== -1, "tags are rendered");
  assert.ok(first.indexOf("12 entries") !== -1, "entry count is rendered");
  assert.ok(rows[0].querySelectorAll(".chip").length === 2, "each tag is a chip");
  console.log("  ok - title, URL, tags and entry count are rendered");

  // --- an empty title falls back to the URL, and the last error shows ---
  var second = rows[1].textContent;
  assert.ok(second.indexOf("https://example.org/empty.xml") !== -1, "URL is the title fallback");
  assert.ok(second.indexOf("404 Not Found") !== -1, "last error is rendered");
  assert.ok(second.indexOf("Never") !== -1, "a never-fetched feed reads Never");
  assert.ok(second.indexOf("0 entries") !== -1, "zero entry count is rendered");
  console.log("  ok - empty title falls back to the URL and the last error is shown");

  // --- delete is a two-step confirmation, then calls DELETE with its id ---
  var deleteBtns = body.querySelectorAll('[data-action="delete"]');
  click(w, deleteBtns[0]);
  assert.deepStrictEqual(env.deleted, [], "first click only asks for confirmation");
  assert.strictEqual(deleteBtns[0].textContent, "Confirm?", "the button asks for a second click");
  click(w, deleteBtns[0]);
  await flush();
  await flush();
  assert.deepStrictEqual(env.deleted, ["feed-1"], "deleteFeed called with the feed id");
  assert.ok(
    w.document.getElementById("toast-container").textContent.indexOf("Feed deleted.") !== -1,
    "a success toast is shown"
  );
  assert.strictEqual(body.querySelectorAll("tr[data-feed-id]").length, 1, "list refreshes after delete");
  console.log("  ok - delete confirms and calls deleteFeed with the right id");

  // --- refresh calls POST /feeds/{id}/refresh and reports the new count ---
  var refreshBtn = body.querySelector('[data-action="refresh"]');
  click(w, refreshBtn);
  await flush();
  await flush();
  assert.deepStrictEqual(env.refreshed, ["feed-2"], "refreshFeed called with the feed id");
  assert.ok(
    w.document.getElementById("toast-container").textContent.indexOf("Refreshed — 3 new items.") !== -1,
    "the refresh toast counts the new items"
  );
  console.log("  ok - refresh calls refreshFeed with the right id and toasts the count");

  // --- a disabled poller is explained, and the config fix is named ---
  env.failRefresh({
    ok: false, status: 503, data: {
      type: "https://httpstatuses.io/503", title: "Feed poller unavailable",
      status: 503, detail: "The feed poller is not enabled"
    }
  });
  click(w, body.querySelector('[data-action="refresh"]'));
  await flush();
  await flush();
  assert.strictEqual(
    w.document.getElementById("toast-container").lastElementChild.textContent,
    "The feed poller is not enabled. Set MEDIALINK_FEED_ENABLED=true and restart the server.",
    "a 503 refresh explains the disabled poller and names the env var"
  );
  assert.deepStrictEqual(env.refreshed, ["feed-2", "feed-2"], "the failed refresh targeted the row");
  console.log("  ok - a disabled poller is explained and MEDIALINK_FEED_ENABLED is named");

  // --- any other failure shows the server's problem detail ---
  env.failRefresh({
    ok: false, status: 404, data: {
      title: "Not found", status: 404, detail: "The requested feed does not exist"
    }
  });
  click(w, body.querySelector('[data-action="refresh"]'));
  await flush();
  await flush();
  assert.strictEqual(
    w.document.getElementById("toast-container").lastElementChild.textContent,
    "The requested feed does not exist",
    "a server detail is shown for a non-503 failure"
  );
  console.log("  ok - a non-503 failure shows the server's problem detail");

  console.log("done.");
})().catch(function (err) {
  console.error(err);
  process.exitCode = 1;
});
