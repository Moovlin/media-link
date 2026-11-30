/* Behavioural tests for the client-side refresh funnel added in app.js.

   Previously every mutation hand-listed its own reload calls, and renderList()
   silently drops a reload issued while a list request is in flight — which made
   auto-reload feel broken. The funnel replaces those hand-listed calls with a
   declarative refresh(scope), and queues any list refresh that lands mid-load
   so it is replayed once the in-flight request settles.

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

// A fixture that carries every container the funnel touches, so a scope can be
// exercised regardless of the page. Individual tests leave out the pieces they
// are specifically probing for absence of (e.g. #tags-body).
function fixture(withTagsTable, withDetailView) {
  return `<!DOCTYPE html><html><head><title>t</title></head><body>
    <input id="f-q" type="search">
    <select id="f-status"><option value="planned">Planned</option><option value="in_progress">In progress</option><option value="done">Done</option><option value="archived">Archived</option><option value="all">All statuses</option></select>
    <select id="f-type"><option value=""></option><option value="article">article</option></select>
    <select id="f-min-rating"><option value=""></option></select>
    <select id="f-max-rating"><option value=""></option></select>
    <select id="f-sort"><option value="created_at:desc">newest</option></select>
    <button id="f-clear">Clear</button>
    <div id="items"></div>
    <div id="type-bar"></div>
    <div id="type-bar-legend"></div>
    <button id="load-more"></button>
    <button id="new-item"></button>
    ${withDetailView ? '<div id="item-view"></div>' : ""}
    ${withTagsTable ? '<table id="tags-body"></table>' : ""}
    <div id="create-modal" hidden>
      <form id="create-form" novalidate>
        <input id="c-title">
        <div id="c-url-field"><input id="c-url"></div>
        <select id="c-media-type">
          <option value="article">article</option>
          <option value="book">book</option>
          <option value="other">other</option>
        </select>
        <select id="c-status"><option value="planned">planned</option><option value="done">done</option></select>
        <div id="c-rating-field" hidden><input id="c-rating" type="number"></div>
        <div id="c-tags" class="tags-picker"></div>
        <div id="c-suggestions" class="tag-suggestions" aria-label="Suggested tags"></div>
        <textarea id="c-notes"></textarea>
        <textarea id="c-description"></textarea>
        <textarea id="c-metadata"></textarea>
        <button type="submit">Create</button>
      </form>
    </div>
    <div id="edit-modal" hidden>
      <form id="edit-form" novalidate>
        <input id="e-title">
        <div id="e-url-field"><input id="e-url"></div>
        <select id="e-media-type">
          <option value="article">article</option>
          <option value="book">book</option>
          <option value="other">other</option>
        </select>
        <select id="e-status"><option value="planned">planned</option></select>
        <input id="e-rating">
        <textarea id="e-notes"></textarea>
        <textarea id="e-description"></textarea>
        <textarea id="e-metadata"></textarea>
        <div id="tag-picker-e"></div>
        <button type="submit">Save</button>
      </form>
    </div>
    <div id="delete-modal" hidden>
      <strong id="delete-target"></strong>
      <input id="delete-id" type="hidden">
      <button id="delete-confirm">Delete</button>
    </div>
    <div id="tag-modal" hidden>
      <span id="tag-modal-title"></span>
      <input id="tag-name">
      <input id="tag-id" type="hidden">
      <form id="tag-form"><button type="submit">Save tag</button></form>
    </div>
    <div id="toast-container"></div>
  </body></html>`;
}

function clone(x) {
  return JSON.parse(JSON.stringify(x));
}

function item(id, extra) {
  return Object.assign({
    id: id,
    title: "Item " + id,
    url: "https://example.com/" + id,
    media_type: "article",
    status: "planned",
    rating: null,
    tags: [],
    tag_ids: [],
    thumbnail_url: "",
    metadata: {},
    fetched_at: "2026-01-01T00:00:00Z",
    created_at: "2026-01-01",
    updated_at: "2026-01-01"
  }, extra || {});
}

function newStore(items, tags) {
  return {
    items: items || [],
    tags: tags || [],
    deleted: [],
    renamed: [],
    createdTags: []
  };
}

// boot mounts the app against a mutable store so mutations and re-reads agree,
// exactly as a real server would. opts:
//   gateAppend  – hold any listItems request made with a cursor (the "load more"
//                 page) so the caller can request a refresh mid-flight.
//   withTagsTable / withDetailView – whether those containers exist.
function boot(url, store, opts) {
  opts = opts || {};
  const dom = new JSDOM(fixture(opts.withTagsTable, opts.withDetailView), {
    runScripts: "dangerously",
    url: url || "http://localhost/"
  });
  const w = dom.window;

  w.__list = 0;
  w.__stats = 0;
  w.__listParams = [];
  w.__pending = null;

  const api = {
    listItems: function (params) {
      w.__list++;
      w.__listParams.push(Object.assign({}, params));
      // A cursor-less request is the first page; it advertises one more page so
      // load-more can be triggered. The paged (cursor) request is held open when
      // gateAppend is on, to simulate a request already in flight.
      const firstPage = !params.cursor;
      const payload = {
        ok: true,
        data: {
          items: store.items.map(clone),
          next_cursor: firstPage ? "c1" : "",
          cursor: firstPage ? "c1" : "",
          has_more: firstPage
        }
      };
      if (opts.gateAppend && !firstPage) {
        return new Promise(function (resolve) {
          w.__pending = function () { resolve(payload); };
        });
      }
      return Promise.resolve(payload);
    },
    getItem: function (id) {
      const it = store.items.filter(function (i) { return i.id === id; })[0];
      return Promise.resolve(it ? { ok: true, data: clone(it) } : { ok: false, data: null });
    },
    createItem: function (body) {
      const id = "new-" + (store.items.length + 1);
      store.items.push(item(id, {
        title: body.title,
        url: body.url,
        media_type: body.media_type,
        tags: body.tags || []
      }));
      return Promise.resolve({ ok: true, data: {} });
    },
    patchItem: function (id, body) {
      const it = store.items.filter(function (i) { return i.id === id; })[0];
      if (it) Object.assign(it, body);
      return Promise.resolve({ ok: true, data: it || {} });
    },
    deleteItem: function (id) {
      store.deleted.push(id);
      store.items = store.items.filter(function (i) { return i.id !== id; });
      return Promise.resolve({ ok: true });
    },
    stats: function () {
      w.__stats++;
      return Promise.resolve({ ok: true, data: { by_type: [], total_items: store.items.length } });
    },
    listTags: function () {
      return Promise.resolve({ ok: true, data: store.tags.map(clone) });
    },
    createTag: function (name) {
      store.createdTags.push(name);
      const tag = { id: "id-" + name, name: name, item_count: 0 };
      store.tags.push(tag);
      return Promise.resolve({ ok: true, data: tag });
    },
    renameTag: function (id, name) {
      store.renamed.push([id, name]);
      const tag = store.tags.filter(function (t) { return t.id === id; })[0];
      const oldName = tag && tag.name;
      if (tag) tag.name = name;
      store.items.forEach(function (it) {
        it.tags = (it.tags || []).map(function (t) { return t === oldName ? name : t; });
      });
      return Promise.resolve({ ok: true });
    },
    deleteTag: function (id) {
      const tag = store.tags.filter(function (t) { return t.id === id; })[0];
      const name = tag && tag.name;
      store.tags = store.tags.filter(function (t) { return t.id !== id; });
      store.items.forEach(function (it) {
        it.tags = (it.tags || []).filter(function (t) { return t !== name; });
      });
      return Promise.resolve({ ok: true });
    },
    fetchMetadata: function (body) {
      return Promise.resolve({ ok: true, data: Object.assign({}, body) });
    },
    me: function () { return Promise.resolve({ ok: true, data: { subject: "u" } }); }
  };

  w.MediaLinkAPI = api;
  w.MediaLinkToken = function () { return ""; };
  w.MediaLink = { UIBase: "", MetaFetch: false };
  w.eval(APP_JS);
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  return { w: w, dom: dom, store: store };
}

function flush() {
  return new Promise(function (resolve) { setImmediate(resolve); });
}

async function settle(times) {
  for (let i = 0; i < (times || 3); i++) await flush();
}

function click(w, el) {
  el.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
}

function submit(w, formId) {
  w.document.getElementById(formId)
    .dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
}

function setVal(w, id, value) {
  const el = w.document.getElementById(id);
  el.value = value;
  el.dispatchEvent(new w.Event("input", { bubbles: true }));
}

function cards(w) {
  return w.document.getElementById("items").querySelectorAll(".item-card");
}

function cardTitles(w) {
  return Array.from(cards(w)).map(function (c) {
    return (c.querySelector(".card-body > h3") || {}).textContent;
  });
}

function cardTagChips(w) {
  return Array.from(w.document.querySelectorAll("#items .chip[data-tag]"))
    .map(function (c) { return c.getAttribute("data-tag"); });
}

const tests = [];
function test(name, fn) { tests.push([name, fn]); }

// 1. A create mutation refreshes the list AND the type bar.
test("create refreshes the list and the type bar", async function () {
  const store = newStore([item("a")], []);
  const { w } = boot("http://localhost/", store, {});
  await settle(2);

  const listBefore = w.__list;
  const statsBefore = w.__stats;

  // A stale search that saveCreate must clear before reloading.
  w.document.getElementById("f-q").value = "stale-query";
  w.document.getElementById("c-title").value = "New Book";
  w.document.getElementById("c-media-type").value = "book"; // book needs no URL
  submit(w, "create-form");
  await settle(3);

  assert.ok(w.__list > listBefore, "the item list was reloaded");
  assert.ok(w.__stats > statsBefore, "the type bar (stats) was reloaded");
  assert.strictEqual(w.document.getElementById("f-q").value, "", "the search input was cleared");
  assert.ok(cardTitles(w).indexOf("New Book") !== -1, "the created item shows up in the list");
});

// 2. THE KEY REGRESSION: a refresh requested while a list load is in flight is
//    queued, not dropped, and runs after the in-flight load completes.
test("a refresh during an in-flight load is queued then replayed", async function () {
  const store = newStore([item("a"), item("b"), item("c")], []);
  const { w } = boot("http://localhost/", store, { gateAppend: true });
  await settle(2);

  assert.strictEqual(cards(w).length, 3, "first page rendered");
  assert.strictEqual(w.__list, 1, "only the first page request so far");

  // Trigger a load-more page. This request stays in flight (gated).
  click(w, w.document.getElementById("load-more"));
  await settle(1);
  assert.strictEqual(w.__list, 2, "the append request went out");

  // While it is still in flight, delete item "a".
  const delBtn = w.document.querySelector('#items [data-action="delete"][data-id="a"]');
  assert.ok(delBtn, "delete button present for item a");
  click(w, delBtn);
  click(w, w.document.getElementById("delete-confirm"));
  await settle(1);

  // The list reload must NOT have fired yet (renderList would have dropped it
  // before the queue existed), and nothing was lost: __list is still 2.
  assert.strictEqual(w.__list, 2, "the queued list reload has not run yet");

  // Release the in-flight append. The funnel must now replay the queued reload.
  w.__pending();
  await settle(3);

  assert.strictEqual(w.__list, 3, "the queued reload ran after the in-flight load");
  assert.strictEqual(w.__listParams[1].cursor, "c1", "second request was the append page");
  assert.strictEqual(w.__listParams[2].cursor, "", "the replayed reload restarted at page one");
  assert.ok(cardTitles(w).indexOf("Item a") === -1, "the deleted item is gone from the list");
  assert.deepStrictEqual(store.deleted, ["a"], "delete hit the API once");
});

// 3. A tag rename updates the LIST CARD chips, not just the tags table.
test("tag rename refreshes the list card chips and the table", async function () {
  const store = newStore(
    [item("x", { tags: ["oldtag"] })],
    [{ id: "t1", name: "oldtag", item_count: 1 }]
  );
  const { w } = boot("http://localhost/", store, { withTagsTable: true });
  await settle(2);

  assert.deepStrictEqual(cardTagChips(w), ["oldtag"], "card starts with the old tag name");

  w.document.getElementById("tag-id").value = "t1";
  w.document.getElementById("tag-name").value = "newtag";
  submit(w, "tag-form");
  await settle(3);

  assert.deepStrictEqual(cardTagChips(w), ["newtag"], "list card chip follows the rename");
  assert.ok(w.document.getElementById("tags-body").textContent.indexOf("newtag") !== -1,
    "tags table also shows the new name");
});

// 4. A tag refresh on the list page (no #tags-body) must not throw, must still
//    reload the list, and must still refresh the cached tag names the editor
//    picker reads from.
test("tag refresh with no tags table does not throw", async function () {
  const store = newStore(
    [item("y", { url: "https://e.test/y", tag_ids: ["id-music"], tags: [] })],
    []
  );
  // Deliberately omit #tags-body: this is the list page, not the tags page.
  const { w } = boot("http://localhost/", store, { withTagsTable: false });
  await settle(2);

  const listBefore = w.__list;
  w.document.getElementById("tag-id").value = "";
  w.document.getElementById("tag-name").value = "music";
  submit(w, "tag-form"); // create branch -> refresh({tags:true})
  await settle(3);

  assert.ok(w.__list > listBefore, "the list was reloaded even without a tags table");

  // tagsList must now carry the new tag, so opening the editor shows its name
  // instead of the "?" placeholder a stale/empty cache produced.
  const editBtn = w.document.querySelector('#items [data-action="edit"][data-id="y"]');
  assert.ok(editBtn, "edit button present for item y");
  click(w, editBtn);
  await settle(1);
  const picker = w.document.getElementById("tag-picker-e").textContent;
  assert.ok(picker.indexOf("music") !== -1, "the editor tag picker reflects the fresh cache");
  assert.ok(picker.indexOf("?") === -1, "no stale '?' placeholder remains in the picker");
});

// 5. Deleting the item that is open on the detail page still returns to the list.
test("deleting from the detail page navigates home", async function () {
  const store = newStore([item("ghi")], []);
  const { w } = boot("http://localhost/item/ghi", store, { withDetailView: true });
  await settle(2);

  const detailDelete = w.document.querySelector('#item-view [data-action="delete"]');
  assert.ok(detailDelete, "detail page renders a delete button");
  click(w, detailDelete);
  click(w, w.document.getElementById("delete-confirm"));
  await settle(3);

  assert.deepStrictEqual(store.deleted, ["ghi"], "the item was deleted");
  assert.strictEqual(w.location.pathname, "/", "returned to the list after deleting from detail");
});

(async function () {
  console.log("refresh funnel behavioral tests:");
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log("  ok - " + name);
    } catch (e) {
      console.error("  FAIL - " + name);
      console.error(e);
      process.exitCode = 1;
    }
  }
  console.log("done.");
})().catch(function (err) {
  console.error(err);
  process.exitCode = 1;
});
