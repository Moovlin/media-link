/* End-to-end check: drive the REAL app.js in jsdom against the REAL running
   Media Link server over HTTP.

   The unit tests in tests/tag-apply.test.js mock the API. This one does not:
   it fetches from a live server, so it proves that the client's request
   shape, the server's route, the response shape and the id/name mapping all
   line up for real — for the click path, the tap path and the tag filter.

   Usage: node tests/e2e-tag-apply.js <baseUrl> <token> */
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { JSDOM, VirtualConsole } = require("jsdom");

const BASE = process.argv[2];
const TOKEN = process.argv[3];
if (!BASE || !TOKEN) {
  console.error("usage: node tests/e2e-tag-apply.js <baseUrl> <token>");
  process.exit(2);
}

const APP_JS = fs.readFileSync(
  path.join(__dirname, "..", "internal", "web", "web", "static", "js", "app.js"),
  "utf8"
);

function quietConsole() {
  const vc = new VirtualConsole();
  vc.on("jsdomError", function () { /* not implemented: navigation */ });
  ["log", "info", "warn", "error", "debug"].forEach(function (l) {
    vc.on(l, function () { (console[l] || console.log).apply(console, arguments); });
  });
  return vc;
}

const HTML =
  '<!DOCTYPE html><html><body>' +
    '<form id="filter-form">' +
      '<input id="f-q" type="search">' +
      '<select id="f-status"><option value="planned">planned</option>' +
      '<option value="all">all</option></select>' +
      '<select id="f-type"><option value="">All</option></select>' +
      '<select id="f-min-rating"></select>' +
      '<select id="f-max-rating"></select>' +
      '<select id="f-sort"><option value="created_at:desc">Newest</option></select>' +
      '<div id="f-tag-filter" hidden></div>' +
      '<button id="f-clear" type="button">Clear filters</button>' +
    '</form>' +
    '<div id="items"></div>' +
    '<div id="type-bar"></div>' +
    '<div id="type-bar-legend"></div>' +
    '<div id="item-view"></div>' +
    '<table id="tags-body"></table>' +
    '<div id="edit-modal" hidden>' +
      '<form id="edit-form" novalidate>' +
        '<input id="e-title" type="text">' +
        '<input id="e-url" type="url">' +
        '<select id="e-media-type"><option value="article">article</option>' +
          '<option value="other">other</option></select>' +
        '<select id="e-status"><option value="planned">planned</option></select>' +
        '<input id="e-rating" type="number">' +
        '<textarea id="e-notes"></textarea>' +
        '<textarea id="e-description"></textarea>' +
        '<textarea id="e-metadata"></textarea>' +
        '<div id="tag-picker-e" class="tags-picker"></div>' +
        '<div class="tag-search">' +
          '<input type="text" class="tag-search-input" id="tag-search-input-e"' +
                 ' data-tag-search-scope="e">' +
          '<ul class="tag-search-list" id="tag-search-list-e" role="listbox" hidden></ul>' +
          '<div class="tag-search-prompt" id="tag-search-prompt-e" hidden></div>' +
        '</div>' +
      '</form>' +
    '</div>' +
    '<div class="drawer-auth" id="drawer-auth"></div>' +
    '<div id="toast-container"></div>' +
  '</body></html>';

const wait = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

// The app talks to the real server through the real api.js, so the token
// has to be in localStorage the way the app stores it.
async function boot(url) {
  const dom = new JSDOM(HTML, {
    runScripts: "outside-only",
    virtualConsole: quietConsole(),
    url: url || (BASE + "/")
  });
  const w = dom.window;
  w.setInterval = function () { return 7; };
  w.clearInterval = function () {};
  // jsdom has no fetch of its own, so the page's fetch is the host's. The
  // requests still go over real HTTP to the real server — which is the
  // point of this check.
  w.fetch = function (url, opts) { return fetch(url, opts); };
  // The token lives in localStorage, which is where api.js reads it from.
  w.localStorage.setItem("medialink-token", TOKEN);
  w.MediaLink = { UIBase: "", APIBase: BASE + "/api/v1", MetaFetch: false };
  w.MediaLinkToken = function () { return TOKEN; };
  // api.js is loaded alongside app.js in the real page, so it is loaded here
  // too: the request shapes under test are api.js's.
  const API_JS = fs.readFileSync(
    path.join(__dirname, "..", "internal", "web", "web", "static", "js", "api.js"),
    "utf8"
  );
  w.eval(API_JS);
  w.eval(APP_JS);
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  await wait(400);
  return w;
}

