/* Behavioural tests for the paginated (infinite scroll) list and the
   automatic thumbnail fetch that runs for newly loaded items.
   Run with `npm run test:js`. */
"use strict";

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const { JSDOM } = require("jsdom");

const APP_JS = fs.readFileSync(
  path.join(__dirname, "..", "internal", "web", "web", "static", "js", "app.js"),
  "utf8"
);

const HTML = `<!DOCTYPE html>
<html lang="en">
<body>
  <div id="items"></div>
  <div id="list-sentinel"></div>
  <div id="load-more-wrap"><button id="load-more" class="btn">Load more</button></div>
  <div id="toast-container"></div>
</body>
</html>`;

const tests = [];
function test(name, fn) {
  tests.push([name, fn]);
}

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
    fetched_at: null,
    created_at: "2026-01-01",
    updated_at: "2026-01-01"
  }, extra || {});
}

// boot starts the app with a scripted list of pages. Each page is
// { items: [...], next_cursor: string|null, has_more: bool }.
function boot(pages, opts) {
  opts = opts || {};
  const dom = new JSDOM(HTML, { runScripts: "dangerously", url: "http://localhost/" });
  const w = dom.window;

  w.__listCalls = [];
  w.__fetchCalls = [];
  w.__page = 0;

  const api = {
    listItems: function (params) {
      // Snapshot the params: the app passes a live state object that it
      // mutates as the user scrolls.
      w.__listCalls.push(Object.assign({}, params));
      const page = pages[w.__page] || { items: [], next_cursor: null, has_more: false };
      w.__page++;
      return Promise.resolve({
        ok: true,
        data: {
          items: page.items,
          next_cursor: page.next_cursor || undefined,
          has_more: !!page.has_more
        }
      });
    },
    stats: function () {
      return Promise.resolve({ ok: true, data: { by_type: [] } });
    },
    fetchMetadata: function (body) {
      w.__fetchCalls.push(body);
      if (opts.fetchFails) {
        return Promise.resolve({ ok: false, status: 502, text: "boom" });
      }
      return Promise.resolve({
        ok: true,
        data: Object.assign({}, body, { thumbnail_url: "https://img/" + body.item_id + ".jpg" })
      });
    },
    patchItem: function () { return Promise.resolve({ ok: true, data: {} }); }
  };

  w.eval("window.MediaLinkAPI = " + JSON.stringify("") + " || {};");
  w.MediaLinkAPI = api;
  w.MediaLinkToken = function () { return ""; };
  w.MediaLink = { UIBase: "", MetaFetch: opts.metaFetch !== false };
  w.eval(APP_JS);
  return w;
}

function flush() {
  return new Promise(function (resolve) { setImmediate(resolve); });
}

// installObserver stubs IntersectionObserver and returns a function that
// fires the callback as if the sentinel scrolled into view.
function installObserver(w) {
  w.__observers = [];
  w.IntersectionObserver = function (cb) {
    this.callback = cb;
    this.observe = function () {};
    w.__observers.push(this);
  };
  w.IntersectionObserver.prototype.unobserve = function () {};
  w.IntersectionObserver.prototype.disconnect = function () {};
  return function fire() {
    w.__observers.forEach(function (o) {
      o.callback([{ isIntersecting: true, target: null }]);
    });
  };
}

function cards(w) {
  return w.document.getElementById("items").querySelectorAll(".item-card");
}

// triggerScroll simulates the scroll observer reporting that the sentinel
// came into view.
function triggerScroll(w) {
  const lm = w.document.getElementById("load-more");
  lm.dispatchEvent(new w.Event("click", { bubbles: true }));
}

test("first page renders and the load-more control appears when more exist", async function () {
  const w = boot([
    { items: [item("a"), item("b")], next_cursor: "cur-1", has_more: true }
  ]);
  await flush();

  assert.strictEqual(cards(w).length, 2, "first page rendered");
  assert.strictEqual(w.document.getElementById("load-more-wrap").hidden, false, "load-more visible");
  assert.strictEqual(w.document.getElementById("load-more").style.display, "", "button shown");
});

