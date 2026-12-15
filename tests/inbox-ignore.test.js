/* Behavioural tests for the inbox Ignore action: each queue card carries a
   destructive "Ignore" button that opens the shared delete confirmation. The
   confirmation names the item's title (not its raw id), confirming deletes the
   item through the API and drops its card from the queue, a failed delete
   leaves the card in place, and cancelling deletes nothing.

   The assertions that matter:
     - every card has exactly one Ignore button, styled as destructive,
     - clicking it opens the delete modal naming the item's title and id,
     - confirming calls deleteItem and removes only that card (or keeps it on
       failure),
     - cancel/close leaves the card and never calls deleteItem,
     - deleting an item outside the queue does not throw,
     - Done still patches and never deletes.

   Run directly with `node tests/inbox-ignore.test.js`. */
"use strict";

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const { JSDOM, VirtualConsole } = require("jsdom");

const APP_JS = fs.readFileSync(
  path.join(__dirname, "..", "internal", "web", "web", "static", "js", "app.js"),
  "utf8"
);

function quietConsole() {
  const vc = new VirtualConsole();
  vc.on("jsdomError", function () { /* not implemented: navigation */ });
  ["log", "info", "warn", "error", "debug"].forEach(function (level) {
    vc.on(level, function () {
      (console[level] || console.log).apply(console, arguments);
    });
  });
  return vc;
}

// The shared delete modal markup matches layout.html's deleteModal template.
const MODAL_HTML =
  '<div id="delete-modal" class="modal-overlay" hidden>' +
    '<div class="modal narrow" role="dialog" aria-modal="true">' +
      '<div class="modal-header">' +
        '<h2 id="delete-modal-title">Delete item</h2>' +
        '<button type="button" class="icon-btn" data-close="delete-modal" aria-label="Close">×</button>' +
      '</div>' +
      '<div class="modal-body">' +
        '<p>Are you sure you want to delete <strong id="delete-target"></strong>? This cannot be undone.</p>' +
        '<input id="delete-id" type="hidden">' +
      '</div>' +
      '<div class="modal-actions">' +
        '<button id="delete-confirm" class="btn danger">Delete</button>' +
        '<button type="button" class="btn" data-close="delete-modal">Cancel</button>' +
      '</div>' +
    '</div>' +
  '</div>';

// The inbox page's own containers plus the shared shell elements app.js binds
// delegated listeners against, and the shared delete confirmation.
const SHELL =
  '<!DOCTYPE html><html><body>' +
    '<div id="items"></div>' +
    '<div id="type-bar"></div>' +
    '<div id="type-bar-legend"></div>' +
    '<div id="item-view"></div>' +
    '<table id="tags-body"></table>' +
    '<div id="inbox-queue"></div>' +
    '<button id="inbox-review-toggle" hidden><span id="inbox-review-count">0</span></button>' +
    '<section id="inbox-review" hidden>' +
      '<button type="button" data-close="inbox-review">Close</button>' +
      '<ul id="inbox-review-list"></ul></section>' +
    MODAL_HTML +
    '<div class="drawer-auth" id="drawer-auth"></div>' +
    '<div id="toast-container"></div>' +
  '</body></html>';

function item(id, extra) {
  return Object.assign({
    id: id,
    title: "Item " + id,
    url: "https://example.com/" + id,
    media_type: "article",
    status: "planned",
    rating: null,
    notes: "",
    description: "",
    tags: [],
    tag_ids: [],
    thumbnail_url: "",
    metadata: {},
    fetched_at: null,
    created_at: "2026-01-0" + id.charCodeAt(0) % 9,
    updated_at: "2026-01-01"
  }, extra || {});
}

const live = [];

