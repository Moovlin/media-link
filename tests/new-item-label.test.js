/* Behavioral tests for the search-aware "New item" button label.
   Loads the real app.js in a jsdom DOM. Run with `npm run test:js`. */
"use strict";

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const { JSDOM } = require("jsdom");

const APP_JS = fs.readFileSync(path.join(__dirname, "..", "internal", "web", "web", "static", "js", "app.js"), "utf8");

const HTML = `<!DOCTYPE html><html><head><title>t</title></head><body>
  <form id="filter-form" class="filters" role="search">
    <input id="f-q" type="search">
    <select id="f-status"><option value="planned">Planned</option><option value="in_progress">In progress</option><option value="done">Done</option><option value="archived">Archived</option><option value="all">All statuses</option></select>
    <button id="f-toggle" type="button" aria-expanded="false">Filters</button>
    <span id="f-count" hidden>0</span>
    <div id="filter-advanced" hidden>
      <select id="f-type"><option value="">All media types</option></select>
      <select id="f-min-rating"><option value="">Any</option></select>
      <select id="f-max-rating"><option value="">Any</option></select>
      <select id="f-sort"><option value="created_at:desc">Newest first</option></select>
      <button id="f-clear" type="button">Clear filters</button>
    </div>
  </form>
  <button id="new-item" class="btn primary">+ New item</button>
  <div id="items"></div>
  <button id="load-more"></button>
  <div id="create-modal" class="modal-overlay" hidden>
    <form id="create-form" novalidate>
      <input id="c-title" type="text">
      <label id="c-url-field"><input id="c-url" type="url"></label>
      <select id="c-media-type"><option value="book">book</option><option value="other">other</option></select>
      <select id="c-status"><option value="planned">planned</option></select>
      <label id="c-rating-field" hidden><input id="c-rating" type="number"></label>
      <div id="c-tags" class="tags-picker"></div>
      <div id="c-suggestions" class="tag-suggestions" aria-label="Suggested tags"></div>
      <textarea id="c-notes"></textarea>
      <textarea id="c-description"></textarea><textarea id="c-metadata"></textarea>
    </form>
  </div>
</body></html>`;

const tests = [];
function test(name, fn) { tests.push([name, fn]); }

function boot(items, opts) {
  opts = opts || {};
  const dom = new JSDOM(HTML, { runScripts: "dangerously", url: "http://localhost/" });
  dom.window.setTimeout = function () { return 0; }; // disable the search debounce
  dom.window.eval(
    "window.MediaLink = { MetaFetch: " + (opts.metaFetch !== false) + " };" +
    "window.MediaLinkToken = function () { return ''; };" +
    "window.__fetchCalls = [];" +
    "window.__resolvers = {};" +
    "window.MediaLinkAPI = {" +
    "  listItems: function () { return Promise.resolve({ ok: true, data: { items: " +
      JSON.stringify(items || []) + ", cursor: '' } }); }," +
    "  stats: function () { return Promise.resolve({ ok: true, data: { by_type: [] } }); }," +
    "  fetchMetadata: function (params) {" +
    "    window.__fetchCalls.push(params);" +
    (opts.deferred
      ? "    return new Promise(function (resolve) { window.__resolvers[params.url] = resolve; });"
      : "    return Promise.resolve({ ok: true, data: { title: 'Fetched Page Title' } });") +
    "  }" +
    "};" +
    "window.toast = function () {};"
  );
  dom.window.eval(APP_JS);
  dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded"));
  return dom.window;
}

function flush() { return new Promise(function (resolve) { setImmediate(resolve); }); }

function search(w, query) {
  const input = w.document.getElementById("f-q");
  input.value = query;
  input.dispatchEvent(new w.Event("search", { bubbles: true }));
  return flush();
}

function label(w) { return w.document.getElementById("new-item").textContent; }

test("default label is unchanged with no search", async function () {
  const w = boot([]);
  await flush();
  assert.strictEqual(label(w), "+ New item");
});

test("empty results with a plain query show Create <query>", async function () {
  const w = boot([]);
  await flush();
  await search(w, "Dune");
  assert.strictEqual(label(w), "Create Dune");
  assert.strictEqual(w.document.getElementById("create-modal").hidden, true);
});

test("label is capped at 35 characters", async function () {
  const w = boot([]);
  await flush();
  await search(w, "A".repeat(60));
  assert.ok(label(w).length <= 35, "label must be at most 35 chars, got " + label(w).length);
  assert.ok(label(w).startsWith("Create "));
  assert.ok(label(w).endsWith("\u2026"));
});

test("URL queries use the fetched title and fetch only once", async function () {
  const w = boot([]);
  await flush();
  await search(w, "https://example.com/x");
  await flush();
  assert.strictEqual(w.__fetchCalls.length, 1);
  assert.strictEqual(label(w), "Create Fetched Page Title");
});

test("non-empty results restore the default label", async function () {
  const w = boot([{ id: "1", title: "Dune" }]);
  await flush();
  await search(w, "Dune");
  assert.strictEqual(label(w), "+ New item");
});

test("a stale title response cannot overwrite the current label", async function () {
  const w = boot([], { deferred: true });
  await flush();
  await search(w, "https://example.com/old");
  await search(w, "https://example.com/new");
  assert.strictEqual(label(w), "Create https://example.com/new");

  w.__resolvers["https://example.com/old"]({ ok: true, data: { title: "Old Title" } });
  await flush();
  assert.strictEqual(label(w), "Create https://example.com/new");

  w.__resolvers["https://example.com/new"]({ ok: true, data: { title: "New Title" } });
  await flush();
  assert.strictEqual(label(w), "Create New Title");
});

test("clicking the Create button prefills from the search query", async function () {
  const w = boot([]);
  await flush();
  await search(w, "Dune");
  w.document.getElementById("new-item").dispatchEvent(new w.Event("click", { bubbles: true }));
  assert.strictEqual(w.document.getElementById("create-modal").hidden, false);
  assert.strictEqual(w.document.getElementById("c-title").value, "Dune");
});

(async function () {
  console.log("new item label behavioral tests:");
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
