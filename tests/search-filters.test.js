"use strict";

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const { JSDOM } = require("jsdom");

const APP_JS = fs.readFileSync(path.join(__dirname, "..", "internal", "web", "web", "static", "js", "app.js"), "utf8");

const HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Search Filters Test</title>
</head>
<body>
  <div id="items"></div>
  <form id="filter-form" class="filters" role="search">
    <div class="searchbar">
      <label class="search-field">
        <span class="visually-hidden">Search items</span>
        <svg class="search-icon" viewBox="0 0 20 20" aria-hidden="true" focusable="false">
          <circle cx="9" cy="9" r="6"></circle>
          <path d="m13.5 13.5 4 4"></path>
        </svg>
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
        <svg class="chevron" viewBox="0 0 12 8" aria-hidden="true" focusable="false">
          <path d="M1 1.5 6 6.5l5-5"></path>
        </svg>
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
          <option value="created_at:asc">Oldest first</option>
          <option value="updated_at:desc">Recently changed</option>
          <option value="title:asc">Title A–Z</option>
          <option value="title:desc">Title Z–A</option>
          <option value="rating:desc">Highest rated</option>
          <option value="rating:asc">Lowest rated</option>
        </select>
      </label>
      <button id="f-clear" class="btn ghost" type="button">Clear filters</button>
    </div>
  </form>
  <div class="actions">
    <button id="new-item" class="btn primary">+ New item</button>
  </div>
  <div id="toast-container"></div>