// boot mounts the app on /inbox against a fake server. The fake implements
// deleteItem (recording the id and removing the item from the server's items)
// and records PATCHes so the Done control can be checked for non-deletion.
function boot(opts) {
  opts = opts || {};
  const dom = new JSDOM(SHELL, {
    runScripts: "outside-only",
    virtualConsole: quietConsole(),
    url: opts.url || "http://localhost/inbox"
  });
  const w = dom.window;
  live.push(w);

  const server = {
    items: (opts.items || []).map(function (i) { return Object.assign({}, i); }),
    tags: opts.tags || [],
    patches: [],
    lists: [],
    deleted: [],
    createdTags: [],
    suggestions: [],
    suggestionNames: opts.suggestionNames || [],
    deleteResult: { ok: true }
  };

  // No change poller in these tests: the feature under test is the delete
  // action, not the sync. Capturing the scheduler keeps the run from leaking
  // a timer.
  w.setInterval = function () { return 7; };
  w.clearInterval = function () {};

  w.MediaLink = { UIBase: "", MetaFetch: false };
  w.MediaLinkToken = function () { return ""; };
  w.MediaLinkAPI = {
    listItems: function (params) {
      server.lists.push(params);
      var wanted = server.items.filter(function (i) {
        // The API filters by tag name (and by status when asked). The inbox
        // asks for the `inbox` tag.
        if (params && params.tags && params.tags.length) {
          var has = params.tags.some(function (name) {
            return (i.tags || []).indexOf(name) !== -1;
          });
          if (!has) return false;
        }
        if (params && params.statuses && params.statuses.length) {
          return params.statuses.indexOf(i.status) !== -1;
        }
        return true;
      });
      return Promise.resolve({
        ok: true,
        data: { items: wanted.map(function (i) { return Object.assign({}, i); }) }
      });
    },
    listTags: function () {
      return Promise.resolve({ ok: true, data: server.tags.slice() });
    },
    itemTagSuggestions: function (id) {
      server.suggestions.push(id);
      // The real endpoint returns objects with a name and a score.
      return Promise.resolve({
        ok: true,
        data: {
          suggestions: server.suggestionNames.map(function (n) {
            return { name: n, score: 3, based_on: 2 };
          }),
          based_on: 3
        }
      });
    },
    stats: function () {
      return Promise.resolve({ ok: true, data: { by_type: [] } });
    },
    patchItem: function (id, body) {
      server.patches.push({ id: id, body: body });
      var found = server.items.filter(function (i) { return i.id === id; })[0];
      if (found && body.tags) {
        found.tags = body.tags.slice();
      }
      return Promise.resolve({ ok: true, status: 200, data: {}, changeToken: "v1" });
    },
    deleteItem: function (id) {
      server.deleted.push(id);
      if (!server.deleteResult.ok) {
        return Promise.resolve(server.deleteResult);
      }
      var idx = server.items.findIndex(function (i) { return i.id === id; });
      if (idx !== -1) server.items.splice(idx, 1);
      return Promise.resolve({ ok: true, status: 200, data: {}, changeToken: "v1" });
    }
  };

  w.eval(APP_JS);
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  return { w: w, server: server };
}

// settle waits for the promise chains the app uses to finish. A real delay is
// needed rather than setImmediate: the suggestion fetch goes through several
// promise hops, and setImmediate can run before they have drained.
function settle(w) {
  return new Promise(function (resolve) { setTimeout(resolve, 10); });
}

// settleUntil waits for a condition to hold, polling the event loop.
function settleUntil(w, condition, label) {
  return new Promise(function (resolve, reject) {
    var tries = 0;
    (function poll() {
      tries++;
      var ok = false;
      try { ok = condition(); } catch (e) { ok = false; }
      if (ok) { resolve(); return; }
      if (tries > 50) { reject(new Error("timed out waiting for " + label)); return; }
      setTimeout(poll, 10);
    })();
  });
}

function cards(w) {
  return w.document.querySelectorAll("#inbox-queue .inbox-card");
}

function click(w, el) {
  el.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
}

