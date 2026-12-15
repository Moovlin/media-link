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
  // stats may be a fixed response object (the original form) or a function
  // taking the filter object the client passes to MediaLinkAPI.stats.
  let statsImpl;
  if (typeof stats === "function") {
    statsImpl = stats;
  } else {
    const s = withUnknown ? { ok: true, data: { by_type: [{ value: "book", count: 3 }, { value: "zzz_unknown", count: 1 }] } } : stats;
    statsImpl = function () { return Promise.resolve(s); };
  }
  const ratingOptions = '<option value="">Any</option>' +
    [1, 2, 3, 4, 5].map(function (n) { return '<option value="' + n + '">' + n + '</option>'; }).join("");
  const html = `<!DOCTYPE html><html><head><title>t</title></head><body>
    <div id="items"></div>
    <section id="type-bar-section" class="type-bar-section" aria-label="Media type distribution">
      <div id="type-bar" class="type-bar" role="img" aria-label="Distribution of items by media type"></div>
      <div id="type-bar-legend" class="type-bar-legend"></div>
      <p id="type-bar-empty" class="type-bar-empty" hidden></p>
    </section>
    <form id="filter-form">
      <input id="f-q" type="search">
      <select id="f-status"><option value="planned">Planned</option><option value="in_progress">In progress</option><option value="done">Done</option><option value="archived">Archived</option><option value="all">All statuses</option></select>
      <select id="f-type"><option value="">All media types</option><option value="book">book</option><option value="movie">movie</option><option value="article">article</option></select>
      <select id="f-min-rating">${ratingOptions}</select>
      <select id="f-max-rating">${ratingOptions}</select>
      <select id="f-sort"><option value="created_at:desc">x</option></select>
      <button id="f-toggle" type="button">Filters <span id="f-count" hidden>0</span></button>
      <div id="f-tag-filter" hidden></div>
      <div id="f-type-filter" hidden></div>
    </form>
    <div id="toast-container"></div>
  </body></html>`;
  const dom = new JSDOM(html, { runScripts: "dangerously", url: "http://localhost/" });
  // Timers are collected rather than run automatically, so the original
  // regression tests never see debounced work happen behind their back. Tests
  // that exercise the filter-driven bar call __runTimers (via settle(w)).
  let timers = [];
  let timerSeq = 0;
  dom.window.setTimeout = function (fn) {
    const id = ++timerSeq;
    timers.push({ id: id, fn: fn });
    return id;
  };
  dom.window.clearTimeout = function (id) {
    timers = timers.filter(function (t) { return t.id !== id; });
  };
  dom.window.__runTimers = function () {
    const due = timers;
    timers = [];
    due.forEach(function (t) { t.fn(); });
  };
  dom.window.__statsHandler = statsImpl;
  dom.window.eval(
    "window.MediaLinkAPI = {" +
    "listItems: function (params) { window.__listCalls = (window.__listCalls||0)+1; window.__lastListParams = params; return Promise.resolve({ ok: true, data: { items: [], cursor: '', has_more: false } }); }," +
    "stats: function (filters) { window.__statsCalls.push(filters || {}); return window.__statsHandler(filters); }" +
    "};" +
    "window.MediaLinkToken = function () { return ''; };" +
    "window.MediaLink = {};" +
    "window.__listCalls = 0;" +
    "window.__statsCalls = [];" +
    "window.toast = function() {};"
  );
  dom.window.eval(APP_JS);
  dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded"));
  return dom.window;
}

async function settle(w) {
  for (let i = 0; i < 4; i++) {
    await flush();
    if (w && typeof w.__runTimers === "function") w.__runTimers();
  }
  await flush();
  await flush();
}

// filterValues reads a filter value sent to stats regardless of whether the
// client used the singular wire name or the plural internal name, and joins
// arrays so assertions can look for a value inside it.
function filterValues(call, keys) {
  for (const key of keys) {
    if (!call || call[key] === undefined || call[key] === null) continue;
    const value = call[key];
    if (Array.isArray(value)) {
      if (value.length) return value.join(",");
    } else if (String(value) !== "") {
      return String(value);
    }
  }
  return "";
}

function lastStatsCall(w) {
  const calls = w.__statsCalls || [];
  return calls.length ? calls[calls.length - 1] : null;
}