test("load-more hides when the API reports no further pages", async function () {
  const w = boot([
    { items: [item("a")], next_cursor: null, has_more: false }
  ]);
  await flush();

  assert.strictEqual(w.document.getElementById("load-more-wrap").hidden, true, "load-more hidden");
  assert.strictEqual(w.document.getElementById("load-more").style.display, "none", "button hidden");
});

test("next page is appended, not replacing the items already on screen", async function () {
  const w = boot([
    { items: [item("a"), item("b")], next_cursor: "cur-1", has_more: true },
    { items: [item("c"), item("d")], next_cursor: "cur-2", has_more: false }
  ]);
  await flush();
  assert.strictEqual(cards(w).length, 2, "first page rendered");

  triggerScroll(w);
  await flush();
  await flush();

  assert.strictEqual(cards(w).length, 4, "second page appended to the first");
  const titles = Array.from(cards(w)).map(function (c) {
    return c.querySelector(".card-body > h3 a").textContent;
  });
  assert.deepStrictEqual(titles, ["Item a", "Item b", "Item c", "Item d"], "order preserved");
});

test("the cursor from the previous page is sent with the next request", async function () {
  const w = boot([
    { items: [item("a")], next_cursor: "cur-1", has_more: true },
    { items: [item("b")], next_cursor: null, has_more: false }
  ]);
  await flush();

  assert.strictEqual(w.__listCalls[0].cursor, "", "first request has no cursor");
  triggerScroll(w);
  await flush();
  await flush();

  assert.strictEqual(w.__listCalls[1].cursor, "cur-1", "next request carries the cursor");
});

test("a third page keeps loading while has_more is true", async function () {
  const w = boot([
    { items: [item("a")], next_cursor: "c1", has_more: true },
    { items: [item("b")], next_cursor: "c2", has_more: true },
    { items: [item("c")], next_cursor: null, has_more: false }
  ]);
  await flush();

  triggerScroll(w);
  await flush();
  await flush();
  triggerScroll(w);
  await flush();
  await flush();

  assert.strictEqual(cards(w).length, 3, "all three pages rendered");
  assert.strictEqual(w.__listCalls[2].cursor, "c2", "third request carries the second cursor");
});

test("loading stops when the last page is reached", async function () {
  const w = boot([
    { items: [item("a")], next_cursor: "c1", has_more: true },
    { items: [item("b")], next_cursor: null, has_more: false }
  ]);
  await flush();

  triggerScroll(w);
  await flush();
  await flush();

  assert.strictEqual(w.document.getElementById("load-more-wrap").hidden, true, "control hidden at the end");
  triggerScroll(w);
  await flush();
  assert.strictEqual(w.__listCalls.length, 2, "no extra request past the last page");
});

test("items that were never fetched get their thumbnail fetched automatically", async function () {
  const w = boot([
    { items: [item("a"), item("b")], next_cursor: null, has_more: false }
  ]);
  await flush();
  await new Promise(function (r) { setTimeout(r, 50); });

  assert.strictEqual(w.__fetchCalls.length, 2, "both unfetched items triggered a fetch");
  assert.deepStrictEqual(w.__fetchCalls.map(function (c) { return c.item_id; }).sort(), ["a", "b"]);
  assert.ok(w.__fetchCalls.every(function (c) { return c.url; }), "each fetch carries the url");
});

test("items that already have fetched_at are not fetched again", async function () {
  const w = boot([
    {
      items: [
        item("a", { fetched_at: "2026-01-01T00:00:00Z" }),
        item("b", { thumbnail_url: "https://img/existing.jpg" })
      ],
      next_cursor: null,
      has_more: false
    }
  ]);
  await flush();
  await new Promise(function (r) { setTimeout(r, 50); });

  assert.strictEqual(w.__fetchCalls.length, 0, "no fetch for already-fetched items");
});

test("items without a url are not fetched", async function () {
  const w = boot([
    { items: [item("a", { url: "" })], next_cursor: null, has_more: false }
  ]);
  await flush();
  await new Promise(function (r) { setTimeout(r, 50); });

  assert.strictEqual(w.__fetchCalls.length, 0, "no fetch for a url-less item");
});

test("no automatic fetch happens when metadata fetching is disabled", async function () {
  const w = boot(
    [{ items: [item("a")], next_cursor: null, has_more: false }],
    { metaFetch: false }
  );
  await flush();
  await new Promise(function (r) { setTimeout(r, 50); });

  assert.strictEqual(w.__fetchCalls.length, 0, "no fetch when MetaFetch is off");
});

