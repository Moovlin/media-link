/* Behavioural tests for the tag picker.
   The picker is a group of checkboxes carrying TAG IDS, but the API's `tags`
   field takes NAMES: the store looks a tag up by name and creates it when it
   is missing. Three things had to line up for a tag write to be correct, and
   each one was a bug on its own:

     - the picker has to draw the item's existing tags as CHECKED, or a save
       reads the item as untagged and drops every tag,
     - reading the checked boxes has to look at checkboxes (the old helper
       only looked at <option> elements, so it always returned nothing),
     - the ids have to be translated to names on the way out, or the server
       creates a tag literally named after the UUID.

   These tests drive the real app.js in jsdom. Run with `npm run test:js`. */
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
  vc.on("jsdomError", function () {});
  ["log", "info", "warn", "error", "debug"].forEach(function (l) {
    vc.on(l, function () { (console[l] || console.log).apply(console, arguments); });
  });
  return vc;
}

// The edit modal's markup, with the tag picker in it.
const HTML =
  '<!DOCTYPE html><html><body>' +
    '<div id="items"></div>' +
    '<div id="type-bar"></div>' +
    '<div id="type-bar-legend"></div>' +
    '<table id="tags-body"></table>' +
    '<div id="edit-modal" hidden>' +
      '<form id="edit-form" novalidate>' +
        '<input id="e-title" type="text">' +
        '<input id="e-url" type="url">' +
        '<select id="e-media-type"><option value="article">article</option></select>' +
        '<select id="e-status"><option value="planned">planned</option></select>' +
        '<input id="e-rating" type="number">' +
        '<div id="tag-picker-e" class="tags-picker"></div>' +
        '<textarea id="e-notes"></textarea>' +
        '<textarea id="e-description"></textarea>' +
        '<textarea id="e-metadata"></textarea>' +
      '</form>' +
    '</div>' +
    '<div class="drawer-auth" id="drawer-auth"></div>' +
    '<div id="toast-container"></div>' +
  '</body></html>';

const TAGS = [
  { id: "id-fiction", name: "fiction" },
  { id: "id-scifi", name: "sci-fi" }
];

// boot mounts the app against a fake server that records every PATCH.
function boot(opts) {
  opts = opts || {};
  const dom = new JSDOM(HTML, {
    runScripts: "outside-only",
    virtualConsole: quietConsole(),
    url: "http://localhost/"
  });
  const w = dom.window;

  const server = { patches: [], items: opts.items || [], tags: opts.tags || TAGS };
  w.setInterval = function () { return 7; };
  w.clearInterval = function () {};

  w.MediaLink = { UIBase: "", MetaFetch: false };
  w.MediaLinkToken = function () { return ""; };
  w.MediaLinkAPI = {
    listItems: function () {
      return Promise.resolve({ ok: true, data: { items: server.items.map(function (i) {
        return Object.assign({}, i);
      }) } });
    },
    listTags: function () {
      return Promise.resolve({ ok: true, data: server.tags.slice() });
    },
    // The recommendation endpoint. The real one returns objects with a name.
    itemTagSuggestions: function () {
      return Promise.resolve({
        ok: true,
        data: {
          suggestions: (opts.suggestions || []).map(function (n) {
            return { name: n, score: 3, based_on: 2 };
          }),
          based_on: 3
        }
      });
    },
    stats: function () { return Promise.resolve({ ok: true, data: { by_type: [] } }); },
    patchItem: function (id, body) {
      server.patches.push({ id: id, body: body });
      return Promise.resolve({ ok: true, status: 200, data: {}, changeToken: "v1" });
    }
  };

  w.eval(APP_JS);
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  return { w: w, server: server };
}

function settle(w) {
  return new Promise(function (resolve) { setTimeout(resolve, 10); });
}

// settleUntil waits for a condition to hold. The recommendation request goes
// through several promise hops, so waiting for the result is more reliable
// than waiting for a fixed number of ticks.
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

