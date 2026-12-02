/* Behavioural test: a card shows a human-readable timestamp and no raw URL.
   The card used to print the stored RFC3339 value (2026-01-14T09:32:11.123456789Z)
   and the item's full URL as a line of text. The timestamp is now formatted for
   the viewer, and the URL text is gone (the title and thumbnail still link to
   it). Run with `npm run test:js`. */
"use strict";

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const { JSDOM } = require("jsdom");

const APP_JS = fs.readFileSync(
  path.join(__dirname, "..", "internal", "web", "web", "static", "js", "app.js"),
  "utf8"
);

const RAW_TS = "2026-01-14T09:32:11.123456789Z";
const RAW_URL = "https://example.com/some/deep/path/article";

const ITEMS = [
  {
    id: "abc", title: "Article", url: RAW_URL,
    tags: ["news"], status: "planned", created_at: RAW_TS,
    thumbnail_url: "https://example.com/a.jpg"
  },
  {
    id: "def", title: "Book", url: RAW_URL,
    tags: ["fiction"], status: "planned", created_at: RAW_TS
  }
];

function boot() {
  const dom = new JSDOM(
    '<!DOCTYPE html><body>' +
      '<div id="items"></div>' +
      '<div id="toast-container"></div>' +
    '</body>',
    { runScripts: "outside-only", url: "http://localhost/" }
  );
  const w = dom.window;
  w.MediaLink = { UIBase: "", MetaFetch: false };
  w.MediaLinkToken = function () { return ""; };
  w.MediaLinkAPI = {
    listItems: function () {
      return Promise.resolve({ ok: true, data: { items: ITEMS, cursor: "" } });
    },
    stats: function () {
      return Promise.resolve({ ok: true, data: { by_type: [] } });
    }
  };
  w.eval(APP_JS);
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  return w;
}

function flush() {
  return new Promise(function (resolve) { setImmediate(resolve); });
}

(async function () {
  console.log("card timestamp and URL tests:");
  const w = boot();
  await flush();

  const cards = w.document.querySelectorAll("#items .item-card");
  assert.strictEqual(cards.length, 2, "one card per item");

  cards.forEach(function (card, i) {
    // --- the raw URL is no longer printed on the card ---
    assert.strictEqual(card.querySelector(".url"), null,
      "card " + i + " has no URL block");
    assert.ok(!card.textContent.includes(RAW_URL),
      "card " + i + " does not contain the raw URL as text");

    // --- the timestamp is human-readable ---
    var time = card.querySelector(".card-body time");
    assert.ok(time, "card " + i + " has a <time> element for the timestamp");
    var shown = time.textContent;
    assert.ok(shown.length > 0, "card " + i + " shows a non-empty timestamp");
    assert.ok(!shown.includes("T"), "card " + i + " timestamp is not an ISO string");
    assert.ok(!/Z$/.test(shown.trim()), "card " + i + " timestamp has no trailing Z");
    assert.ok(!shown.includes("Invalid Date"),
      "card " + i + " timestamp is not Invalid Date");

    // The exact stored value stays reachable: machine-readable in datetime,
    // and on hover via title.
    assert.strictEqual(time.getAttribute("datetime"), RAW_TS,
      "card " + i + " keeps the machine-readable timestamp");
    assert.strictEqual(time.getAttribute("title"), RAW_TS,
      "card " + i + " keeps the exact timestamp on hover");

    // The shown text is the formatted version of that moment.
    var expected = new Date(RAW_TS).toLocaleString(undefined, {
      dateStyle: "medium", timeStyle: "short"
    });
    assert.strictEqual(shown, expected,
      "card " + i + " shows the formatted timestamp");
  });

  // --- the title still links to the URL, so nothing is lost ---
  var titleLink = cards[0].querySelector(".card-body > h3 a");
  assert.ok(titleLink, "the title is still a link");
  assert.strictEqual(titleLink.getAttribute("href"), RAW_URL,
    "the title still points at the item's URL");

  console.log("  ok - the card no longer prints the raw URL");
  console.log("  ok - the timestamp reads as a human date, not an ISO string");
  console.log("  ok - the exact timestamp stays in datetime and title");
  console.log("  ok - the title still links to the item's URL");
  console.log("done.");
})().catch(function (err) {
  console.error(err);
  process.exitCode = 1;
});