function setFilter(w, id, value) {
  const el = w.document.getElementById(id);
  el.value = value;
  el.dispatchEvent(new w.Event("change", { bubbles: true }));
}

function setSearch(w, value) {
  const el = w.document.getElementById("f-q");
  el.value = value;
  // app.js listens for "search" (the native clear event) and fires
  // applyFilters directly; the debounced "input" path relies on setTimeout,
  // which the jsdom harness stubs out.
  el.dispatchEvent(new w.Event("search", { bubbles: true }));
}

function clickTagChip(w, name) {
  const chip = w.document.createElement("span");
  chip.className = "chip";
  chip.setAttribute("data-tag", name);
  chip.textContent = name;
  w.document.getElementById("items").appendChild(chip);
  click(chip);
}

function legendCount(w, type) {
  const item = w.document.querySelector('#type-bar-legend .type-bar-legend-item[data-type="' + type + '"]');
  if (!item) return null;
  const count = item.querySelector(".count");
  return count ? count.textContent.trim() : item.textContent.trim();
}

function segmentWidths(w) {
  return Array.from(w.document.querySelectorAll("#type-bar .type-bar-seg")).map(function (seg) {
    const m = /width:\s*([0-9.]+)%/.exec(seg.getAttribute("style") || "");
    return m ? parseFloat(m[1]) : 0;
  });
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

test("bar counts follow the status filter", async function () {
  const w = boot(function (filters) {
    const status = filterValues(filters, ["statuses", "status"]);
    if (status.indexOf("done") !== -1) {
      return Promise.resolve({ ok: true, data: { by_type: [{ value: "book", count: 1 }], by_status: [{ value: "done", count: 1 }] } });
    }
    return Promise.resolve(STATS);
  });
  await settle(w);
  assert.strictEqual(legendCount(w, "book"), "3");

  setFilter(w, "f-status", "done");
  await settle(w);

  const call = lastStatsCall(w);
  assert.ok(call, "stats was called");
  assert.ok(filterValues(call, ["statuses", "status"]).indexOf("done") !== -1, "stats call carried the status filter: " + JSON.stringify(call));

  // The rendered counts come from the filtered response, not the initial one.
  assert.strictEqual(legendCount(w, "book"), "1");
  const counts = Array.from(w.document.querySelectorAll("#type-bar-legend .type-bar-legend-item .count"))
    .map(function (el) { return el.textContent.trim(); });
  assert.ok(counts.indexOf("3") === -1, "unfiltered count 3 must not remain on the bar: " + counts.join(","));
});

test("every filter is sent to stats", async function () {
  const cases = [
    {
      name: "status",
      apply: function (w) { setFilter(w, "f-status", "done"); },
      check: function (call) {
        assert.ok(filterValues(call, ["statuses", "status"]).indexOf("done") !== -1, "status filter in " + JSON.stringify(call));
      },
    },
    {
      name: "media type",
      apply: function (w) { setFilter(w, "f-type", "book"); },
      check: function (call) {
        assert.ok(filterValues(call, ["types", "type"]).indexOf("book") !== -1, "type filter in " + JSON.stringify(call));
      },
    },
    {
      name: "tag",
      apply: function (w) { clickTagChip(w, "work"); },
      check: function (call) {
        assert.ok(filterValues(call, ["tags", "tag"]).indexOf("work") !== -1, "tag filter in " + JSON.stringify(call));
      },
    },
    {
      name: "rating range",
      apply: function (w) {
        const min = w.document.getElementById("f-min-rating");
        const max = w.document.getElementById("f-max-rating");
        min.value = "4";
        max.value = "5";
        min.dispatchEvent(new w.Event("change", { bubbles: true }));
      },
      check: function (call) {
        assert.strictEqual(String(call.min_rating), "4", "min_rating in " + JSON.stringify(call));
        assert.strictEqual(String(call.max_rating), "5", "max_rating in " + JSON.stringify(call));
      },
    },
    {
      name: "search query",
      apply: function (w) { setSearch(w, "dune"); },
      check: function (call) {
        assert.ok(filterValues(call, ["q", "query"]).indexOf("dune") !== -1, "q filter in " + JSON.stringify(call));
      },
    },
  ];

  for (const tc of cases) {
    const w = boot(STATS);
    await settle(w);
    const before = w.__statsCalls.length;

    tc.apply(w);
    await settle(w);

    assert.ok(w.__statsCalls.length > before, tc.name + ": stats was re-requested after the filter changed");
    tc.check(lastStatsCall(w));
  }
});

test("type filter leaves the other types out of the bar entirely", async function () {
  const w = boot(function (filters) {
    const types = filterValues(filters, ["types", "type"]);
    if (types.indexOf("book") !== -1) {
      return Promise.resolve({ ok: true, data: { by_type: [{ value: "book", count: 2 }, { value: "movie", count: 0 }] } });
    }
    return Promise.resolve(STATS);
  });
  await settle(w);

  setFilter(w, "f-type", "book");
  await settle(w);

  assert.ok(filterValues(lastStatsCall(w), ["types", "type"]).indexOf("book") !== -1);
  assert.strictEqual(legendCount(w, "book"), "2", "the selected type is listed with its count");

  // A type with no items under the active filters is not named at all: it has
  // no width in the strip and no line in the legend.
  assert.strictEqual(legendCount(w, "movie"), null, "a zero-count type is not listed in the legend");
  const movie = w.document.querySelector('#type-bar-section [data-type="movie"]');
  assert.strictEqual(movie, null, "a zero-count type is not rendered in the bar section");
});

test("a zero-count type is left out of the legend", async function () {
  const w = boot({
    ok: true,
    data: {
      by_type: [
        { value: "book", count: 3 },
        { value: "movie", count: 1 },
        { value: "article", count: 0 },
      ],
    },
  });
  await settle(w);

  assert.strictEqual(legendCount(w, "book"), "3");
  assert.strictEqual(legendCount(w, "movie"), "1");
  assert.strictEqual(legendCount(w, "article"), null, "the zero-count type has no legend line");

  const legendTypes = Array.from(w.document.querySelectorAll("#type-bar-legend .type-bar-legend-item"))
    .map(function (item) { return item.getAttribute("data-type"); });
  assert.ok(legendTypes.indexOf("article") === -1, "legend types: " + legendTypes.join(","));
});

test("an empty filtered set shows a note instead of an empty bar", async function () {
  const w = boot({
    ok: true,
    data: {
      by_type: [
        { value: "book", count: 0 },
        { value: "movie", count: 0 },
      ],
    },
  });
  await settle(w);

  const note = w.document.getElementById("type-bar-empty");
  assert.ok(note, "the note element exists");
  assert.strictEqual(note.hidden, false, "the note is shown when nothing matches");
  assert.ok(note.textContent.trim().length > 0, "the note has text: " + note.textContent);
  assert.strictEqual(w.document.querySelectorAll("#type-bar .type-bar-seg").length, 0, "no segments");
  assert.strictEqual(w.document.querySelectorAll("#type-bar-legend .type-bar-legend-item").length, 0, "no legend entries");
});

test("the note is hidden once items match again", async function () {
  const w = boot(function (filters) {
    const status = filterValues(filters, ["statuses", "status"]);
    if (status.indexOf("done") !== -1) {
      return Promise.resolve({ ok: true, data: { by_type: [{ value: "book", count: 4 }] } });
    }
    return Promise.resolve({ ok: true, data: { by_type: [{ value: "book", count: 0 }] } });
  });
  await settle(w);

  const note = w.document.getElementById("type-bar-empty");
  assert.strictEqual(note.hidden, false, "shown while nothing matches");

  setFilter(w, "f-status", "done");
  await settle(w);

  assert.strictEqual(note.hidden, true, "hidden once items match");
  assert.strictEqual(legendCount(w, "book"), "4");
});

test("segment widths sum to 100% when the last bucket has count 0", async function () {
  const w = boot({
    ok: true,
    data: {
      by_type: [
        { value: "book", count: 3 },
        { value: "movie", count: 1 },
        { value: "article", count: 0 },
      ],
    },
  });
  await settle(w);

  const widths = segmentWidths(w);
  assert.ok(widths.length >= 2, "segments rendered: " + widths.join(","));
  const sum = widths.reduce(function (a, b) { return a + b; }, 0);
  assert.ok(Math.abs(sum - 100) <= 0.5, "segment widths sum to " + sum + "%, want 100%: " + widths.join(","));
});

test("a failed stats request does not blank the bar", async function () {
  let fail = false;
  const w = boot(function () {
    if (fail) return Promise.reject(new Error("stats unavailable"));
    return Promise.resolve(STATS);
  });
  await settle(w);
  assert.strictEqual(w.document.querySelectorAll("#type-bar .type-bar-seg").length, 2);

  fail = true;
  setFilter(w, "f-status", "done");
  await settle(w);

  assert.strictEqual(w.document.querySelectorAll("#type-bar .type-bar-seg").length, 2, "previous bar survives a failed stats request");
  assert.strictEqual(legendCount(w, "book"), "3");
  assert.strictEqual(legendCount(w, "movie"), "1");
});

test("bar keeps previous numbers while a stats request is in flight", async function () {
  let hold = false;
  const resolvers = [];
  const w = boot(function () {
    if (!hold) return Promise.resolve(STATS);
    return new Promise(function (resolve) { resolvers.push(resolve); });
  });
  await settle(w);
  assert.strictEqual(legendCount(w, "book"), "3");

  hold = true;
  setFilter(w, "f-status", "done");
  await settle(w);

  assert.ok(resolvers.length > 0, "stats request is in flight");
  assert.strictEqual(w.document.querySelectorAll("#type-bar .type-bar-seg").length, 2, "bar is not blanked while loading");
  assert.strictEqual(legendCount(w, "book"), "3", "previous count stays while loading");
  assert.strictEqual(legendCount(w, "movie"), "1", "previous count stays while loading");

  resolvers.forEach(function (resolve) {
    resolve({ ok: true, data: { by_type: [{ value: "book", count: 1 }] } });
  });
  await settle(w);
  assert.strictEqual(legendCount(w, "book"), "1", "bar updates once the response arrives");
});

test("an empty library note does not blame the filters", async function () {
  const w = boot(function (filters) {
    if (!filters) {
      return Promise.resolve({
        ok: true,
        data: {
          by_type: [],
          by_status: [{ value: "planned", count: 0 }, { value: "done", count: 0 }],
        },
      });
    }
    return Promise.resolve({ ok: true, data: { by_type: [] } });
  });
  await settle(w);

  const note = w.document.getElementById("type-bar-empty");
  assert.strictEqual(note.hidden, false, "the note is shown");
  assert.ok(/no items yet/i.test(note.textContent), "note says the library is empty: " + note.textContent);
  assert.ok(!/filter/i.test(note.textContent), "empty library note must not blame filters: " + note.textContent);
});

test("a filtered-out library note blames the filters", async function () {
  const w = boot(function (filters) {
    if (!filters) {
      return Promise.resolve({
        ok: true,
        data: {
          by_type: [{ value: "book", count: 2 }],
          by_status: [{ value: "planned", count: 2 }],
        },
      });
    }
    const status = filterValues(filters, ["statuses", "status"]);
    if (status.indexOf("done") !== -1) {
      return Promise.resolve({ ok: true, data: { by_type: [] } });
    }
    return Promise.resolve({ ok: true, data: { by_type: [{ value: "book", count: 2 }] } });
  });
  await settle(w);
  assert.strictEqual(w.document.getElementById("type-bar-empty").hidden, true, "no note while items match");

  setFilter(w, "f-status", "done");
  await settle(w);

  const note = w.document.getElementById("type-bar-empty");
  assert.strictEqual(note.hidden, false, "the note is shown");
  assert.strictEqual(note.textContent.trim(), "No items match the current filters.");
});

test("the note stays neutral until the unfiltered counts land, then corrects itself", async function () {
  let resolveUnfiltered;
  let unfilteredCalls = 0;
  const w = boot(function (filters) {
    if (!filters) {
      unfilteredCalls += 1;
      return new Promise(function (resolve) { resolveUnfiltered = resolve; });
    }
    return Promise.resolve({ ok: true, data: { by_type: [] } });
  });
  await settle(w);

  const note = w.document.getElementById("type-bar-empty");
  assert.strictEqual(note.hidden, false, "the note is shown");
  const neutral = note.textContent.trim();
  assert.ok(neutral.length > 0, "neutral note has text");
  assert.ok(!/no items yet/i.test(neutral), "statusCounts === null must not claim the library is empty: " + neutral);
  assert.ok(!/filter/i.test(neutral), "statusCounts === null must not blame the filters: " + neutral);

  assert.strictEqual(unfilteredCalls, 1, "the unfiltered stats request was made");
  resolveUnfiltered({
    ok: true,
    data: {
      by_type: [],
      by_status: [{ value: "planned", count: 0 }],
    },
  });
  await settle(w);
  assert.strictEqual(note.textContent.trim(), "No items yet.", "the note corrects once the unfiltered counts land");
});

test("an active type filter gets a removable chip even when it matches nothing", async function () {
  const w = boot(function (filters) {
    if (!filters) {
      return Promise.resolve({
        ok: true,
        data: {
          by_type: [{ value: "book", count: 3 }],
          by_status: [{ value: "planned", count: 3 }],
        },
      });
    }
    const types = filterValues(filters, ["types", "type"]);
    if (types.indexOf("book") !== -1) {
      return Promise.resolve({ ok: true, data: { by_type: [] } });
    }
    return Promise.resolve(STATS);
  });
  await settle(w);

  setFilter(w, "f-type", "book");
  await settle(w);

  const holder = w.document.getElementById("f-type-filter");
  assert.strictEqual(holder.hidden, false, "the type chip holder is visible");
  assert.ok(holder.textContent.indexOf("book") !== -1, "the chip names the active type: " + holder.textContent);
  const remove = holder.querySelector("[data-clear-type]");
  assert.ok(remove, "the chip has a remove button");
  assert.strictEqual(w.document.querySelectorAll("#type-bar .type-bar-seg").length, 0, "no segments for the excluded type");

  const before = w.__listCalls;
  click(remove);
  await settle(w);

  assert.ok(w.__listCalls > before, "removing the chip reloads the list");
  assert.strictEqual(w.document.getElementById("f-type").value, "", "the select was cleared");
  assert.strictEqual(holder.hidden, true, "the chip holder is hidden again");
  assert.strictEqual(holder.textContent, "", "the chip was removed");
  const types = w.__lastListParams && w.__lastListParams.types;
  assert.ok(!types || types.length === 0, "the list request goes out without a type: " + JSON.stringify(w.__lastListParams));
});

test("the type chip disappears when the filter is cleared from the select or bar", async function () {
  const w = boot(STATS);
  await settle(w);

  setFilter(w, "f-type", "movie");
  await settle(w);
  const holder = w.document.getElementById("f-type-filter");
  assert.strictEqual(holder.hidden, false);
  assert.ok(holder.textContent.indexOf("movie") !== -1);

  setFilter(w, "f-type", "");
  await settle(w);
  assert.strictEqual(holder.hidden, true, "clearing #f-type hides the chip");
  assert.strictEqual(holder.textContent, "");

  click(w.document.querySelector('#type-bar .type-bar-seg[data-type="book"]'));
  await settle(w);
  assert.strictEqual(holder.hidden, false, "picking a type from the bar shows the chip");
  assert.ok(holder.textContent.indexOf("book") !== -1);

  // The bar is redrawn when its stats refresh, so re-query the live segment.
  click(w.document.querySelector('#type-bar .type-bar-seg[data-type="book"]'));
  await settle(w);
  assert.strictEqual(holder.hidden, true, "clicking the active segment clears the chip");
});

test("removing the type chip does not disturb the tag filter chip", async function () {
  const w = boot(STATS);
  await settle(w);

  clickTagChip(w, "work");
  await settle(w);
  setFilter(w, "f-type", "book");
  await settle(w);

  const tagHolder = w.document.getElementById("f-tag-filter");
  const typeHolder = w.document.getElementById("f-type-filter");
  assert.ok(tagHolder.textContent.indexOf("work") !== -1);
  assert.ok(typeHolder.textContent.indexOf("book") !== -1);

  click(typeHolder.querySelector("[data-clear-type]"));
  await settle(w);

  assert.strictEqual(w.document.getElementById("f-type").value, "");
  assert.strictEqual(typeHolder.hidden, true);
  assert.strictEqual(tagHolder.hidden, false, "the tag chip is still shown");
  assert.ok(tagHolder.textContent.indexOf("work") !== -1, "the tag filter is untouched");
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