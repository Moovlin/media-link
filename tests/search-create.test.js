/* Behavioral tests for the search → create modal flow.
   Loads the real app.js in a jsdom DOM. Run with `npm run test:js`. */
"use strict";

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const { JSDOM } = require("jsdom");

const APP_JS = fs.readFileSync(path.join(__dirname, "..", "internal", "web", "web", "static", "js", "app.js"), "utf8");

const HTML = `<!DOCTYPE html><html><head><title>t</title></head><body>
  <div id="items"></div>
  <button id="load-more"></button>
  <form id="filter-form" class="filters" role="search">
    <div class="searchbar">
      <label class="search-field">
        <span class="visually-hidden">Search items</span>
        <input id="f-q" class="f-q" type="search" placeholder="Search title, URL, notes..." autocomplete="off">
      </label>
      <label class="field status-field">
        <span class="visually-hidden">Status</span>
        <select id="f-status">
          <option value="planned">Planned</option>
          <option value="in_progress">In progress</option>
          <option value="done">Done</option>
          <option value="archived">Archived</option>
          <option value="all">All statuses</option>
        </select>
      </label>
      <button id="f-toggle" class="btn filter-toggle" type="button" aria-expanded="false" aria-controls="filter-advanced">
        Filters
        <span id="f-count" class="filter-count" hidden>0</span>
      </button>
    </div>
    <div id="filter-advanced" class="filter-panel" role="group" aria-label="More filters" hidden>
      <label class="field">
        <span>Media type</span>
        <select id="f-type">
          <option value="">All media types</option>
        </select>
      </label>
      <div class="field">
        <span id="f-rating-label">Rating</span>
        <div class="rating" role="group" aria-labelledby="f-rating-label">
          <select id="f-min-rating" aria-label="Minimum rating">
            <option value="">Any</option>
            <option value="1">1</option>
            <option value="2">2</option>
            <option value="3">3</option>
            <option value="4">4</option>
            <option value="5">5</option>
          </select>
          <span class="rating-sep" aria-hidden="true">–</span>
          <select id="f-max-rating" aria-label="Maximum rating">
            <option value="">Any</option>
            <option value="1">1</option>
            <option value="2">2</option>
            <option value="3">3</option>
            <option value="4">4</option>
            <option value="5">5</option>
          </select>
        </div>
      </div>
      <label class="field">
        <span>Sort by</span>
        <select id="f-sort">
          <option value="created_at:desc">Newest first</option>
        </select>
      </label>
      <button id="f-clear" class="btn ghost" type="button">Clear filters</button>
    </div>
  </form>
  <div class="actions">
    <button id="new-item" class="btn primary">+ New item</button>
  </div>
  <div id="create-modal" class="modal-overlay" hidden>
    <div class="modal">
      <form id="create-form" class="modal-body" novalidate>
        <input id="c-title" type="text" placeholder="Title" required>
        <label class="field" id="c-url-field">
          <span class="visually-hidden">Link</span>
          <input id="c-url" type="url" placeholder="https://…" required>
        </label>
        <select id="c-media-type">
          <option value="book">book</option>
          <option value="movie">movie</option>
          <option value="tv_show">tv_show</option>
          <option value="article">article</option>
          <option value="other">other</option>
        </select>
        <select id="c-status">
          <option value="planned">planned</option>
          <option value="in_progress">in_progress</option>
          <option value="done">done</option>
          <option value="archived">archived</option>
        </select>
        <label class="field" id="c-rating-field" hidden>
          <span class="visually-hidden">Rating</span>
          <input id="c-rating" type="number" min="1" max="5" step="1" placeholder="rating">
        </label>
        <div id="c-tags" class="tags-picker"></div>
        <div id="c-suggestions" class="tag-suggestions" aria-label="Suggested tags"></div>
        <textarea id="c-notes"></textarea>
        <textarea id="c-description"></textarea>
        <textarea id="c-metadata"></textarea>
        <div class="modal-actions">
          <button type="submit" class="btn primary">Create</button>
          <button type="button" data-close="create-modal">Cancel</button>
        </div>
      </form>
    </div>
  </div>
  <div id="toast-container"></div>
</body></html>`;

const tests = [];
function test(name, fn) {
  tests.push([name, fn]);
}

