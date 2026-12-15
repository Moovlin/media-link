/* Behavioural tests for cross-tab sync: the UI polls GET /api/v1/changes and
   reloads the visible page when the token moves, so a write made in one browser
   tab shows up in the others.

   The interesting half of this feature is what must NOT happen: a tab must never
   reload for its own write, must not fire two polls at once, and must not lose
   its baseline when a poll fails. Each case below drives the poller by hand (the
   app schedules it with window.setInterval, which the fixture captures) so the
   3s cadence costs no wall-clock time, and gates the /changes responses so the
   races can be scheduled deterministically.

   Run with `npm run test:js`. */
"use strict";

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const { JSDOM, VirtualConsole } = require("jsdom");

const APP_JS = fs.readFileSync(
  path.join(__dirname, "..", "internal", "web", "web", "static", "js", "app.js"),
  "utf8"
);

// jsdom reports unimplemented navigation (goToSignIn's location.replace on the
// sign-out path) as a jsdomError on stderr. app.js already guards the call, so
// keep page output but drop that noise.
function quietConsole() {
  const vc = new VirtualConsole();
  vc.on("jsdomError", function () { /* not implemented: navigation */ });
  ["log", "info", "warn", "error", "debug"].forEach(function (level) {
    vc.on(level, function () {
      (console[level] || console.log).apply(console, arguments);
    });
  });
  return vc;
}

// The fixture carries every container the app knows about. Real page templates
// each carry one of them; the scopes still hold because the refresh funnels are
// asserted by what they *request*, and a page-only container is missing in the
// stats case below.
const SHELL =
  '<!DOCTYPE html><html><body>' +
    '<input id="f-q" type="search">' +
    '<select id="f-status"><option value="planned">Planned</option><option value="in_progress">In progress</option><option value="done">Done</option><option value="archived">Archived</option><option value="all">All statuses</option></select>' +
    '<select id="f-type"><option value=""></option></select>' +
    '<select id="f-min-rating"><option value=""></option></select>' +
    '<select id="f-max-rating"><option value=""></option></select>' +
    '<select id="f-sort"><option value="created_at:desc">newest</option></select>' +
    '<button id="new-item"></button>' +
    '<button id="load-more"></button>' +
    '<div id="items"></div>' +
    '<div id="type-bar"></div>' +
    '<div id="type-bar-legend"></div>' +
    '<div id="item-view"></div>' +
    '<table id="tags-body"></table>' +
    '<div id="create-modal" hidden><form id="create-form" novalidate>' +
      '<input id="c-title"><div id="c-url-field"><input id="c-url"></div>' +
      '<select id="c-media-type"><option value="book">book</option><option value="other">other</option></select>' +
      '<select id="c-status"><option value="planned">planned</option></select>' +
      '<div id="c-rating-field" hidden><input id="c-rating" type="number"></div>' +
      '<div id="c-tags" class="tags-picker"></div>' +
      '<div id="c-suggestions" class="tag-suggestions" aria-label="Suggested tags"></div>' +
      '<textarea id="c-notes"></textarea>' +
      '<textarea id="c-description"></textarea><textarea id="c-metadata"></textarea>' +
      '<button type="submit">Create</button>' +
    '</form></div>' +
    '<div id="delete-modal" hidden><strong id="delete-target"></strong>' +
      '<input id="delete-id" type="hidden"><button id="delete-confirm">Delete</button></div>' +
    '<div id="tag-modal" hidden><span id="tag-modal-title"></span>' +
      '<input id="tag-name"><input id="tag-id" type="hidden">' +
      '<form id="tag-form"><button type="submit">Save tag</button></form></div>' +
    '<div class="drawer-auth" id="drawer-auth"></div>' +
    '<div id="toast-container"></div>' +
  '</body></html>';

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

// Every boot is remembered so the runner can close the window even when an
// assertion fails partway through (a live jsdom timer would hang the run).
const live = [];

