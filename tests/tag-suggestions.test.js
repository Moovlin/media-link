/* Behavioural tests for tag auto-suggestions.
   The create modal lists its suggestions in a separate row of chips. The edit
   modal has no such row: its picker carries the recommendations itself, as
   ordinary unchecked checkboxes next to the item's own checked tags. Ticking a
   suggestion adds the tag, and the eventual save sends tag NAMES (not ids) to
   the API.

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

// settleUntil waits for a condition to hold. The edit modal's picker fills in
// only after the recommendation request resolves, so waiting for the expected
// checkboxes is more reliable than waiting for a fixed number of ticks.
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
      await settleUntil(b.w, function () {
        return b.w.document.querySelectorAll("#tag-picker-e input[type=checkbox]").length === 2;
      }, "the suggested tag");

      const boxes = b.w.document.querySelectorAll("#tag-picker-e input[type=checkbox]");
      assert.strictEqual(boxes.length, 2,
        "the picker holds the item's tag and the suggestion");
      assert.strictEqual(boxes[0].value, "id-fiction", "the item's own tag comes first");
      assert.ok(boxes[0].checked, "the item's own tag is checked");
      assert.strictEqual(boxes[1].value, "id-tech",
        "the picker offers a checkbox for the suggested tag");
      assert.ok(!boxes[1].checked, "the suggestion starts unchecked");
      assert.strictEqual(boxes[1].parentNode.textContent.trim(), "tech",
        "the suggestion is named");

      b.w.close();
      return "ok - edit modal shows suggested tags for the opened item";
    })();
    console.log("  " + t);
  }

  // ---- the "based on N similar items" note trails the picker's chips ----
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
      await settleUntil(b.w, function () {
        return b.w.document.querySelectorAll("#tag-picker-e input[type=checkbox]").length === 3;
      }, "both suggestions");

      const picker = b.w.document.getElementById("tag-picker-e");
      const boxes = picker.querySelectorAll("input[type=checkbox]");
      assert.strictEqual(boxes.length, 3,
        "the picker holds the item's tag and both suggestions");

      const note = picker.querySelector(".suggest-context");
      assert.ok(note, "the provenance note is rendered inside the picker");
      assert.ok(/Based on 7 similar items/.test(note.textContent),
        "the note reports how many items the signal came from (" + note.textContent + ")");

      // The note comes AFTER the chips, so the tags lead and the provenance
      // follows them.
      const children = Array.from(picker.children);
      const noteIndex = children.indexOf(note);
      assert.ok(noteIndex === children.length - 1,
        "the note is the last element in the picker (got index " + noteIndex +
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
      await settleUntil(b2.w, function () {
        return b2.w.document.querySelectorAll("#tag-picker-e input[type=checkbox]").length === 2;
      }, "the lone suggestion");
      assert.strictEqual(b2.w.document.getElementById("tag-picker-e").querySelector(".suggest-context"), null,
        "a lone suggestion shows no provenance note");

      b.w.close();
      b2.w.close();
      return "ok - the provenance note trails the picker's chips, and is omitted for a lone suggestion";
    })();
    console.log("  " + t);
  }

  // ---- ticking the suggestion in the picker adds it and save sends the name ----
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
      await settleUntil(b.w, function () {
        return b.w.document.querySelectorAll("#tag-picker-e input[type=checkbox]").length === 2;
      }, "the suggested tag");

      const boxes = Array.from(b.w.document.querySelectorAll("#tag-picker-e input[type=checkbox]"));
      const box = boxes.filter(function (x) { return x.value === "id-tech"; })[0];
      assert.ok(box, "the suggested tag has a checkbox");
      assert.ok(!box.checked, "the suggested tag starts unticked");
      box.checked = true;
      await settle(b.w);

      assert.ok(box.checked, "the suggested tag is now ticked");
      assert.deepStrictEqual(pickerIds(b.w, "tag-picker-e"), ["id-fiction", "id-tech"],
        "the picker holds the item's tag and the newly ticked one");

      submit(b.w, "edit-form");
      await settle(b.w);
      await settle(b.w);
      await settle(b.w);

      assert.strictEqual(b.server.patches.length, 1, "one PATCH was sent");
      assert.strictEqual(b.server.patches[0].body.tags.slice().sort().join(","), "fiction,tech",
        "the PATCH carries the tag names");

      b.w.close();
      return "ok - ticking the suggestion in the picker adds it and save sends the tag name";
    })();
    console.log("  " + t);
  }

  // ---- unticking the suggestion in the picker removes it ----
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
      await settleUntil(b.w, function () {
        return b.w.document.querySelectorAll("#tag-picker-e input[type=checkbox]").length === 1;
      }, "the item's own tag");

      const box = b.w.document.querySelector('#tag-picker-e input[value="id-fiction"]');
      assert.ok(box, "the already-applied tag has a checkbox");
      assert.ok(box.checked, "the already-applied tag starts ticked");
      box.checked = false;
      await settle(b.w);

      assert.ok(!box.checked, "the already-applied tag is no longer ticked");
      assert.deepStrictEqual(pickerIds(b.w, "tag-picker-e"), [],
        "the already-applied tag is removed");

      submit(b.w, "edit-form");
      await settle(b.w);
      await settle(b.w);
      await settle(b.w);

      assert.strictEqual(b.server.patches[0].body.tags.join(","), "",
        "the PATCH sends no tags");

      b.w.close();
      return "ok - unticking the suggestion in the picker removes it";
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
      await settleUntil(b.w, function () {
        return b.w.document.querySelectorAll("#tag-picker-e input[type=checkbox]").length === 2;
      }, "the suggested tag");

      const box = b.w.document.querySelector('#tag-picker-e input[value="id-tech"]');
      assert.ok(box, "the suggested tag has a checkbox");
      box.checked = true;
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
      await settleUntil(b.w, function () {
        return b.w.document.querySelectorAll("#tag-picker-e input[type=checkbox]").length === 2;
      }, "the uncached suggestion");

      const box = b.w.document.querySelector('#tag-picker-e input[value="id-scifi"]');
      assert.ok(box, "the uncached suggestion has a checkbox");
      assert.ok(!box.checked, "the uncached suggestion starts unticked");
      box.checked = true;
      await settle(b.w);
      await settle(b.w);

      assert.deepStrictEqual(pickerIds(b.w, "tag-picker-e"), ["id-fiction", "id-scifi"],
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