function boot(items, metaFetch = true, fetchMetadata = true) {
  const dom = new JSDOM(HTML, { runScripts: "dangerously", url: "http://localhost/" });
  dom.window.setTimeout = function () { return 0; };
  var fetchCalls = [];
  dom.window.eval(
    "window.MediaLinkAPI = {" +
    "listItems: function (state) { window.__listCalls.push({ params: state }); return Promise.resolve({ ok: true, data: { items: " +
      JSON.stringify(items) + ", cursor: '' } }); }," +
    "fetchMetadata: " + (fetchMetadata ? "function (params) { window.__fetchCalls.push(params); return Promise.resolve({ ok: true, data: { title: 'Fetched Title', description: 'Fetched Desc' } }); }" : "undefined") +
    "};" +
    "window.MediaLinkToken = function () { return ''; };" +
    "window.MediaLink = { MetaFetch: " + metaFetch + " };" +
    "window.__listCalls = [];" +
    "window.__fetchCalls = [];" +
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
  return { w: dom.window, dom: dom };
}

function flush() {
  return new Promise(function (resolve) { setImmediate(resolve); });
}

function input(w, id, value) {
  var el = w.document.getElementById(id);
  el.value = value;
  el.dispatchEvent(new w.Event("input", { bubbles: true }));
}

function submit(w, formId) {
  var form = w.document.getElementById(formId);
  form.dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
}

test("1. Plain query → modal opens, title prefilled", async function () {
  const { w } = boot([]);
  await flush();
  const qInput = w.document.getElementById("f-q");
  qInput.value = "Dune";
  submit(w, "filter-form");
  await flush();
  await flush();
  assert.strictEqual(w.document.getElementById("create-modal").hidden, false, "modal should open");
  assert.strictEqual(w.document.getElementById("c-title").value, "Dune", "title should be prefilled");
  assert.strictEqual(w.document.getElementById("c-url").value, "", "url should be empty");
});

test("2. URL query → modal opens, URL prefilled, fetch initiated, title/description filled after resolve", async function () {
  const { w } = boot([]);
  await flush();
  const qInput = w.document.getElementById("f-q");
  qInput.value = "https://example.com/x";
  submit(w, "filter-form");
  await flush();
  await flush();
  assert.strictEqual(w.document.getElementById("create-modal").hidden, false, "modal should open");
  assert.strictEqual(w.document.getElementById("c-url").value, "https://example.com/x", "url should be prefilled");
  assert.strictEqual(w.__fetchCalls.length, 1, "fetch should be initiated");
  assert.strictEqual(w.document.getElementById("c-title").value, "Fetched Title", "title should be filled after resolve");
  assert.strictEqual(w.document.getElementById("c-description").value, "Fetched Desc", "description should be filled after resolve");
});

test("3. Domain-like query → normalized URL, fetch initiated", async function () {
  const { w } = boot([]);
  await flush();
  const qInput = w.document.getElementById("f-q");
  qInput.value = "example.com/x";
  submit(w, "filter-form");
  await flush();
  await flush();
  assert.strictEqual(w.document.getElementById("create-modal").hidden, false, "modal should open");
  assert.strictEqual(w.document.getElementById("c-url").value, "https://example.com/x", "url should be normalized");
  assert.strictEqual(w.__fetchCalls.length, 1, "fetch should be initiated");
});

test("4. Invalid scheme → title only, no fetch", async function () {
  const { w } = boot([]);
  await flush();
  const qInput = w.document.getElementById("f-q");
  qInput.value = "ftp://example.com/x";
  submit(w, "filter-form");
  await flush();
  await flush();
  assert.strictEqual(w.document.getElementById("create-modal").hidden, false, "modal should open");
  assert.strictEqual(w.document.getElementById("c-title").value, "ftp://example.com/x", "title should be prefilled");
  assert.strictEqual(w.document.getElementById("c-url").value, "", "url should be empty");
  assert.strictEqual(w.__fetchCalls.length, 0, "fetch should not be initiated");
});

test("5. Non-empty results → no modal", async function () {
  const { w } = boot([{ id: 1, title: "Dune" }]);
  await flush();
  const qInput = w.document.getElementById("f-q");
  qInput.value = "Dune";
  submit(w, "filter-form");
  await flush();
  await flush();
  assert.strictEqual(w.document.getElementById("create-modal").hidden, true, "modal should stay hidden");
});

test("6. Blank query → no modal", async function () {
  const { w } = boot([]);
  await flush();
  const qInput = w.document.getElementById("f-q");
  qInput.value = "";
  submit(w, "filter-form");
  await flush();
  await flush();
  assert.strictEqual(w.document.getElementById("create-modal").hidden, true, "modal should stay hidden");
});

test("7. Input-only → no modal", async function () {
  const { w } = boot([]);
  await flush();
  const qInput = w.document.getElementById("f-q");
  qInput.value = "Dune";
  qInput.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await flush();
  await flush();
  // simulate debounce
  w.setTimeout = function (fn, ms) { fn(); return 0; };
  // wait for debounce
  await flush();
  await flush();
  assert.strictEqual(w.document.getElementById("create-modal").hidden, true, "modal should stay hidden");
});

test("8. MetaFetch: false → URL prefilled, no fetch", async function () {
  const { w } = boot([], false);
  await flush();
  const qInput = w.document.getElementById("f-q");
  qInput.value = "https://example.com/x";
  submit(w, "filter-form");
  await flush();
  await flush();
  assert.strictEqual(w.document.getElementById("create-modal").hidden, false, "modal should open");
  assert.strictEqual(w.document.getElementById("c-url").value, "https://example.com/x", "url should be prefilled");
  assert.strictEqual(w.__fetchCalls.length, 0, "fetch should not be initiated");
});

(async function () {
  console.log("search-create behavioral tests:");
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
