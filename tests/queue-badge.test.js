/* Behavioral test: a card tells whether its item is already in the queue.
   The server reports it on the item itself ("queued"), so the card can show a
   badge and a settled Queue button from the first render — before the user
   ever clicks anything.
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

const ITEMS_PAGE_HTML =
  '<!DOCTYPE html><body>' +
    '<div id="items"></div>' +
    '<div id="toast-container"></div>' +
  '</body>';

const ITEM_PAGE_HTML =
  '<!DOCTYPE html><body>' +
    '<div id="item-view"><p class="loading"><em>Loading item…</em></p></div>' +
    '<div id="toast-container"></div>' +
  '</body>';

// item makes one item payload. The queued flag is part of every item the
// server returns, so the default here is false: a missing flag must not be
// read as "queued".
function item(id, title, overrides) {
  const base = {
    id: id,
    title: title,
    url: "https://example.com/" + id,
    media_type: "youtube_video",
    status: "planned",
    rating: null,
    notes: "",
    description: "",
    thumbnail_url: "",
    metadata: {},
    fetched_at: null,
    created_at: "2026-11-30T19:00:00Z",
    updated_at: "2026-11-30T19:00:00Z",
    tags: [],
    tag_ids: [],
    queued: false
  };
  return Object.assign(base, overrides || {});
}

// bootItems loads the item list at "/" with a stubbed list.
function bootItems(items) {
  const dom = new JSDOM(ITEMS_PAGE_HTML, {
    runScripts: "outside-only",
    url: "http://localhost/"
  });
  const w = dom.window;
  w.MediaLink = { UIBase: "", MetaFetch: false };
  w.MediaLinkToken = function () { return ""; };
  w.MediaLinkAPI = {
    listItems: function () {
      return Promise.resolve({
        ok: true,
        status: 200,
        data: { items: items, has_more: false, next_cursor: "" }
      });
    }
  };
  w.eval(APP_JS);
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  return w;
}

// bootDetail loads the item detail page for one item.
function bootDetail(it) {
  const dom = new JSDOM(ITEM_PAGE_HTML, {
    runScripts: "outside-only",
    url: "http://localhost/item/" + it.id
  });
  const w = dom.window;
  w.MediaLink = { UIBase: "", MetaFetch: false };
  w.MediaLinkToken = function () { return ""; };
  w.MediaLinkAPI = {
    getItem: function () {
      return Promise.resolve({ ok: true, status: 200, data: it });
    }
  };
  w.eval(APP_JS);
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  return w;
}

function flush() {
  return new Promise(function (resolve) { setImmediate(resolve); });
}

// queuedBadge returns the card's "Queued" badge, or null when there is none.
function queuedBadge(card) {
  var badges = card.querySelectorAll(".badge");
  for (var i = 0; i < badges.length; i++) {
    if (badges[i].textContent === "Queued") return badges[i];
  }
  return null;
}

(async function () {
  console.log("queue badge behavioral tests:");

  // --- a queued item is marked, an unqueued one is not ---
  var w = bootItems([
    item("i-1", "Already Queued", { queued: true }),
    item("i-2", "Not Queued", { queued: false })
  ]);
  await flush();
  await flush();

  var cards = w.document.querySelectorAll("#items .item-card");
  assert.strictEqual(cards.length, 2, "one card per item");

  var queuedCard = cards[0];
  var plainCard = cards[1];

  var badge = queuedBadge(queuedCard);
  assert.ok(badge, "a queued item carries a Queued badge");
  assert.ok(
    queuedCard.querySelector(".card-body .meta .row"),
    "the badge sits in the card's meta row"
  );
  assert.ok(
    queuedCard.querySelector(".card-body .meta .row").contains(badge),
    "the Queued badge is in the meta row next to the status badge"
  );
  assert.ok(
    queuedCard.querySelector(".card-body .meta .row .badge"),
    "the meta row still carries the status badge"
  );

  assert.strictEqual(queuedBadge(plainCard), null, "an unqueued item carries no Queued badge");
  console.log("  ok - a queued item is badged and an unqueued one is not");

  // --- the Queue button is already settled for a queued item ---
  var queuedBtn = queuedCard.querySelector("[data-queue-add]");
  assert.ok(queuedBtn, "the card keeps its Queue button");
  assert.strictEqual(queuedBtn.textContent, "Queued", "the button reads Queued");
  assert.strictEqual(queuedBtn.disabled, true, "the button is disabled");
  assert.strictEqual(
    queuedBtn.getAttribute("aria-label"),
    "Already in the queue",
    "the button says it is already queued"
  );

  var plainBtn = plainCard.querySelector("[data-queue-add]");
  assert.strictEqual(plainBtn.textContent, "Queue", "an unqueued item still offers Queue");
  assert.strictEqual(plainBtn.disabled, false, "the Queue button is enabled");
  console.log("  ok - the Queue button reflects the queue state on first render");

  // --- a missing flag is not read as "queued" ---
  var missingEnv = bootItems([
    { id: "i-3", title: "No Flag", status: "planned", tags: [], tag_ids: [], created_at: "2026-11-30" }
  ]);
  await flush();
  await flush();
  var missingCard = missingEnv.document.querySelector("#items .item-card");
  assert.ok(missingCard, "the card is rendered");
  assert.strictEqual(queuedBadge(missingCard), null, "an item without the flag is not badged");
  assert.strictEqual(
    missingCard.querySelector("[data-queue-add]").textContent,
    "Queue",
    "an item without the flag still offers Queue"
  );
  console.log("  ok - an item without the flag is not treated as queued");

  // --- the badge carries the queue state into the diff signature ---
  // The cross-tab diff compares the card's signature against the new data, so
  // the signature has to move when the queued state moves. Otherwise a card
  // that was queued in another tab would keep its old badge.
  var sigEnv = bootItems([item("i-4", "Signature", { queued: true })]);
  await flush();
  await flush();
  var sigCard = sigEnv.document.querySelector("#items .item-card");
  var queuedSig = sigCard.getAttribute("data-card-signature");
  assert.ok(queuedSig, "the card carries a signature");
  assert.ok(
    queuedSig.indexOf("true") !== -1,
    "the signature covers the queued state"
  );
  console.log("  ok - the card signature covers the queued state");

  // --- the detail page carries the same badge ---
  var detailEnv = bootDetail(item("i-5", "Detail Queued", { queued: true }));
  await flush();
  await flush();
  await flush();

  var view = detailEnv.document.getElementById("item-view");
  var detailBadge = null;
  var detailBadges = view.querySelectorAll(".badge");
  for (var i = 0; i < detailBadges.length; i++) {
    if (detailBadges[i].textContent === "Queued") detailBadge = detailBadges[i];
  }
  assert.ok(detailBadge, "the detail page shows the Queued badge");
  assert.ok(
    view.querySelector(".item-aside .meta-row").contains(detailBadge),
    "the detail badge is in the meta row next to the status badge"
  );

  var detailBtn = view.querySelector("[data-queue-add]");
  assert.ok(detailBtn, "the detail page keeps its Add to queue button");
  assert.strictEqual(detailBtn.disabled, true, "the detail button is disabled for a queued item");
  console.log("  ok - the detail page shows the badge and the settled button");

  // --- the detail page of an unqueued item offers the action ---
  var plainDetailEnv = bootDetail(item("i-6", "Detail Plain"));
  await flush();
  await flush();
  await flush();
  var plainView = plainDetailEnv.document.getElementById("item-view");
  var plainBadges = plainView.querySelectorAll(".badge");
  var found = false;
  for (var j = 0; j < plainBadges.length; j++) {
    if (plainBadges[j].textContent === "Queued") found = true;
  }
  assert.ok(!found, "an unqueued detail page carries no Queued badge");
  assert.strictEqual(
    plainView.querySelector("[data-queue-add]").disabled,
    false,
    "an unqueued detail page still offers Add to queue"
  );
  console.log("  ok - an unqueued detail page carries no badge");

  console.log("done.");
})().catch(function (err) {
  console.error(err);
  process.exitCode = 1;
});
