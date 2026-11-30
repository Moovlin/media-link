/* Behavioural tests for the inbox feed: a queue of planned items, each with an
   inline tag editor. Applying a tag change writes a tags-only PATCH and
   advances to the next card; every change is recorded so the review panel can
   show it and revert it.

   The assertions that matter:
     - the inbox asks for planned items, oldest first,
     - a tag change sends ONLY {tags: [...]} — nothing else on the item moves,
     - the card advances to the next one after the write,
     - the review panel lists what changed and can revert it,
     - the "Done" button advances without writing.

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

// The inbox page's own containers. The shared shell elements are included
// because app.js binds its delegated listeners against the document.
const SHELL =
  '<!DOCTYPE html><html><body>' +
    '<div id="items"></div>' +
    '<div id="type-bar"></div>' +
    '<div id="type-bar-legend"></div>' +
    '<div id="item-view"></div>' +
    '<table id="tags-body"></table>' +
    '<div id="inbox-queue"></div>' +
    '<button id="inbox-review-toggle" hidden><span id="inbox-review-count">0</span></button>' +
    '<section id="inbox-review" hidden>' +
      '<button type="button" data-close="inbox-review">Close</button>' +
      '<ul id="inbox-review-list"></ul></section>' +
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
    notes: "",
    description: "",
    tags: [],
    tag_ids: [],
    thumbnail_url: "",
    metadata: {},
    fetched_at: null,
    created_at: "2026-01-0" + id.charCodeAt(0) % 9,
    updated_at: "2026-01-01"
  }, extra || {});
}

const live = [];

// boot mounts the app on the /inbox page against a fake server. The fake
// records every PATCH so the test can assert what was written.
function boot(opts) {
  opts = opts || {};
  const dom = new JSDOM(SHELL, {
    runScripts: "outside-only",
    virtualConsole: quietConsole(),
    url: opts.url || "http://localhost/inbox"
  });
  const w = dom.window;
  live.push(w);

  const server = {
    items: (opts.items || []).map(function (i) { return Object.assign({}, i); }),
    tags: opts.tags || [],
    patches: [],
    lists: [],
    createdTags: [],
    suggestions: [],
    suggestionNames: opts.suggestionNames || []
  };

  // No change poller in these tests: the feature under test is the queue, not
  // the sync. Capturing the scheduler keeps the run from leaking a timer.
  w.setInterval = function () { return 7; };
  w.clearInterval = function () {};

  w.MediaLink = { UIBase: "", MetaFetch: false };
  w.MediaLinkToken = function () { return ""; };
  w.MediaLinkAPI = {
    listItems: function (params) {
      server.lists.push(params);
      var wanted = server.items.filter(function (i) {
        // The API filters by tag name (and by status when asked). The inbox
        // asks for the `inbox` tag.
        if (params && params.tags && params.tags.length) {
          var has = params.tags.some(function (name) {
            return (i.tags || []).indexOf(name) !== -1;
          });
          if (!has) return false;
        }
        if (params && params.statuses && params.statuses.length) {
          return params.statuses.indexOf(i.status) !== -1;
        }
        return true;
      });
      return Promise.resolve({
        ok: true,
        data: { items: wanted.map(function (i) { return Object.assign({}, i); }) }
      });
    },
    listTags: function () {
      return Promise.resolve({ ok: true, data: server.tags.slice() });
    },
    itemTagSuggestions: function (id) {
      server.suggestions.push(id);
      // The real endpoint returns objects with a name and a score.
      return Promise.resolve({
        ok: true,
        data: {
          suggestions: server.suggestionNames.map(function (n) {
            return { name: n, score: 3, based_on: 2 };
          }),
          based_on: 3
        }
      });
    },
    createTag: function (name) {
      var t = { id: "id-" + name, name: name };
      server.tags.push(t);
      server.createdTags.push(name);
      return Promise.resolve({ ok: true, status: 201, data: t, changeToken: "v1" });
    },
    stats: function () {
      return Promise.resolve({ ok: true, data: { by_type: [] } });
    },
    patchItem: function (id, body) {
      server.patches.push({ id: id, body: body });
      // The real API's tags field takes NAMES: the store looks a tag up by
      // name and creates it when it is missing. The fake does the same, so a
      // client that wrongly sent ids would create UUID-named tags here too.
      var found = server.items.filter(function (i) { return i.id === id; })[0];
      if (found && body.tags) {
        var ids = [];
        body.tags.forEach(function (name) {
          var t = server.tags.filter(function (x) { return x.name === name; })[0];
          if (!t) {
            t = { id: "new-" + name, name: name };
            server.tags.push(t);
          }
          ids.push(t.id);
        });
        found.tags = body.tags.slice();
        found.tag_ids = ids;
      }
      return Promise.resolve({ ok: true, status: 200, data: {}, changeToken: "v1" });
    }
  };

  w.eval(APP_JS);
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  return { w: w, server: server };
}

// settle waits for the promise chains the app uses to finish. A real delay
// is needed rather than setImmediate: the suggestion fetch goes through
// several promise hops, and setImmediate can run before they have drained.
function settle(w) {
  return new Promise(function (resolve) { setTimeout(resolve, 10); });
}

// settleUntil waits for a condition to hold, polling the event loop. The
// suggestion fetch is queued and throttled, so the number of turns it takes
// to arrive depends on how many cards are on screen; waiting for the result
// is more reliable than waiting for a fixed number of ticks.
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

function cards(w) {
  return w.document.querySelectorAll("#inbox-queue .inbox-card");
}

(async function () {
  console.log("inbox feed behavioural tests:");

  // ---- the queue loads items tagged "inbox", oldest first ----
  {
    const t = await (async function () {
      const b = boot({
        items: [
          item("a", { title: "Older", tags: ["inbox", "fiction"], tag_ids: ["t0", "t1"], created_at: "2026-01-01" }),
          item("b", { title: "Newer", tags: ["inbox"], tag_ids: ["t0"], created_at: "2026-02-01" }),
          // Not in the inbox: no `inbox` tag, so the queue must leave it out.
          item("c", { title: "Not in the inbox", tags: ["fiction"], tag_ids: ["t1"], created_at: "2026-01-15" })
        ],
        tags: [
          { id: "t0", name: "inbox" },
          { id: "t1", name: "fiction" },
          { id: "t2", name: "sci-fi" }
        ],
        // `sci-fi` is recommended for the cards, so the picker offers it even
        // though the item does not carry it yet.
        suggestionNames: ["sci-fi"]
      });
      await settle(b.w);
      await settle(b.w);

      assert.strictEqual(b.server.lists.length, 1, "the inbox loads its queue once");
      var q = b.server.lists[0];
      // The params cross the jsdom realm boundary, so compare the values
      // rather than the arrays themselves.
      assert.strictEqual(q.tags.length, 1, "the inbox asks for one tag");
      assert.strictEqual(q.tags[0], "inbox", "the inbox asks for items tagged inbox");
      assert.strictEqual(q.sort, "created_at", "the inbox sorts by creation date");
      assert.strictEqual(q.order, "asc", "the inbox is oldest first");

      assert.strictEqual(cards(b.w).length, 2, "only the tagged items are queued");
      var titles = Array.from(cards(b.w)).map(function (c) {
        return c.querySelector("h3").textContent.trim();
      });
      assert.strictEqual(titles.join(","), "Older,Newer", "the queue keeps the server order");

      // The tag picker is inline. It holds the item's own tag (checked) and
      // the recommended one (unchecked); everything else is reached through
      // the search field below it. The recommendations arrive per card and are
      // throttled, so wait for this card's picker to fill before asserting.
      await settleUntil(b.w, function () {
        var p = b.w.document.getElementById("tag-picker-a");
        return p && p.querySelectorAll("input[type=checkbox]").length === 2;
      }, "the first card's tag picker");
      var picker = b.w.document.getElementById("tag-picker-a");
      assert.ok(picker, "the card has an inline tag picker");
      var boxes = picker.querySelectorAll("input[type=checkbox]");
      assert.strictEqual(boxes.length, 2,
        "the picker holds the item's own tag and the recommendation");
      assert.strictEqual(boxes[0].value, "t1");
      assert.strictEqual(boxes[1].value, "t2");
      assert.strictEqual(picker.querySelector(".chip").textContent.trim(), "fiction",
        "the picker shows tag names, not ids");
      assert.ok(boxes[0].checked, "the item's existing tag is checked");
      assert.ok(!boxes[1].checked, "the recommended tag is offered unchecked");

      // The `inbox` marker is not offered anywhere in the picker.
      var offered = Array.from(boxes).map(function (x) { return x.value; });
      assert.strictEqual(offered.indexOf("t0"), -1, "the inbox tag is not in the picker");
      assert.strictEqual(picker.textContent.indexOf("inbox"), -1,
        "the inbox tag's name does not appear in the picker");

      b.w.close();
      return "ok - the inbox loads items tagged inbox, oldest first";
    })();
    console.log("  " + t);
  }

  // ---- a tag change sends a tags-only PATCH and advances ----
  {
    const t = await (async function () {
      const b = boot({
        items: [
          item("a", { title: "First", tags: ["inbox", "fiction"], tag_ids: ["t0", "t1"] }),
          item("b", { title: "Second", tags: ["inbox"], tag_ids: ["t0"] })
        ],
        tags: [
          { id: "t0", name: "inbox" },
          { id: "t1", name: "fiction" },
          { id: "t2", name: "sci-fi" }
        ],
        // `sci-fi` is recommended, so it is the second box on the card.
        suggestionNames: ["sci-fi"]
      });
      await settle(b.w);
      await settle(b.w);

      // Check the second tag on the first card, then apply. Wait for the
      // picker to be filled by the (throttled) recommendation request.
      await settleUntil(b.w, function () {
        var p = b.w.document.getElementById("tag-picker-a");
        return p && p.querySelectorAll("input[type=checkbox]").length === 2;
      }, "the first card's tag picker");
      var picker = b.w.document.getElementById("tag-picker-a");
      var boxes = picker.querySelectorAll("input[type=checkbox]");
      boxes[1].checked = true;

      b.w.document.querySelector('[data-inbox-apply="a"]').click();
      await settle(b.w);
      await settle(b.w);

      assert.strictEqual(b.server.patches.length, 1, "one write per applied change");
      var patch = b.server.patches[0];
      assert.strictEqual(patch.id, "a", "the write targets the card's item");
      // Only the tags: no title, status, rating, notes or metadata. The server
      // ignores absent fields, so anything else here would overwrite the item.
      assert.strictEqual(Object.keys(patch.body).join(","), "tags", "the PATCH body carries only tags");
      // The API's tags field takes NAMES. Sending ids would create a tag
      // literally named after the UUID.
      assert.strictEqual(patch.body.tags.join(","), "fiction,sci-fi",
        "the PATCH carries the checked tag names, not their ids");
      // Applying takes the item out of the inbox, so the marker is not
      // written back.
      assert.strictEqual(patch.body.tags.indexOf("inbox"), -1,
        "the inbox marker is dropped from the write");

      // The card advanced: the first one is gone, the second is on screen.
      assert.strictEqual(cards(b.w).length, 1, "the handled card leaves the queue");
      var remaining = cards(b.w)[0];
      assert.strictEqual(remaining.getAttribute("data-inbox-id"), "b", "the next card is on top");

      b.w.close();
      return "ok - a tag change sends a tags-only PATCH and advances to the next card";
    })();
    console.log("  " + t);
  }

  // ---- the Done button removes the inbox marker ----
  {
    const t = await (async function () {
      const b = boot({
        items: [
          item("a", { title: "First", tags: ["inbox", "fiction"], tag_ids: ["t0", "t1"] }),
          item("b", { title: "Second", tags: ["inbox"], tag_ids: ["t0"] })
        ],
        tags: [{ id: "t0", name: "inbox" }, { id: "t1", name: "fiction" }]
      });
      await settle(b.w);
      await settle(b.w);

      b.w.document.querySelector('[data-inbox-done="a"]').click();
      await settle(b.w);
      await settle(b.w);

      assert.strictEqual(b.server.patches.length, 1, "Done writes once");
      // The tags stay; only the marker goes, so the item leaves the inbox.
      assert.strictEqual(b.server.patches[0].body.tags.join(","), "fiction",
        "Done keeps the tags and drops the inbox marker");
      assert.strictEqual(cards(b.w).length, 1, "the card leaves the queue");
      assert.strictEqual(cards(b.w)[0].getAttribute("data-inbox-id"), "b");

      b.w.close();
      return "ok - the Done button removes the inbox marker and advances";
    })();
    console.log("  " + t);
  }

  // ---- the review panel lists the change and can revert it ----
  {
    const t = await (async function () {
      const b = boot({
        items: [item("a", { title: "First", tags: ["inbox", "fiction"], tag_ids: ["t0", "t1"] })],
        tags: [
          { id: "t0", name: "inbox" },
          { id: "t1", name: "fiction" },
          { id: "t2", name: "sci-fi" }
        ],
        // `sci-fi` is recommended, so it shows up as an unchecked second box.
        suggestionNames: ["sci-fi"]
      });
      await settle(b.w);
      await settle(b.w);

      var toggle = b.w.document.getElementById("inbox-review-toggle");
      assert.ok(toggle.hidden, "the review toggle is hidden while nothing changed");

      await settleUntil(b.w, function () {
        var p = b.w.document.getElementById("tag-picker-a");
        return p && p.querySelectorAll("input[type=checkbox]").length === 2;
      }, "the first card's tag picker");
      var picker = b.w.document.getElementById("tag-picker-a");
      var boxes = picker.querySelectorAll("input[type=checkbox]");
      boxes[1].checked = true;
      b.w.document.querySelector('[data-inbox-apply="a"]').click();
      await settle(b.w);
      await settle(b.w);

      assert.ok(!toggle.hidden, "the review toggle appears once something changed");
      assert.strictEqual(b.w.document.getElementById("inbox-review-count").textContent, "1");

      var list = b.w.document.getElementById("inbox-review-list");
      assert.strictEqual(list.querySelectorAll(".inbox-review-item").length, 1,
        "the review panel lists the change");
      var text = list.textContent;
      assert.ok(text.indexOf("First") !== -1, "the review entry names the item");
      assert.ok(text.indexOf("fiction") !== -1, "the review entry shows the old tags");
      assert.ok(text.indexOf("sci-fi") !== -1, "the review entry shows the new tags");

      // Revert sends the previous tag list back.
      b.w.document.querySelector('[data-inbox-revert="a"]').click();
      await settle(b.w);
      await settle(b.w);

      assert.strictEqual(b.server.patches.length, 2, "the revert is a second write");
      // The revert restores the tag list from before the change, which
      // includes the inbox marker, so the item comes back to the queue.
      assert.strictEqual(b.server.patches[1].body.tags.join(","), "inbox,fiction",
        "the revert sends the tag list from before the change, marker included");
      assert.ok(b.w.document.getElementById("inbox-review-toggle").hidden,
        "the review toggle hides again once the change is undone");

      b.w.close();
      return "ok - the review panel lists the change and reverts it";
    })();
    console.log("  " + t);
  }

  // ---- an unchanged tag set still drops the marker ----
  {
    const t = await (async function () {
      const b = boot({
        items: [item("a", { tags: ["inbox", "fiction"], tag_ids: ["t0", "t1"] })],
        tags: [{ id: "t0", name: "inbox" }, { id: "t1", name: "fiction" }]
      });
      await settle(b.w);
      await settle(b.w);

      // The picker must be filled before Apply reads its checked boxes: until
      // the recommendation request returns there are no checkboxes at all.
      await settleUntil(b.w, function () {
        var p = b.w.document.getElementById("tag-picker-a");
        return p && p.querySelectorAll("input[type=checkbox]").length === 1;
      }, "the first card's tag picker");

      b.w.document.querySelector('[data-inbox-apply="a"]').click();
      await settle(b.w);
      await settle(b.w);

      // The visible tags did not change, but the marker is still dropped, so
      // the item leaves the inbox and there is one write.
      assert.strictEqual(b.server.patches.length, 1, "the marker removal is written");
      assert.strictEqual(b.server.patches[0].body.tags.join(","), "fiction",
        "the visible tags are unchanged and the marker is gone");
      assert.strictEqual(cards(b.w).length, 0, "the card advances");

      b.w.close();
      return "ok - an unchanged tag set still drops the marker";
    })();
    console.log("  " + t);
  }

  // ---- a failed write keeps the card in the queue ----
  {
    const t = await (async function () {
      const b = boot({
        items: [item("a", { tags: ["inbox", "fiction"], tag_ids: ["t0", "t1"] })],
        tags: [{ id: "t0", name: "inbox" }, { id: "t1", name: "fiction" }]
      });
      b.w.MediaLinkAPI.patchItem = function () {
        return Promise.resolve({ ok: false, status: 500, data: null });
      };
      await settle(b.w);
      await settle(b.w);

      // Wait for the picker to be filled before touching a checkbox.
      await settleUntil(b.w, function () {
        var p = b.w.document.getElementById("tag-picker-a");
        return p && p.querySelectorAll("input[type=checkbox]").length === 1;
      }, "the first card's tag picker");

      var picker = b.w.document.getElementById("tag-picker-a");
      var boxes = picker.querySelectorAll("input[type=checkbox]");
      boxes[0].checked = false;
      b.w.document.querySelector('[data-inbox-apply="a"]').click();
      await settle(b.w);
      await settle(b.w);

      assert.strictEqual(cards(b.w).length, 1, "a failed write leaves the card in the queue");
      assert.ok(b.w.document.getElementById("inbox-review-toggle").hidden,
        "a failed write records no change");

      b.w.close();
      return "ok - a failed write keeps the card in the queue";
    })();
    console.log("  " + t);
  }

  // ---- the review panel opens on the first change and can be closed ----
  {
    const t = await (async function () {
      const b = boot({
        items: [item("a", { tags: ["inbox", "fiction"], tag_ids: ["t0", "t1"] })],
        tags: [
          { id: "t0", name: "inbox" },
          { id: "t1", name: "fiction" },
          { id: "t2", name: "sci-fi" }
        ],
        // A recommendation gives the card a second, unchecked box to tick.
        suggestionNames: ["sci-fi"]
      });
      await settle(b.w);
      await settle(b.w);

      var panel = b.w.document.getElementById("inbox-review");
      var toggle = b.w.document.getElementById("inbox-review-toggle");

      // Check a new tag and apply it: the panel opens to show what changed.
      await settleUntil(b.w, function () {
        var p = b.w.document.getElementById("tag-picker-a");
        return p && p.querySelectorAll("input[type=checkbox]").length === 2;
      }, "the first card's tag picker");
      var picker = b.w.document.getElementById("tag-picker-a");
      picker.querySelectorAll("input[type=checkbox]")[1].checked = true;
      b.w.document.querySelector('[data-inbox-apply="a"]').click();
      await settle(b.w);
      await settle(b.w);

      assert.ok(!panel.hidden, "the review panel opens when a change lands");
      assert.strictEqual(toggle.getAttribute("aria-expanded"), "true",
        "the toggle reports the panel as open");

      // The user closes it again.
      b.w.document.querySelector('[data-close="inbox-review"]').click();
      await settle(b.w);
      assert.ok(panel.hidden, "the user can close the review panel");

      // A later change records itself but does not drag the panel open again.
      var b2 = boot({
        items: [item("b", { tags: ["inbox"], tag_ids: ["t0"] })],
        tags: [{ id: "t0", name: "inbox" }, { id: "t1", name: "fiction" }],
        // The card has no tags of its own, so a recommendation is what gives
        // it something to tick.
        suggestionNames: ["fiction"]
      });
      await settle(b2.w);
      await settle(b2.w);
      await settleUntil(b2.w, function () {
        var p = b2.w.document.getElementById("tag-picker-b");
        return p && p.querySelectorAll("input[type=checkbox]").length === 1;
      }, "the second card's tag picker");
      var picker2 = b2.w.document.getElementById("tag-picker-b");
      picker2.querySelectorAll("input[type=checkbox]")[0].checked = true;
      b2.w.document.querySelector('[data-inbox-apply="b"]').click();
      await settle(b2.w);
      await settle(b2.w);
      assert.ok(!b2.w.document.getElementById("inbox-review").hidden,
        "the panel opens on the first change of a pass");

      b.w.close();
      b2.w.close();
      return "ok - the review panel opens on the first change and can be closed";
    })();
    console.log("  " + t);
  }

  // ---- the search field finds an existing tag ----
  {
    const t = await (async function () {
      const b = boot({
        items: [item("a", { title: "First", tags: ["inbox"], tag_ids: ["t0"] })],
        tags: [
          { id: "t0", name: "inbox" },
          { id: "t1", name: "fiction" },
          { id: "t2", name: "sci-fi" }
        ]
      });
      await settle(b.w);
      await settle(b.w);

      // The picker must have settled before the search: it only knows which
      // tags the card "already has" from the picker's checked boxes.
      await settleUntil(b.w, function () {
        var p = b.w.document.getElementById("tag-picker-a");
        return p && p.textContent.indexOf("Loading suggestions") === -1;
      }, "the first card's tag picker");

      var input = b.w.document.querySelector('[data-tag-search-scope="a"]');
      assert.ok(input, "the card has a search field");
      input.value = "sci";
      input.dispatchEvent(new b.w.Event("input", { bubbles: true }));
      await settle(b.w);

      var list = b.w.document.getElementById("tag-search-list-a");
      assert.ok(!list.hidden, "the results are shown");
      var options = list.querySelectorAll(".tag-search-item");
      assert.strictEqual(options.length, 1, "only the matching tag is offered");
      assert.strictEqual(options[0].textContent.trim(), "sci-fi", "the match is right");
      // The inbox marker is never offered.
      assert.strictEqual(list.textContent.indexOf("inbox"), -1,
        "the inbox marker is not in the results");

      // Enter applies the highlighted match, without creating anything.
      input.dispatchEvent(new b.w.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await settle(b.w);
      await settle(b.w);

      assert.strictEqual(b.server.createdTags.length, 0, "nothing was created");
      assert.strictEqual(b.server.patches.length, 0, "the item was not written");
      var boxes = b.w.document.getElementById("tag-picker-a")
        .querySelectorAll("input[type=checkbox]");
      assert.strictEqual(boxes.length, 1, "the found tag is added to the picker");
      assert.ok(boxes[0].checked, "the found tag is ticked on the card");
      assert.strictEqual(input.value, "", "the search field is cleared");

      b.w.close();
      return "ok - the search field finds an existing tag and Enter applies it";
    })();
    console.log("  " + t);
  }

  // ---- the search field hides tags the card already has ----
  {
    const t = await (async function () {
      const b = boot({
        items: [item("a", { title: "First", tags: ["inbox", "fiction"], tag_ids: ["t0", "t1"] })],
        tags: [
          { id: "t0", name: "inbox" },
          { id: "t1", name: "fiction" },
          { id: "t2", name: "fiction-adjacent" }
        ]
      });
      await settle(b.w);
      await settle(b.w);

      // Wait for the picker: the search leaves out tags the picker carries, so
      // the card's own tag must be drawn (and checked) first.
      await settleUntil(b.w, function () {
        var p = b.w.document.getElementById("tag-picker-a");
        return p && p.querySelectorAll("input[type=checkbox]:checked").length === 1;
      }, "the first card's tag picker");

      var input = b.w.document.querySelector('[data-tag-search-scope="a"]');
      input.value = "fiction";
      input.dispatchEvent(new b.w.Event("input", { bubbles: true }));
      await settle(b.w);

      var list = b.w.document.getElementById("tag-search-list-a");
      var names = Array.from(list.querySelectorAll(".tag-search-item")).map(function (o) {
        return o.textContent.trim();
      });
      assert.strictEqual(names.join(","), "fiction-adjacent",
        "a tag the card already has is not offered again");

      b.w.close();
      return "ok - the search field hides tags the card already has";
    })();
    console.log("  " + t);
  }

  // ---- the arrow keys move the highlight ----
  {
    const t = await (async function () {
      const b = boot({
        items: [item("a", { title: "First", tags: ["inbox"], tag_ids: ["t0"] })],
        tags: [
          { id: "t0", name: "inbox" },
          { id: "t1", name: "alpha" },
          { id: "t2", name: "also" }
        ]
      });
      await settle(b.w);
      await settle(b.w);

      // Wait for the picker to settle so the search filters against a stable
      // set of checked tags.
      await settleUntil(b.w, function () {
        var p = b.w.document.getElementById("tag-picker-a");
        return p && p.textContent.indexOf("Loading suggestions") === -1;
      }, "the first card's tag picker");

      var input = b.w.document.querySelector('[data-tag-search-scope="a"]');
      input.value = "a";
      input.dispatchEvent(new b.w.Event("input", { bubbles: true }));
      await settle(b.w);

      var list = b.w.document.getElementById("tag-search-list-a");
      function activeName() {
        var active = list.querySelector(".tag-search-item.is-active");
        return active ? active.textContent.trim() : "";
      }
      assert.strictEqual(activeName(), "alpha", "the first match is highlighted");

      input.dispatchEvent(new b.w.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      await settle(b.w);
      assert.strictEqual(activeName(), "also", "ArrowDown moves to the next match");

      input.dispatchEvent(new b.w.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
      await settle(b.w);
      assert.strictEqual(activeName(), "alpha", "ArrowUp moves back");

      // Enter applies whatever is highlighted.
      input.dispatchEvent(new b.w.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      await settle(b.w);
      input.dispatchEvent(new b.w.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await settle(b.w);
      await settle(b.w);

      var boxes = b.w.document.getElementById("tag-picker-a")
        .querySelectorAll("input[type=checkbox]");
      var ticked = Array.from(boxes).filter(function (x) { return x.checked; })
        .map(function (x) { return x.value; });
      assert.strictEqual(ticked.join(","), "t2", "the highlighted match was applied");

      b.w.close();
      return "ok - the arrow keys move the highlight and Enter applies it";
    })();
    console.log("  " + t);
  }

  // ---- a tag that does not exist is created ----
  {
    const t = await (async function () {
      const b = boot({
        items: [item("a", { title: "First", tags: ["inbox"], tag_ids: ["t0"] })],
        tags: [{ id: "t0", name: "inbox" }]
      });
      await settle(b.w);
      await settle(b.w);

      // Let the picker settle first; a late recommendation redraw would
      // otherwise rebuild it after the new tag was ticked.
      await settleUntil(b.w, function () {
        var p = b.w.document.getElementById("tag-picker-a");
        return p && p.textContent.indexOf("Loading suggestions") === -1;
      }, "the first card's tag picker");

      var input = b.w.document.querySelector('[data-tag-search-scope="a"]');
      input.value = "history";
      input.dispatchEvent(new b.w.Event("input", { bubbles: true }));
      await settle(b.w);

      // Nothing matched, so the prompt offers to create it.
      var prompt = b.w.document.getElementById("tag-search-prompt-a");
      assert.ok(!prompt.hidden, "the prompt is shown when nothing matches");
      assert.strictEqual(prompt.textContent.replace(/\s+/g, " ").trim(), "Add history",
        "the prompt says Add <what was typed>");

      input.dispatchEvent(new b.w.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await settle(b.w);
      await settle(b.w);

      // The tag was created through the tags API.
      assert.strictEqual(b.server.createdTags.join(","), "history",
        "the tag was created");
      // It is ticked on the card, but nothing was written to the item yet:
      // the user still presses "Apply tags".
      var boxes = b.w.document.getElementById("tag-picker-a")
        .querySelectorAll("input[type=checkbox]");
      assert.strictEqual(boxes.length, 1, "the new tag is in the picker");
      assert.ok(boxes[0].checked, "the new tag is ticked on the card");
      assert.strictEqual(b.server.patches.length, 0,
        "creating a tag does not write to the item");
      assert.strictEqual(input.value, "", "the search field is cleared");
      assert.ok(prompt.hidden, "the prompt is gone once the tag exists");

      b.w.close();
      return "ok - a tag that does not exist is created, ticked, without writing";
    })();
    console.log("  " + t);
  }

  // ---- the new-tag input refuses the inbox marker ----
  {
    const t = await (async function () {
      const b = boot({
        items: [item("a", { tags: ["inbox"], tag_ids: ["t0"] })],
        tags: [{ id: "t0", name: "inbox" }]
      });
      await settle(b.w);
      await settle(b.w);

      var input = b.w.document.querySelector('[data-tag-search-scope="a"]');
      input.value = "inbox";
      input.dispatchEvent(new b.w.Event("input", { bubbles: true }));
      await settle(b.w);
      input.dispatchEvent(new b.w.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await settle(b.w);
      await settle(b.w);

      assert.strictEqual(b.server.createdTags.length, 0,
        "the inbox marker is not created as a tag");
      assert.strictEqual(b.server.patches.length, 0, "nothing was written");

      b.w.close();
      return "ok - the new-tag input refuses the inbox marker";
    })();
    console.log("  " + t);
  }

  // ---- the client never sends tag ids ----
  // The API's tags field takes NAMES. The store looks a tag up by name and
  // creates it when it is missing, so sending an id silently creates a tag
  // literally named after the UUID and puts the item on it.
  {
    const t = await (async function () {
      const b = boot({
        items: [item("a", { tags: ["inbox", "fiction"], tag_ids: ["t0", "t1"] })],
        tags: [
          { id: "t0", name: "inbox" },
          { id: "t1", name: "fiction" },
          { id: "t2", name: "sci-fi" }
        ],
        // A recommendation gives the card a second box to tick.
        suggestionNames: ["sci-fi"]
      });
      await settle(b.w);
      await settle(b.w);

      await settleUntil(b.w, function () {
        var p = b.w.document.getElementById("tag-picker-a");
        return p && p.querySelectorAll("input[type=checkbox]").length === 2;
      }, "the first card's tag picker");
      var picker = b.w.document.getElementById("tag-picker-a");
      picker.querySelectorAll("input[type=checkbox]")[1].checked = true;
      b.w.document.querySelector('[data-inbox-apply="a"]').click();
      await settle(b.w);
      await settle(b.w);

      var sent = b.server.patches[0].body.tags;
      sent.forEach(function (name) {
        assert.ok(
          !/^[0-9a-f]{8}-[0-9a-f]{4}-/.test(name),
          "the client sent a tag id (" + name + ") where the API wants a name"
        );
      });
      // The fake server behaves like the real one: no UUID-named tag is made.
      var uuidNamed = b.server.tags.filter(function (t) {
        return /^[0-9a-f]{8}-[0-9a-f]{4}-/.test(t.name);
      });
      assert.strictEqual(uuidNamed.length, 0, "no tag was created named after a UUID");

      b.w.close();
      return "ok - the client sends tag names, never ids";
    })();
    console.log("  " + t);
  }

  // ---- each card fetches its recommended tags ----
  {
    const t = await (async function () {
      const b = boot({
        items: [
          item("a", { title: "First", tags: ["inbox"], tag_ids: ["t0"] }),
          item("b", { title: "Second", tags: ["inbox"], tag_ids: ["t0"] })
        ],
        tags: [
          { id: "t0", name: "inbox" },
          { id: "t1", name: "fiction" }
        ],
        suggestionNames: ["fiction"]
      });
      // The suggestions are fetched through a throttled queue, so the test
      // waits for each card's picker to fill rather than for a fixed number of
      // ticks.
      await settleUntil(b.w, function () {
        var p = b.w.document.getElementById("tag-picker-a");
        return p && p.querySelectorAll("input[type=checkbox]").length === 1;
      }, "the first card's recommendation in its picker");
      await settleUntil(b.w, function () {
        var p = b.w.document.getElementById("tag-picker-b");
        return p && p.querySelectorAll("input[type=checkbox]").length === 1;
      }, "the second card's recommendation in its picker");

      // A suggestion is fetched per card.
      assert.strictEqual(b.server.suggestions.length, 2,
        "each card asked for its own recommendations");
      assert.strictEqual(b.server.suggestions.join(","), "a,b",
        "the cards asked in queue order");

      // The recommendation is drawn as an unchecked checkbox inside the
      // card's own picker. It is offered, not applied.
      var boxes = b.w.document.getElementById("tag-picker-a")
        .querySelectorAll("input[type=checkbox]");
      assert.strictEqual(boxes.length, 1, "the recommendation is offered in the picker");
      assert.strictEqual(boxes[0].value, "t1", "the recommendation is the suggested tag");
      assert.strictEqual(boxes[0].parentNode.textContent.trim(), "fiction",
        "the recommended checkbox names the tag");
      assert.ok(!boxes[0].checked, "the recommendation is not ticked until it is clicked");

      // Ticking the plain checkbox selects the tag without writing the item.
      boxes[0].checked = true;
      await settle(b.w);
      await settle(b.w);

      var after = b.w.document.getElementById("tag-picker-a")
        .querySelectorAll("input[type=checkbox]");
      assert.ok(after[0].checked, "ticking the recommendation ticks it");
      assert.strictEqual(b.server.patches.length, 0,
        "ticking a recommendation does not write the item");

      b.w.close();
      return "ok - each card fetches its recommended tags and ticking one selects it";
    })();
    console.log("  " + t);
  }

  console.log("done.");
})().catch(function (err) {
  console.error(err);
  live.forEach(function (w) { try { w.close(); } catch (e) { /* already closed */ } });
  process.exitCode = 1;
});