// bootSync mounts the app against a fake server that owns the change token.
//
//   opts.token        – the token the server starts on (default "v0")
//   opts.authed       – whether /me answers (default true)
//   opts.principal    – the /me payload (default a subject-carrying OIDC user)
//   opts.stamped      – whether mutations report X-Change-Token (default true).
//                       false models an older server, where the client has to
//                       infer instead of reading the exact value.
//   opts.withChanges  – whether the API client has the endpoint at all.
//   opts.failChanges  – "reject" (network down) or anything else (a 500 answer)
//   opts.gateChanges  – hold each /changes response until resolveChanges() runs
//   opts.gateCreate   – hold the createItem response until resolveCreate()
function bootSync(opts) {
  opts = opts || {};
  const dom = new JSDOM(SHELL, {
    runScripts: "outside-only",
    virtualConsole: quietConsole(),
    url: opts.url || "http://localhost/"
  });
  const w = dom.window;
  const stamped = opts.stamped !== false;
  let failing = opts.failChanges || null;

  const server = {
    items: (opts.items || []).map(function (i) { return Object.assign({}, i); }),
    tags: opts.tags || [],
    token: opts.token === undefined ? "v0" : opts.token,
    writes: 0
  };

  w.__list = 0;
  w.__get = 0;
  w.__tags = 0;
  w.__stats = 0;
  w.__changes = 0;
  w.__poll = null;
  w.__cleared = 0;
  const heldChanges = [];
  let heldCreate = null;

  // Capture the scheduler instead of waiting three seconds per case. The handle
  // is truthy like a real setInterval, the requested delay is recorded, and
  // clearInterval is counted so the sign-out teardown can be asserted.
  w.setInterval = function (fn, ms) { w.__poll = fn; w.__interval = ms; return 7; };
  w.clearInterval = function () { w.__cleared++; };

  // A write moves the token, exactly as the server's aggregates would.
  function write() {
    server.token = "v" + (++server.writes);
  }
  function writeResult() {
    const res = { ok: true, status: 200, data: {} };
    if (stamped) res.changeToken = server.token;
    return res;
  }

  const api = {
    listItems: function () {
      w.__list++;
      return Promise.resolve({
        ok: true,
        data: { items: server.items.map(function (i) { return Object.assign({}, i); }) }
      });
    },
    getItem: function (id) {
      w.__get++;
      const found = server.items.filter(function (i) { return i.id === id; })[0];
      return Promise.resolve(found ? { ok: true, data: Object.assign({}, found) } : { ok: false, data: null });
    },
    createItem: function (body) {
      server.items.push(item("new-" + (server.items.length + 1), { title: body.title }));
      write();
      const res = writeResult();
      if (opts.gateCreate) {
        return new Promise(function (resolve) { heldCreate = function () { resolve(res); }; });
      }
      return Promise.resolve(res);
    },
    deleteItem: function (id) {
      server.items = server.items.filter(function (i) { return i.id !== id; });
      write();
      return Promise.resolve(writeResult());
    },
    listTags: function () {
      w.__tags++;
      return Promise.resolve({ ok: true, data: server.tags.slice() });
    },
    renameTag: function () { write(); return Promise.resolve(writeResult()); },
    createTag: function () { write(); return Promise.resolve(writeResult()); },
    deleteTag: function () { write(); return Promise.resolve(writeResult()); },
    stats: function () {
      w.__stats++;
      return Promise.resolve({
        ok: true,
        data: { by_type: [], by_status: [], by_tag: [], total_items: server.items.length }
      });
    },
    fetchMetadata: function (body) { return Promise.resolve({ ok: true, data: body || {} }); },
    me: function () {
      return Promise.resolve(opts.authed === false
        ? { ok: false, status: 401, data: null }
        : { ok: true, status: 200, data: opts.principal || { subject: "alice", source: "token" } });
    }
  };
  if (opts.withChanges !== false) {
    api.changes = function () {
      w.__changes++;
      if (opts.gateChanges) {
        return new Promise(function (resolve) {
          heldChanges.push(function (token) {
            resolve(token === null
              ? { ok: false, status: 503, data: null }
              : { ok: true, status: 200, data: { token: token } });
          });
        });
      }
      if (failing) {
        return failing === "reject"
          ? Promise.reject(new Error("network down"))
          : Promise.resolve({ ok: false, status: 500, data: null });
      }
      return Promise.resolve({ ok: true, status: 200, data: { token: server.token } });
    };
  }

  w.MediaLinkAPI = api;
  w.MediaLinkToken = function () { return opts.authed === false ? "" : "ml_test"; };
  w.MediaLink = { UIBase: "", MetaFetch: false };
  if (opts.authed !== false) w.localStorage.setItem("medialink-token", "ml_test");
  w.eval(APP_JS);
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));

  const env = {
    w: w,
    server: server,
    // change moves the token only: nothing else in the fixture changes, so any
    // reload can come from the poller and nothing else.
    change: function () { write(); return server.token; },
    fail: function (mode) { failing = mode || null; },
    tick: function () { if (w.__poll) w.__poll(); },
    resolveChanges: function (token) {
      const next = heldChanges.shift();
      if (next) next(token);
    },
    resolveCreate: function () {
      if (heldCreate) { const fn = heldCreate; heldCreate = null; fn(); }
    },
    stop: function () { w.close(); }
  };
  live.push(env);
  return env;
}