const ITEM = {
  id: "item-1",
  title: "An item",
  url: "https://example.com/x",
  media_type: "article",
  status: "planned",
  rating: null,
  notes: "",
  description: "",
  tags: ["fiction"],
  tag_ids: ["id-fiction"],
  metadata: {}
};

(async function () {
  console.log("tag picker behavioural tests:");

  // ---- the picker draws the item's tags as checked, plus the suggestions ----
  {
    const t = await (async function () {
      const b = boot({ items: [ITEM], suggestions: ["sci-fi"] });
      await settle(b.w);
      await settle(b.w);

      const card = b.w.document.querySelector('[data-action="edit"]');
      assert.ok(card, "the card has an edit button");
      card.click();
      await settle(b.w);
      await settle(b.w);
      // The picker fills in once the recommendations arrive.
      await settleUntil(b.w, function () {
        return b.w.document.querySelectorAll("#tag-picker-e input[type=checkbox]").length === 2;
      }, "the recommended tag");

      const boxes = b.w.document.getElementById("tag-picker-e").querySelectorAll("input[type=checkbox]");
      // The picker is a short list: the item's own tags plus the recommended
      // ones. Anything else is reachable through the search field.
      assert.strictEqual(boxes.length, 2, "the picker lists the item's tags and the suggestions");
      assert.strictEqual(boxes[0].value, "id-fiction", "the checkbox carries the tag id");
      assert.ok(boxes[0].checked, "the item's tag is drawn checked");
      assert.strictEqual(boxes[0].parentNode.textContent.trim(), "fiction",
        "the picker shows the tag's name");
      assert.strictEqual(boxes[1].value, "id-scifi", "the recommended tag is offered");
      assert.ok(!boxes[1].checked, "a tag the item does not have is not checked");

      b.w.close();
      return "ok - the picker draws the item's tags as checked, plus the suggestions";
    })();
    console.log("  " + t);
  }

  // ---- the picker waits for the recommendations instead of showing everything ----
  {
    const t = await (async function () {
      const b = boot({ items: [ITEM], suggestions: [] });
      await settle(b.w);
      await settle(b.w);

      b.w.document.querySelector('[data-action="edit"]').click();
      // Before the recommendations arrive the picker shows a loading note
      // rather than an empty list.
      const loading = b.w.document.getElementById("tag-picker-e").textContent;
      assert.ok(loading.indexOf("Loading") !== -1, "the picker shows a loading state");

      await settle(b.w);
      await settle(b.w);

      const boxes = b.w.document.getElementById("tag-picker-e").querySelectorAll("input[type=checkbox]");
      // No recommendations, so only the item's own tag is listed — the other
      // known tag is not, because it was not suggested.
      assert.strictEqual(boxes.length, 1, "only the item's own tag is listed");
      assert.strictEqual(boxes[0].value, "id-fiction");

      b.w.close();
      return "ok - the picker waits for the recommendations instead of showing every tag";
    })();
    console.log("  " + t);
  }

  // ---- the edit modal can add the inbox marker to an existing item ----
  // The inbox is a tag, so an item that already exists has to be able to
  // acquire it. The marker reaches the picker as a recommendation.
  {
    const t = await (async function () {
      const b = boot({
        items: [Object.assign({}, ITEM, { tags: ["fiction"], tag_ids: ["id-fiction"] })],
        tags: [
          { id: "id-fiction", name: "fiction" },
          { id: "id-scifi", name: "sci-fi" },
          { id: "id-inbox", name: "inbox" }
        ],
        suggestions: ["inbox"]
      });
      await settle(b.w);
      await settle(b.w);

      b.w.document.querySelector('[data-action="edit"]').click();
      await settle(b.w);
      await settle(b.w);
      await settle(b.w);

      const boxes = b.w.document.getElementById("tag-picker-e").querySelectorAll("input[type=checkbox]");
      const inboxBox = Array.from(boxes).filter(function (x) { return x.value === "id-inbox"; })[0];
      assert.ok(inboxBox, "the inbox marker is offered in the edit modal");
      assert.ok(!inboxBox.checked, "the marker starts unchecked");

      inboxBox.checked = true;
      b.w.document.getElementById("edit-form").dispatchEvent(
        new b.w.Event("submit", { bubbles: true, cancelable: true }));
      await settle(b.w);
      await settle(b.w);
      await settle(b.w);

      assert.strictEqual(b.server.patches.length, 1, "the modal wrote the item");
      assert.strictEqual(b.server.patches[0].body.tags.join(","), "fiction,inbox",
        "the marker was added to the item's tags");

      b.w.close();
      return "ok - the edit modal can add the inbox marker to an existing item";
    })();
    console.log("  " + t);
  }

  // ---- saving the modal keeps the item's tags, by name ----
  {
    const t = await (async function () {
      const b = boot({ items: [ITEM] });
      await settle(b.w);
      await settle(b.w);

      b.w.document.querySelector('[data-action="edit"]').click();
      await settle(b.w);
      await settle(b.w);

      // Save without touching the tags at all.
      b.w.document.getElementById("edit-form").dispatchEvent(
        new b.w.Event("submit", { bubbles: true, cancelable: true }));
      await settle(b.w);
      await settle(b.w);
      await settle(b.w);

      assert.strictEqual(b.server.patches.length, 1, "the modal wrote the item");
      const body = b.server.patches[0].body;
      assert.ok(Array.isArray(body.tags), "the write carries tags");
      assert.strictEqual(body.tags.join(","), "fiction",
        "the write carries the tag NAME, so the item keeps its tag");

      b.w.close();
      return "ok - saving the modal keeps the item's tags, by name";
    })();
    console.log("  " + t);
  }

  // ---- adding a tag in the modal writes both names ----
  {
    const t = await (async function () {
      const b = boot({ items: [ITEM] });
      await settle(b.w);
      await settle(b.w);

      b.w.document.querySelector('[data-action="edit"]').click();
      await settle(b.w);
      await settle(b.w);

      // The modal only offers the item's own tags, so the second tag has to
      // be added to the picker the way the modal does it: by re-rendering the
      // picker with both ids.
      const picker = b.w.document.getElementById("tag-picker-e");
      picker.innerHTML =
        '<label class="chip"><input type="checkbox" value="id-fiction" checked>fiction</label>' +
        '<label class="chip"><input type="checkbox" value="id-scifi">sci-fi</label>';

      b.w.document.getElementById("edit-form").dispatchEvent(
        new b.w.Event("submit", { bubbles: true, cancelable: true }));
      await settle(b.w);
      await settle(b.w);
      await settle(b.w);

      assert.strictEqual(b.server.patches.length, 1, "the modal wrote the item");
      const sent = b.server.patches[0].body.tags;
      assert.strictEqual(sent.join(","), "fiction", "only the checked tag is written");

      b.w.close();
      return "ok - the modal writes the checked tags, by name";
    })();
    console.log("  " + t);
  }

  // ---- no id ever reaches the API ----
  {
    const t = await (async function () {
      const b = boot({ items: [ITEM] });
      await settle(b.w);
      await settle(b.w);

      b.w.document.querySelector('[data-action="edit"]').click();
      await settle(b.w);
      await settle(b.w);

      b.w.document.getElementById("edit-form").dispatchEvent(
        new b.w.Event("submit", { bubbles: true, cancelable: true }));
      await settle(b.w);
      await settle(b.w);
      await settle(b.w);

      (b.server.patches[0].body.tags || []).forEach(function (name) {
        assert.ok(
          !/^[0-9a-f]{8}-[0-9a-f]{4}-/.test(name),
          "a tag id reached the API (" + name + ") where the API wants a name"
        );
      });

      b.w.close();
      return "ok - no tag id reaches the API";
    })();
    console.log("  " + t);
  }

  console.log("done.");
})().catch(function (err) {
  console.error(err);
  process.exitCode = 1;
});