</body>
</html>`;

const tests = [];
function test(name, fn) {
  tests.push([name, fn]);
}

function boot(items, stats) {
  var dom = new JSDOM(HTML, { runScripts: "dangerously", url: "http://localhost/" });
  dom.window.setTimeout = function () { return 0; };
  dom.window.eval(
    "window.MediaLinkAPI = {" +
    "listItems: function () { window.__listCalls.push({ params: arguments[0] }); return Promise.resolve({ ok: true, data: { items: " +
      JSON.stringify(items) + ", cursor: '', has_more: false } }); }," +
    "stats: function () { return Promise.resolve(" + JSON.stringify(stats) + "); }," +
    "patchItem: function (id, body) { window.__patchCalls.push({ id: id, body: body }); return Promise.resolve({ ok: true, data: {} }); }" +
    "};" +
    "window.MediaLinkToken = function () { return ''; };" +
    "window.MediaLink = {};" +
    "window.__patchCalls = [];" +
    "window.__listCalls = [];" +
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
  return dom.window;
}

function flush() {
  return new Promise(function (resolve) { setImmediate(resolve); });
}

function click(node) {
  node.dispatchEvent(new node.ownerDocument.defaultView.Event("click", { bubbles: true }));
}

function lastCall(w) {
  return w.__listCalls[w.__listCalls.length - 1];
}

test("Default state", async function () {
  var w = boot([], { ok: true, data: { by_type: [] } });
  await flush();
  assert.strictEqual(w.document.getElementById("filter-advanced").hidden, true, "Panel hidden by default");
  assert.strictEqual(w.document.getElementById("f-toggle").getAttribute("aria-expanded"), "false", "Toggle expanded attribute is false");
  assert.strictEqual(w.document.getElementById("f-status").value, "planned", "Status select defaults to planned");
  assert.strictEqual(w.document.getElementById("f-count").hidden, true, "Filter badge stays hidden for the default status");
});

test("Default load filters by planned", async function () {
  var w = boot([], { ok: true, data: { by_type: [] } });
  await flush();
  assert.deepStrictEqual(Array.from(lastCall(w).params.statuses), ["planned"], "First list request filters by planned");
});

test("Toggle behavior", async function () {
  var w = boot([], { ok: true, data: { by_type: [] } });
  await flush();

  var toggle = w.document.getElementById("f-toggle");
  var panel = w.document.getElementById("filter-advanced");

  click(toggle);
  assert.strictEqual(panel.hidden, false, "Panel shows on click");
  assert.strictEqual(toggle.getAttribute("aria-expanded"), "true", "Toggle expanded attribute is true");

  // Escape closes an open panel and returns focus to the toggle.
  w.document.dispatchEvent(new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert.strictEqual(panel.hidden, true, "Escape closes panel");
  assert.strictEqual(w.document.activeElement === toggle, true, "Escape focuses toggle");

  click(toggle);
  assert.strictEqual(panel.hidden, false, "Panel reopens on click");
  click(toggle);
  assert.strictEqual(panel.hidden, true, "Panel hides on second click");
  assert.strictEqual(toggle.getAttribute("aria-expanded"), "false", "Toggle expanded attribute is false");
});

test("Status selection", async function () {
  var w = boot([], { ok: true, data: { by_type: [] } });
  await flush();

  var statusSel = w.document.getElementById("f-status");
  statusSel.value = "done";
  statusSel.dispatchEvent(new w.Event("change", { bubbles: true }));
  await flush();
  assert.deepStrictEqual(Array.from(lastCall(w).params.statuses), ["done"], "Status 'done' sent");

  statusSel.value = "all";
  statusSel.dispatchEvent(new w.Event("change", { bubbles: true }));
  await flush();
  assert.deepStrictEqual(Array.from(lastCall(w).params.statuses), [], "All statuses sends an empty status list");
});

test("Advanced filters regression", async function () {
  var w = boot([], { ok: true, data: { by_type: [] } });
  await flush();

  w.document.getElementById("f-type").value = "book";
  w.document.getElementById("f-min-rating").value = "4";
  w.document.getElementById("f-max-rating").value = "5";
  w.document.getElementById("f-sort").value = "title:asc";

  var form = w.document.getElementById("filter-form");
  form.dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
  await flush();

  var params = lastCall(w).params;
  assert.deepStrictEqual(Array.from(params.types), ["book"], "Type sent");
  assert.strictEqual(params.min_rating, "4", "min_rating sent correctly");
  assert.strictEqual(params.max_rating, "5", "max_rating sent correctly");
  assert.strictEqual(params.sort, "title", "Sort key sent");
  assert.strictEqual(params.order, "asc", "Order sent");
});

test("Inverted rating swap", async function () {
  var w = boot([], { ok: true, data: { by_type: [] } });
  await flush();

  w.document.getElementById("f-min-rating").value = "5";
  w.document.getElementById("f-max-rating").value = "2";
  w.document.getElementById("f-min-rating").dispatchEvent(new w.Event("change", { bubbles: true }));
  w.document.getElementById("f-max-rating").dispatchEvent(new w.Event("change", { bubbles: true }));

  var form = w.document.getElementById("filter-form");
  form.dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
  await flush();

  var params = lastCall(w).params;
  assert.strictEqual(params.min_rating, "2", "Swapped min_rating sent");
  assert.strictEqual(params.max_rating, "5", "Swapped max_rating sent");
});

test("Clear filters", async function () {
  var w = boot([], { ok: true, data: { by_type: [] } });
  await flush();

  w.document.getElementById("f-type").value = "book";
  w.document.getElementById("f-min-rating").value = "4";
  w.document.getElementById("f-min-rating").dispatchEvent(new w.Event("change", { bubbles: true }));

  w.document.getElementById("f-clear").click();
  await flush();

  assert.strictEqual(w.document.getElementById("f-type").value, "", "Type cleared");
  assert.strictEqual(w.document.getElementById("f-min-rating").value, "", "Min rating cleared");
  assert.strictEqual(w.document.getElementById("f-count").hidden, true, "Count hidden after clear");

  var params = lastCall(w).params;
  assert.deepStrictEqual(Array.from(params.types), [], "No type in call after clear");
  assert.deepStrictEqual(Array.from(params.statuses), ["planned"], "Clear returns to the planned default");
  assert.strictEqual(params.min_rating, "", "No min rating in call after clear");
  assert.strictEqual(params.max_rating, "", "No max rating in call after clear");
});

test("Badge behavior", async function () {
  var w = boot([], { ok: true, data: { by_type: [] } });
  await flush();

  var count = w.document.getElementById("f-count");
  assert.strictEqual(count.hidden, true, "Badge hidden at zero");

  w.document.getElementById("f-type").value = "book";
  w.document.getElementById("f-type").dispatchEvent(new w.Event("change", { bubbles: true }));
  await flush();

  assert.strictEqual(count.hidden, false, "Badge visible for type");
  assert.strictEqual(count.textContent, "1", "Badge shows 1");

  w.document.getElementById("f-min-rating").value = "4";
  w.document.getElementById("f-min-rating").dispatchEvent(new w.Event("change", { bubbles: true }));
  await flush();

  assert.strictEqual(count.textContent, "2", "Badge shows 2");
});

test("Submit prevention", async function () {
  var w = boot([], { ok: true, data: { by_type: [] } });
  await flush();

  w.__listCalls = [];
  var form = w.document.getElementById("filter-form");
  var event = new w.Event("submit", { bubbles: true, cancelable: true });
  form.dispatchEvent(event);

  assert.strictEqual(event.defaultPrevented, true, "Submit event was prevented");
  assert.strictEqual(w.__listCalls.length, 1, "One list call produced");
});

test("Discovered type update", async function () {
  var w = boot([], { ok: true, data: { by_type: [{ value: "course", count: 1 }] } });
  await flush();
  await flush();

  var options = Array.from(w.document.getElementById("f-type").options).map(function (o) { return o.value; });
  assert.ok(options.indexOf("course") !== -1, "course added to filter options");
});

test("Empty planned list mentions items with other statuses", async function () {
  var w = boot([], { ok: true, data: { by_type: [], by_status: [{ value: "done", count: 3 }] } });
  await flush();
  await flush();

  var msg = w.document.querySelector("#items .empty");
  assert.ok(msg, "Empty state rendered");
  assert.ok(msg.textContent.indexOf("All statuses") !== -1, "Empty state points at All statuses");
  assert.ok(msg.textContent.indexOf("other statuses") !== -1, "Empty state says other items exist");
  assert.strictEqual(msg.textContent.indexOf("Create your first one"), -1, "Empty state does not claim the user has no items");
});

test("Empty planned list for a user with no items", async function () {
  var w = boot([], { ok: true, data: { by_type: [], by_status: [{ value: "planned", count: 0 }] } });
  await flush();
  await flush();

  var msg = w.document.querySelector("#items .empty");
  assert.ok(msg, "Empty state rendered");
  assert.strictEqual(msg.textContent, "No items yet. Create your first one!", "Genuinely empty account keeps the create prompt");
});

test("Empty filtered list names the status filter", async function () {
  var w = boot([], { ok: true, data: { by_type: [], by_status: [{ value: "done", count: 3 }] } });
  await flush();
  await flush();

  var statusSel = w.document.getElementById("f-status");
  statusSel.value = "done";
  statusSel.dispatchEvent(new w.Event("change", { bubbles: true }));
  await flush();
  await flush();

  var msg = w.document.querySelector("#items .empty");
  assert.ok(msg, "Empty state rendered");
  assert.strictEqual(msg.textContent, "No items with this status.", "Status-filtered empty state names the filter");
});

(async function () {
  console.log("search-filters behavioral tests:");
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log("  ok - " + name);
    } catch (e) {
      console.error("  FAIL - " + name);
      console.error(e);
    }
  }
  console.log("done.");
})().catch(function (err) {
  console.error(err);
  process.exitCode = 1;
});
