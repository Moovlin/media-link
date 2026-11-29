/* Regression test: every rendered item must be one .item-card grid child.
   A previous version concatenated bare fragments into #items, so the grid
   scattered each piece (media, title, badges, buttons) into separate cells.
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
    id: "abc", title: "Book", tags: ["fiction"], tag_ids: ["uuid-123"],
    status: "planned", created_at: "2026-01-01"
  },
  {
    id: "def", title: "Video", tags: ["music"], tag_ids: ["uuid-456"],
    status: "done", created_at: "2026-01-02", thumbnail_url: "https://example.com/x.jpg"
  }
];

function boot() {
  const dom = new JSDOM(
    '<!DOCTYPE html><body><div id="items"></div><div id="toast-container"></div></body>',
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

(async function () {
  console.log("card layout regression tests:");
  const w = boot();
  await new Promise(function (resolve) { setImmediate(resolve); });

  const items = w.document.getElementById("items");
  const cards = items.querySelectorAll(":scope > .item-card");
  assert.strictEqual(cards.length, 2, "one .item-card per item");
  assert.strictEqual(items.children.length, 2, "no stray grid children");

  cards.forEach(function (card, i) {
    assert.ok(card.querySelector(".card-body"), "card has a content body");
    // The title is a link for items with a URL and a button (open the editor)
    // for items without one; either way it lives inside the body.
    assert.ok(card.querySelector(".card-body > h3 a, .card-body > h3 button"),
      "title is inside the body");
    assert.ok(card.querySelector(".card-body > .item-actions"), "actions are inside the body");
    assert.strictEqual(card.querySelector(".chip").textContent, ITEMS[i].tags[0]);

    var media = card.querySelector(".card-media");
    if (ITEMS[i].thumbnail_url) {
      assert.ok(media && media.querySelector(".skeleton"), "image card has a shimmer while loading");
    } else {
      assert.strictEqual(media, null, "card without an image has no skeleton/shimmer");
    }
  });

  // Shimmer must stop once the image loads.
  var img = w.document.querySelector(".thumbnail");
  var skeleton = img.closest(".card-media").querySelector(".skeleton");
  img.dispatchEvent(new w.Event("load"));
  assert.strictEqual(skeleton.style.display, "none", "shimmer hidden after image load");
  assert.ok(img.classList.contains("loaded"), "image fades in after load");

  console.log("  ok - one full-width .item-card per row, content in .card-body");
  console.log("  ok - tag chips show names, not tag_ids UUIDs");
  console.log("  ok - only image cards have a shimmer, and it clears on load");
  console.log("done.");
})().catch(function (err) {
  console.error(err);
  process.exitCode = 1;
});