async function api(pathname, method, body) {
  const res = await fetch(BASE + "/api/v1" + pathname, {
    method: method || "GET",
    headers: {
      "Authorization": "Bearer " + TOKEN,
      "Content-Type": "application/json"
    },
    body: body ? JSON.stringify(body) : undefined
  });
  return { status: res.status, data: await res.json().catch(function () { return null; }) };
}

async function settleUntil(w, condition, label) {
  for (let i = 0; i < 100; i++) {
    let ok = false;
    try { ok = condition(); } catch (e) { ok = false; }
    if (ok) return;
    await wait(20);
  }
  throw new Error("timed out waiting for " + label);
}

// typeInto focuses the search field and types a query into it. Focusing
// reloads the tag list from the server, so the wait is for that reload to
// land — the search runs against the cache, and a query typed before the
// reload would be matched against a stale list.
async function typeInto(w, scope, query) {
  const input = w.document.querySelector('[data-tag-search-scope="' + scope + '"]');
  assert.ok(input, "scope " + scope + " has a search field");
  input.dispatchEvent(new w.Event("focusin", { bubbles: true }));
  await wait(400);
  input.value = query;
  input.dispatchEvent(new w.Event("input", { bubbles: true }));
  await wait(250);
  return input;
}

// openEditor opens the edit modal for one item, found by its id on the
// list. The list holds other items too, so the card has to be picked out
// rather than taken as the first one.
async function openEditor(w, itemId) {
  await settleUntil(w, function () {
    return w.document.querySelector("#items .item-card");
  }, "the item list");
  const card = Array.from(w.document.querySelectorAll("#items .item-card")).filter(function (c) {
    const btn = c.querySelector('[data-action="edit"]');
    return btn && btn.getAttribute("data-id") === itemId;
  })[0];
  assert.ok(card, "the item is on the list");
  card.querySelector('[data-action="edit"]').click();
  await settleUntil(w, function () {
    return w.document.querySelectorAll("#tag-picker-e input[type=checkbox]").length >= 1;
  }, "the edit modal's picker");
}

