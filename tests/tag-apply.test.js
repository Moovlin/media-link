/* Behavioural tests for applying a tag from anywhere.
   The tag dropdown renders its results as <li> options, and a click or a tap
   on one applies the tag to the item. Three things had to line up, and each
   was a bug on its own:

     - the option has to carry the scope it belongs to, or the delegated
       click handler finds the option and then cannot tell which picker it
       belongs to (the click did nothing; only the keyboard worked),
     - a tap must apply the tag EXACTLY once: a tap fires touchend AND then
       a click the browser synthesises, and since a tag is a checkbox the
       second application would tick it straight back off,
     - the results list has to stay open after a pick, so several tags can
       be applied in a row.

   These tests also cover the item detail page's tag picker and the tag
   filter that a card's tag chip sets.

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
  ["log", "info", "warn", "error", "debug"].forEach(function (l) {
    vc.on(l, function () { (console[l] || console.log).apply(console, arguments); });
  });
  return vc;
}

// The items page plus the item detail page's containers. The shared shell
// elements are included because app.js binds its delegated listeners against
// the document.
const HTML =
  '<!DOCTYPE html><html><body>' +
    // The filter form. app.js binds the filter controls against it, so the
    // harness has to carry it — the "Clear filters" button is bound here.
    '<form id="filter-form">' +
      '<input id="f-q" type="search">' +
      '<select id="f-status"><option value="planned">planned</option></select>' +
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

const TAGS = [
  { id: "id-fiction", name: "fiction" },
  { id: "id-scifi", name: "sci-fi" },
  { id: "id-tech", name: "tech" },
  { id: "id-inbox", name: "inbox" }
];

function item(extra) {
  return Object.assign({
    id: "item-1",
    title: "An item",
    url: "https://example.com/x",
    media_type: "article",
    status: "planned",
    rating: null,
    notes: "",
    description: "",
    tags: [],
    tag_ids: [],
    metadata: {},
    created_at: "2026-01-01",
    updated_at: "2026-01-02"
  }, extra || {});
}

// boot mounts the app against a fake server that records every PATCH and
// every list request, so a test can see what was written and which filters
// were sent.
function boot(opts) {
  opts = opts || {};
  const dom = new JSDOM(HTML, {
    runScripts: "outside-only",
    virtualConsole: quietConsole(),
    url: opts.url || "http://localhost/"
  });
  const w = dom.window;

  const server = {
    items: (opts.items || []).map(function (i) { return Object.assign({}, i); }),
    tags: (opts.tags || TAGS).slice(),
    patches: [],
    lists: [],
    createdTags: []
  };

  w.setInterval = function () { return 7; };
  w.clearInterval = function () {};

  w.MediaLink = { UIBase: "", MetaFetch: false };
  w.MediaLinkToken = function () { return ""; };
  w.MediaLinkAPI = {
    listItems: function (params) {
      server.lists.push(params || {});
      return Promise.resolve({ ok: true, data: { items: server.items.map(function (i) {
        return Object.assign({}, i);
      }) } });
    },
    listTags: function () {
      return Promise.resolve({ ok: true, data: server.tags.slice() });
    },
    getItem: function (id) {
      var found = server.items.filter(function (i) { return i.id === id; })[0];
      return Promise.resolve({ ok: !!found, data: found });
    },
    itemTagSuggestions: function () {
      return Promise.resolve({ ok: true, data: { suggestions: [], based_on: 0 } });
    },
    stats: function () { return Promise.resolve({ ok: true, data: { by_type: [] } }); },
    patchItem: function (id, body) {
      server.patches.push({ id: id, body: body });
      return Promise.resolve({ ok: true, status: 200, data: {}, changeToken: "v1" });
    },
    createTag: function (name) {
      server.createdTags.push(name);
      var tag = { id: "id-new", name: name };
      server.tags = server.tags.concat([tag]);
      return Promise.resolve({ ok: true, data: tag });
    }
  };

  w.eval(APP_JS);
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  return { w: w, server: server };
}

function settle(w) {
  return new Promise(function (resolve) { setTimeout(resolve, 10); });
}

// settleUntil waits for a condition to hold, for the promises that take a
// few hops to settle.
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

// openSearch types a query into a scope's search field and waits for the
// results to be drawn.
async function openSearch(w, scope, query) {
  const input = w.document.querySelector('[data-tag-search-scope="' + scope + '"]');
  assert.ok(input, "scope " + scope + " has a search field");
  input.value = query;
  input.dispatchEvent(new w.Event("input", { bubbles: true }));
  await settle(w);
  const list = w.document.getElementById("tag-search-list-" + scope);
  return { input: input, list: list, options: list.querySelectorAll(".tag-search-item") };
}

// tickedIds returns the tag ids ticked in a scope's picker.
function tickedIds(w, scope) {
  const el = w.document.getElementById("tag-picker-" + scope);
  if (!el) return [];
  return Array.from(el.querySelectorAll("input[type=checkbox]:checked")).map(function (i) {
    return i.value;
  });
}

// untickAll clears every tick in a scope's picker, so a test can start from
// a known state.
function untickAll(w, scope) {
  const el = w.document.getElementById("tag-picker-" + scope);
  if (!el) return;
  el.querySelectorAll("input[type=checkbox]").forEach(function (i) { i.checked = false; });
}

(async function () {
  console.log("tag apply behavioural tests:");

  // ---- a click on a result applies the tag ----
  // This is the bug being fixed: the options rendered without their scope,
  // so the delegated handler found the option and then gave up.
  {
    const t = await (async function () {
      const b = boot({ items: [item({ tags: ["fiction"], tag_ids: ["id-fiction"] })] });
      await settle(b.w);
      await settle(b.w);

      b.w.document.querySelector('[data-action="edit"]').click();
      await settle(b.w);
      await settle(b.w);
      await settleUntil(b.w, function () {
        return b.w.document.querySelectorAll("#tag-picker-e input[type=checkbox]").length === 1;
      }, "the edit modal's picker");

      const s = await openSearch(b.w, "e", "sci");
      assert.strictEqual(s.options.length, 1, "the matching tag is offered");
      assert.strictEqual(s.options[0].getAttribute("data-tag-search-scope"), "e",
        "the option carries its scope, so a click can be routed to the picker");

      s.options[0].click();
      await settle(b.w);

      assert.strictEqual(tickedIds(b.w, "e").sort().join(","), "id-fiction,id-scifi",
        "the clicked tag is applied");

      b.w.close();
      return "ok - a click on a result applies the tag";
    })();
    console.log("  " + t);
  }

  // ---- a tap applies the tag exactly once ----
  // A tap fires touchend and then a click the browser synthesises. Applying
  // on both would apply twice, and a tag is a checkbox, so the second
  // application would tick it back off — the tap would appear to do nothing.
  {
    const t = await (async function () {
      const b = boot({ items: [item({ tags: ["fiction"], tag_ids: ["id-fiction"] })] });
      await settle(b.w);
      await settle(b.w);

      b.w.document.querySelector('[data-action="edit"]').click();
      await settle(b.w);
      await settle(b.w);
      await settleUntil(b.w, function () {
        return b.w.document.querySelectorAll("#tag-picker-e input[type=checkbox]").length === 1;
      }, "the edit modal's picker");

      const s = await openSearch(b.w, "e", "sci");
      const option = s.options[0];

      // The tap.
      option.dispatchEvent(new b.w.Event("touchend", { bubbles: true }));
      await settle(b.w);
      assert.strictEqual(tickedIds(b.w, "e").sort().join(","), "id-fiction,id-scifi",
        "the tap applies the tag");

      // The click the browser synthesises after the tap.
      option.dispatchEvent(new b.w.MouseEvent("click", { bubbles: true }));
      await settle(b.w);
      assert.strictEqual(tickedIds(b.w, "e").sort().join(","), "id-fiction,id-scifi",
        "the click that follows the tap does not apply the tag a second time");

      b.w.close();
      return "ok - a tap applies the tag exactly once";
    })();
    console.log("  " + t);
  }

  // ---- a real mouse click still works after a tap ----
  // The suppression of the synthesised click must not swallow a deliberate
  // mouse click that comes later.
  {
    const t = await (async function () {
      const b = boot({ items: [item({ tags: ["fiction"], tag_ids: ["id-fiction"] })] });
      await settle(b.w);
      await settle(b.w);

      b.w.document.querySelector('[data-action="edit"]').click();
      await settle(b.w);
      await settle(b.w);
      await settleUntil(b.w, function () {
        return b.w.document.querySelectorAll("#tag-picker-e input[type=checkbox]").length === 1;
      }, "the edit modal's picker");

      const s = await openSearch(b.w, "e", "tech");
      s.options[0].dispatchEvent(new b.w.Event("touchend", { bubbles: true }));
      await settle(b.w);
      assert.strictEqual(tickedIds(b.w, "e").sort().join(","), "id-fiction,id-tech",
        "the tap applied the tag");

      // Wait past the suppression window, then click another tag.
      await new Promise(function (resolve) { setTimeout(resolve, 800); });
      untickAll(b.w, "e");
      const s2 = await openSearch(b.w, "e", "sci");
      s2.options[0].dispatchEvent(new b.w.MouseEvent("click", { bubbles: true }));
      await settle(b.w);
      assert.strictEqual(tickedIds(b.w, "e").join(","), "id-scifi",
        "a deliberate mouse click after a tap still applies the tag");

      b.w.close();
      return "ok - a real mouse click still works after a tap";
    })();
    console.log("  " + t);
  }

  // ---- the list stays open after a pick ----
  {
    const t = await (async function () {
      const b = boot({ items: [item({ tags: ["fiction"], tag_ids: ["id-fiction"] })] });
      await settle(b.w);
      await settle(b.w);

      b.w.document.querySelector('[data-action="edit"]').click();
      await settle(b.w);
      await settle(b.w);
      await settleUntil(b.w, function () {
        return b.w.document.querySelectorAll("#tag-picker-e input[type=checkbox]").length === 1;
      }, "the edit modal's picker");

      const s = await openSearch(b.w, "e", "sci");
      assert.ok(!s.list.hidden, "the results are shown");
      s.options[0].click();
      await settle(b.w);

      assert.ok(!s.list.hidden, "the results stay open after a pick");
      assert.strictEqual(s.input.value, "", "the search field is cleared");

      b.w.close();
      return "ok - the list stays open after a pick";
    })();
    console.log("  " + t);
  }

  // ---- the keyboard still applies the highlighted tag ----
  {
    const t = await (async function () {
      const b = boot({ items: [item({ tags: ["fiction"], tag_ids: ["id-fiction"] })] });
      await settle(b.w);
      await settle(b.w);

      b.w.document.querySelector('[data-action="edit"]').click();
      await settle(b.w);
      await settle(b.w);
      await settleUntil(b.w, function () {
        return b.w.document.querySelectorAll("#tag-picker-e input[type=checkbox]").length === 1;
      }, "the edit modal's picker");

      const s = await openSearch(b.w, "e", "sci");
      s.input.dispatchEvent(new b.w.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      await settle(b.w);

      assert.strictEqual(tickedIds(b.w, "e").sort().join(","), "id-fiction,id-scifi",
        "Enter applies the highlighted tag");

      b.w.close();
      return "ok - the keyboard still applies the highlighted tag";
    })();
    console.log("  " + t);
  }

  // ---- the highlighted option is the one aria-activedescendant names ----
  {
    const t = await (async function () {
      const b = boot({ items: [item({ tags: ["fiction"], tag_ids: ["id-fiction"] })] });
      await settle(b.w);
      await settle(b.w);

      b.w.document.querySelector('[data-action="edit"]').click();
      await settle(b.w);
      await settle(b.w);
      await settleUntil(b.w, function () {
        return b.w.document.querySelectorAll("#tag-picker-e input[type=checkbox]").length === 1;
      }, "the edit modal's picker");

      const s = await openSearch(b.w, "e", "i");
      // "i" matches fiction and sci-fi and inbox.
      assert.ok(s.options.length > 1, "more than one tag matches");
      const active = s.input.getAttribute("aria-activedescendant");
      assert.ok(active, "the input names the highlighted option");
      const target = b.w.document.getElementById(active);
      assert.ok(target, "the named option exists (it did not before)");
      assert.strictEqual(target.getAttribute("aria-selected"), "true",
        "the named option is the selected one");

      // Moving the highlight moves the reference with it.
      s.input.dispatchEvent(new b.w.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      await settle(b.w);
      const moved = s.input.getAttribute("aria-activedescendant");
      assert.notStrictEqual(moved, active, "the reference follows the highlight");

      b.w.close();
      return "ok - the highlighted option is the one aria-activedescendant names";
    })();
    console.log("  " + t);
  }

  // ---- the item detail page has a tag picker ----
  {
    const t = await (async function () {
      const b = boot({
        items: [item({ tags: ["fiction"], tag_ids: ["id-fiction"] })],
        url: "http://localhost/item/item-1"
      });
      await settle(b.w);
      await settle(b.w);
      await settleUntil(b.w, function () {
        return b.w.document.getElementById("tag-picker-d");
      }, "the detail page's picker");

      const boxes = b.w.document.querySelectorAll("#tag-picker-d input[type=checkbox]");
      assert.strictEqual(boxes.length, 1, "the item's own tag is in the picker");
      assert.ok(boxes[0].checked, "the item's own tag is checked, so it can be unticked");
      assert.strictEqual(boxes[0].value, "id-fiction", "the checkbox carries the tag id");

      b.w.close();
      return "ok - the item detail page has a tag picker";
    })();
    console.log("  " + t);
  }

  // ---- the detail page writes the tags by name, and only the tags ----
  {
    const t = await (async function () {
      const b = boot({
        items: [item({ tags: ["fiction"], tag_ids: ["id-fiction"] })],
        url: "http://localhost/item/item-1"
      });
      await settle(b.w);
      await settle(b.w);
      await settleUntil(b.w, function () {
        return b.w.document.getElementById("tag-picker-d");
      }, "the detail page's picker");

      // Find another tag through the search and click it.
      const s = await openSearch(b.w, "d", "sci");
      assert.strictEqual(s.options.length, 1, "the tag is offered");
      s.options[0].click();
      await settle(b.w);
      assert.strictEqual(tickedIds(b.w, "d").sort().join(","), "id-fiction,id-scifi",
        "the tag is picked");

      // The write happens when the button is pressed, not before.
      assert.strictEqual(b.server.patches.length, 0, "nothing is written before the button");

      b.w.document.getElementById("detail-apply-tags").click();
      await settle(b.w);
      await settle(b.w);

      assert.strictEqual(b.server.patches.length, 1, "the button wrote the item");
      const body = b.server.patches[0].body;
      assert.strictEqual(Object.keys(body).join(","), "tags",
        "only the tags are written — nothing else on the item moves");
      assert.strictEqual(body.tags.slice().sort().join(","), "fiction,sci-fi",
        "the write carries the tag NAMES, not the ids");
      b.w.close();
      return "ok - the detail page writes the tags by name, and only the tags";
    })();
    console.log("  " + t);
  }

  // ---- the detail page never offers the inbox marker ----
  {
    const t = await (async function () {
      const b = boot({
        items: [item({ tags: ["fiction"], tag_ids: ["id-fiction"] })],
        url: "http://localhost/item/item-1"
      });
      await settle(b.w);
      await settle(b.w);
      await settleUntil(b.w, function () {
        return b.w.document.getElementById("tag-picker-d");
      }, "the detail page's picker");

      const s = await openSearch(b.w, "d", "inbox");
      assert.strictEqual(s.options.length, 0,
        "the inbox marker is not offered as a label");

      b.w.close();
      return "ok - the detail page never offers the inbox marker";
    })();
    console.log("  " + t);
  }

  // ---- a card's tag chip filters the list by that tag ----
  {
    const t = await (async function () {
      const b = boot({
        items: [item({ tags: ["fiction"], tag_ids: ["id-fiction"] })]
      });
      await settle(b.w);
      await settle(b.w);

      const chip = b.w.document.querySelector("#items .chip[data-tag]");
      assert.ok(chip, "the card draws a tag chip");
      assert.strictEqual(chip.getAttribute("data-tag"), "fiction", "the chip names the tag");

      chip.click();
      await settle(b.w);

      const last = b.server.lists[b.server.lists.length - 1];
      assert.strictEqual(last.tag, "fiction", "the list is filtered by the tag");
      assert.ok(b.w.document.getElementById("f-tag-filter").textContent.indexOf("fiction") !== -1,
        "the active tag filter is shown");

      b.w.close();
      return "ok - a card's tag chip filters the list by that tag";
    })();
    console.log("  " + t);
  }

  // ---- clicking the same chip again takes the filter back ----
  {
    const t = await (async function () {
      const b = boot({
        items: [item({ tags: ["fiction"], tag_ids: ["id-fiction"] })]
      });
      await settle(b.w);
      await settle(b.w);

      const chip = b.w.document.querySelector("#items .chip[data-tag]");
      chip.click();
      await settle(b.w);
      assert.strictEqual(b.server.lists[b.server.lists.length - 1].tag, "fiction",
        "the filter is applied");

      // The chip in the filter bar is the same tag, so it toggles it off.
      const filterChip = b.w.document.querySelector("#f-tag-filter .chip[data-tag]");
      assert.ok(filterChip, "the filter chip is drawn");
      filterChip.click();
      await settle(b.w);

      const last = b.server.lists[b.server.lists.length - 1];
      assert.ok(!last.tag, "the filter is taken back");
      assert.strictEqual(b.w.document.getElementById("f-tag-filter").textContent, "",
        "the filter chip is gone");

      b.w.close();
      return "ok - clicking the same chip again takes the filter back";
    })();
    console.log("  " + t);
  }

  // ---- the tag filter can be removed with its button ----
  {
    const t = await (async function () {
      const b = boot({
        items: [item({ tags: ["fiction"], tag_ids: ["id-fiction"] })]
      });
      await settle(b.w);
      await settle(b.w);

      b.w.document.querySelector("#items .chip[data-tag]").click();
      await settle(b.w);

      const remove = b.w.document.querySelector("#f-tag-filter [data-clear-tag]");
      assert.ok(remove, "the filter chip has a remove button");
      remove.click();
      await settle(b.w);

      assert.ok(!b.server.lists[b.server.lists.length - 1].tag, "the filter is cleared");
      assert.strictEqual(b.w.document.getElementById("f-tag-filter").textContent, "",
        "the filter chip is gone");

      b.w.close();
      return "ok - the tag filter can be removed with its button";
    })();
    console.log("  " + t);
  }

  // ---- "Clear filters" clears the tag filter too ----
  {
    const t = await (async function () {
      const b = boot({
        items: [item({ tags: ["fiction"], tag_ids: ["id-fiction"] })]
      });
      await settle(b.w);
      await settle(b.w);

      b.w.document.querySelector("#items .chip[data-tag]").click();
      await settle(b.w);
      assert.strictEqual(b.server.lists[b.server.lists.length - 1].tag, "fiction",
        "the filter is applied");

      b.w.document.getElementById("f-clear").click();
      await settle(b.w);

      assert.ok(!b.server.lists[b.server.lists.length - 1].tag,
        "Clear filters clears the tag filter as well");

      b.w.close();
      return "ok - Clear filters clears the tag filter too";
    })();
    console.log("  " + t);
  }

  console.log("done.");
})().catch(function (err) {
  console.error(err);
  process.exitCode = 1;
});