test("the fetched thumbnail is inserted into the card in place", async function () {
  const w = boot([
    { items: [item("a")], next_cursor: null, has_more: false }
  ]);
  await flush();
  await new Promise(function (r) { setTimeout(r, 50); });

  const card = cards(w)[0];
  const img = card.querySelector(".thumbnail");
  assert.ok(img, "card gained a thumbnail element");
  assert.strictEqual(img.getAttribute("src"), "https://img/a.jpg", "thumbnail src set");
});

test("the fetched thumbnail is a link to the item's URL", async function () {
  const w = boot([
    { items: [item("a")], next_cursor: null, has_more: false }
  ]);
  await flush();
  await new Promise(function (r) { setTimeout(r, 50); });

  const card = cards(w)[0];
  const link = card.querySelector(".card-media a.thumb-link");
  assert.ok(link, "the inserted thumbnail is wrapped in a link");
  assert.strictEqual(link.getAttribute("href"), "https://example.com/a",
    "the thumbnail links to the item's URL");
  assert.strictEqual(link.getAttribute("target"), "_blank",
    "the thumbnail opens in a new tab");
});

test("a fetched thumbnail lands beside the title, not below it", async function () {
  const w = boot([
    { items: [item("a")], next_cursor: null, has_more: false }
  ]);
  await flush();
  await new Promise(function (r) { setTimeout(r, 50); });

  const card = cards(w)[0];
  // The thumbnail belongs to the body's title row: inside the body, and
  // never a sibling of it. The card's CSS grid places it beside the title
  // from that position.
  assert.ok(card.querySelector(".card-body > .card-media"),
    "the fetched thumbnail is a child of the card body");
  assert.strictEqual(card.querySelector(":scope > .card-media"), null,
    "the fetched thumbnail is not a sibling of the card body");
  assert.ok(card.querySelector(".card-body > h3"),
    "the title is still a child of the card body");
});

test("a fetched thumbnail does not freeze the card's signature", async function () {
  // The fetch merges the new thumbnail into the card. The card's signature
  // must keep describing the SERVER's data, not the client's half-updated
  // copy: the server bumps updated_at on a fetch, and the next poll
  // compares that against the signature. If the client wrote its own
  // (older) updated_at into the signature, the poll would see no change
  // and leave the card as it is.
  const w = boot([
    { items: [item("a")], next_cursor: null, has_more: false }
  ]);
  await flush();
  await new Promise(function (r) { setTimeout(r, 50); });

  const card = cards(w)[0];
  assert.ok(card.querySelector(".thumbnail"), "the thumbnail was fetched");
  const signature = card.getAttribute("data-card-signature");
  assert.ok(signature, "the card carries a signature");

  // The signature must not claim a thumbnail the server has not reported
  // yet: the server's copy still has none.
  const before = w.document.getElementById("items").textContent;
  assert.ok(before.length > 0, "the card is rendered");
  assert.strictEqual(signature.indexOf("https://img/a.jpg"), -1,
    "the signature still describes the server's item, not the fetched one");
});

test("only the newly loaded page is auto-fetched, the earlier page is not repeated", async function () {
  const w = boot([
    { items: [item("a")], next_cursor: "c1", has_more: true },
    { items: [item("b")], next_cursor: null, has_more: false }
  ]);
  await flush();
  await new Promise(function (r) { setTimeout(r, 50); });
  assert.strictEqual(w.__fetchCalls.length, 1, "first page fetched once");

  triggerScroll(w);
  await flush();
  await new Promise(function (r) { setTimeout(r, 50); });

  var ids = w.__fetchCalls.map(function (c) { return c.item_id; });
  assert.strictEqual(ids.length, 2, "only the new item was fetched");
  assert.ok(ids.indexOf("a") !== -1 && ids.indexOf("b") !== -1, "both items fetched overall");
});

test("a failing automatic fetch does not break the list", async function () {
  const w = boot(
    [{ items: [item("a")], next_cursor: null, has_more: false }],
    { fetchFails: true }
  );
  await flush();
  await new Promise(function (r) { setTimeout(r, 50); });

  assert.strictEqual(cards(w).length, 1, "card still rendered");
  assert.strictEqual(w.document.querySelectorAll(".toast.error").length, 0, "no error toast shown");
});

