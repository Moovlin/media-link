/* Behavioural tests for tag auto-suggestions.
   Suggestions appear below the tag picker in both the create and edit modals.
   Clicking a suggestion chip toggles the tag in the picker, and the eventual
   save sends tag NAMES (not ids) to the API.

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
    vc.on(level, function () { (console[level] || console.log).apply(console, arguments); });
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
        '<select id="c-media-type"><option value="article">article</option></select>' +
        '<select id="c-status"><option value="planned">planned</option></select>' +
        '<div id="c-rating-field" hidden><input id="c-rating" type="number"></div>' +
        '<div id="c-tags" class="tags-picker"></div>' +
        '<div id="c-suggestions" class="tag-suggestions" aria-label="Suggested tags"></div>' +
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
        '<select id="e-media-type"><option value="article">article</option></select>' +
        '<select id="e-status"><option value="planned">planned</option></select>' +
        '<input id="e-rating" type="number">' +
        '<div id="e-tags" class="tags-picker"></div>' +
        '<div id="e-suggestions" class="tag-suggestions" aria-label="Suggested tags"></div>' +
        '<textarea id="e-notes"></textarea>' +
        '<textarea id="e-description"></textarea>' +
        '<textarea id="e-metadata"></textarea>' +
        '<button type="submit">Save</button>' +
      '</form>' +
    '</div>' +
    '<div class="drawer-auth" id="drawer-auth"></div>' +
    '<div id="toast-container"></div>' +
  '</body></html>';

const TAGS = [
  { id: "id-fiction", name: "fiction" },
  { id: "id-tech", name: "tech" },
  { id: "id-scifi", name: "sci-fi" }
];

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

function boot(opts) {
  opts = opts || {};
  const dom = new JSDOM(HTML, {
    runScripts: "outside-only",
    virtualConsole: quietConsole(),
    url: "http://localhost/"
  });
  const w = dom.window;

  const server = {
    patches: [],
    creates: [],
    itemSuggestions: opts.itemSuggestions || { suggestions: [], based_on: 0 },
    createSuggestions: opts.createSuggestions || { suggestions: [], based_on: 0 },
    tags: TAGS
  };

  w.setInterval = function () { return 7; };
  w.clearInterval = function () {};

  w.MediaLink = { UIBase: "", MetaFetch: false };
  w.MediaLinkToken = function () { return ""; };
  w.MediaLinkAPI = {
    listItems: function () {
      return Promise.resolve({ ok: true, data: { items: [ITEM] } });
    },
    listTags: function () {
      return Promise.resolve({ ok: true, data: server.tags.slice() });
    },
    itemTagSuggestions: function (id) {
      return Promise.resolve({ ok: true, data: server.itemSuggestions });
    },
    tagSuggestions: function (params) {
      return Promise.resolve({ ok: true, data: server.createSuggestions });
    },
    patchItem: function (id, body) {
      server.patches.push({ id: id, body: body });
      return Promise.resolve({ ok: true, status: 200, data: {}, changeToken: "v1" });
    },
    createItem: function (body) {
      server.creates.push(body);
      return Promise.resolve({ ok: true, status: 201, data: {}, changeToken: "v1" });
    },
    stats: function () { return Promise.resolve({ ok: true, data: { by_type: [] } }); }
  };

  w.eval(APP_JS);
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  return { w: w, server: server };
}

function settle(w) {
  return new Promise(function (resolve) { setImmediate(resolve); });
}

function click(w, el) {
  el.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
}

function submit(w, formId) {
  w.document.getElementById(formId)
    .dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
}

function suggestionChips(w, containerId) {
  return w.document.getElementById(containerId).querySelectorAll(".chip[data-suggest-name]");
}

function pickerIds(w, pickerId) {
  return Array.from(w.document.getElementById(pickerId).querySelectorAll("input:checked"))
    .map(function (i) { return i.value; });
}

(async function () {
  console.log("tag suggestions behavioral tests:");

  // ---- edit modal shows suggested tags for the opened item ----
  {
    const t = await (async function () {
      const b = boot({
        itemSuggestions: {
          suggestions: [{ name: "tech", score: 3, based_on: 2 }],
          based_on: 7
        }
      });
      await settle(b.w);
      await settle(b.w);

      b.w.document.querySelector('[data-action="edit"]').click();
      await settle(b.w);
      await settle(b.w);

      const chips = suggestionChips(b.w, "e-suggestions");
      assert.strictEqual(chips.length, 1, "one suggestion chip is rendered");
      assert.strictEqual(chips[0].getAttribute("data-suggest-name"), "tech",
        "the chip names the suggested tag");

      b.w.close();
      return "ok - edit modal shows suggested tags for the opened item";
    })();
    console.log("  " + t);
  }

  // ---- the "based on N similar items" note trails the chips ----
  {
    const t = await (async function () {
      const b = boot({
        itemSuggestions: {
          suggestions: [
            { name: "tech", score: 3, based_on: 2 },
            { name: "sci-fi", score: 2, based_on: 2 }
          ],
          based_on: 7
        }
      });
      await settle(b.w);
      await settle(b.w);

      b.w.document.querySelector('[data-action="edit"]').click();
      await settle(b.w);
      await settle(b.w);

      const row = b.w.document.getElementById("e-suggestions");
      const chips = row.querySelectorAll(".chip[data-suggest-name]");
      assert.strictEqual(chips.length, 2, "two suggestion chips are rendered");

      const note = row.querySelector(".suggest-context");
      assert.ok(note, "the provenance note is rendered");
      assert.ok(/Based on 7 similar items/.test(note.textContent),
        "the note reports how many items the signal came from (" + note.textContent + ")");

      // The note comes AFTER the chips, so the tags lead and the provenance
      // follows them.
      const children = Array.from(row.children);
      const noteIndex = children.indexOf(note);
      assert.ok(noteIndex === children.length - 1,
        "the note is the last element in the row (got index " + noteIndex +
        " of " + children.length + ")");

      // A single suggestion carries no comparison to make, so the note is
      // left out rather than shown on its own.
      const b2 = boot({
        itemSuggestions: {
          suggestions: [{ name: "tech", score: 3, based_on: 2 }],
          based_on: 7
        }
      });
      await settle(b2.w);
      await settle(b2.w);
      b2.w.document.querySelector('[data-action="edit"]').click();
      await settle(b2.w);
      await settle(b2.w);
      assert.strictEqual(b2.w.document.getElementById("e-suggestions").querySelector(".suggest-context"), null,
        "a lone suggestion shows no provenance note");

      b.w.close();
      b2.w.close();
      return "ok - the provenance note trails the chips, and is omitted for a lone suggestion";
    })();
    console.log("  " + t);
  }

  // ---- clicking a suggestion ticks it and save sends the name ----
  {
    const t = await (async function () {
      const b = boot({
        itemSuggestions: {
          suggestions: [{ name: "tech", score: 3, based_on: 2 }],
          based_on: 7
        }
      });
      await settle(b.w);
      await settle(b.w);

      b.w.document.querySelector('[data-action="edit"]').click();
      await settle(b.w);
      await settle(b.w);

      const chip = suggestionChips(b.w, "e-suggestions")[0];
      assert.ok(chip, "suggestion chip exists");
      click(b.w, chip);
      await settle(b.w);

      assert.deepStrictEqual(pickerIds(b.w, "e-tags"), ["id-fiction", "id-tech"],
        "the suggested tag is checked in the picker");
      const appliedChip = suggestionChips(b.w, "e-suggestions")[0];
      assert.strictEqual(appliedChip.getAttribute("aria-pressed"), "true",
        "the chip is marked as applied");

      submit(b.w, "edit-form");
      await settle(b.w);
      await settle(b.w);
      await settle(b.w);

      assert.strictEqual(b.server.patches.length, 1, "one PATCH was sent");
      assert.strictEqual(b.server.patches[0].body.tags.slice().sort().join(","), "fiction,tech",
        "the PATCH carries the tag names");

      b.w.close();
      return "ok - clicking a suggestion ticks it and save sends the tag name";
    })();
    console.log("  " + t);
  }

  // ---- clicking a suggestion again unticks it ----
  {
    const t = await (async function () {
      const b = boot({
        itemSuggestions: {
          suggestions: [{ name: "fiction", score: 5, based_on: 2 }],
          based_on: 7
        }
      });
      await settle(b.w);
      await settle(b.w);

      b.w.document.querySelector('[data-action="edit"]').click();
      await settle(b.w);
      await settle(b.w);

      const chip = suggestionChips(b.w, "e-suggestions")[0];
      click(b.w, chip);
      await settle(b.w);
      assert.deepStrictEqual(pickerIds(b.w, "e-tags"), [],
        "the already-applied tag is removed");
      const unappliedChip = suggestionChips(b.w, "e-suggestions")[0];
      assert.strictEqual(unappliedChip.getAttribute("aria-pressed"), "false",
        "the chip is no longer marked as applied");

      submit(b.w, "edit-form");
      await settle(b.w);
      await settle(b.w);
      await settle(b.w);

      assert.strictEqual(b.server.patches[0].body.tags.join(","), "",
        "the PATCH sends no tags");

      b.w.close();
      return "ok - clicking a suggestion again unticks it";
    })();
    console.log("  " + t);
  }

  // ---- create modal shows suggestions for a valid URL ----
  {
    const t = await (async function () {
      const b = boot({
        createSuggestions: {
          suggestions: [{ name: "tech", score: 2, based_on: 2 }],
          based_on: 5
        }
      });
      await settle(b.w);
      await settle(b.w);

      b.w.document.getElementById("new-item").click();
      await settle(b.w);

      const urlInput = b.w.document.getElementById("c-url");
      urlInput.value = "https://example.com/article";
      urlInput.dispatchEvent(new b.w.Event("input", { bubbles: true }));
      await new Promise(function (resolve) { setTimeout(resolve, 350); });
      await settle(b.w);
      await settle(b.w);

      const chips = suggestionChips(b.w, "c-suggestions");
      assert.strictEqual(chips.length, 1, "create modal renders a suggestion");
      assert.strictEqual(chips[0].getAttribute("data-suggest-name"), "tech");

      b.w.close();
      return "ok - create modal shows suggestions for a valid URL";
    })();
    console.log("  " + t);
  }

  // ---- create modal's suggestion adds the tag and create sends the name ----
  {
    const t = await (async function () {
      const b = boot({
        createSuggestions: {
          suggestions: [{ name: "tech", score: 2, based_on: 2 }],
          based_on: 5
        }
      });
      await settle(b.w);
      await settle(b.w);

      b.w.document.getElementById("new-item").click();
      await settle(b.w);

      b.w.document.getElementById("c-title").value = "New article";
      const urlInput = b.w.document.getElementById("c-url");
      urlInput.value = "https://example.com/article";
      urlInput.dispatchEvent(new b.w.Event("input", { bubbles: true }));
      await new Promise(function (resolve) { setTimeout(resolve, 350); });
      await settle(b.w);
      await settle(b.w);

      const chip = suggestionChips(b.w, "c-suggestions")[0];
      click(b.w, chip);
      await settle(b.w);

      assert.deepStrictEqual(pickerIds(b.w, "c-tags"), ["id-tech"],
        "the suggested tag is checked in the create picker");

      submit(b.w, "create-form");
      await settle(b.w);
      await settle(b.w);
      await settle(b.w);

      assert.strictEqual(b.server.creates.length, 1, "one POST was sent");
      assert.strictEqual(b.server.creates[0].tags.join(","), "tech",
        "the create body carries the tag name");

      b.w.close();
      return "ok - create modal's suggestion adds the tag and create sends the name";
    })();
    console.log("  " + t);
  }

  // ---- create modal no longer uses the plain text tags input ----
  {
    const t = await (async function () {
      const b = boot({});
      await settle(b.w);
      await settle(b.w);

      b.w.document.getElementById("new-item").click();
      await settle(b.w);

      const tagsInput = b.w.document.getElementById("c-tags");
      assert.strictEqual(tagsInput.tagName.toLowerCase(), "div",
        "the create tags control is now a div/picker, not an input");

      // Tick an available tag manually and create.
      const box = tagsInput.querySelector('input[value="id-fiction"]');
      assert.ok(box, "the picker lists a known tag");
      box.checked = true;

      b.w.document.getElementById("c-title").value = "A book";
      b.w.document.getElementById("c-media-type").value = "book";
      b.w.document.getElementById("c-media-type").dispatchEvent(new b.w.Event("change", { bubbles: true }));

      submit(b.w, "create-form");
      await settle(b.w);
      await settle(b.w);
      await settle(b.w);

      assert.strictEqual(b.server.creates.length, 1, "one POST was sent");
      assert.strictEqual(b.server.creates[0].tags.join(","), "fiction",
        "the create body carries the ticked tag by name");

      b.w.close();
      return "ok - create modal uses the chip picker and writes tags by name";
    })();
    console.log("  " + t);
  }

  // ---- the client never sends a tag id to the API ----
  {
    const t = await (async function () {
      const b = boot({
        itemSuggestions: {
          suggestions: [{ name: "tech", score: 3, based_on: 2 }],
          based_on: 7
        }
      });
      await settle(b.w);
      await settle(b.w);

      b.w.document.querySelector('[data-action="edit"]').click();
      await settle(b.w);
      await settle(b.w);

      click(b.w, suggestionChips(b.w, "e-suggestions")[0]);
      await settle(b.w);
      submit(b.w, "edit-form");
      await settle(b.w);
      await settle(b.w);
      await settle(b.w);

      const sent = b.server.patches[0].body.tags || [];
      sent.forEach(function (name) {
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

  // ---- a suggestion whose tag is not yet cached is fetched via ensureTags ----
  {
    const t = await (async function () {
      const b = boot({
        itemSuggestions: {
          suggestions: [{ name: "sci-fi", score: 3, based_on: 2 }],
          based_on: 7
        }
      });
      await settle(b.w);
      await settle(b.w);

      // Make the tag list unavailable at first, as if the cache has not loaded.
      b.w.MediaLinkAPI.listTags = function () {
        return Promise.resolve({ ok: true, data: TAGS });
      };
      // Reset the in-app cache by forcing a fresh load on the next ensureTags.
      // We simulate a stale cache by temporarily emptying tagsList via eval.
      b.w.eval("tagsList = []; tagsLoaded = false;");

      b.w.document.querySelector('[data-action="edit"]').click();
      await settle(b.w);
      await settle(b.w);

      const chip = suggestionChips(b.w, "e-suggestions")[0];
      assert.strictEqual(chip.getAttribute("data-suggest-name"), "sci-fi");
      click(b.w, chip);
      await settle(b.w);
      await settle(b.w);

      assert.deepStrictEqual(pickerIds(b.w, "e-tags"), ["id-fiction", "id-scifi"],
        "the tag is applied after the list is fetched");

      submit(b.w, "edit-form");
      await settle(b.w);
      await settle(b.w);
      await settle(b.w);

      assert.strictEqual(b.server.patches[0].body.tags.slice().sort().join(","),
        "fiction,sci-fi",
        "the PATCH carries the resolved tag name");

      b.w.close();
      return "ok - an uncached suggestion tag is fetched and applied";
    })();
    console.log("  " + t);
  }

  console.log("done.");
})().catch(function (err) {
  console.error(err);
  process.exitCode = 1;
});
