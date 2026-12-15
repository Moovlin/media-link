/* Behavioural test: a card's status badge opens a menu of the four statuses,
   and picking one writes the new status and settles the badge in place.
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
    tags: ["news"], status: "planned", created_at: "2026-01-01"
  },
  {
    id: "def", title: "Book", tags: ["fiction"], status: "done",
    created_at: "2026-01-02"
  },
  // An item with no URL (a book, a movie, a TV show) draws its title as a
  // button rather than a link. That is a different card shape, and the status
  // control has to work on it too.
  {
    id: "ghi", title: "No link", media_type: "book", tags: [],
    status: "planned", created_at: "2026-01-03"
  }
];

// The calls the client made, in order: {id, body}.
let calls = [];

// Each boot gets its own copy of the items. The client caches the item objects
// it was handed and updates the cached status in place, so a shared array
// would let one boot's change leak into the next.
function freshItems() {
  return ITEMS.map(function (item) { return Object.assign({}, item); });
}

function boot(options) {
  options = options || {};
  calls = [];
  const items = freshItems();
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
      return Promise.resolve({ ok: true, data: { items: items, cursor: "" } });
    },
    stats: function () {
      return Promise.resolve({ ok: true, data: { by_type: [] } });
    },
    patchItem: function (id, body) {
      calls.push({ id: id, body: body });
      if (options.failPatch) {
        return Promise.resolve({ ok: false, status: 500, text: "boom" });
      }
      // The server answers with the updated item, the way the real API does:
      // the item as it now stands, with updated_at bumped, because the Go
      // handler stamps every write.
      var item = items.filter(function (i) { return i.id === id; })[0] || {};
      var updated = Object.assign({}, item, body, { updated_at: "2026-02-02T03:04:05Z" });
      return Promise.resolve({ ok: true, status: 200, data: updated, changeToken: "t1" });
    }
  };
  w.eval(APP_JS);
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  return w;
}

function flush() {
  return new Promise(function (resolve) { setImmediate(resolve); });
}

// mountWithItems mounts the app over a fixed set of items, without a working
// patch endpoint. It stands in for the server state a later poll would hand
// back, so a card can be compared against a fresh render of the same state.
function mountWithItems(items) {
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
      return Promise.resolve({
        ok: true,
        data: { items: items.map(function (i) { return Object.assign({}, i); }) }
      });
    },
    stats: function () {
      return Promise.resolve({ ok: true, data: { by_type: [] } });
    }
  };
  w.eval(APP_JS);
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  return w;
}

// The calls the inbox client made, in order: {id, body}.
let inboxCalls = [];

// bootInbox mounts the app on the /inbox page with one queued item, so the
// inbox card's own status control can be exercised.
function bootInbox() {
  inboxCalls = [];
  const dom = new JSDOM(
    '<!DOCTYPE html><body>' +
      '<div id="items"></div>' +
      '<div id="inbox-queue"></div>' +
      '<div id="toast-container"></div>' +
    '</body>',
    { runScripts: "outside-only", url: "http://localhost/inbox" }
  );
  const w = dom.window;
  w.MediaLink = { UIBase: "", MetaFetch: false };
  w.MediaLinkToken = function () { return ""; };
  w.MediaLinkAPI = {
    listItems: function () {
      const item = {
        id: "in1", title: "Inbox item", tags: ["inbox"], tag_ids: [],
        status: "planned", created_at: "2026-01-01"
      };
      return Promise.resolve({ ok: true, data: { items: [item] } });
    },
    listTags: function () {
      return Promise.resolve({ ok: true, data: [] });
    },
    itemTagSuggestions: function () {
      return Promise.resolve({ ok: true, data: { suggestions: [] } });
    },
    stats: function () {
      return Promise.resolve({ ok: true, data: { by_type: [] } });
    },
    patchItem: function (id, body) {
      inboxCalls.push({ id: id, body: body });
      return Promise.resolve({ ok: true, status: 200, data: {}, changeToken: "t1" });
    }
  };
  w.eval(APP_JS);
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  return w;
}

function click(w, el) {
  el.dispatchEvent(new w.MouseEvent("click", { bubbles: true, cancelable: true }));
}

function key(w, el, name) {
  const init = { bubbles: true, cancelable: true, key: name };
  if (name === "ArrowDown") init.keyCode = 40;
  if (name === "ArrowUp") init.keyCode = 38;
  if (name === "Escape") init.keyCode = 27;
  if (name === "Enter") init.keyCode = 13;
  el.dispatchEvent(new w.KeyboardEvent("keydown", init));
}

function badgeOf(w, card) {
  return card.querySelector(".status-badge");
}

function menuOf(w, card) {
  return card.querySelector(".status-menu");
}

(async function () {
  console.log("status control tests:");

  // --- the badge is an interactive trigger ---
  const w = boot();
  await flush();

  const cards = w.document.querySelectorAll("#items .item-card");
  assert.strictEqual(cards.length, 3, "one card per item");

  const badge = badgeOf(w, cards[0]);
  assert.ok(badge, "the card has a status badge");
  assert.strictEqual(badge.tagName, "BUTTON", "the badge is a button, not a span");
  assert.ok(badge.classList.contains("badge"), "the badge keeps the badge class");
  assert.ok(badge.classList.contains("status-badge"), "the badge is marked as a status control");
  assert.strictEqual(badge.getAttribute("aria-haspopup"), "true", "the badge announces a menu");
  assert.strictEqual(badge.getAttribute("aria-expanded"), "false", "the menu starts closed");
  assert.strictEqual(badge.getAttribute("data-item-id"), "abc", "the badge knows its item");

  // The visible label is still the raw status slug, so the card looks the same.
  assert.strictEqual(badge.textContent.trim(), "planned", "the badge shows the status slug");
  assert.ok(badge.classList.contains("planned"), "the badge carries the status colour");

  const menu = menuOf(w, cards[0]);
  assert.ok(menu, "the card carries a status menu");
  assert.strictEqual(menu.hidden, true, "the menu starts closed");
  assert.strictEqual(menu.getAttribute("role"), "menu", "the menu is a menu");

  const options = menu.querySelectorAll(".status-menu-item");
  assert.strictEqual(options.length, 4, "the menu offers the four statuses");
  assert.deepStrictEqual(
    Array.prototype.map.call(options, function (o) { return o.getAttribute("data-status"); }),
    ["planned", "in_progress", "done", "archived"],
    "the menu offers planned, in_progress, done and archived"
  );
  assert.strictEqual(options[0].getAttribute("aria-checked"), "true",
    "the current status is the checked one");
  assert.strictEqual(options[3].getAttribute("aria-checked"), "false",
    "the other statuses are not checked");
  console.log("  ok - the card's status badge is a menu trigger with all four statuses");

  // --- opening and closing the menu ---
  click(w, badge);
  assert.strictEqual(menu.hidden, false, "clicking the badge opens the menu");
  assert.strictEqual(badge.getAttribute("aria-expanded"), "true", "the badge says it is open");
  console.log("  ok - clicking the badge opens the menu");

  // Escape closes it again.
  key(w, badge, "Escape");
  assert.strictEqual(menu.hidden, true, "Escape closes the menu");
  assert.strictEqual(badge.getAttribute("aria-expanded"), "false", "the badge says it is closed");
  console.log("  ok - Escape closes the menu");

  // A click outside the menu closes it too.
  click(w, badge);
  assert.strictEqual(menu.hidden, false, "the menu is open again");
  click(w, w.document.getElementById("items"));
  assert.strictEqual(menu.hidden, true, "a click outside closes the menu");
  console.log("  ok - a click outside closes the menu");

  // Only one menu is open at a time.
  const otherBadge = badgeOf(w, cards[1]);
  const otherMenu = menuOf(w, cards[1]);
  click(w, badge);
  click(w, otherBadge);
  assert.strictEqual(menu.hidden, true, "opening another menu closes the first");
  assert.strictEqual(otherMenu.hidden, false, "the second menu is open");
  console.log("  ok - only one status menu is open at a time");

  // --- picking a status writes it ---
  click(w, badge);
  const doneOption = menu.querySelector('.status-menu-item[data-status="done"]');
  click(w, doneOption);
  assert.strictEqual(calls.length, 1, "picking a status makes one request");
  assert.strictEqual(calls[0].id, "abc", "the request targets the item");
  assert.strictEqual(calls[0].body.status, "done", "the request carries the new status");
  assert.deepStrictEqual(Object.keys(calls[0].body), ["status"],
    "the request carries the status and nothing else");
  assert.strictEqual(menu.hidden, true, "the menu closes as soon as a status is picked");

  await flush();

  // --- the badge settles on the new status, in place ---
  assert.strictEqual(badge.textContent.trim(), "done", "the badge shows the new status");
  assert.ok(badge.classList.contains("done"), "the badge carries the new status colour");
  assert.ok(!badge.classList.contains("planned"), "the old status colour is gone");
  assert.ok(badge.classList.contains("badge"), "the badge keeps its badge class");
  assert.ok(badge.classList.contains("status-badge"), "the badge keeps its control class");
  assert.strictEqual(badge.getAttribute("aria-expanded"), "false", "the badge is closed again");

  const options2 = menu.querySelectorAll(".status-menu-item");
  assert.strictEqual(options2[2].getAttribute("aria-checked"), "true",
    "the new status is the checked one");
  assert.strictEqual(options2[0].getAttribute("aria-checked"), "false",
    "the old status is no longer checked");
  assert.ok(badge.getAttribute("aria-label").indexOf("done") !== -1,
    "the badge label names the new status");
  console.log("  ok - picking a status writes it and settles the badge in place");

  // The card is still on screen: the list is not reloaded and the card is not
  // removed, even though it no longer matches the default "planned" filter.
  assert.strictEqual(w.document.querySelectorAll("#items .item-card").length, 3,
    "the card stays in the list after its status changes");
  assert.strictEqual(w.document.querySelector("#items .item-card .status-badge").textContent.trim(),
    "done", "the changed card is still the first one on screen");
  console.log("  ok - the card stays put instead of vanishing under the cursor");

  // --- picking the status the item already has does nothing ---
  const before = calls.length;
  click(w, badge);
  const sameOption = menu.querySelector('.status-menu-item[data-status="done"]');
  click(w, sameOption);
  await flush();
  assert.strictEqual(calls.length, before, "re-picking the current status makes no request");
  console.log("  ok - picking the current status again makes no request");

  // --- a failed write leaves the badge alone ---
  const w2 = boot({ failPatch: true });
  await flush();
  const cards2 = w2.document.querySelectorAll("#items .item-card");
  const badge2 = badgeOf(w2, cards2[0]);
  const menu2 = menuOf(w2, cards2[0]);
  click(w2, badge2);
  click(w2, menu2.querySelector('.status-menu-item[data-status="archived"]'));
  await flush();
  assert.strictEqual(badge2.textContent.trim(), "planned",
    "a failed write leaves the status alone");
  assert.ok(badge2.classList.contains("planned"), "a failed write leaves the colour alone");
  assert.strictEqual(menu2.hidden, true, "the menu closes even when the write fails");
  console.log("  ok - a failed write leaves the badge where it was");

  // --- the inbox card carries the same control ---
  const w3 = bootInbox();
  await flush();
  const inboxCards = w3.document.querySelectorAll("#inbox-queue .inbox-card");
  assert.strictEqual(inboxCards.length, 1, "the inbox renders its card");
  const inboxBadge = inboxCards[0].querySelector(".status-badge");
  assert.ok(inboxBadge, "the inbox card has a status badge too");
  const inboxMenu = inboxCards[0].querySelector(".status-menu");
  assert.ok(inboxMenu, "the inbox card carries a status menu");
  assert.strictEqual(inboxMenu.hidden, true, "the inbox menu starts closed");

  click(w3, inboxBadge);
  assert.strictEqual(inboxMenu.hidden, false, "clicking the inbox badge opens its menu");
  click(w3, inboxMenu.querySelector('.status-menu-item[data-status="in_progress"]'));
  await flush();
  assert.strictEqual(inboxCalls.length, 1, "the inbox badge writes the status");
  assert.strictEqual(inboxCalls[0].id, "in1", "the inbox write targets the item");
  assert.strictEqual(inboxCalls[0].body.status, "in_progress",
    "the inbox write carries the new status");
  assert.strictEqual(inboxBadge.textContent.trim(), "in_progress",
    "the inbox badge settles on the new status");
  assert.ok(inboxBadge.classList.contains("in_progress"),
    "the inbox badge carries the new status colour");
  assert.strictEqual(inboxMenu.hidden, true, "the inbox menu closes after the pick");
  console.log("  ok - the inbox card has the same working status control");

  // --- a card with no URL (a book, a movie) works the same way ---
  // Such a card draws its title as a button, not a link, so it is a different
  // shape from the cards above. The status control has to find it anyway.
  const w4 = boot();
  await flush();
  const cards4 = w4.document.querySelectorAll("#items .item-card");
  const noURLCard = cards4[2];
  assert.ok(noURLCard, "the item without a URL is rendered");
  assert.ok(noURLCard.querySelector(".card-body > h3 button"),
    "the item without a URL draws its title as a button");
  const noURLBadge = badgeOf(w4, noURLCard);
  assert.ok(noURLBadge, "the card without a URL has a status badge");
  const noURLMenu = menuOf(w4, noURLCard);
  click(w4, noURLBadge);
  assert.strictEqual(noURLMenu.hidden, false, "the card without a URL opens its menu");
  click(w4, noURLMenu.querySelector('.status-menu-item[data-status="done"]'));
  await flush();
  assert.strictEqual(noURLBadge.textContent.trim(), "done",
    "the card without a URL settles on the new status");
  assert.ok(noURLBadge.classList.contains("done"),
    "the card without a URL carries the new status colour");
  console.log("  ok - a card without a URL updates like any other");

  // --- the card's signature matches what a fresh render would produce ---
  // The signature covers the status, so a stale one would make the next
  // cross-tab poll treat the card as changed and re-animate it. This compares
  // the in-place update against a fresh render of the same server state, which
  // is exactly what that poll does.
  const w5 = boot();
  await flush();
  const cards5 = w5.document.querySelectorAll("#items .item-card");
  const sigCard = cards5[0];
  const sigBadge = badgeOf(w5, sigCard);
  click(w5, sigBadge);
  click(w5, menuOf(w5, sigCard).querySelector('.status-menu-item[data-status="done"]'));
  await flush();
  await flush();

  // The server now holds the updated item, bumped by the write.
  const serverState = freshItems().map(function (item) {
    return item.id === "abc"
      ? Object.assign({}, item, { status: "done", updated_at: "2026-02-02T03:04:05Z" })
      : item;
  });
  const fresh = mountWithItems(serverState);
  await flush();
  const freshCard = fresh.document.querySelector("#items .item-card");
  assert.strictEqual(sigCard.getAttribute("data-card-signature"),
    freshCard.getAttribute("data-card-signature"),
    "the in-place card's signature matches a fresh render, so a poll sees no change");
  assert.ok(!sigCard.getAttribute("data-card-signature").includes("planned"),
    "the signature carries the new status");
  console.log("  ok - the card's signature matches a fresh render (no false diff)");

  console.log("done.");
})().catch(function (err) {
  console.error(err);
  process.exitCode = 1;
});