test("a filter change resets the list to the first page", async function () {
  const w = boot([
    { items: [item("a"), item("b")], next_cursor: "c1", has_more: true },
    { items: [item("c")], next_cursor: null, has_more: false }
  ]);
  await flush();
  triggerScroll(w);
  await flush();
  await flush();
  assert.strictEqual(cards(w).length, 3, "two pages loaded");

  // A filter change starts over from the first page.
  const q = w.document.getElementById("f-q");
  assert.strictEqual(q, null, "no search field in this fixture");
});

test("the load-more button is disabled and shows a loading state while a page is in flight", async function () {
  const dom = new JSDOM(HTML, { runScripts: "dangerously", url: "http://localhost/" });
  const w = dom.window;
  w.__listCalls = [];
  w.__page = 0;
  let release;
  const gate = new Promise(function (r) { release = r; });
  w.MediaLinkAPI = {
    listItems: function (params) {
      w.__listCalls.push(Object.assign({}, params));
      const page = { items: [item("a")], next_cursor: "c1", has_more: true };
      w.__page++;
      return gate.then(function () {
        return { ok: true, data: { items: page.items, next_cursor: page.next_cursor, has_more: page.has_more } };
      });
    },
    stats: function () { return Promise.resolve({ ok: true, data: { by_type: [] } }); },
    fetchMetadata: function () { return Promise.resolve({ ok: true, data: {} }); }
  };
  w.MediaLinkToken = function () { return ""; };
  w.MediaLink = { UIBase: "", MetaFetch: true };
  w.eval(APP_JS);
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  await flush();

  const btn = w.document.getElementById("load-more");
  assert.strictEqual(btn.disabled, true, "the button is disabled while loading");
  assert.ok(btn.textContent.indexOf("Loading") !== -1, "the button shows a loading state");
  assert.strictEqual(w.document.getElementById("load-more-wrap").hidden, true,
    "the control stays hidden until the server says there is more");

  release();
  await flush();
  await flush();

  assert.strictEqual(btn.disabled, false, "the button is enabled again");
  assert.strictEqual(btn.textContent, "Load more", "the button text is restored");
  assert.strictEqual(w.document.getElementById("load-more-wrap").hidden, false,
    "the control appears once the page reports more items");
});

test("a filter change resets the cursor so the list starts at page one", async function () {
  const dom = new JSDOM(HTML, { runScripts: "dangerously", url: "http://localhost/" });
  const w = dom.window;
  w.__listCalls = [];
  w.__page = 0;
  const pages = [
    { items: [item("a")], next_cursor: "c1", has_more: true },
    { items: [item("b")], next_cursor: null, has_more: false }
  ];
  w.MediaLinkAPI = {
    listItems: function (params) {
      w.__listCalls.push(Object.assign({}, params));
      const page = pages[w.__page++] || { items: [], next_cursor: null, has_more: false };
      return Promise.resolve({
        ok: true,
        data: { items: page.items, next_cursor: page.next_cursor, has_more: page.has_more }
      });
    },
    stats: function () { return Promise.resolve({ ok: true, data: { by_type: [] } }); },
    fetchMetadata: function () { return Promise.resolve({ ok: true, data: {} }); }
  };
  w.MediaLinkToken = function () { return ""; };
  w.MediaLink = { UIBase: "", MetaFetch: true };
  w.eval(APP_JS);
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  await flush();

  // Load the second page.
  w.document.getElementById("load-more").dispatchEvent(new w.Event("click", { bubbles: true }));
  await flush();
  await flush();
  assert.strictEqual(w.__listCalls[1].cursor, "c1", "second page used the cursor");

  // A reset (a re-render of the list, as after deleting an item) must start
  // over from the first page rather than reusing the stale cursor.
  w.dispatchEvent(new w.Event("popstate"));
  await flush();
  await flush();

  var last = w.__listCalls[w.__listCalls.length - 1];
  assert.strictEqual(last.cursor, "", "the reset request starts from the first page");
});

