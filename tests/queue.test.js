/* Behavioral test: the queue page renders the current entry as a player, the
   rest of the queue below it and the consumed history, and its controls reach
   the API with the right ids and positions.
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

// item makes a queue entry's item payload. Every field the page draws is
// present, so a missing value in the test is a deliberate case.
function item(id, title, overrides) {
  const base = {
    id: id,
    title: title,
    url: "https://example.com/" + id,
    media_type: "youtube_video",
    status: "planned",
    rating: null,
    notes: "",
    description: "About " + title,
    thumbnail_url: "https://i.ytimg.com/vi/" + id + "/hqdefault.jpg",
    metadata: { embed_url: "https://www.youtube.com/embed/" + id, site_name: "YouTube" },
    fetched_at: "2026-11-30T19:00:00Z",
    created_at: "2026-11-30T19:00:00Z",
    updated_at: "2026-11-30T19:00:00Z",
    tags: ["favorites"],
    tag_ids: ["tag-uuid"]
  };
  return Object.assign(base, overrides || {});
}

function entry(id, position, it, consumedAt) {
  return {
    id: id,
    item_id: it ? it.id : null,
    position: position,
    consumed_at: consumedAt || null,
    added_at: "2026-11-30T20:00:00Z",
    updated_at: "2026-11-30T20:00:00Z",
    item: it
  };
}

const PAGE_HTML =
  '<!DOCTYPE html><body>' +
    '<span id="queue-count"></span>' +
    '<section id="queue-player"><p class="loading"><em>Loading queue…</em></p></section>' +
    '<section id="queue-list-section" class="list-section">' +
      '<h2>Up next</h2>' +
      '<div id="queue-list"><p class="loading"><em>Loading queue…</em></p></div>' +
    '</section>' +
    '<section id="queue-history-section" class="list-section" hidden>' +
      '<h2>Consumed</h2>' +
      '<div id="queue-history"></div>' +
    '</section>' +
    '<div id="toast-container"></div>' +
  '</body>';

// boot loads app.js into a fresh page and stubs the queue API over a mutable
// in-memory store, so a mutation's follow-up listQueue sees its own effect.
function boot(initialEntries) {
  const dom = new JSDOM(PAGE_HTML, {
    runScripts: "outside-only",
    url: "http://localhost/queue"
  });
  const w = dom.window;
  const store = (initialEntries || []).map(function (e) { return e; });
  const calls = { next: 0, restore: [], reorder: [], delete: [] };
  let consumedClock = 0;

  function active() {
    return store
      .filter(function (e) { return e.consumed_at == null; })
      .slice()
      .sort(function (a, b) { return a.position - b.position; });
  }
  function consumed() {
    return store
      .filter(function (e) { return e.consumed_at != null; })
      .slice()
      .sort(function (a, b) { return String(b.consumed_at).localeCompare(String(a.consumed_at)); });
  }
  function token() { return "tok-" + (calls.next + calls.restore.length + calls.reorder.length + calls.delete.length); }

  w.MediaLink = { UIBase: "", MetaFetch: false };
  w.MediaLinkToken = function () { return ""; };
  w.MediaLinkAPI = {
    listQueue: function (includeConsumed) {
      const entries = includeConsumed ? active().concat(consumed()) : active();
      return Promise.resolve({ ok: true, status: 200, data: { entries: entries, count: entries.length }, changeToken: token() });
    },
    nextQueueEntry: function () {
      calls.next++;
      const list = active();
      if (!list.length) {
        return Promise.resolve({ ok: false, status: 404, data: { title: "Not found", status: 404, detail: "The queue is empty" } });
      }
      const head = list[0];
      consumedClock++;
      head.consumed_at = new Date(Date.UTC(2026, 10, 30, 20, 0, consumedClock)).toISOString();
      return Promise.resolve({ ok: true, status: 200, data: head, changeToken: token() });
    },
    restoreQueueEntry: function (id) {
      calls.restore.push(id);
      const e = store.filter(function (x) { return x.id === id; })[0];
      if (!e) {
        return Promise.resolve({ ok: false, status: 404, data: { detail: "Queue entry not found" } });
      }
      e.consumed_at = null;
      const list = active();
      let max = -1;
      list.forEach(function (x) { if (x.id !== id && x.position > max) max = x.position; });
      e.position = max + 1;
      return Promise.resolve({ ok: true, status: 200, data: e, changeToken: token() });
    },
    reorderQueueEntry: function (id, position) {
      calls.reorder.push([id, position]);
      const list = active();
      const idx = list.findIndex(function (x) { return x.id === id; });
      if (idx === -1) {
        return Promise.resolve({ ok: false, status: 404, data: { detail: "Queue entry not found" } });
      }
      const moved = list.splice(idx, 1)[0];
      list.splice(position, 0, moved);
      list.forEach(function (x, i) { x.position = i; });
      return Promise.resolve({ ok: true, status: 200, data: moved, changeToken: token() });
    },
    deleteQueueEntry: function (id) {
      calls.delete.push(id);
      const idx = store.findIndex(function (x) { return x.id === id; });
      if (idx !== -1) store.splice(idx, 1);
      return Promise.resolve({ ok: true, status: 204, data: null, changeToken: token() });
    },
    createQueueEntry: function (itemId) {
      return Promise.resolve({ ok: true, status: 201, data: { id: "new", item_id: itemId }, changeToken: token() });
    }
  };
  w.eval(APP_JS);
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  return { window: w, calls: calls };
}

function flush() {
  return new Promise(function (resolve) { setImmediate(resolve); });
}

function click(w, el) {
  assert.ok(el, "the element to click exists");
  el.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
}

function baseQueue() {
  return [
    entry("entry-1", 0, item("abc123", "First Video")),
    entry("entry-2", 1, item("def456", "Second <script>alert(1)</script>", {
      metadata: { embed_url: "javascript:alert(1)" }
    })),
    entry("entry-3", 2, item("ghi789", "Third Item"))
  ];
}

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

// bootItems loads the item list at "/" with a stubbed list and a controllable
// createQueueEntry. createImpl lets a test hold the request open (to check the
// double-click guard) or answer with a 409/500.
function bootItems(items, createImpl) {
  const dom = new JSDOM(ITEMS_PAGE_HTML, {
    runScripts: "outside-only",
    url: "http://localhost/"
  });
  const w = dom.window;
  const calls = { create: [] };
  w.MediaLink = { UIBase: "", MetaFetch: false };
  w.MediaLinkToken = function () { return ""; };
  w.MediaLinkAPI = {
    listItems: function () {
      return Promise.resolve({
        ok: true,
        status: 200,
        data: { items: items, has_more: false, next_cursor: "" }
      });
    },
    createQueueEntry: function (itemId) {
      calls.create.push(itemId);
      if (createImpl) return createImpl(itemId);
      return Promise.resolve({ ok: true, status: 201, data: { id: "entry-" + itemId, item_id: itemId }, changeToken: "tok" });
    }
  };
  w.eval(APP_JS);
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  return { window: w, calls: calls };
}

// bootDetail loads the item detail page for one item, which is rendered by
// renderItem/renderDetail from API.getItem.
function bootDetail(it, createImpl) {
  const dom = new JSDOM(ITEM_PAGE_HTML, {
    runScripts: "outside-only",
    url: "http://localhost/item/" + it.id
  });
  const w = dom.window;
  const calls = { create: [] };
  w.MediaLink = { UIBase: "", MetaFetch: false };
  w.MediaLinkToken = function () { return ""; };
  w.MediaLinkAPI = {
    getItem: function (id) {
      return Promise.resolve({ ok: true, status: 200, data: it });
    },
    createQueueEntry: function (itemId) {
      calls.create.push(itemId);
      if (createImpl) return createImpl(itemId);
      return Promise.resolve({ ok: true, status: 201, data: { id: "entry-" + itemId, item_id: itemId }, changeToken: "tok" });
    }
  };
  w.eval(APP_JS);
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  return { window: w, calls: calls };
}

function lastToast(w) {
  const container = w.document.getElementById("toast-container");
  return container ? container.lastElementChild : null;
}


(async function () {
  console.log("queue behavioral tests:");

  // --- the player holds the head, the list holds the rest ---
  var env = boot(baseQueue());
  var w = env.window;
  await flush();
  await flush();

  var player = w.document.getElementById("queue-player");
  var list = w.document.getElementById("queue-list");

  assert.ok(player.textContent.indexOf("First Video") !== -1, "the player renders the next entry's title");
  assert.ok(player.querySelector(".queue-embed, iframe"), "the player renders an embed");
  var frame = player.querySelector("iframe");
  assert.ok(frame, "an http(s) embed_url becomes an iframe");
  assert.strictEqual(frame.getAttribute("src"), "https://www.youtube.com/embed/abc123", "the iframe src is the embed URL");
  assert.ok(player.textContent.indexOf("youtube video") !== -1, "the media type is shown");
  assert.ok(player.textContent.indexOf("About First Video") !== -1, "the description is shown");
  assert.ok(player.querySelector(".chip"), "the tags are shown");

  var rows = list.querySelectorAll("li.queue-row");
  assert.strictEqual(rows.length, 2, "the rest of the queue is listed below the player");
  assert.ok(rows[0].textContent.indexOf("Second") !== -1, "the waiting entries keep their order");
  assert.ok(rows[1].textContent.indexOf("Third Item") !== -1, "the last entry is at the bottom");
  assert.strictEqual(
    w.document.getElementById("queue-history-section").hidden,
    true,
    "the history is hidden when nothing has been consumed"
  );
  console.log("  ok - the player shows the head and the list shows the rest");

  // --- server values are escaped, not turned into live markup ---
  assert.strictEqual(list.querySelectorAll("script").length, 0, "a <script> in a title does not become a node");
  assert.ok(list.innerHTML.indexOf("<script>alert(1)</script>") === -1, "the raw script markup is not in the DOM");
  assert.ok(list.innerHTML.indexOf("&lt;script&gt;") !== -1, "the title is HTML-escaped");
  console.log("  ok - server values are escaped");

  // --- a non-http embed URL is not put into an iframe ---
  var jsFrame = w.document.querySelector("#queue-list iframe");
  assert.strictEqual(jsFrame, null, "a javascript: embed URL never becomes an iframe");
  console.log("  ok - a non-http embed URL is rejected");

  // --- Next consumes the head and it moves into the history ---
  click(w, player.querySelector('[data-queue-action="next"]'));
  await flush();
  await flush();

  assert.strictEqual(env.calls.next, 1, "Next calls nextQueueEntry");
  assert.ok(player.textContent.indexOf("Second") !== -1, "the next entry becomes the player");

  var historySection = w.document.getElementById("queue-history-section");
  assert.strictEqual(historySection.hidden, false, "the history appears once an entry is consumed");
  var historyRows = w.document.getElementById("queue-history").querySelectorAll("li.queue-row");
  assert.strictEqual(historyRows.length, 1, "the consumed entry is in the history");
  assert.ok(historyRows[0].textContent.indexOf("First Video") !== -1, "the history names the consumed entry");
  assert.ok(
    w.document.getElementById("toast-container").textContent.indexOf("Consumed") !== -1,
    "a success toast is shown"
  );
  console.log("  ok - Next calls nextQueueEntry and moves the entry into the history");

  // A javascript: embed in the player must fall back to the thumbnail.
  assert.strictEqual(player.querySelector("iframe"), null, "the player rejects a javascript: embed URL");
  assert.ok(player.querySelector(".queue-media img"), "the player falls back to the thumbnail");
  console.log("  ok - the player falls back to the thumbnail for an unusable embed URL");

  // --- Restore calls restoreQueueEntry with the history entry's id ---
  click(w, historyRows[0].querySelector('[data-queue-action="restore"]'));
  await flush();
  await flush();

  assert.deepStrictEqual(env.calls.restore, ["entry-1"], "Restore calls restoreQueueEntry with the entry id");
  assert.strictEqual(
    w.document.getElementById("queue-history-section").hidden,
    true,
    "the history hides again once it is empty"
  );
  assert.strictEqual(list.querySelectorAll("li.queue-row").length, 2, "the restored entry is back in the queue");
  console.log("  ok - Restore calls restoreQueueEntry with the right id");

  // --- move up calls reorderQueueEntry with the id and the new position ---
  var restoredRow = null;
  Array.prototype.forEach.call(list.querySelectorAll("li.queue-row"), function (row) {
    if (row.getAttribute("data-queue-id") === "entry-1") restoredRow = row;
  });
  assert.ok(restoredRow, "the restored entry has a row in the waiting list");
  click(w, restoredRow.querySelector('[data-queue-action="move-up"]'));
  await flush();
  await flush();

  assert.deepStrictEqual(env.calls.reorder, [["entry-1", 1]], "move up reorders to one position earlier");
  console.log("  ok - move up calls reorderQueueEntry with the right id and position");

  // --- an empty queue shows the empty state and a way to add items ---
  var emptyEnv = boot([]);
  await flush();
  await flush();
  var emptyPlayer = emptyEnv.window.document.getElementById("queue-player");
  assert.ok(emptyPlayer.textContent.indexOf("Nothing in the queue") !== -1, "the empty queue says so plainly");
  var browse = emptyPlayer.querySelector('a[href="/"]');
  assert.ok(browse, "the empty state links to the items list");
  assert.strictEqual(
    emptyEnv.window.document.getElementById("queue-list-section").hidden,
    true,
    "the waiting list is hidden when there is nothing queued"
  );
  console.log("  ok - an empty queue shows the empty state");

  // --- the item list offers a Queue button per card ---
  var listEnv = bootItems([item("i-1", "Card One"), item("i-2", "Card Two")]);
  var lw = listEnv.window;
  await flush();
  await flush();

  var cards = lw.document.querySelectorAll("#items .item-card");
  assert.strictEqual(cards.length, 2, "one card per item");
  var queueBtn = cards[0].querySelector("[data-queue-add]");
  assert.ok(queueBtn, "each card carries a Queue button");
  assert.strictEqual(queueBtn.getAttribute("data-id"), "i-1", "the button carries its card's item id");
  assert.strictEqual(queueBtn.textContent, "Queue", "the card button reads Queue");

  click(lw, queueBtn);
  await flush();
  await flush();

  assert.deepStrictEqual(listEnv.calls.create, ["i-1"], "clicking Queue calls createQueueEntry with that item id");
  assert.strictEqual(queueBtn.textContent, "Queued", "the button reflects that the item is queued");
  assert.strictEqual(queueBtn.disabled, true, "the queued button is disabled");
  assert.ok(
    lastToast(lw).textContent.indexOf("Added to the queue.") !== -1,
    "a success toast is shown"
  );
  console.log("  ok - the item list queues a card through createQueueEntry");

  // --- a double-click only fires one request ---
  var pending = [];
  var gateEnv = bootItems([item("i-3", "Card Three")], function () {
    return new Promise(function (resolve) { pending.push(resolve); });
  });
  var gw = gateEnv.window;
  await flush();
  await flush();

  var gateBtn = gw.document.querySelector('#items [data-queue-add][data-id="i-3"]');
  click(gw, gateBtn);
  click(gw, gateBtn);
  assert.strictEqual(gateEnv.calls.create.length, 1, "a second click while the request is in flight is ignored");
  assert.strictEqual(gateBtn.disabled, true, "the button is disabled while the request is in flight");
  pending[0]({ ok: true, status: 201, data: { id: "entry-i-3", item_id: "i-3" }, changeToken: "tok" });
  await flush();
  await flush();
  assert.strictEqual(gateBtn.textContent, "Queued", "the button settles once the request resolves");
  console.log("  ok - a double-click fires only one request");

  // --- a 409 means already queued, not an error ---
  var conflictEnv = bootItems([item("i-4", "Card Four")], function () {
    return Promise.resolve({
      ok: false,
      status: 409,
      data: { type: "https://httpstatuses.io/409", title: "Conflict", status: 409, detail: "item already in the active queue" }
    });
  });
  var cw = conflictEnv.window;
  await flush();
  await flush();

  var conflictBtn = cw.document.querySelector('#items [data-queue-add][data-id="i-4"]');
  click(cw, conflictBtn);
  await flush();
  await flush();

  assert.deepStrictEqual(conflictEnv.calls.create, ["i-4"], "the 409 still targeted the right item");
  assert.strictEqual(conflictBtn.textContent, "Queued", "a 409 marks the button queued");
  assert.strictEqual(conflictBtn.disabled, true, "a 409 leaves the button disabled");
  assert.ok(
    !lastToast(cw).classList.contains("error"),
    "a 409 is not reported as an error"
  );
  console.log("  ok - a 409 is treated as already queued");

  // --- any other failure shows the server's problem detail ---
  var failureEnv = bootItems([item("i-5", "Card Five")], function () {
    return Promise.resolve({
      ok: false,
      status: 500,
      data: { type: "about:blank", title: "Internal error", status: 500, detail: "The queue is unavailable" }
    });
  });
  var fw = failureEnv.window;
  await flush();
  await flush();

  var failureBtn = fw.document.querySelector('#items [data-queue-add][data-id="i-5"]');
  click(fw, failureBtn);
  await flush();
  await flush();

  assert.strictEqual(failureBtn.textContent, "Queue", "a failed add restores the button label");
  assert.strictEqual(failureBtn.disabled, false, "a failed add re-enables the button");
  assert.strictEqual(lastToast(fw).textContent, "The queue is unavailable", "the server's detail is toasted");
  assert.ok(lastToast(fw).classList.contains("error"), "the failure toast is styled as an error");
  console.log("  ok - a failed add shows the server's problem detail");

  // --- the item detail page offers the same action ---
  var detailEnv = bootDetail(item("i-6", "Detail Item"));
  var dw = detailEnv.window;
  await flush();
  await flush();
  await flush();

  var detailBtn = dw.document.querySelector('#item-view [data-queue-add]');
  assert.ok(detailBtn, "the detail page carries an Add to queue button");
  assert.strictEqual(detailBtn.getAttribute("data-id"), "i-6", "the detail button carries the item id");
  assert.strictEqual(detailBtn.textContent, "Add to queue", "the detail button reads Add to queue");

  click(dw, detailBtn);
  await flush();
  await flush();

  assert.deepStrictEqual(detailEnv.calls.create, ["i-6"], "the detail button queues the current item");
  // The detail page's button keeps its own caption: it reads "Add to queue"
  // both before and after the click, and the settled state is carried by the
  // disabled button and its aria-label rather than by a changed word. The
  // card's button is the one that reads "Queued".
  assert.strictEqual(detailBtn.textContent, "Add to queue", "the detail button keeps its caption");
  assert.strictEqual(detailBtn.disabled, true, "the detail button is disabled once queued");
  assert.strictEqual(
    detailBtn.getAttribute("aria-label"),
    "Already in the queue",
    "the settled detail button says the item is already queued"
  );
  console.log("  ok - the item detail page queues the current item");

  console.log("done.");
})().catch(function (err) {
  console.error(err);
  process.exitCode = 1;
});