(async function () {
  console.log("e2e tag apply:");

  // A tag of its own, so the tests do not fight over the same names.
  const stamp = "e2e" + Date.now().toString(36);
  const tagA = stamp + "a";
  const tagB = stamp + "b";

  // The item the tests work on. It starts with tag A.
  const created = await api("/items", "POST", {
    title: "E2E tag apply " + stamp,
    url: "https://example.com/" + stamp,
    media_type: "article",
    status: "planned",
    tags: [tagA]
  });
  assert.strictEqual(created.status, 201, "the item was created");
  const item = created.data;
  assert.deepStrictEqual(item.tags, [tagA], "the item carries the first tag");

  // A second item that does NOT carry tag A, so the tag filter has
  // something to exclude.
  await api("/items", "POST", {
    title: "E2E other " + stamp,
    url: "https://example.com/other-" + stamp,
    media_type: "article",
    status: "planned",
    tags: [tagB]
  });

  // ---- a click on a result applies the tag, and the server has it ----
  {
    const w = await boot();
    await openEditor(w, item.id);

    const input = await typeInto(w, "e", tagB);

    const options = w.document.getElementById("tag-search-list-e").querySelectorAll(".tag-search-item");
    assert.strictEqual(options.length, 1, "the tag is offered: " + tagB);
    options[0].click();
    await wait(400);

    // Save, and check the server.
    w.document.getElementById("edit-form").dispatchEvent(
      new w.Event("submit", { bubbles: true, cancelable: true }));
    await wait(500);

    const after = await api("/items/" + item.id);
    const tl = await (await fetch(BASE + "/api/v1/tags", { headers: { Authorization: "Bearer " + TOKEN } })).json();
    assert.deepStrictEqual(after.data.tags.slice().sort(), [tagA, tagB].sort(),
      "the server has both tags after the click-and-save");

    w.close();
    console.log("  ok - a click on a result applies the tag, and the server has it");
  }

  // ---- a tap applies the tag exactly once ----
  {
    // Start from an item with only the first tag.
    const w = await boot();
    await openEditor(w, item.id);

    // Untick the tag the tap is about to apply, so the tap has something to
    // do and a double application would be visible.
    const boxes = w.document.querySelectorAll("#tag-picker-e input[type=checkbox]");
    boxes.forEach(function (b) { b.checked = false; });

    const input = await typeInto(w, "e", tagB);
    const options = w.document.getElementById("tag-search-list-e").querySelectorAll(".tag-search-item");
    assert.strictEqual(options.length, 1, "the tag is offered");

    options[0].dispatchEvent(new w.Event("touchend", { bubbles: true }));
    await wait(100);
    // The click the browser synthesises after the tap.
    options[0].dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
    await wait(100);

    const ticked = Array.from(w.document.querySelectorAll("#tag-picker-e input:checked")).map(function (i) {
      return i.value;
    });
    assert.strictEqual(ticked.length, 1,
      "the tap applied the tag exactly once (a double application would untick it)");

    w.document.getElementById("edit-form").dispatchEvent(
      new w.Event("submit", { bubbles: true, cancelable: true }));
    await wait(500);

    const after = await api("/items/" + item.id);
    assert.deepStrictEqual(after.data.tags.slice().sort(), [tagB].sort(),
      "the server has the tag once, not twice");

    w.close();
    console.log("  ok - a tap applies the tag exactly once, and the server has it once");
  }

  // ---- a card's tag chip filters the list ----
  {
    // The tap test above left the item carrying only one tag, so the first
    // tag is put back: the filter test needs an item that carries it and an
    // item that does not.
    await api("/items/" + item.id, "PATCH", { tags: [tagA, tagB] });
    const w = await boot();
    await settleUntil(w, function () {
      return w.document.querySelector("#items .item-card");
    }, "the item list");
    const chip = Array.from(w.document.querySelectorAll("#items .chip[data-tag]")).filter(function (c) {
      return c.getAttribute("data-tag") === tagA;
    })[0];
    assert.ok(chip, "the card draws a tag chip for " + tagA);

    chip.click();
    await wait(600);

    // The list must now hold only the items carrying the tag.
    const titles = Array.from(w.document.querySelectorAll("#items .item-card h3")).map(function (h) {
      return h.textContent.trim();
    });
    assert.ok(titles.length > 0, "the filtered list has items");
    // The item WITHOUT the tag is not in the filtered list.
    assert.ok(titles.join(" ").indexOf("E2E other") === -1,
      "the item without the tag is filtered out");
    // The item WITH the tag is.
    assert.ok(titles.join(" ").indexOf("E2E tag apply") !== -1,
      "the item with the tag is in the filtered list");

    w.close();
    console.log("  ok - a card's tag chip filters the list");
  }

  // ---- the detail page's picker writes to the server ----
  {
    const w = await boot(BASE + "/item/" + item.id);
    await settleUntil(w, function () {
      return w.document.getElementById("tag-picker-d");
    }, "the detail page's picker");

    const boxes = w.document.querySelectorAll("#tag-picker-d input[type=checkbox]");
    assert.ok(boxes.length >= 1, "the detail picker lists the item's tags");
    assert.ok(boxes[0].checked, "the item's own tag is checked");
    // The names are resolved, not placeholders.
    assert.ok(w.document.getElementById("tag-picker-d").textContent.indexOf("?") === -1,
      "the tag names are resolved");

    // The item already carries both tags, and the search leaves out the
    // tags the picker already has. Untick tagB first, then pick it again —
    // which also proves a tag can be unticked from the detail page.
    const detailBoxes = w.document.querySelectorAll("#tag-picker-d input[type=checkbox]");
    assert.ok(detailBoxes.length >= 1, "the detail picker lists the item's tags");
    const boxB = Array.from(detailBoxes).filter(function (b) {
      const label = b.parentNode.textContent.trim();
      return label === tagB;
    })[0];
    assert.ok(boxB, "the picker lists tagB");
    boxB.checked = false;

    const input = await typeInto(w, "d", tagB);
    const options = w.document.getElementById("tag-search-list-d").querySelectorAll(".tag-search-item");
    assert.ok(options.length >= 1, "the tag is offered on the detail page");
    options[0].click();
    await wait(200);

    w.document.getElementById("detail-apply-tags").click();
    await wait(600);

    const after = await api("/items/" + item.id);
    assert.deepStrictEqual(after.data.tags.slice().sort(), [tagA, tagB].sort(),
      "the detail page's picker wrote both tags to the server");

    w.close();
    console.log("  ok - the detail page's picker writes to the server");
  }

  // Clean up: the items and the tags this run created.
  const listed = await api("/items?limit=100");
  for (const it of listed.data.items) {
    if ((it.title || "").indexOf(stamp) !== -1) await api("/items/" + it.id, "DELETE");
  }
  const tags = await api("/tags");
  for (const t of tags.data) {
    if ((t.name || "").indexOf(stamp) === 0) await api("/tags/" + t.id, "DELETE");
  }

  console.log("done.");
})().catch(function (err) {
  console.error(err);
  process.exitCode = 1;
});