function flush() {
  return new Promise(function (resolve) { setImmediate(resolve); });
}

async function settle(times) {
  for (let i = 0; i < (times || 2); i++) await flush();
}

function click(w, el) {
  el.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
}

function submit(w, formId) {
  w.document.getElementById(formId)
    .dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
}

// createThroughForm drives the real UI path: form submit -> API.createItem ->
// the funnel refresh. Returns after everything has settled.
async function createThroughForm(env) {
  const w = env.w;
  w.document.getElementById("c-title").value = "New book";
  w.document.getElementById("c-media-type").value = "book"; // books need no URL
  submit(w, "create-form");
  await settle(3);
}

const tests = [];
function test(name, fn) { tests.push([name, fn]); }

// 1. The point of the feature: a token that moved reloads the list.
test("a changed token reloads the item list", async function () {
  const env = bootSync({ items: [item("a"), item("b")] });
  await settle(2);
  assert.ok(env.w.__poll, "the poller is scheduled");
  assert.strictEqual(env.w.__interval, 3000, "polled every 3 seconds");
  assert.strictEqual(env.w.__changes, 1, "the boot poll seeded the baseline once");
  assert.strictEqual(env.w.__list, 1, "seeding did not also reload the page");

  const before = env.w.__list;
  env.change();
  env.tick();
  await settle(2);

  assert.strictEqual(env.w.__list, before + 1, "the list was reloaded exactly once");
});

// 2. Polling must be cheap in the DOM too: no token movement, no work.
test("an unchanged token does not reload anything", async function () {
  const env = bootSync({ items: [item("a")] });
  await settle(2);

  const before = { list: env.w.__list, stats: env.w.__stats, tags: env.w.__tags };
  env.tick();
  await settle(2);
  env.tick();
  await settle(2);

  assert.strictEqual(env.w.__list, before.list, "no list reload");
  assert.strictEqual(env.w.__stats, before.stats, "no type-bar reload");
  assert.strictEqual(env.w.__tags, before.tags, "no tag reload");
  assert.strictEqual(env.w.__changes, 3, "but the poll did run on each tick");
});

// 3. A tab must not reload for its own write. The server reports the token of the
//    state it wrote, so the baseline is exact and the next poll matches it.
test("a local mutation with a stamped token does not double-refresh", async function () {
  const env = bootSync({ items: [item("a")] });
  await settle(2);

  await createThroughForm(env);
  assert.strictEqual(env.server.token, "v1", "the write moved the server token");

  const afterMutation = env.w.__list;
  assert.ok(afterMutation > 1, "the mutation refreshed the list once");

  env.tick();
  await settle(2);
  assert.strictEqual(env.w.__list, afterMutation, "the poll did not reload for our own write");

  // …and a genuinely foreign change after it is still picked up.
  env.change();
  env.tick();
  await settle(2);
  assert.strictEqual(env.w.__list, afterMutation + 1, "the next external change still reloads");
});