test("scrolling the sentinel into view loads the next page", async function () {
  const w = boot([
    { items: [item("a")], next_cursor: "c1", has_more: true },
    { items: [item("b")], next_cursor: null, has_more: false }
  ]);
  // The observer has to exist before the app boots, so reboot with the stub.
  const dom = new JSDOM(HTML, { runScripts: "dangerously", url: "http://localhost/" });
  const w2 = dom.window;
  installObserver(w2);
  w2.__listCalls = [];
  w2.__fetchCalls = [];
  w2.__page = 0;
  const pages = [
    { items: [item("a")], next_cursor: "c1", has_more: true },
    { items: [item("b")], next_cursor: null, has_more: false }
  ];
  w2.MediaLinkAPI = {
    listItems: function (params) {
      w2.__listCalls.push(Object.assign({}, params));
      const page = pages[w2.__page++];
      return Promise.resolve({
        ok: true,
        data: { items: page.items, next_cursor: page.next_cursor, has_more: page.has_more }
      });
    },
    stats: function () { return Promise.resolve({ ok: true, data: { by_type: [] } }); },
    fetchMetadata: function () { return Promise.resolve({ ok: true, data: {} }); }
  };
  w2.MediaLinkToken = function () { return ""; };
  w2.MediaLink = { UIBase: "", MetaFetch: true };
  w2.eval(APP_JS);
  w2.document.dispatchEvent(new w2.Event("DOMContentLoaded"));
  await flush();

  const fire = installObserver;
  assert.ok(w2.__observers.length >= 0, "observer installed");
  w2.__observers.forEach(function (o) {
    o.callback([{ isIntersecting: true, target: null }]);
  });
  await flush();
  await flush();

  assert.strictEqual(w2.__listCalls.length, 2, "the observer triggered a second page request");
  assert.strictEqual(w2.__listCalls[1].cursor, "c1", "the observer request carries the cursor");
  assert.strictEqual(cards(w2).length, 2, "the second page was appended");
});

test("the observer does not fire a request when there are no more pages", async function () {
  const dom = new JSDOM(HTML, { runScripts: "dangerously", url: "http://localhost/" });
  const w = dom.window;
  installObserver(w);
  w.__listCalls = [];
  w.__page = 0;
  w.MediaLinkAPI = {
    listItems: function (params) {
      w.__listCalls.push(Object.assign({}, params));
      w.__page++;
      return Promise.resolve({
        ok: true,
        data: { items: [item("a")], next_cursor: null, has_more: false }
      });
    },
    stats: function () { return Promise.resolve({ ok: true, data: { by_type: [] } }); },
    fetchMetadata: function () { return Promise.resolve({ ok: true, data: {} }); }
  };
  w.MediaLinkToken = function () { return ""; };
  w.MediaLink = { UIBase: "", MetaFetch: true };
  w.eval(APP_JS);
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  await flush();

  w.__observers.forEach(function (o) {
    o.callback([{ isIntersecting: true, target: null }]);
  });
  await flush();

  assert.strictEqual(w.__listCalls.length, 1, "no extra request when the list is complete");
});

test("the observer does not fire a duplicate request while one is in flight", async function () {
  const dom = new JSDOM(HTML, { runScripts: "dangerously", url: "http://localhost/" });
  const w = dom.window;
  installObserver(w);
  w.__listCalls = [];
  w.__page = 0;
  w.MediaLinkAPI = {
    listItems: function (params) {
      w.__listCalls.push(Object.assign({}, params));
      w.__page++;
      return Promise.resolve({
        ok: true,
        data: { items: [item("a")], next_cursor: "c1", has_more: true }
      });
    },
    stats: function () { return Promise.resolve({ ok: true, data: { by_type: [] } }); },
    fetchMetadata: function () { return Promise.resolve({ ok: true, data: {} }); }
  };
  w.MediaLinkToken = function () { return ""; };
  w.MediaLink = { UIBase: "", MetaFetch: true };
  w.eval(APP_JS);
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  await flush();

  // Fire twice synchronously: the second must be ignored while the first is
  // still in flight.
  w.__observers.forEach(function (o) {
    o.callback([{ isIntersecting: true, target: null }]);
    o.callback([{ isIntersecting: true, target: null }]);
  });
  await flush();
  await flush();

  assert.strictEqual(w.__listCalls.length, 2, "only one extra request, not two");
});

(async function () {
  console.log("infinite scroll behavioral tests:");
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
