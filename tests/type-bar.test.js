/* Behavioral test for the media-type composition bar. Loads the real app.js in a
   jsdom DOM. Run with `npm run test:js`. */
"use strict";

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const { JSDOM } = require("jsdom");

const APP_JS = fs.readFileSync(path.join(__dirname, "..", "internal", "web", "web", "static", "js", "app.js"), "utf8");

function flush() {
  return new Promise(function (resolve) { setImmediate(resolve); });
}

function click(node) {
  node.dispatchEvent(new node.ownerDocument.defaultView.Event("click", { bubbles: true }));
}

const STATS = { ok: true, data: { by_type: [{ value: "book", count: 3 }, { value: "movie", count: 1 }] } };
const EMPTY = { ok: true, data: { by_type: [] } };

function boot(stats, withUnknown) {
  const s = withUnknown ? { ok: true, data: { by_type: [{ value: "book", count: 3 }, { value: "zzz_unknown", count: 1 }] } } : stats;
  const html = `<!DOCTYPE html><html><head><title>t</title></head><body>
    <div id="items"></div>
    <section id="type-bar-section" class="type-bar-section" aria-label="Media type distribution">
      <div id="type-bar" class="type-bar" role="img" aria-label="Distribution of items by media type"></div>
      <div id="type-bar-legend" class="type-bar-legend"></div>
    </section>
    <input id="f-q" type="search">
    <select id="f-status"><option value="planned">Planned</option><option value="in_progress">In progress</option><option value="done">Done</option><option value="archived">Archived</option><option value="all">All statuses</option></select>
    <select id="f-type"><option value="">All media types</option></select>
    <select id="f-min-rating"></select>
    <select id="f-max-rating"></select>
    <select id="f-sort"><option value="created_at:desc">x</option></select>
    <div id="toast-container"></div>
  </body></html>`;
  const dom = new JSDOM(html, { runScripts: "dangerously", url: "http://localhost/" });
  dom.window.setTimeout = function () { return 0; };
  let listCalls = 0;
  dom.window.eval(
    "window.MediaLinkAPI = {" +
    "listItems: function () { window.__listCalls = (window.__listCalls||0)+1; return Promise.resolve({ ok: true, data: { items: [], cursor: '' } }); }," +
    "stats: function () { return Promise.resolve(" + JSON.stringify(s) + "); }" +
    "};" +
    "window.MediaLinkToken = function () { return ''; };" +
    "window.MediaLink = {};" +
    "window.__listCalls = 0;" +
    "window.toast = function() {};"
  );
  dom.window.eval(APP_JS);
  dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded"));
  return dom.window;
}

const tests = [];
function test(name, fn) { tests.push([name, fn]); }

test("bar has 2 segments for two types", async function () {
  const w = boot(STATS);
  await flush(); await flush();
  const segs = w.document.querySelectorAll("#type-bar .type-bar-seg");
  assert.strictEqual(segs.length, 2);
});

test("segment widths are 75.00% and 25.00%", async function () {
  const w = boot(STATS);
  await flush(); await flush();
  const segs = w.document.querySelectorAll("#type-bar .type-bar-seg");
  assert.ok(segs[0].getAttribute("style").indexOf("75.00%") !== -1);
  assert.ok(segs[1].getAttribute("style").indexOf("25.00%") !== -1);
});

test("segment data-type values", async function () {
  const w = boot(STATS);
  await flush(); await flush();
  const segs = w.document.querySelectorAll("#type-bar .type-bar-seg");
  assert.strictEqual(segs[0].getAttribute("data-type"), "book");
  assert.strictEqual(segs[1].getAttribute("data-type"), "movie");
});

test("segment background equals constant color", async function () {
  const w = boot(STATS);
  await flush(); await flush();
  const segs = w.document.querySelectorAll("#type-bar .type-bar-seg");
  assert.ok(segs[0].getAttribute("style").indexOf(w.MEDIA_TYPE_COLORS.book) !== -1);
  assert.ok(segs[1].getAttribute("style").indexOf(w.MEDIA_TYPE_COLORS.movie) !== -1);
});

test("legend contains counts", async function () {
  const w = boot(STATS);
  await flush(); await flush();
  const legend = w.document.getElementById("type-bar-legend").textContent;
  assert.ok(legend.indexOf("3") !== -1);
  assert.ok(legend.indexOf("1") !== -1);
});

test("empty stats: no segments", async function () {
  const w = boot(EMPTY);
  await flush(); await flush();
  const segs = w.document.querySelectorAll("#type-bar .type-bar-seg");
  assert.strictEqual(segs.length, 0);
});

test("unknown type gets a fallback color", async function () {
  const w = boot(null, true);
  await flush(); await flush();
  const color = w.colorForMediaType("zzz_unknown");
  assert.ok(color && color.length > 0);
  const segs = w.document.querySelectorAll("#type-bar .type-bar-seg");
  // second segment unknown
  assert.ok(segs[1].style.background && segs[1].style.background.length > 0);
});

test("clicking a segment sets #f-type and triggers list call", async function () {
  const w = boot(STATS);
  await flush(); await flush();
  const before = w.__listCalls;
  const seg = w.document.querySelector('#type-bar .type-bar-seg[data-type="movie"]');
  click(seg);
  await flush(); await flush();
  assert.strictEqual(w.document.getElementById("f-type").value, "movie");
  assert.ok(w.__listCalls > before, "listItems called");
});

test("clicking the active segment clears the filter", async function () {
  const w = boot(STATS);
  await flush(); await flush();
  const seg = w.document.querySelector('#type-bar .type-bar-seg[data-type="movie"]');
  click(seg);
  await flush(); await flush();
  assert.strictEqual(w.document.getElementById("f-type").value, "movie");
  assert.strictEqual(seg.getAttribute("aria-pressed"), "true");

  click(seg);
  await flush(); await flush();
  assert.strictEqual(w.document.getElementById("f-type").value, "");
  assert.strictEqual(seg.getAttribute("aria-pressed"), "false");
});

test("clicking the active legend entry clears the filter", async function () {
  const w = boot(STATS);
  await flush(); await flush();
  const item = w.document.querySelector('#type-bar-legend .type-bar-legend-item[data-type="book"]');
  click(item);
  await flush(); await flush();
  assert.strictEqual(w.document.getElementById("f-type").value, "book");
  assert.strictEqual(item.getAttribute("aria-pressed"), "true");

  click(item);
  await flush(); await flush();
  assert.strictEqual(w.document.getElementById("f-type").value, "");
  assert.strictEqual(item.getAttribute("aria-pressed"), "false");
});

(async function () {
  console.log("type-bar behavioral tests:");
  for (const [name, fn] of tests) {
    await fn();
    console.log("  ok - " + name);
  }
  console.log("done.");
})().catch(function (err) {
  console.error(err);
  process.exitCode = 1;
});