// 4. Without a stamp (older server) the tab cannot know the exact token, so it
//    ignores the next observed difference instead of reloading twice.
test("a local mutation without a stamped token swallows one difference", async function () {
  const env = bootSync({ items: [item("a")], stamped: false });
  await settle(2);

  await createThroughForm(env);
  const afterMutation = env.w.__list;
  assert.ok(afterMutation > 1, "the mutation refreshed the list once");

  env.tick();
  await settle(2);
  assert.strictEqual(env.w.__list, afterMutation, "no redundant reload for the tab's own write");

  env.change();
  env.tick();
  await settle(2);
  assert.strictEqual(env.w.__list, afterMutation + 1, "the following external change is not swallowed");
});

// 5. THE RACE: a poll whose answer predates a local mutation must not move the
//    baseline backwards, and must not trigger a second reload.
test("a poll in flight while a mutation lands is dropped", async function () {
  const env = bootSync({ items: [item("a")], gateChanges: true, gateCreate: true });
  await settle(2);
  env.resolveChanges("v0"); // the boot seed
  await settle(2);

  env.tick(); // poll goes out and stays unanswered
  await settle(1);

  const w = env.w;
  w.document.getElementById("c-title").value = "New book";
  w.document.getElementById("c-media-type").value = "book";
  submit(w, "create-form");
  await settle(1);
  env.resolveCreate(); // the mutation lands, and its token becomes the baseline
  await settle(3);

  const afterMutation = w.__list;
  assert.ok(afterMutation > 1, "the mutation refreshed the list");

  env.resolveChanges("v0"); // the stale answer for the earlier poll arrives last
  await settle(3);
  assert.strictEqual(w.__list, afterMutation, "the stale sample caused no reload");

  env.tick();
  await settle(1);
  env.resolveChanges(env.server.token); // "v1": what the mutation already adopted
  await settle(3);
  assert.strictEqual(w.__list, afterMutation, "the baseline survived; no reload for a token we already have");
});

// 6. Two polls must never overlap, or a slow answer could be applied late.
test("overlapping polls are not issued", async function () {
  const env = bootSync({ items: [item("a")], gateChanges: true });
  await settle(2);
  env.resolveChanges("v0");
  await settle(2);

  const before = env.w.__changes;
  env.tick();
  env.tick();
  env.tick();
  await settle(1);
  assert.strictEqual(env.w.__changes, before + 1, "only one request while another is unanswered");

  env.resolveChanges("v0");
  await settle(2);
  env.tick();
  await settle(1);
  assert.strictEqual(env.w.__changes, before + 2, "the next tick polls again once the answer lands");
});

// 7. A failing poll must not throw, must not reload, and must not lose the
//    baseline it had.
test("a poll error is survivable and keeps the baseline", async function () {
  const rejections = [];
  const onResponse = function (reason) { rejections.push(reason); };
  process.on("unhandledRejection", onResponse);
  try {
    // (a) the request itself fails (network down), from the very first sample
    const down = bootSync({ items: [item("a")], failChanges: "reject" });
    await settle(3);
    down.tick();
    await settle(3);
    assert.strictEqual(down.w.__list, 1, "a rejected poll caused no reload");
    down.stop();

    // (b) a 500 answer after the baseline was seeded
    const env = bootSync({ items: [item("a")] });
    await settle(2);
    const afterBoot = env.w.__list;

    env.fail("bad-gateway");
    env.tick();
    await settle(2);
    assert.strictEqual(env.w.__list, afterBoot, "a failed poll caused no reload");

    env.change(); // an external write lands while the polls are failing
    env.tick();
    await settle(2);
    assert.strictEqual(env.w.__list, afterBoot, "a failing poll does not act on it either");

    env.fail(null); // the wire is back
    env.tick();
    await settle(2);
    // This is the assertion that pins the baseline: were it cleared by the error,
    // this poll would only re-seed and the list would sit on stale data forever.
    assert.strictEqual(env.w.__list, afterBoot + 1,
      "recovery picks up the change that landed during the outage");

    await settle(2);
    assert.deepStrictEqual(rejections, [], "no poll failure escaped as an unhandled rejection");
  } finally {
    process.removeListener("unhandledRejection", onResponse);
  }
});

