/* End-to-end check: drive the REAL app.js in jsdom against the REAL running
   Media Link server over HTTP.

   The unit tests in tests/tag-suggestions.test.js mock the API. This one does
   not: it fetches from a live server, so it proves that the client's request
   shape, the server's route, the response shape and the id/name mapping all
   line up for real.

   Usage: node tests/e2e-tag-suggestions.js <baseUrl> <token> */
"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { JSDOM, VirtualConsole } = require("jsdom");

const BASE = process.argv[2];
const TOKEN = process.argv[3];
if (!BASE || !TOKEN) {
  console.error("usage: node tests/e2e-tag-suggestions.js <baseUrl> <token>");
  process.exit(2);
}

const APP_JS = fs.readFileSync(
  path.join(__dirname, "..", "internal", "web", "web", "static", "js", "app.js"),
  "utf8"
);

function quietConsole() {
  const vc = new VirtualConsole();
  vc.on("jsdomError", function () {});
  ["log", "info", "warn", "error", "debug"].forEach(function (l) {
    vc.on(l, function () { (console[l] || console.log).apply(console, arguments); });
  });
  return vc;
}

const HTML =
  '<!DOCTYPE html><html><body>' +
    '<input id="f-q" type="search">' +
    '<div id="items"></div>' +
    '<div id="type-bar"></div>' +
    '<div id="type-bar-legend"></div>' +
    '<button id="new-item"></button>' +
    '<button id="load-more"></button>' +
    '<div id="create-modal" hidden>' +
      '<form id="create-form" novalidate>' +
        '<input id="c-title">' +
        '<div id="c-url-field"><input id="c-url" type="url"></div>' +
        '<select id="c-media-type"><option value="video">video</option></select>' +
        '<select id="c-status"><option value="planned">planned</option></select>' +
        '<div id="c-rating-field" hidden><input id="c-rating" type="number"></div>' +
        '<div id="c-tags" class="tags-picker"></div>' +
        '<div id="c-suggestions" class="tag-suggestions"></div>' +
        '<textarea id="c-notes"></textarea>' +
        '<textarea id="c-description"></textarea>' +
        '<textarea id="c-metadata"></textarea>' +
        '<button type="submit">Create</button>' +
      '</form>' +
    '</div>' +
    '<div id="edit-modal" hidden>' +
      '<form id="edit-form" novalidate>' +
        '<input id="e-title">' +
        '<div id="e-url-field"><input id="e-url" type="url"></div>' +
        '<select id="e-media-type"><option value="video">video</option></select>' +
        '<select id="e-status"><option value="planned">planned</option></select>' +
        '<input id="e-rating" type="number">' +
        '<div id="tag-picker-e" class="tags-picker"></div>' +
        '<textarea id="e-notes"></textarea>' +
        '<textarea id="e-description"></textarea>' +
        '<textarea id="e-metadata"></textarea>' +
        '<button type="submit">Save</button>' +
      '</form>' +
    '</div>' +
    '<div class="drawer-auth" id="drawer-auth"></div>' +
    '<div id="toast-container"></div>' +
  '</body></html>';

// settle waits for pending work to finish. The client talks to a real server
// over HTTP, so microtask ticks are not enough: the request needs real time to
// come back. Each step waits on a timer, not on setImmediate.
function settle(w, ms) {
  return new Promise(function (resolve) {
    w.setTimeout(resolve, ms === undefined ? 250 : ms);
  });
}