(async function () {
  console.log("inbox ignore behavioural tests:");

  // ---- card button, modal title/id, confirm, removal, toast ----
  {
    const b = boot({
      items: [
        item("a", { title: "Old Blog Post", tags: ["inbox"], tag_ids: ["t0"] }),
        item("b", { title: "Second Item", tags: ["inbox"], tag_ids: ["t0"] })
      ],
      tags: [{ id: "t0", name: "inbox" }]
    });
    await settle(b.w);
    await settle(b.w);

    const w = b.w;
    const modal = w.document.getElementById("delete-modal");
    const target = w.document.getElementById("delete-target");

    // Every card carries exactly one Ignore button, styled destructive.
    const cardEls = Array.from(cards(w));
    assert.strictEqual(cardEls.length, 2, "two inbox cards are queued");
    let ignoreButtons = 0;
    cardEls.forEach(function (card) {
      const ignores = card.querySelectorAll("[data-inbox-ignore]");
      assert.strictEqual(ignores.length, 1, "each card has one Ignore button");
      assert.ok(ignores[0].classList.contains("danger"),
        "the Ignore button is destructive-styled");
      assert.strictEqual(ignores[0].textContent.trim(), "Ignore");
      ignoreButtons++;
    });
    assert.strictEqual(ignoreButtons, 2, "one Ignore button per card");
    console.log("  ok - every inbox card carries one destructive Ignore button");

    // Clicking Ignore opens the shared confirmation.
    click(w, w.document.querySelector('[data-inbox-ignore="a"]'));
    await settle(w);
    assert.strictEqual(modal.hidden, false, "the delete modal opens");
    console.log("  ok - clicking Ignore opens the delete confirmation modal");

    // The confirmation names the title, never the raw id.
    assert.strictEqual(target.textContent, "Old Blog Post",
      "the confirmation names the item's title");
    // The item's id is "a", so a raw-id fallback would put "a" in the
    // confirmation. The title is checked for the id as a whole word rather
    // than the letter, so the assertion does not depend on the title's
    // spelling.
    assert.ok(!/(^|\s)a(\s|$)/.test(target.textContent),
      "the raw id does not stand in for the title");
    console.log("  ok - the confirmation names the item's title, not the raw id");

    // The hidden field carries the item's id.
    assert.strictEqual(w.document.getElementById("delete-id").value, "a",
      "the modal holds the item's id");
    console.log("  ok - the modal's delete-id holds the item's id");

    // Confirming calls deleteItem with that id.
    click(w, w.document.getElementById("delete-confirm"));
    await settle(w);
    await settle(w);
    assert.strictEqual(b.server.deleted.join(","), "a",
      "confirming calls deleteItem with the item's id");
    console.log("  ok - confirming calls deleteItem with the item's id");

    // The deleted card is gone; the other card remains.
    assert.strictEqual(w.document.querySelector('[data-inbox-id="a"]'), null,
      "the deleted card leaves the inbox queue");
    assert.ok(w.document.querySelector('[data-inbox-id="b"]'),
      "the remaining card stays in the queue");
    assert.strictEqual(cards(w).length, 1, "one card remains");
    console.log("  ok - a successful delete removes the card and keeps the others");

    // The toast reports the deletion.
    const toastText = w.document.getElementById("toast-container").textContent;
    assert.ok(toastText.indexOf("deleted") !== -1,
      "the toast says the item was deleted");
    console.log("  ok - the toast says the item was deleted");

    w.close();
  }

  // ---- a failed delete leaves the card in the queue ----
  {
    const b = boot({
      items: [
        item("a", { title: "Old Blog Post", tags: ["inbox"], tag_ids: ["t0"] }),
        item("b", { title: "Second Item", tags: ["inbox"], tag_ids: ["t0"] })
      ],
      tags: [{ id: "t0", name: "inbox" }]
    });
    b.server.deleteResult = { ok: false, status: 500, data: null };
    await settle(b.w);
    await settle(b.w);

    const w = b.w;
    click(w, w.document.querySelector('[data-inbox-ignore="a"]'));
    await settle(w);
    click(w, w.document.getElementById("delete-confirm"));
    await settle(w);
    await settle(w);

    assert.ok(w.document.querySelector('[data-inbox-id="a"]'),
      "a failed delete keeps the card in the queue");
    assert.strictEqual(cards(w).length, 2, "the queue is unchanged on failure");
    assert.strictEqual(b.server.deleted.join(","), "a",
      "the delete was attempted for the right item");

    w.close();
    console.log("  ok - a failed delete leaves the card in the queue");
  }

  // ---- cancel / close leaves the card and never calls deleteItem ----
  {
    const b = boot({
      items: [item("a", { title: "Old Blog Post", tags: ["inbox"], tag_ids: ["t0"] })],
      tags: [{ id: "t0", name: "inbox" }]
    });
    await settle(b.w);
    await settle(b.w);

    const w = b.w;
    const modal = w.document.getElementById("delete-modal");
    click(w, w.document.querySelector('[data-inbox-ignore="a"]'));
    await settle(w);
    assert.strictEqual(modal.hidden, false, "the modal opens before cancelling");

    const cancel = modal.querySelector('.modal-actions [data-close="delete-modal"]');
    assert.ok(cancel, "the modal has a Cancel button");
    click(w, cancel);
    await settle(w);

    assert.strictEqual(modal.hidden, true, "Cancel closes the modal");
    assert.ok(w.document.querySelector('[data-inbox-id="a"]'),
      "cancelling leaves the card in the queue");
    assert.strictEqual(cards(w).length, 1, "the queue is unchanged");
    assert.strictEqual(b.server.deleted.length, 0,
      "cancelling does not call deleteItem");

    w.close();
    console.log("  ok - cancelling the confirmation leaves the card and deletes nothing");
  }

  // ---- deleting an item not in the inbox queue does not throw ----
  {
    const b = boot({
      items: [item("a", { title: "Old Blog Post", tags: ["inbox"], tag_ids: ["t0"] })],
      tags: [{ id: "t0", name: "inbox" }]
    });
    await settle(b.w);
    await settle(b.w);

    const w = b.w;
    // A delete button from the main list for an id that is not in the inbox
    // queue exercises the same shared confirmation and dropInboxItem fallback.
    const external = w.document.createElement("button");
    external.setAttribute("data-action", "delete");
    external.setAttribute("data-id", "ghost");
    w.document.getElementById("items").appendChild(external);

    click(w, external);
    await settle(w);
    assert.strictEqual(w.document.getElementById("delete-modal").hidden, false,
      "the modal opens for an item outside the queue");
    click(w, w.document.getElementById("delete-confirm"));
    await settle(w);
    await settle(w);

    assert.strictEqual(b.server.deleted.join(","), "ghost",
      "the outside item is deleted");
    assert.ok(w.document.querySelector('[data-inbox-id="a"]'),
      "the inbox queue is untouched");
    assert.strictEqual(cards(w).length, 1, "the inbox card remains");

    w.close();
    console.log("  ok - deleting an item not in the inbox queue does not throw");
  }

  // ---- Done still patches and does not delete ----
  {
    const b = boot({
      items: [item("a", { title: "Old Blog Post", tags: ["inbox"], tag_ids: ["t0"] })],
      tags: [{ id: "t0", name: "inbox" }]
    });
    await settle(b.w);
    await settle(b.w);

    const w = b.w;
    click(w, w.document.querySelector('[data-inbox-done="a"]'));
    await settle(w);
    await settle(w);

    assert.strictEqual(b.server.patches.length, 1, "Done calls patchItem");
    assert.strictEqual(b.server.deleted.length, 0, "Done does not call deleteItem");
    assert.strictEqual(w.document.getElementById("delete-modal").hidden, true,
      "Done does not open the delete modal");

    w.close();
    console.log("  ok - Done still patches the item and never calls deleteItem");
  }

  // ---- Escape closes the confirmation without throwing ----
  // The inbox page has no filter panel, so the Escape handler must not read
  // .hidden off the missing #filter-advanced. It used to, which threw a
  // TypeError on every Escape on the inbox page.
  {
    const b = boot({
      items: [item("a", { title: "Old Blog Post", tags: ["inbox"], tag_ids: ["t0"] })],
      tags: [{ id: "t0", name: "inbox" }]
    });
    await settle(b.w);
    await settle(b.w);

    const w = b.w;
    const modal = w.document.getElementById("delete-modal");
    click(w, w.document.querySelector('[data-inbox-ignore="a"]'));
    await settle(w);
    assert.strictEqual(modal.hidden, false, "the confirmation is open");

    // An uncaught error in the handler surfaces as a jsdom error.
    let thrown = null;
    w.addEventListener("error", function (e) { thrown = e.error || e.message; });
    w.document.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await settle(w);

    assert.strictEqual(thrown, null, "Escape does not throw on the inbox page");
    assert.strictEqual(modal.hidden, true, "Escape closes the confirmation");
    assert.ok(w.document.querySelector('[data-inbox-id="a"]'),
      "the card is still in the queue after Escape");

    w.close();
    console.log("  ok - Escape closes the confirmation and does not throw");
  }

  console.log("done.");
})().catch(function (err) {
  console.error(err);
  live.forEach(function (w) { try { w.close(); } catch (e) { /* already closed */ } });
  process.exitCode = 1;
});