// 8. Each page refreshes what it actually shows.
test("the tags page reloads the tags table", async function () {
  const env = bootSync({
    url: "http://localhost/tags",
    items: [item("a")],
    tags: [{ id: "t1", name: "one", item_count: 1 }]
  });
  await settle(2);
  const before = env.w.__tags;

  env.change();
  env.tick();
  await settle(2);

  assert.ok(env.w.__tags > before, "the tags list was re-read");
  assert.ok(env.w.document.getElementById("tags-body").textContent.indexOf("one") !== -1,
    "the table still shows the tag");
});

test("the stats page reloads stats and nothing else", async function () {
  // The stats template has no list, no tag table and no item view, so only the
  // stats request may fire when the token moves.
  const dom = new JSDOM(
    '<!DOCTYPE html><body><div id="stats-view"></div><div id="toast-container"></div></body>',
    { runScripts: "outside-only", virtualConsole: quietConsole(), url: "http://localhost/stats" }
  );
  const w = dom.window;
  const server = { token: "v0", writes: 0 };
  const counts = { list: 0, stats: 0, tags: 0, changes: 0 };
  w.setInterval = function (fn) { w.__poll = fn; return 7; };
  w.clearInterval = function () {};
  w.MediaLink = { UIBase: "", MetaFetch: false };
  w.MediaLinkToken = function () { return "ml_test"; };
  w.MediaLinkAPI = {
    me: function () { return Promise.resolve({ ok: true, data: { subject: "alice" } }); },
    stats: function () {
      counts.stats++;
      return Promise.resolve({ ok: true, data: {
        total_items: 1, total_tags: 0, by_type: [], by_status: [], by_tag: [],
        average_rating: 0, rated_items: 0, added_last_7_days: 0, added_last_30_days: 0
      } });
    },
    listItems: function () { counts.list++; return Promise.resolve({ ok: true, data: { items: [] } }); },
    listTags: function () { counts.tags++; return Promise.resolve({ ok: true, data: [] }); },
    changes: function () { counts.changes++; return Promise.resolve({ ok: true, data: { token: server.token } }); }
  };
  const env = { w: w, stop: function () { w.close(); }, server: server,
    change: function () { server.token = "v" + (++server.writes); },
    tick: function () { if (w.__poll) w.__poll(); } };
  live.push(env);

  w.eval(APP_JS);
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  await settle(2);

  const before = counts.stats;
  env.change();
  env.tick();
  await settle(2);

  assert.ok(counts.stats > before, "the stats page was refreshed");
  assert.strictEqual(counts.list, 0, "no item list request for a stats-only scope");
  assert.strictEqual(counts.tags, 0, "no tag request either");
});

// 9. On the item detail page the open item is re-read, so the fields from the
//    other tab actually appear.
test("the detail page re-fetches the open item", async function () {
  const env = bootSync({ url: "http://localhost/item/a", items: [item("a", { title: "Old" })] });
  await settle(2);
  assert.ok(env.w.document.getElementById("item-view").textContent.indexOf("Old") !== -1,
    "the detail view starts from the cached title");

  const before = env.w.__get;
  env.server.items[0].title = "Renamed elsewhere";
  env.change();
  env.tick();
  await settle(2);

  assert.ok(env.w.__get > before, "the open item was re-read");
  assert.ok(env.w.document.getElementById("item-view").textContent.indexOf("Renamed elsewhere") !== -1,
    "the detail view shows the value from the other tab");
});

