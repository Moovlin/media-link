/* Behavioral test for the media type dropdown: it always shows the canonical
   base categories plus any extra type present in the database (from
   /api/v1/stats by_type). Loads the real app.js in a jsdom DOM. Run with
   `npm run test:js`. */
"use strict";

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const { JSDOM } = require("jsdom");

const APP_JS = fs.readFileSync(path.join(__dirname, "..", "internal", "web", "web", "static", "js", "app.js"), "utf8");

// Extra types and edge cases for the stats payload: an empty value, a
// duplicate and a non-string value should all be ignored.
const STATS_JSON = JSON.stringify({
  by_type: [
    { value: "book", count: 3 },
    { value: "course", count: 1 },
    { value: "", count: 2 },
    { value: "book", count: 99 },
    { value: 123, count: 5 },
    null,
  ],
});

const HTML = `<!DOCTYPE html><html><head><title>t</title></head><body>
  <div id="items"></div>
  <button id="new-item" class="btn">New item</button>
  <div id="create-modal" class="modal-overlay" hidden>
    <div class="modal">
      <form id="create-form" class="modal-body" novalidate>
        <input id="c-title" type="text" placeholder="Title" required>
        <input id="c-url" type="url" placeholder="https:…" required>
        <label class="field">
          <span class="visually-hidden">Media type</span>
          <select id="c-media-type">
            <option value="book">book</option>
            <option value="movie">movie</option>
            <option value="tv_show">tv_show</option>
            <option value="youtube_video">youtube_video</option>
            <option value="article">article</option>
            <option value="podcast">podcast</option>
            <option value="audio">audio</option>
            <option value="website">website</option>
            <option value="other">other</option>
          </select>
        </label>
        <select id="c-status">
          <option value="planned">planned</option>
          <option value="in_progress">in_progress</option>
          <option value="done">done</option>
          <option value="archived">archived</option>
        </select>
        <div class="modal-actions">
          <button type="submit" class="btn primary">Create</button>
          <button type="button" data-close="create-modal">Cancel</button>
        </div>
      </form>
    </div>
  </div>
  <div id="edit-modal" class="modal-overlay" hidden>
    <div class="modal">
      <form id="edit-form" class="modal-body">
        <input id="e-title" type="text" required>
        <label class="field" id="e-url-field">
          <span class="visually-hidden">Link</span>
          <input id="e-url" type="url" required>
        </label>
        <label class="field">
          <span class="visually-hidden">Media type</span>
          <select id="e-media-type">
            <option value="book">book</option>
            <option value="movie">movie</option>
            <option value="tv_show">tv_show</option>
            <option value="youtube_video">youtube_video</option>
            <option value="article">article</option>
            <option value="podcast">podcast</option>
            <option value="audio">audio</option>
            <option value="website">website</option>
            <option value="other">other</option>
            <option value="course">course</option>
          </select>
        </label>
        <select id="e-status">
          <option value="planned">planned</option>
          <option value="done">done</option>
        </select>
        <input id="e-rating" type="number">
        <div id="tag-picker-e" class="tags-picker"></div>
        <textarea id="e-notes"></textarea>
        <textarea id="e-description"></textarea>
        <textarea id="e-metadata"></textarea>
        <div class="modal-actions">
          <button type="submit" class="btn primary">Save</button>
          <button type="button" data-close="edit-modal">Cancel</button>
        </div>
      </form>
    </div>
  </div>
  <div id="toast-container"></div>
</body></html>`;

// The canonical base (nine) plus the single extra type discovered from stats.
var EXPECTED = ["book", "movie", "tv_show", "youtube_video", "article", "podcast", "audio", "website", "other", "course"];
var BASE_ONLY = EXPECTED.slice(0, 9);
var STATS_OK = { ok: true, data: { by_type: [ { value: "course", count: 1 } ] } };
var STATS_BAD = { ok: false, status: 401 };

function click(node) {
  node.dispatchEvent(new node.ownerDocument.defaultView.Event("click", { bubbles: true }));
}
function optionValues(sel) {
  return Array.from(sel.options).map(function (o) { return o.value; });
}
function flush() {
  return new Promise(function (resolve) { setImmediate(resolve); });
}

function boot(items, stats) {
  var dom = new JSDOM(HTML, { runScripts: "dangerously", url: "http://localhost/" });
  dom.window.setTimeout = function () { return 0; };
  dom.window.eval(
    "window.MediaLinkAPI = {" +
    "listItems: function () { return Promise.resolve({ ok: true, data: { items: " +
      JSON.stringify(items) + ", cursor: '', has_more: false } }); }," +
    "stats: function () { return Promise.resolve(" + JSON.stringify(stats) + "); }," +
    "patchItem: function (id, body) { window.__patchCalls.push({ id: id, body: body }); return Promise.resolve({ ok: true, data: {} }); }" +
    "};" +
    "window.MediaLinkToken = function () { return ''; };" +
    "window.MediaLink = {};" +
    "window.__patchCalls = [];" +
    "window.toast = function(msg, type) {" +
    "  const container = window.document.getElementById('toast-container');" +
    "  if (container) {" +
    "    const t = window.document.createElement('div');" +
    "    t.className = 'toast ' + type;" +
    "    t.textContent = msg;" +
    "    container.appendChild(t);" +
    "  }" +
    "};"
  );
  dom.window.eval(APP_JS);
  dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded"));
  return dom.window;
}

