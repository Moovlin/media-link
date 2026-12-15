/* Behavioural tests for inbox cursor pagination: the /inbox queue loads one
   page first, then follows the API's next_cursor for more items as the user
   scrolls or presses the load-more button, appending each page to the queue.

   The assertions that matter:
     - the first request carries no cursor and later requests carry next_cursor,
     - the next page is appended, not swapped in for the first page,
     - the inbox keeps asking for the `inbox` tag oldest first,
     - loading stops at the last page and duplicate in-flight requests are ignored,
     - the sentinel observer loads more only when has_more is true,
     - a fresh reload (a cross-tab change) resets the cursor to page one,
     - triaging a card leaves the pagination cursor state intact.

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

// The inbox page's own containers plus its sentinel and load-more controls.
// The shared shell elements are included because app.js binds its delegated
// listeners against the document.
const SHELL =
  '<!DOCTYPE html><html><body>' +
    '<div id="items"></div>' +
    '<div id="type-bar"></div>' +
    '<div id="type-bar-legend"></div>' +
    '<div id="item-view"></div>' +
    '<table id="tags-body"></table>' +
    '<div id="inbox-queue"></div>' +
    '<div id="inbox-sentinel"></div>' +
    '<div id="inbox-load-more-wrap"><button id="inbox-load-more" class="btn">Load more</button></div>' +
    '<button id="inbox-review-toggle" hidden><span id="inbox-review-count">0</span></button>' +
    '<section id="inbox-review" hidden>' +
      '<button type="button" data-close="inbox-review">Close</button>' +
      '<ul id="inbox-review-list"></ul></section>' +
    '<div class="drawer-auth" id="drawer-auth"></div>' +
    '<div id="toast-container"></div>' +
  '</body></html>';

const tests = [];
function test(name, fn) {
  tests.push([name, fn]);
}

const live = [];

function item(id, extra) {
  return Object.assign({
    id: id,
    title: "Item " + id,
    url: "https://example.com/" + id,
    media_type: "article",
    status: "planned",
    rating: null,
    notes: "",
    description: "",
    tags: ["inbox"],
    tag_ids: ["t0"],
    thumbnail_url: "",
    metadata: {},
    fetched_at: null,
    created_at: "2026-01-01",
    updated_at: "2026-01-01"
  }, extra || {});
}

// Empty terminal page returned when a cursor is unknown.
function emptyPage() {
  return { items: [], next_cursor: null, has_more: false };
}

// pageForCursor models the API's cursor contract: no cursor means the first
// page; otherwise the cursor is the previous page's next_cursor, and the page
// that published it points at the next one. Serving by cursor (rather than by
// call index) is what lets a reload with no cursor really return page one.
function pageForCursor(pages, cursor) {
  if (!cursor) return pages[0] || emptyPage();
  for (var i = 0; i < pages.length; i++) {
    if (pages[i].next_cursor === cursor) {
      return pages[i + 1] || emptyPage();
    }
  }
  return emptyPage();
}

// boot mounts the app on /inbox with scripted pages. Each page is
// { items: [...], next_cursor: string|null, has_more: bool }. The fake server
// records every request so the tests can assert on cursor and filter params.
function boot(pages, opts) {
  opts = opts || {};
  const dom = new JSDOM(SHELL, {
    runScripts: "outside-only",
    virtualConsole: quietConsole(),
    url: "http://localhost/inbox"
  });
  const w = dom.window;
  live.push(w);

  installObserver(w);

  // Capture the interval callback so the test can drive the cross-tab change
  // poller at a known moment instead of waiting on a real 3s timer.
  let pollCallback = null;
  w.setInterval = function (fn) { pollCallback = fn; return 7; };
  w.clearInterval = function () {};

  const server = {
    listCalls: [],
    tags: opts.tags || [{ id: "t0", name: "inbox" }],
    patches: [],
    suggestions: [],
    suggestionNames: opts.suggestionNames || [],
    changeToken: opts.changeToken || "t1"
  };

  w.MediaLink = { UIBase: "", MetaFetch: false };
  w.MediaLinkToken = function () { return ""; };
  w.MediaLinkAPI = {
    listItems: function (params) {
      // Snapshot the params: the app passes a live query object that it may
      // mutate as pagination advances.
      server.listCalls.push(Object.assign({}, params));
      const page = pageForCursor(pages, params && params.cursor);
      return Promise.resolve({
        ok: true,
        data: {
          items: (page.items || []).map(function (i) { return Object.assign({}, i); }),
          next_cursor: page.next_cursor || undefined,
          has_more: !!page.has_more
        }
      });
    },
    listTags: function () {
      return Promise.resolve({ ok: true, data: server.tags.slice() });
    },
    itemTagSuggestions: function (id) {
      server.suggestions.push(id);
      return Promise.resolve({
        ok: true,
        data: {
          suggestions: server.suggestionNames.map(function (n) {
            return { name: n, score: 3, based_on: 2 };
          }),
          based_on: 0
        }
      });
    },
    stats: function () {
      return Promise.resolve({ ok: true, data: { by_type: [] } });
    },
    patchItem: function (id, body) {
      server.patches.push({ id: id, body: body });
      if (body && body.tags) {
        // Keep the fake server's tag list in step so a later card render can
        // resolve new tag names, mirroring the real API creating missing tags.
        body.tags.forEach(function (name) {
          var found = server.tags.filter(function (t) { return t.name === name; })[0];
          if (!found) server.tags.push({ id: "new-" + name, name: name });
        });
      }
      return Promise.resolve({ ok: true, status: 200, data: {}, changeToken: "v1" });
    },
    me: function () {
      return Promise.resolve({ ok: true, data: { subject: "test", source: "token" } });
    },
    changes: function () {
      return Promise.resolve({ ok: true, data: { token: server.changeToken } });
    }
  };

  // Drive the captured change poll without waiting for the real interval.
  server.poll = function () {
    if (pollCallback) pollCallback();
  };

  w.eval(APP_JS);
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  return { w: w, server: server };
}

// settle waits for the app's promise chains to drain. A real delay is used
// because the inbox goes through several promise hops (list, tags, redraw).
function settle(w) {
  return new Promise(function (resolve) { setTimeout(resolve, 10); });
}

// settleUntil polls until a condition holds, which is more reliable than a
// fixed number of ticks for flows involving the tag list or suggestions.
function settleUntil(w, condition, label) {
  return new Promise(function (resolve, reject) {
    var tries = 0;
    (function poll() {
      tries++;
      var ok = false;
      try { ok = condition(); } catch (e) { ok = false; }
      if (ok) { resolve(); return; }
      if (tries > 50) { reject(new Error("timed out waiting for " + label)); return; }
      setTimeout(poll, 10);
    })();
  });
}

// installObserver stubs IntersectionObserver so the tests can fire the
// sentinel callback on demand instead of relying on layout.
function installObserver(w) {
  w.__observers = [];
  w.IntersectionObserver = function (cb) {
    this.callback = cb;
    this.observe = function () {};
    w.__observers.push(this);
  };
  w.IntersectionObserver.prototype.unobserve = function () {};
  w.IntersectionObserver.prototype.disconnect = function () {};
}

function fireObserver(w) {
  w.__observers.forEach(function (o) {
    o.callback([{ isIntersecting: true, target: null }]);
  });
}

function cards(w) {
  return w.document.querySelectorAll("#inbox-queue .inbox-card");
}

function titles(w) {
  return Array.from(cards(w)).map(function (c) {
    return c.querySelector("h3").textContent.trim();
  });
}

function cardIds(w) {
  return Array.from(cards(w)).map(function (c) {
    return c.getAttribute("data-inbox-id");
  });
}

function clickLoadMore(w) {
  const btn = w.document.getElementById("inbox-load-more");
  btn.dispatchEvent(new w.Event("click", { bubbles: true }));
}

// A cursor-less request may omit the field or send an empty string; either
// says "start at page one". Anything truthy would skip items.
function assertNoCursor(call, label) {
  assert.ok(!call.cursor, label + " (got cursor " + JSON.stringify(call.cursor) + ")");
}

test("first page renders and the load-more control appears when more exist", async function () {
  const b = boot([
    { items: [item("a"), item("b")], next_cursor: "cur-1", has_more: true }
  ]);
  await settle(b.w);
  await settle(b.w);

  assert.strictEqual(cards(b.w).length, 2, "first page rendered");
  assert.deepStrictEqual(titles(b.w), ["Item a", "Item b"], "first page order");
  const wrap = b.w.document.getElementById("inbox-load-more-wrap");
  const btn = b.w.document.getElementById("inbox-load-more");
  assert.ok(wrap, "the inbox has its own load-more wrapper");
  assert.ok(btn, "the inbox has its own load-more button");
  assert.strictEqual(wrap.hidden, false, "load-more visible when more pages exist");
  assert.strictEqual(btn.style.display, "", "button shown");
});

test("load-more hides when the API reports no further pages", async function () {
  const b = boot([
    { items: [item("a")], next_cursor: null, has_more: false }
  ]);
  await settle(b.w);
  await settle(b.w);

  assert.strictEqual(cards(b.w).length, 1, "first page rendered");
  assert.strictEqual(
    b.w.document.getElementById("inbox-load-more-wrap").hidden,
    true,
    "load-more wrapper hidden"
  );
  assert.strictEqual(
    b.w.document.getElementById("inbox-load-more").style.display,
    "none",
    "load-more button hidden"
  );
});

test("next page is appended, not replacing the items already on screen", async function () {
  const b = boot([
    { items: [item("a"), item("b")], next_cursor: "cur-1", has_more: true },
    { items: [item("c"), item("d")], next_cursor: "cur-2", has_more: false }
  ]);
  await settle(b.w);
  await settle(b.w);
  assert.strictEqual(cards(b.w).length, 2, "first page rendered");

  clickLoadMore(b.w);
  await settle(b.w);
  await settle(b.w);

  assert.strictEqual(cards(b.w).length, 4, "second page appended to the first");
  assert.deepStrictEqual(
    titles(b.w),
    ["Item a", "Item b", "Item c", "Item d"],
    "all cards keep their order"
  );
});

test("the cursor from the previous page is sent with the next request", async function () {
  const b = boot([
    { items: [item("a")], next_cursor: "cur-1", has_more: true },
    { items: [item("b")], next_cursor: null, has_more: false }
  ]);
  await settle(b.w);
  await settle(b.w);

  assert.strictEqual(b.server.listCalls.length, 1, "one initial request");
  assertNoCursor(b.server.listCalls[0], "first request has no cursor");

  clickLoadMore(b.w);
  await settle(b.w);
  await settle(b.w);

  assert.strictEqual(b.server.listCalls.length, 2, "second request made");
  assert.strictEqual(b.server.listCalls[1].cursor, "cur-1", "next request carries the cursor");
});

test("a third page keeps loading while has_more is true", async function () {
  const b = boot([
    { items: [item("a")], next_cursor: "c1", has_more: true },
    { items: [item("b")], next_cursor: "c2", has_more: true },
    { items: [item("c")], next_cursor: null, has_more: false }
  ]);
  await settle(b.w);
  await settle(b.w);

  clickLoadMore(b.w);
  await settle(b.w);
  await settle(b.w);
  assert.strictEqual(titles(b.w).join(","), "Item a,Item b", "second page appended");

  clickLoadMore(b.w);
  await settle(b.w);
  await settle(b.w);

  assert.strictEqual(cards(b.w).length, 3, "all three pages rendered");
  assert.deepStrictEqual(titles(b.w), ["Item a", "Item b", "Item c"], "order preserved across pages");
  assert.strictEqual(b.server.listCalls[2].cursor, "c2", "third request carries the second cursor");
});

test("loading stops when the last page is reached", async function () {
  const b = boot([
    { items: [item("a")], next_cursor: "cur-1", has_more: true },
    { items: [item("b")], next_cursor: null, has_more: false }
  ]);
  await settle(b.w);
  await settle(b.w);

  clickLoadMore(b.w);
  await settle(b.w);
  await settle(b.w);
  assert.strictEqual(b.w.document.getElementById("inbox-load-more-wrap").hidden, true,
    "control hidden at the end");

  clickLoadMore(b.w);
  fireObserver(b.w);
  await settle(b.w);
  await settle(b.w);

  assert.strictEqual(b.server.listCalls.length, 2, "no extra request past the last page");
});

test("the load-more button does not fire a duplicate request while one is in flight", async function () {
  const b = boot([
    { items: [item("a")], next_cursor: "cur-1", has_more: true }
  ]);
  await settle(b.w);
  await settle(b.w);

  let release;
  const gate = new Promise(function (r) { release = r; });
  b.w.MediaLinkAPI.listItems = function (params) {
    b.server.listCalls.push(Object.assign({}, params));
    return gate.then(function () {
      return {
        ok: true,
        data: { items: [item("b")], next_cursor: null, has_more: false }
      };
    });
  };

  // Click twice while the first request is still waiting on the gate.
  clickLoadMore(b.w);
  clickLoadMore(b.w);
  await settle(b.w);

  assert.strictEqual(b.server.listCalls.length, 2, "only one extra request while in flight");

  release();
  await settle(b.w);
  await settle(b.w);

  assert.strictEqual(b.server.listCalls.length, 2, "still only one extra request once it lands");
  assert.strictEqual(cards(b.w).length, 2, "the gated page was appended once");
});

test("scrolling the sentinel into view loads the next page", async function () {
  const b = boot([
    { items: [item("a")], next_cursor: "cur-1", has_more: true },
    { items: [item("b")], next_cursor: null, has_more: false }
  ]);
  await settle(b.w);
  await settle(b.w);

  assert.ok(b.w.__observers.length >= 1, "an observer is watching the inbox sentinel");
  fireObserver(b.w);
  await settle(b.w);
  await settle(b.w);

  assert.strictEqual(b.server.listCalls.length, 2, "observer triggered a second page request");
  assert.strictEqual(b.server.listCalls[1].cursor, "cur-1", "observer request carries the cursor");
  assert.deepStrictEqual(titles(b.w), ["Item a", "Item b"], "second page appended");
});

test("the observer does not fire a request when there are no more pages", async function () {
  const b = boot([
    { items: [item("a")], next_cursor: null, has_more: false }
  ]);
  await settle(b.w);
  await settle(b.w);

  fireObserver(b.w);
  await settle(b.w);
  await settle(b.w);

  assert.strictEqual(b.server.listCalls.length, 1, "no extra request when the queue is complete");
  assert.strictEqual(cards(b.w).length, 1, "first page remains");
});

test("a fresh reload resets the cursor to page one", async function () {
  const b = boot([
    { items: [item("a")], next_cursor: "cur-1", has_more: true },
    { items: [item("b")], next_cursor: "cur-2", has_more: true },
    { items: [item("c")], next_cursor: null, has_more: false }
  ]);
  await settle(b.w);
  await settle(b.w);

  clickLoadMore(b.w);
  await settle(b.w);
  await settle(b.w);
  assert.strictEqual(b.server.listCalls[1].cursor, "cur-1", "second page used the cursor");

  // A change in another tab moves the server token and the poller reloads the
  // inbox from scratch. A stale cursor must not leak into that request.
  b.server.changeToken = "t2";
  b.server.poll();
  await settle(b.w);
  await settle(b.w);

  assert.ok(b.server.listCalls.length >= 3, "the cross-tab reload fetched the inbox");
  var last = b.server.listCalls[b.server.listCalls.length - 1];
  assertNoCursor(last, "reload request starts from the first page");
  assert.deepStrictEqual(titles(b.w), ["Item a"], "the queue is redrawn from page one");
  assert.strictEqual(b.w.document.getElementById("inbox-load-more-wrap").hidden, false,
    "load-more reflects the first page's has_more");
});

test("pagination keeps the inbox tag filter, oldest first", async function () {
  const b = boot([
    { items: [item("a")], next_cursor: "cur-1", has_more: true },
    { items: [item("b")], next_cursor: null, has_more: false }
  ]);
  await settle(b.w);
  await settle(b.w);

  clickLoadMore(b.w);
  await settle(b.w);
  await settle(b.w);

  assert.strictEqual(b.server.listCalls.length, 2, "both pages requested");
  b.server.listCalls.forEach(function (call, i) {
    // The params cross the jsdom realm boundary, so compare the values rather
    // than the arrays themselves.
    assert.strictEqual(call.tags.length, 1, "request " + i + " asks for one tag");
    assert.strictEqual(call.tags[0], "inbox", "request " + i + " asks for the inbox tag");
    assert.strictEqual(call.sort, "created_at", "request " + i + " sorts by creation date");
    assert.strictEqual(call.order, "asc", "request " + i + " is oldest first");
  });
});

test("triaging a card keeps the cursor state intact", async function () {
  const b = boot([
    {
      items: [
        item("a", { title: "First", tags: ["inbox", "fiction"], tag_ids: ["t0", "t1"] }),
        item("b", { title: "Second", tags: ["inbox"], tag_ids: ["t0"] })
      ],
      next_cursor: "cur-1",
      has_more: true
    },
    {
      items: [item("c", { title: "Third", tags: ["inbox"], tag_ids: ["t0"] })],
      next_cursor: null,
      has_more: false
    }
  ], {
    tags: [
      { id: "t0", name: "inbox" },
      { id: "t1", name: "fiction" }
    ]
  });
  await settle(b.w);
  await settle(b.w);

  // Wait for the first card's picker to be drawn; applying reads its checked
  // boxes, and the tag list plus suggestions arrive asynchronously.
  await settleUntil(b.w, function () {
    var p = b.w.document.getElementById("tag-picker-a");
    return p && p.querySelectorAll("input[type=checkbox]").length === 1;
  }, "the first card's tag picker");

  b.w.document.querySelector('[data-inbox-apply="a"]').click();

  await settleUntil(b.w, function () {
    return b.server.patches.length === 1 && cards(b.w).length === 1;
  }, "the first card to be applied and removed");

  assert.strictEqual(b.server.patches[0].id, "a", "the write targets the triaged card");
  assert.strictEqual(b.server.patches[0].body.tags.join(","), "fiction",
    "the inbox marker is dropped from the write");
  assert.deepStrictEqual(cardIds(b.w), ["b"], "the remaining card stays on screen");
  assert.strictEqual(b.w.document.getElementById("inbox-load-more-wrap").hidden, false,
    "load-more still reflects the server's has_more");

  // The cursor belongs to the queue, not the rendered cards, so loading the
  // next page after triaging still uses the cursor from the first page.
  clickLoadMore(b.w);
  await settleUntil(b.w, function () {
    return b.server.listCalls.length === 2 && cards(b.w).length === 2;
  }, "the next page after triaging a card");

  assert.strictEqual(b.server.listCalls[1].cursor, "cur-1",
    "the cursor survived the card removal");
  assert.deepStrictEqual(cardIds(b.w), ["b", "c"],
    "the remaining card and the next page are both shown");
});

(async function () {
  console.log("inbox pagination behavioral tests:");
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log("  ok - " + name);
    } catch (e) {
      console.error("  FAIL - " + name);
      console.error(e);
      process.exitCode = 1;
    }
    live.forEach(function (w) {
      try { w.close(); } catch (e) { /* already closed */ }
    });
    live.length = 0;
  }
  console.log("done.");
})().catch(function (err) {
  console.error(err);
  live.forEach(function (w) { try { w.close(); } catch (e) { /* already closed */ } });
  process.exitCode = 1;
});
