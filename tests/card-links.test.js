/* Behavioural test: clicking a card's title or thumbnail opens the item's own
   URL, and items without a URL open the edit modal instead.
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

const ITEMS = [
  {
    id: "abc", title: "Article", url: "https://example.com/article",
    tags: ["news"], status: "planned", created_at: "2026-01-01",
    thumbnail_url: "https://example.com/a.jpg"
  },
  {
    id: "def", title: "Book", tags: ["fiction"], status: "planned",
    created_at: "2026-01-02"
  }
];

const EDIT_MODAL_HTML =
  '<div id="edit-modal" hidden>' +
    '<input id="e-title" type="text">' +
    '<input id="e-url" type="text">' +
    '<select id="e-media-type"><option value="other">other</option></select>' +
    '<input id="e-status" type="text">' +
    '<input id="e-rating" type="text">' +
    '<textarea id="e-notes"></textarea>' +
    '<textarea id="e-description"></textarea>' +
    '<textarea id="e-metadata"></textarea>' +
    '<div id="tag-picker-e"></div>' +
  '</div>';

function boot() {
  const dom = new JSDOM(
    '<!DOCTYPE html><body>' +
      '<div id="items"></div>' +
      EDIT_MODAL_HTML +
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
    getItem: function (id) {
      var item = ITEMS.filter(function (i) { return i.id === id; })[0] || null;
      return Promise.resolve({ ok: !!item, data: item });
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

function click(w, el) {
  el.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
}

(async function () {
  console.log("card link tests:");
  const w = boot();
  await flush();

  const cards = w.document.querySelectorAll("#items .item-card");
  assert.strictEqual(cards.length, 2, "one card per item");

  // --- item with a URL: title and thumbnail both point at the URL ---
  const withURL = cards[0];

  const titleLink = withURL.querySelector(".card-body > h3 a");
  assert.ok(titleLink, "title is a link for an item with a URL");
  assert.strictEqual(titleLink.getAttribute("href"), "https://example.com/article",
    "title links to the item's URL");
  assert.strictEqual(titleLink.getAttribute("target"), "_blank",
    "title opens in a new tab");
  assert.strictEqual(titleLink.getAttribute("rel"), "noopener",
    "title link is safe against tabnabbing");

  const thumbLink = withURL.querySelector(".card-media a.thumb-link");
  assert.ok(thumbLink, "thumbnail is wrapped in a link");
  assert.strictEqual(thumbLink.getAttribute("href"), "https://example.com/article",
    "thumbnail links to the item's URL");
  assert.strictEqual(thumbLink.getAttribute("target"), "_blank",
    "thumbnail opens in a new tab");
  assert.ok(thumbLink.querySelector("img.thumbnail"), "the image stays inside the link");

  // --- item without a URL: the title opens the edit modal ---
  const noURL = cards[1];
  assert.strictEqual(noURL.querySelector(".card-body > h3 a"), null,
    "title is not a link when there is no URL");

  const titleButton = noURL.querySelector(".card-body > h3 button");
  assert.ok(titleButton, "title becomes a button when there is no URL");
  assert.strictEqual(titleButton.getAttribute("data-action"), "edit",
    "title button triggers the edit action");

  const modal = w.document.getElementById("edit-modal");
  assert.strictEqual(modal.hidden, true, "edit modal starts closed");
  click(w, titleButton);
  assert.strictEqual(modal.hidden, false, "clicking the title opens the edit modal");
  assert.strictEqual(w.document.getElementById("e-title").value, "Book",
    "the edit modal is filled with the clicked item");
  console.log("  ok - title and thumbnail link to the item's URL");
  console.log("  ok - a title without a URL opens the edit modal");

  // --- the detail view stays reachable through the card's Details button ---
  const details = withURL.querySelector('[data-action="details"]');
  assert.ok(details, "each card has a Details button");
  click(w, details);
  assert.strictEqual(w.location.pathname, "/item/abc",
    "Details navigates to the item's detail page");
  console.log("  ok - the item detail page is still reachable from the card");

  console.log("done.");
})().catch(function (err) {
  console.error(err);
  process.exitCode = 1;
});