// 10. No session, no polling: an anonymous tab would only collect 401s.
test("no poller without a signed-in principal", async function () {
  const env = bootSync({ authed: false, url: "http://localhost/session" });
  await settle(3);

  assert.strictEqual(env.w.__poll, null, "no interval was scheduled");
  assert.strictEqual(env.w.__changes, 0, "and /changes was never called");
});

// 10b. A plain API token has no subject — /api/v1/me answers
//      {subject:"", source:"token"} — and that session has to sync too.
test("the poller starts for a token session with an empty subject", async function () {
  const env = bootSync({ items: [item("a")], principal: { subject: "", source: "token" } });
  await settle(2);
  assert.ok(env.w.__poll, "the poller started without a subject");

  const before = env.w.__list;
  env.change();
  env.tick();
  await settle(2);
  assert.strictEqual(env.w.__list, before + 1, "and external changes still reload");
});

// 11. An API client without the endpoint (older build, or a stub in another test)
//     must leave the app alone rather than start a broken poller.
test("no poller when the API has no changes endpoint", async function () {
  const env = bootSync({ withChanges: false, items: [item("a")] });
  await settle(2);

  assert.strictEqual(env.w.__poll, null, "no interval was scheduled");
  assert.strictEqual(env.w.document.querySelectorAll(".item-card").length, 1, "the page still rendered");
});

// 12. Sign-out tears the poller down, and a poll still in flight at that moment
//     must not refresh a page that no longer has a session.
test("signing out stops the poller", async function () {
  const env = bootSync({ items: [item("a")], gateChanges: true });
  await settle(2);
  env.resolveChanges("v0"); // the boot seed
  await settle(2);
  assert.ok(env.w.__poll, "polling while signed in");

  env.tick(); // leave a request in flight across the teardown
  await settle(1);

  const drawer = env.w.document.getElementById("drawer-auth");
  drawer.innerHTML = '<button class="btn btn-small" type="button" data-clear-token>Sign out</button>';
  click(env.w, drawer.querySelector("[data-clear-token]"));
  await settle(2);

  assert.strictEqual(env.w.__cleared, 1, "the interval was cleared");
  assert.strictEqual(env.w.localStorage.getItem("medialink-token"), null, "the token was dropped");

  const before = env.w.__list;
  env.resolveChanges("v9"); // its answer lands after the tab signed out
  await settle(2);
  assert.strictEqual(env.w.__list, before, "a late answer cannot refresh a signed-out page");
});

// ---- list diffing: only the difference animates on an external change ----

// 13. A new id in the other tab gets a card that animates in.
test("a card added in another tab enters with an animation", async function () {
  const env = bootSync({ items: [item("a")] });
  await settle(2);
  assert.strictEqual(env.w.document.querySelectorAll("#items .item-card").length, 1,
    "one card to start");

  env.server.items.push(item("b", { title: "From the other tab" }));
  env.change();
  env.tick();
  await settle(2);

  const cards = env.w.document.querySelectorAll("#items .item-card");
  assert.strictEqual(cards.length, 2, "the new card was added");
  const added = env.w.document.querySelector('#items [data-card-id="b"]');
  assert.ok(added, "the new card is present");
  assert.ok(added.classList.contains("card-enter"), "the new card animates in");
  assert.ok(added.textContent.indexOf("From the other tab") !== -1, "and shows its content");
});

// 14. A deleted card keeps its node through the fade, then leaves the DOM.
test("a card deleted in another tab exits before it is removed", async function () {
  const env = bootSync({ items: [item("a"), item("b")] });
  await settle(2);
  const before = env.w.document.querySelector('#items [data-card-id="b"]');
  assert.ok(before, "the card is on screen");

  env.server.items = env.server.items.filter(function (i) { return i.id !== "b"; });
  env.change();
  env.tick();
  await settle(2);

  const exiting = env.w.document.querySelector('#items [data-card-id="b"]');
  assert.ok(exiting, "the card stays in the DOM while it animates out");
  assert.strictEqual(exiting, before, "the same node is animated out");
  assert.ok(exiting.classList.contains("card-exit"), "the exit animation is applied");

  // jsdom runs window.setTimeout against real time; CARD_EXIT_MS is 280ms.
  await new Promise(function (resolve) { setTimeout(resolve, 350); });
  assert.strictEqual(env.w.document.querySelector('#items [data-card-id="b"]'), null,
    "the card is gone once the exit animation finished");
});