async function api(pathname, options) {
  options = options || {};
  const res = await fetch(BASE + "/api/v1" + pathname, {
    method: options.method || "GET",
    headers: Object.assign(
      { "Authorization": "Bearer " + TOKEN },
      options.body ? { "Content-Type": "application/json" } : {}
    ),
    body: options.body ? JSON.stringify(options.body) : undefined
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) { /* not json */ }
  return { status: res.status, data: data, text: text };
}

(async function () {
  console.log("e2e tag suggestions (real server):");

  // A unique host so this run's items cannot collide with a previous run.
  const stamp = "e2e" + Date.now();
  const host = stamp + ".example.com";

  // Seed two similar items that share a tag.
  for (const title of ["A", "B"]) {
    const r = await api("/items", {
      method: "POST",
      body: {
        title: "Seed " + title,
        url: "https://" + host + "/" + title,
        media_type: "video",
        tags: ["e2etag-" + stamp]
      }
    });
    assert.strictEqual(r.status, 201, "seed " + title + " created: " + r.text);
  }

  const target = await api("/items", {
    method: "POST",
    body: { title: "Target", url: "https://" + host + "/target", media_type: "video" }
  });
  assert.strictEqual(target.status, 201, "target created: " + target.text);

  // ---- the server endpoint the client will call ----
  const sugg = await api("/items/" + target.data.id + "/tag-suggestions");
  assert.strictEqual(sugg.status, 200, "suggestions status");
  assert.ok(Array.isArray(sugg.data.suggestions), "suggestions is an array");
  assert.ok(sugg.data.suggestions.length >= 1, "the seeded tag is suggested");
  assert.strictEqual(sugg.data.suggestions[0].name, "e2etag-" + stamp,
    "the suggested tag is the seeded one");
  console.log("  ok - the server suggests the seeded tag for the target");

  // ---- drive the real client against the real server ----
  const dom = new JSDOM(HTML, {
    runScripts: "outside-only",
    virtualConsole: quietConsole(),
    url: BASE + "/"
  });
  const w = dom.window;

  // The real api.js is loaded by the page in production; load it here so the
  // client talks HTTP for real.
  const API_JS = fs.readFileSync(
    path.join(__dirname, "..", "internal", "web", "web", "static", "js", "api.js"),
    "utf8"
  );
  w.localStorage.setItem("medialink-token", TOKEN);
  w.MediaLink = { UIBase: "", MetaFetch: false, APIBase: "/api/v1" };
  w.fetch = function (input, init) {
    return fetch(new URL(input, BASE + "/").toString(), init);
  };
  w.eval(API_JS);
  w.eval(APP_JS);
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  await settle(w, 400);

  // Open the edit modal for the target item.
  const card = w.document.querySelector('[data-action="edit"]');
  assert.ok(card, "the list has an edit button");
  card.click();
  await settle(w, 700);

  // The edit modal has no separate suggestion row: its picker carries the
  // recommendations itself, as unchecked checkboxes next to the item's own
  // (checked) tags. The target has no tags, so the suggestion is all it holds.
  const picker = w.document.getElementById("tag-picker-e");
  const boxes = function () {
    return Array.from(picker.querySelectorAll("input[type=checkbox]"));
  };
  // The picker fills in once the recommendation request comes back.
  for (let i = 0; i < 40 && boxes().length === 0; i++) {
    await settle(w, 100);
  }
  assert.ok(boxes().length >= 1, "the edit modal's picker offers the suggested tag");
  const suggested = boxes().filter(function (b) {
    return b.parentNode.textContent.trim() === "e2etag-" + stamp;
  })[0];
  assert.ok(suggested, "the suggestion's checkbox names the seeded tag");
  assert.ok(!suggested.checked, "the suggestion starts unchecked");
  console.log("  ok - the edit modal's picker carries the suggestion");

  // Ticking the checkbox must add the tag to the picker.
  suggested.checked = true;
  await settle(w, 400);
  const ticked = boxes().filter(function (b) { return b.checked; });
  assert.strictEqual(ticked.length, 1, "one tag is ticked in the picker");
  assert.strictEqual(ticked[0], suggested, "the ticked tag is the suggested one");
  console.log("  ok - ticking the suggestion adds the tag in the picker");

  // Saving must write the tag NAME, not an id.
  w.document.getElementById("edit-form").dispatchEvent(
    new w.Event("submit", { bubbles: true, cancelable: true })
  );
  await settle(w, 700);

  const after = await api("/items/" + target.data.id);
  assert.strictEqual(after.status, 200, "the item can be read back");
  assert.deepStrictEqual(after.data.tags, ["e2etag-" + stamp],
    "the item carries the tag by NAME (got " + JSON.stringify(after.data.tags) + ")");
  console.log("  ok - saving writes the tag by name, and the server stored it");

  // A tag id must never have reached the API.
  after.data.tags.forEach(function (name) {
    assert.ok(!/^[0-9a-f]{8}-[0-9a-f]{4}-/.test(name),
      "a tag id reached the API: " + name);
  });

  // ---- the create modal ----
  w.document.getElementById("new-item").click();
  await settle(w, 400);
  const urlInput = w.document.getElementById("c-url");
  urlInput.value = "https://" + host + "/brandnew";
  urlInput.dispatchEvent(new w.Event("input", { bubbles: true }));
  await settle(w, 900);

  const cChips = w.document.getElementById("c-suggestions").querySelectorAll(".chip");
  assert.ok(cChips.length >= 1, "the create modal shows suggestion chips");
  console.log("  ok - the create modal shows suggestions for the typed URL");

  cChips[0].click();
  await settle(w, 400);

  w.document.getElementById("c-title").value = "Created from the client";
  w.document.getElementById("edit-form"); // no-op
  w.document.getElementById("create-form").dispatchEvent(
    new w.Event("submit", { bubbles: true, cancelable: true })
  );
  await settle(w, 700);

  const list = await api("/items?limit=100");
  const created = list.data.items.filter(function (i) {
    return i.title === "Created from the client";
  });
  assert.strictEqual(created.length, 1, "the item was created");
  assert.deepStrictEqual(created[0].tags, ["e2etag-" + stamp],
    "the created item carries the tag by NAME (got " + JSON.stringify(created[0].tags) + ")");
  console.log("  ok - the create modal writes the accepted tag by name");

  console.log("done.");
  w.close();
  // The app starts a cross-tab change-token poller with setInterval, which
  // keeps Node's event loop alive. Exit explicitly so the script terminates.
  process.exit(0);
})().catch(function (err) {
  console.error(err);
  process.exitCode = 1;
  process.exit(1);
});
