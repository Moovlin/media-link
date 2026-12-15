/* Regression test: the title is the card's lead element.
   The thumbnail used to be a large block beside the card's text, so the
   picture was the loudest thing on the card. The thumbnail is now a small
   accent inside the body's title row, and the title is the biggest type on
   the card. These checks pin that structure down so it cannot silently
   drift back.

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

const CSS = fs.readFileSync(
  path.join(__dirname, "..", "internal", "web", "web", "static", "css", "app.css"),
  "utf8"
);

const ITEMS = [
  {
    id: "abc", title: "A Book Without An Image", url: "https://example.com/book",
    tags: ["fiction"], status: "planned", created_at: "2026-01-01"
  },
  {
    id: "def", title: "A Video With An Image", url: "https://example.com/video",
    tags: ["music"], status: "done", created_at: "2026-01-02",
    thumbnail_url: "https://example.com/x.jpg"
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
  console.log("card title hierarchy tests:");
  const w = boot();
  await new Promise(function (resolve) { setImmediate(resolve); });

  const cards = w.document.querySelectorAll("#items .item-card");
  assert.strictEqual(cards.length, 2, "one card per item");

  const withImage = cards[1];
  const withoutImage = cards[0];

  // --- the thumbnail lives in the body's title row, not beside the body ---
  const media = withImage.querySelector(".card-body > .card-media");
  assert.ok(media, "the thumbnail is a direct child of the card body");
  assert.strictEqual(withImage.querySelector(":scope > .card-media"), null,
    "the thumbnail is not a sibling of the body");
  assert.ok(media.querySelector("a.thumb-link img.thumbnail"),
    "the thumbnail keeps its link to the item's URL");

  // --- the title stays a direct child of the body ---
  const title = withImage.querySelector(".card-body > h3");
  assert.ok(title, "the title is a direct child of the card body");
  assert.ok(title.querySelector("a"), "the title is the link to the item's URL");

  // --- a card without a thumbnail simply has no media slot ---
  assert.strictEqual(withoutImage.querySelector(".card-media"), null,
    "a card without an image has no media slot");
  assert.ok(withoutImage.querySelector(".card-body > h3"),
    "a card without an image still leads with its title");

  // --- the title is the biggest type on the card ---
  const titleSize = parseFloat(
    CSS.match(/\.card-body > h3 \{[^}]*font-size:\s*([\d.]+)rem/)[1]
  );
  assert.ok(titleSize >= 1.2,
    "the card title is at least 1.2rem, so it is the lead element (got " + titleSize + "rem)");

  // The rest of the card's text must stay smaller than the title, or the
  // hierarchy is a lie.
  const metaSize = parseFloat(
    CSS.match(/\.item-card \.meta \{[^}]*font-size:\s*([\d.]+)rem/)[1]
  );
  const descSize = parseFloat(
    CSS.match(/\.item-card \.description \{[^}]*font-size:\s*([\d.]+)rem/)[1]
  );
  assert.ok(metaSize < titleSize, "the meta row is smaller than the title");
  assert.ok(descSize < titleSize, "the description is smaller than the title");

  // --- the thumbnail is a small accent, not a large block ---
  // The picture is 40x30: the 4:3 shape of the pictures it holds, so the
  // crop to fit takes almost nothing off them, and small enough that it
  // cannot out-shout the title.
  const gridMedia = CSS.match(/\.card-body > \.card-media \{([^}]*)\}/)[1];
  const mediaWidth = parseInt(gridMedia.match(/width:\s*(\d+)px/)[1], 10);
  const mediaMax = parseInt(gridMedia.match(/max-height:\s*(\d+)px/)[1], 10);
  assert.ok(mediaWidth <= 48,
    "the thumbnail is at most 48px wide (got " + mediaWidth + "px)");
  assert.ok(mediaMax <= 40,
    "the thumbnail is at most 40px tall (got " + mediaMax + "px)");
  assert.ok(!/aspect-ratio/.test(gridMedia),
    "the thumbnail is no longer a fixed square that can out-size the title");

  // The title is at least as tall as the thumbnail, so a short title still
  // gives the picture a row to sit in.
  const titleMin = parseInt(
    CSS.match(/\.card-body > h3 \{[^}]*min-height:\s*(\d+)px/)[1], 10
  );
  assert.ok(titleMin >= mediaMax,
    "the title is at least as tall as the thumbnail");

  // The body is a grid: the title and the thumbnail share its first row and
  // everything else spans the full width.
  assert.ok(/\.card-body \{[^}]*display:\s*grid/.test(CSS),
    "the card body is a grid, so the title and thumbnail share a row");
  assert.ok(/\.card-body > \* \{[^}]*grid-column:\s*1 \/ -1/.test(CSS),
    "the rest of the body spans the full width of the card");

  // --- a card without a thumbnail lines its title up with the rest ---
  // The space between the picture and the title is the picture's own right
  // margin, not a column gap: a gap would also be applied to the empty
  // first column of a card with no picture, pushing its title to the right
  // of the row below it.
  assert.ok(/\.card-body \{[^}]*column-gap:\s*0/.test(CSS),
    "the card body has no column gap");
  assert.ok(/\.card-body > \.card-media \{[^}]*margin-right:\s*0\.75rem/.test(CSS),
    "the gap between the thumbnail and the title is the thumbnail's own margin");

  console.log("  ok - the thumbnail sits in the body's title row, not beside it");
  console.log("  ok - the title stays a direct child of the card body");
  console.log("  ok - a card without a thumbnail still leads with its title");
  console.log("  ok - the title is the largest type on the card");
  console.log("  ok - the thumbnail is a small accent beside the title");
  console.log("done.");
})().catch(function (err) {
  console.error(err);
  process.exitCode = 1;
});