// 15. The no-flicker guarantee: unchanged cards are never replaced.
test("an unchanged card keeps its DOM node across an external change", async function () {
  const env = bootSync({ items: [item("a"), item("b")] });
  await settle(2);
  const doc = env.w.document;
  const a = doc.querySelector('#items [data-card-id="a"]');
  const b = doc.querySelector('#items [data-card-id="b"]');
  const firstChild = doc.getElementById("items").firstElementChild;

  env.server.items.push(item("c"));
  env.change();
  env.tick();
  await settle(2);

  assert.strictEqual(doc.querySelector('#items [data-card-id="a"]'), a, "card a was not replaced");
  assert.strictEqual(doc.querySelector('#items [data-card-id="b"]'), b, "card b was not replaced");
  assert.strictEqual(doc.getElementById("items").firstElementChild, firstChild, "and kept its position");
  assert.ok(!a.classList.contains("card-enter") && !a.classList.contains("card-pulse"),
    "an unchanged card does not animate");
});

// 16. Changed content swaps into the kept node and pulses once.
test("a card changed in another tab pulses and shows the new content", async function () {
  const env = bootSync({ items: [item("a", { title: "Old title" })] });
  await settle(2);
  const card = env.w.document.querySelector('#items [data-card-id="a"]');
  assert.ok(card.textContent.indexOf("Old title") !== -1, "starts with the old title");

  env.server.items[0].title = "New title from elsewhere";
  env.change();
  env.tick();
  await settle(2);

  assert.strictEqual(env.w.document.querySelector('#items [data-card-id="a"]'), card,
    "the card node is kept");
  assert.ok(card.classList.contains("card-pulse"), "the changed card pulses");
  assert.ok(card.textContent.indexOf("New title from elsewhere") !== -1, "the new title is shown");
});

// 17. This tab's own write keeps its existing feedback and gains no animation.
test("a card created in this tab does not animate", async function () {
  const env = bootSync({ items: [item("a")] });
  await settle(2);
  await createThroughForm(env);

  const cards = env.w.document.querySelectorAll("#items .item-card");
  assert.strictEqual(cards.length, 2, "the new card was rendered");
  for (let i = 0; i < cards.length; i++) {
    assert.ok(!cards[i].classList.contains("card-enter"), "no enter animation on card " + i);
    assert.ok(!cards[i].classList.contains("card-exit"), "no exit animation on card " + i);
    assert.ok(!cards[i].classList.contains("card-pulse"), "no pulse on card " + i);
  }
});

// 18. The diff matches cards by id, so the identity has to be on the card.
test("cards carry their item id and a content signature", async function () {
  const env = bootSync({ items: [item("a"), item("b")] });
  await settle(2);
  const cards = env.w.document.querySelectorAll("#items .item-card");
  assert.strictEqual(cards.length, 2, "both cards rendered");
  assert.strictEqual(cards[0].getAttribute("data-card-id"), "a", "the first card exposes its id");
  assert.strictEqual(cards[1].getAttribute("data-card-id"), "b", "the second card exposes its id");
  assert.ok(cards[0].getAttribute("data-card-signature"), "and a content signature to diff");
});

