/* Regression test: the delete confirmation must name the clicked item and
   actually delete it. openDelete previously looked the id up in the tags list,
   so every card's Delete button threw before opening the dialog.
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
    status: "done", created_at: "2026-01-02"
  }
];

const MODAL_HTML =
  '<div id="delete-modal" hidden>' +
    '<strong id="delete-target"></strong>' +
    '<input id="delete-id" type="hidden">' +
    '<button id="delete-confirm">Delete</button>' +
  '</div>';

function boot(url, withDetail) {
  var dom = new JSDOM(
    '<!DOCTYPE html><body>' +
      '<div id="items"></div>' +
      '<button id="load-more"></button>' +
      '<button id="new-item"></button>' +
      (withDetail ? '<div id="item-view"></div>' : "") +
      MODAL_HTML +
      '<div id="toast-container"></div>' +
    '</body>',
    { runScripts: "outside-only", url: url }
  );
  var w = dom.window;
  var deleted = [];
  w.MediaLink = { UIBase: "", MetaFetch: false };
  w.MediaLinkToken = function () { return ""; };
  w.MediaLinkAPI = {
    listItems: function () {
      return Promise.resolve({ ok: true, data: { items: ITEMS.filter(Boolean), cursor: "" } });
    },
    getItem: function (id) {
      var item = ITEMS.filter(function (i) { return i.id === id; })[0];
      return Promise.resolve({ ok: !!item, data: item || null });
    },
    deleteItem: function (id) {
      deleted.push(id);
      var i = ITEMS.findIndex(function (item) { return item.id === id; });
      if (i !== -1) ITEMS.splice(i, 1);
      return Promise.resolve({ ok: true });
    },
    stats: function () {
      return Promise.resolve({ ok: true, data: { by_type: [] } });
    }
  };
  w.eval(APP_JS);
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  return { window: w, deleted: deleted };
}

function flush() {
  return new Promise(function (resolve) { setImmediate(resolve); });
}

function click(w, el) {
  el.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
}

(async function () {
  console.log("delete-item behavioral tests:");

  // --- list page: each card opens the dialog for its own item ---
  var env = boot("http://localhost/", false);
  var w = env.window;
  await flush();
  var buttons = w.document.querySelectorAll('#items [data-action="delete"]');
  assert.strictEqual(buttons.length, 2, "one delete button per item");
  click(w, buttons[1]);

  var modal = w.document.getElementById("delete-modal");
  var target = w.document.getElementById("delete-target");
  assert.strictEqual(modal.hidden, false, "dialog opens without throwing");
  assert.strictEqual(target.textContent, "Video", "dialog names the clicked item");
  assert.strictEqual(w.document.getElementById("delete-id").value, "def");
  console.log("  ok - card delete opens dialog with the right item title");

  click(w, w.document.getElementById("delete-confirm"));
  await flush();
  assert.deepStrictEqual(env.deleted, ["def"], "DELETE called with the item id");
  assert.strictEqual(modal.hidden, true, "dialog closes after a successful delete");
  assert.strictEqual(w.document.querySelectorAll('#items [data-action="delete"]').length, 1, "list refreshes");
  assert.strictEqual(w.document.getElementById("toast-container").textContent, "Item deleted.");
  console.log("  ok - confirm deletes the item, closes the dialog and refreshes the list");

  // --- unknown id falls back to the id instead of crashing ---
  var unknown = w.document.createElement("button");
  unknown.setAttribute("data-action", "delete");
  unknown.setAttribute("data-id", "missing");
  w.document.getElementById("items").appendChild(unknown);
  click(w, unknown);
  assert.strictEqual(modal.hidden, false);
  assert.strictEqual(target.textContent, "missing", "unknown id used as display label");
  console.log("  ok - missing item data falls back to the id");

  // --- detail page: its delete button works too ---
  ITEMS.push({ id: "ghi", title: "Podcast", tags: [], status: "planned", created_at: "2026-01-03" });
  var detail = boot("http://localhost/item/ghi", true);
  var dw = detail.window;
  await flush();
  var detailDelete = dw.document.querySelector('#item-view [data-action="delete"]');
  assert.ok(detailDelete, "detail page renders a delete button");
  click(dw, detailDelete);
  assert.strictEqual(dw.document.getElementById("delete-modal").hidden, false);
  assert.strictEqual(dw.document.getElementById("delete-target").textContent, "Podcast");
  click(dw, dw.document.getElementById("delete-confirm"));
  await flush();
  assert.deepStrictEqual(detail.deleted, ["ghi"], "detail delete calls DELETE with its id");
  assert.strictEqual(dw.location.pathname, "/", "returns to the list after deleting from detail");
  assert.strictEqual(dw.document.getElementById("delete-modal").hidden, true);
  console.log("  ok - detail page delete confirms, deletes and navigates home");

  console.log("done.");
})().catch(function (err) {
  console.error(err);
  process.exitCode = 1;
});