const tests = [];
function test(name, fn) {
  tests.push([name, fn]);
}

test("the create dropdown starts with the canonical base list", function () {
  var w = boot([{ id: "x1" }], STATS_OK);
  assert.deepStrictEqual(optionValues(w.document.getElementById("c-media-type")), BASE_ONLY);
});

test("loading stats appends extra types and drops edge cases", async function () {
  var w = boot([{ id: "x1" }], STATS_OK);
  await flush();
  var sel = w.document.getElementById("c-media-type");
  assert.deepStrictEqual(optionValues(sel), EXPECTED, "options: " + JSON.stringify(optionValues(sel)));
  assert.strictEqual(sel.options.length, EXPECTED.length, "no duplicates or empty/non-string values");
});

test("opening the create modal resets to 'other' but keeps the extra types", async function () {
  var w = boot([{ id: "x1" }], STATS_OK);
  await flush();
  click(w.document.getElementById("new-item"));
  assert.strictEqual(w.document.getElementById("create-modal").hidden, false, "modal opens");
  var sel = w.document.getElementById("c-media-type");
  assert.strictEqual(sel.value, "other", "defaults to other");
  assert.deepStrictEqual(optionValues(sel), EXPECTED, "extra types preserved");
});

test("editing an item with a non-base type preselects it without a temp option", async function () {
  var w = boot([{
    id: "x1",
    title: "A course",
    url: "https://example.com/course",
    media_type: "course",
    status: "planned",
    rating: null,
    tag_ids: [],
    thumbnail_url: "",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  }], STATS_OK);
  await flush();
  
  var items = w.document.getElementById("items");
  var btn = w.document.createElement("button");
  btn.setAttribute("data-action", "edit");
  btn.setAttribute("data-json", JSON.stringify({
    id: "x1",
    title: "A course",
    url: "https://example.com/course",
    media_type: "course",
    status: "planned",
    rating: null,
    tag_ids: [],
    thumbnail_url: "",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
  }));
  items.appendChild(btn);

  click(btn);
  await flush();
  var sel = w.document.getElementById("e-media-type");
  assert.strictEqual(sel.hidden, false, "edit modal opens");
  assert.strictEqual(sel.value, "course", "selects the item's type");
  assert.ok(optionValues(sel).indexOf("course") !== -1, "course is an option");
  assert.ok(optionValues(sel).indexOf("other (course)") === -1, "no temporary option injected");
});

test("editing a book hides the link field and saves with an empty URL", async function () {
  var w = boot([{
    id: "x2", title: "Dune", url: "", media_type: "book", status: "planned",
    rating: null, tag_ids: [], thumbnail_url: "", created_at: "", updated_at: "",
  }], STATS_OK);
  await flush();
  
  var items = w.document.getElementById("items");
  var btn = w.document.createElement("button");
  btn.setAttribute("data-action", "edit");
  btn.setAttribute("data-json", JSON.stringify({
    id: "x2",
    title: "Dune",
    url: "",
    media_type: "book",
    status: "planned",
    rating: null,
    tag_ids: [],
    thumbnail_url: "",
    created_at: "",
    updated_at: "",
  }));
  items.appendChild(btn);

  click(btn);
  await flush();
  var field = w.document.getElementById("e-url-field");
  var input = w.document.getElementById("e-url");
  assert.strictEqual(field.hidden, true, "link field hidden for a book");
  assert.strictEqual(input.disabled, true, "link input disabled for a book");
  w.document.getElementById("edit-form").dispatchEvent(
    new w.Event("submit", { bubbles: true, cancelable: true }));
  await flush();
  assert.ok(w.__patchCalls.length > 0, "patchItem called");
  assert.strictEqual(w.__patchCalls[w.__patchCalls.length - 1].body.url, "", "empty URL posted");
});

test("a failed stats response keeps the canonical base list", async function () {
  var w = boot([{ id: "x1" }], STATS_BAD);
  await flush();
  var sel = w.document.getElementById("c-media-type");
  assert.strictEqual(sel.options.length, 9, "only the base list remains");
  assert.deepStrictEqual(optionValues(sel), BASE_ONLY);
});

test("no stats handler keeps the canonical base list", function () {
  var dom = new JSDOM(HTML, { runScripts: "dangerously", url: "http://localhost/" });
  dom.window.setTimeout = function () { return 0; };
  dom.window.eval(
    "window.MediaLinkAPI = {" +
    "listItems: function () { return Promise.resolve({ ok: true, data: { items: [], cursor: '' } }); }" +
    "};" +
    "window.MediaLinkToken = function () { return ''; };" +
    "window.MediaLink = {};" +
    "window.toast = function() {};"
  );
  dom.window.eval(APP_JS);
  dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded"));
  var sel = dom.window.document.getElementById("c-media-type");
  assert.strictEqual(sel.options.length, 9, "base list when stats is unavailable");
});

(async function () {
  console.log("media-types behavioral tests:");
  for (const [name, fn] of tests) {
    await fn();
    console.log("  ok - " + name);
  }
  console.log("done.");
})().catch(function (err) {
  console.error(err);
  process.exitCode = 1;
});