// 19. The last deletion ends on the empty-state message, but the cards must
// still be allowed to finish their exit animation first.
test("an empty result keeps the exiting cards until their animation ends", async function () {
  const env = bootSync({ items: [item("a"), item("b")] });
  await settle(2);

  env.server.items = [];
  env.change();
  env.tick();
  await settle(2);

  const list = env.w.document.getElementById("items");
  assert.ok(list.querySelector("p.empty"), "the empty-state message is shown");
  assert.strictEqual(list.querySelectorAll(".item-card.card-exit").length, 2,
    "both cards are still in the DOM, animating out");

  await new Promise(function (resolve) { setTimeout(resolve, 350); });
  assert.strictEqual(list.querySelectorAll(".item-card").length, 0, "then they are removed");
});


// 20. A card that leaves and comes back before its exit timer fires must
//     survive: the timer that was scheduled to remove it has to be cancelled,
//     or the card would be deleted from under the user a moment after it
//     reappeared.
test("a restored card is not removed by a stale exit timer", async function () {
  const env = bootSync({ items: [item("a"), item("b")] });
  await settle(2);

  // The first poll sees "b" deleted elsewhere, so it starts leaving.
  env.server.items = env.server.items.filter(function (i) { return i.id !== "b"; });
  env.change();
  env.tick();
  await settle(2);
  assert.ok(env.w.document.querySelector('#items [data-card-id="b"]'), "the card starts leaving");

  // The next poll lands before the exit animation has finished, and by then
  // "b" is back in the list.
  env.server.items.push(item("b"));
  env.change();
  env.tick();
  await settle(2);

  // The pending removal would fire by now, so the card is still there only
  // because the timer was cancelled.
  await new Promise(function (resolve) { setTimeout(resolve, 400); });
  assert.ok(env.w.document.querySelector('#items [data-card-id="b"]'),
    "the restored card survived the stale exit timer");
  assert.ok(!env.w.document.querySelector('#items [data-card-id="b"]').classList.contains("card-exit"),
    "and it is no longer animating out");
});

// 20. A thumbnail that appears in another tab lands in the card's title row.
// The thumbnail sits beside the title (not below it), so the card still
// leads with the title after the swap.
test("a thumbnail added in another tab lands beside the title", async function () {
  const env = bootSync({ items: [item("a")] });
  await settle(2);
  const doc = env.w.document;
  const card = doc.querySelector('#items [data-card-id="a"]');
  assert.strictEqual(card.querySelector(".card-media"), null, "the card starts without a thumbnail");

  env.server.items[0].thumbnail_url = "https://example.com/x.jpg";
  env.change();
  env.tick();
  await settle(2);

  const media = card.querySelector(".card-body > .card-media");
  assert.ok(media, "the thumbnail is added inside the card body");
  assert.strictEqual(card.querySelector(":scope > .card-media"), null,
    "the thumbnail is not a sibling of the body");
  assert.ok(card.querySelector(".card-body > h3"), "the title is still there");
  assert.ok(media.querySelector("a.thumb-link img.thumbnail"),
    "the thumbnail keeps its link to the item's URL");
});

// 21. A thumbnail that goes away in another tab is removed with the body
// swap, and the card keeps its title.
test("a thumbnail removed in another tab disappears from the card", async function () {
  const env = bootSync({ items: [item("a", { thumbnail_url: "https://example.com/x.jpg" })] });
  await settle(2);
  const doc = env.w.document;
  const card = doc.querySelector('#items [data-card-id="a"]');
  assert.ok(card.querySelector(".card-body > .card-media"), "the card starts with a thumbnail");

  env.server.items[0].thumbnail_url = "";
  env.change();
  env.tick();
  await settle(2);

  assert.strictEqual(card.querySelector(".card-media"), null, "the thumbnail is gone");
  assert.ok(card.querySelector(".card-body > h3"), "the title is still there");
  assert.ok(card.querySelector(".card-body > .item-actions"), "the actions are still there");
});

(async function () {
  console.log("cross-tab change sync behavioral tests:");
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log("  ok - " + name);
    } catch (e) {
      console.error("  FAIL - " + name);
      console.error(e);
      process.exitCode = 1;
    } finally {
      while (live.length) live.pop().stop();
    }
  }
  console.log("done.");
})().catch(function (err) {
  console.error(err);
  process.exitCode = 1;
});
