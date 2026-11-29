/* Behavioral tests for the create-item modal: required-field validation and
   the rating field being visible only when status is "done".
   Loads the real app.js in a jsdom DOM. Run with `npm run test:js`. */
"use strict";

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const { JSDOM } = require("jsdom");

const APP_JS = fs.readFileSync(path.join(__dirname, "..", "internal", "web", "web", "static", "js", "app.js"), "utf8");

const HTML = `<!DOCTYPE html><html><head><title>t</title></head><body>
  <input id="f-q" type="search">
  <div id="items"></div>
  <button id="load-more"></button>
  <div id="new-item" class="btn">New item</div>
  <div id="create-modal" class="modal-overlay" hidden>
    <div class="modal">
      <form id="create-form" class="modal-body" novalidate>
        <input id="c-title" type="text" placeholder="Title" required>
        <label class="field" id="c-url-field">
          <span class="visually-hidden">Link</span>
          <input id="c-url" type="url" placeholder="https://…" required>
        </label>
        <select id="c-media-type">
          <option value="book">book</option>
          <option value="movie">movie</option>
          <option value="tv_show">tv_show</option>
          <option value="article">article</option>
          <option value="other">other</option>
        </select>
        <select id="c-status">
          <option value="planned">planned</option>
          <option value="in_progress">in_progress</option>
          <option value="done">done</option>
          <option value="archived">archived</option>
        </select>
        <label class="field" id="c-rating-field" hidden>
          <span class="visually-hidden">Rating</span>
          <input id="c-rating" type="number" min="1" max="5" step="1" placeholder="rating">
        </label>
        <div id="c-tags" class="tags-picker"></div>
        <div id="c-suggestions" class="tag-suggestions" aria-label="Suggested tags"></div>
        <textarea id="c-notes"></textarea>
        <textarea id="c-description"></textarea>
        <textarea id="c-metadata"></textarea>
        <div class="modal-actions">
          <button type="submit" class="btn primary">Create</button>
          <button type="button" data-close="create-modal">Cancel</button>
        </div>
      </form>
    </div>
  </div>
  <div id="toast-container"></div>
</body></html>`;

// Build a fresh DOM, boot app.js, open the create modal and return the window
// together with the calls passed to createItem. Toast auto-removal timers are
// stubbed out so tests do not keep the event loop alive.
function boot() {
  const dom = new JSDOM(HTML, { runScripts: "dangerously", url: "http://localhost/" });
  dom.window.setTimeout = function () { return 0; };
  dom.window.eval(
    "window.MediaLinkAPI = {" +
    "listItems: function () { window.__listCalls++; return Promise.resolve({ ok: true, data: { items: [], cursor: '' } }); }," +
    "createItem: function (body) { window.__createCalls.push(body); return Promise.resolve({ ok: true, data: {} }); }" +
    "};" +
    "window.MediaLinkToken = function () { return ''; };" +
    "window.__createCalls = [];" +
    "window.__listCalls = 0;" +
    "window.toast = function(msg, type) {" +
    "  const container = window.document.getElementById('toast-container');" +
    "  if (container) {" +
    "    const t = window.document.createElement('div');" +
    "    t.className = 'toast ' + type;" +
    "    t.textContent = msg;" +
    "    container.appendChild(t);" +
    "  }" +
    "};"
  );
  dom.window.eval(APP_JS);
  dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded"));
  click(dom.window.document.getElementById("new-item"));
  return { w: dom.window, dom: dom };
}

function click(node) {
  node.dispatchEvent(new node.ownerDocument.defaultView.Event("click", { bubbles: true }));
}
function change(node) {
  node.dispatchEvent(new node.ownerDocument.defaultView.Event("change", { bubbles: true }));
}
function submit(form) {
  form.dispatchEvent(new form.ownerDocument.defaultView.Event("submit", { bubbles: true, cancelable: true }));
}
function setVal(w, id, value) {
  w.document.getElementById(id).value = value;
}
function toasts(w) {
  const c = w.document.getElementById("toast-container");
  return c ? c.textContent : "";
}
function lastToastIsError(w) {
  const c = w.document.getElementById("toast-container");
  return !!c && !!c.querySelector(".toast.error");
}
function flush() {
  return new Promise(function (resolve) { setImmediate(resolve); });
}

const tests = [];
function test(name, fn) {
  tests.push([name, fn]);
}

test("missing Title and URL shows a required-field toast and creates nothing", function () {
  const { w, dom } = boot();
  submit(w.document.getElementById("create-form"));
  assert.ok(toasts(w).includes("Title and URL are required."), "toast should name both fields: " + toasts(w));
  assert.strictEqual(lastToastIsError(w), true, "toast should be an error");
  assert.strictEqual(dom.window.__createCalls.length, 0, "createItem must not be called");
  assert.strictEqual(w.document.getElementById("create-modal").hidden, false, "modal stays open");
  assert.strictEqual(w.document.activeElement.id, "c-title", "first missing field should be focused");
});

test("missing URL alone alerts only URL", function () {
  const { w, dom } = boot();
  setVal(w, "c-title", "A book");
  submit(w.document.getElementById("create-form"));
  assert.ok(toasts(w).includes("URL is required."), "toast should name URL: " + toasts(w));
  assert.ok(!toasts(w).includes("Title"), "toast should not mention Title");
  assert.strictEqual(dom.window.__createCalls.length, 0);
  assert.strictEqual(w.document.activeElement.id, "c-url");
});

test("valid input creates the item and closes the modal", async function () {
  const { w, dom } = boot();
  setVal(w, "c-title", "A book");
  setVal(w, "c-url", "https://example.com/book");
  submit(w.document.getElementById("create-form"));
  await flush();
  assert.strictEqual(dom.window.__createCalls.length, 1, "createItem called once");
  assert.strictEqual(dom.window.__createCalls[0].title, "A book");
  assert.strictEqual(dom.window.__createCalls[0].url, "https://example.com/book");
  assert.strictEqual(w.document.getElementById("create-modal").hidden, true, "modal closes on success");
});

test("successful create clears the search bar and re-applies filters", async function () {
  const { w, dom } = boot();
  setVal(w, "f-q", "a search term");
  setVal(w, "c-title", "A book");
  setVal(w, "c-url", "https://example.com/book");
  const listCallsBefore = dom.window.__listCalls;
  submit(w.document.getElementById("create-form"));
  await flush();
  assert.strictEqual(dom.window.__createCalls.length, 1, "createItem called once");
  assert.strictEqual(w.document.getElementById("f-q").value, "", "search bar is cleared");
  assert.strictEqual(dom.window.__listCalls, listCallsBefore + 1, "list is refreshed after clearing");
});

test("failed create leaves the search bar intact", async function () {
  const { w, dom } = boot();
  w.MediaLinkAPI.createItem = function () { return Promise.resolve({ ok: false }); };
  setVal(w, "f-q", "a search term");
  setVal(w, "c-title", "A book");
  setVal(w, "c-url", "https://example.com/book");
  submit(w.document.getElementById("create-form"));
  await flush();
  assert.strictEqual(w.document.getElementById("f-q").value, "a search term", "search bar is unchanged");
  assert.strictEqual(w.document.getElementById("create-modal").hidden, false, "modal stays open");
});

test("rating field is hidden by default when status is planned", function () {
  const { w } = boot();
  assert.strictEqual(w.document.getElementById("c-status").value, "planned");
  assert.strictEqual(w.document.getElementById("c-rating-field").hidden, true);
});

test("selecting done shows the rating field; switching away hides and clears it", function () {
  const { w } = boot();
  const status = w.document.getElementById("c-status");
  const field = w.document.getElementById("c-rating-field");
  setVal(w, "c-rating", "4");
  status.value = "done";
  change(status);
  assert.strictEqual(field.hidden, false, "rating field visible for done");
  assert.strictEqual(w.document.getElementById("c-rating").value, "4", "rating preserved while done");
  status.value = "in_progress";
  change(status);
  assert.strictEqual(field.hidden, true, "rating field hidden for non-done status");
  assert.strictEqual(w.document.getElementById("c-rating").value, "", "stale rating cleared");
});

test("an out-of-range rating on a done item is rejected", function () {
  const { w, dom } = boot();
  setVal(w, "c-title", "A movie");
  setVal(w, "c-url", "https://example.com/movie");
  const status = w.document.getElementById("c-status");
  status.value = "done";
  change(status);
  setVal(w, "c-rating", "9");
  submit(w.document.getElementById("create-form"));
  assert.ok(toasts(w).includes("Rating must be between 1 and 5."), "toast: " + toasts(w));
  assert.strictEqual(dom.window.__createCalls.length, 0, "createItem must not be called");
});

test("a done item posts its rating; a non-done item posts null even if a value remains", async function () {
  const { w, dom } = boot();
  setVal(w, "c-title", "A movie");
  setVal(w, "c-url", "https://example.com/movie");
  const status = w.document.getElementById("c-status");
  status.value = "done";
  change(status);
  setVal(w, "c-rating", "5");
  submit(w.document.getElementById("create-form"));
  await flush();
  assert.strictEqual(dom.window.__createCalls[0].rating, 5, "done item carries rating");

  const second = boot();
  setVal(second.w, "c-title", "A podcast");
  setVal(second.w, "c-url", "https://example.com/podcast");
  setVal(second.w, "c-rating", "3"); // hidden field with a leftover value
  submit(second.w.document.getElementById("create-form"));
  await flush();
  assert.strictEqual(second.dom.window.__createCalls[0].rating, null, "non-done item must not carry a rating");
});

test("selecting book hides the link field and clears a previously entered URL", function () {
  const { w } = boot();
  setVal(w, "c-url", "https://example.com/book");
  const type = w.document.getElementById("c-media-type");
  type.value = "book";
  change(type);
  assert.strictEqual(w.document.getElementById("c-url-field").hidden, true, "link field hidden");
  assert.strictEqual(w.document.getElementById("c-url").value, "", "stale URL cleared");
});

test("movie and tv_show also hide the link field", function () {
  const { w } = boot();
  const type = w.document.getElementById("c-media-type");
  ["movie", "tv_show"].forEach(function (value) {
    type.value = value;
    change(type);
    assert.strictEqual(w.document.getElementById("c-url-field").hidden, true, value + " hides the link field");
  });
});

test("a link-less book is created with an empty URL", async function () {
  const { w, dom } = boot();
  setVal(w, "c-title", "A book");
  const type = w.document.getElementById("c-media-type");
  type.value = "book";
  change(type);
  submit(w.document.getElementById("create-form"));
  await flush();
  assert.strictEqual(dom.window.__createCalls.length, 1, "createItem called once");
  assert.strictEqual(dom.window.__createCalls[0].url, "", "empty URL posted");
  assert.strictEqual(dom.window.__createCalls[0].media_type, "book");
  assert.strictEqual(w.document.getElementById("create-modal").hidden, true, "modal closes on success");
});

test("switching back to a link-requiring type re-shows and re-requires the URL", function () {
  const { w, dom } = boot();
  const type = w.document.getElementById("c-media-type");
  type.value = "tv_show";
  change(type);
  assert.strictEqual(w.document.getElementById("c-url-field").hidden, true);
  type.value = "article";
  change(type);
  assert.strictEqual(w.document.getElementById("c-url-field").hidden, false, "link field shown again");
  setVal(w, "c-title", "An article");
  submit(w.document.getElementById("create-form"));
  assert.ok(toasts(w).includes("URL is required."), "URL required again: " + toasts(w));
  assert.strictEqual(dom.window.__createCalls.length, 0, "createItem must not be called");
});

test("submit with invalid URL ftp://example.com/x fails", async function () {
  const { w, dom } = boot();
  setVal(w, "c-title", "Bad URL Test");
  setVal(w, "c-url", "ftp://example.com/x");
  submit(w.document.getElementById("create-form"));
  await flush();
  assert.ok(lastToastIsError(w));
  assert.strictEqual(dom.window.__createCalls.length, 0);
  assert.strictEqual(w.document.getElementById("create-modal").hidden, false);
});

test("submit with invalid URL example.com/x fails", async function () {
  const { w, dom } = boot();
  setVal(w, "c-title", "Bad URL Test");
  setVal(w, "c-url", "example.com/x");
  submit(w.document.getElementById("create-form"));
  await flush();
  assert.ok(lastToastIsError(w));
  assert.strictEqual(dom.window.__createCalls.length, 0);
  assert.strictEqual(w.document.getElementById("create-modal").hidden, false);
});

test("submit with invalid URL https://user:pass@example.com/x fails", async function () {
  const { w, dom } = boot();
  setVal(w, "c-title", "Bad URL Test");
  setVal(w, "c-url", "https://user:pass@example.com/x");
  submit(w.document.getElementById("create-form"));
  await flush();
  assert.ok(lastToastIsError(w));
  assert.strictEqual(dom.window.__createCalls.length, 0);
  assert.strictEqual(w.document.getElementById("create-modal").hidden, false);
});

test("submit with invalid URL https://example.com:8443/x fails", async function () {
  const { w, dom } = boot();
  setVal(w, "c-title", "Bad URL Test");
  setVal(w, "c-url", "https://example.com:8443/x");
  submit(w.document.getElementById("create-form"));
  await flush();
  assert.ok(lastToastIsError(w));
  assert.strictEqual(dom.window.__createCalls.length, 0);
  assert.strictEqual(w.document.getElementById("create-modal").hidden, false);
});

test("submit with invalid URL https://localhost/x fails", async function () {
  const { w, dom } = boot();
  setVal(w, "c-title", "Bad URL Test");
  setVal(w, "c-url", "https://localhost/x");
  submit(w.document.getElementById("create-form"));
  await flush();
  assert.ok(lastToastIsError(w));
  assert.strictEqual(dom.window.__createCalls.length, 0);
  assert.strictEqual(w.document.getElementById("create-modal").hidden, false);
});

test("submit with invalid URL https://intranet/x fails", async function () {
  const { w, dom } = boot();
  setVal(w, "c-title", "Bad URL Test");
  setVal(w, "c-url", "https://intranet/x");
  submit(w.document.getElementById("create-form"));
  await flush();
  assert.ok(lastToastIsError(w));
  assert.strictEqual(dom.window.__createCalls.length, 0);
  assert.strictEqual(w.document.getElementById("create-modal").hidden, false);
});

test("submit with invalid URL https://foo.local/x fails", async function () {
  const { w, dom } = boot();
  setVal(w, "c-title", "Bad URL Test");
  setVal(w, "c-url", "https://foo.local/x");
  submit(w.document.getElementById("create-form"));
  await flush();
  assert.ok(lastToastIsError(w));
  assert.strictEqual(dom.window.__createCalls.length, 0);
  assert.strictEqual(w.document.getElementById("create-modal").hidden, false);
});

test("submit with invalid URL http://127.0.0.1/x fails", async function () {
  const { w, dom } = boot();
  setVal(w, "c-title", "Bad URL Test");
  setVal(w, "c-url", "http://127.0.0.1/x");
  submit(w.document.getElementById("create-form"));
  await flush();
  assert.ok(lastToastIsError(w));
  assert.strictEqual(dom.window.__createCalls.length, 0);
  assert.strictEqual(w.document.getElementById("create-modal").hidden, false);
});

test("submit with invalid URL http://192.168.1.10/x fails", async function () {
  const { w, dom } = boot();
  setVal(w, "c-title", "Bad URL Test");
  setVal(w, "c-url", "http://192.168.1.10/x");
  submit(w.document.getElementById("create-form"));
  await flush();
  assert.ok(lastToastIsError(w));
  assert.strictEqual(dom.window.__createCalls.length, 0);
  assert.strictEqual(w.document.getElementById("create-modal").hidden, false);
});

test("submit with invalid URL http://[::1]/x fails", async function () {
  const { w, dom } = boot();
  setVal(w, "c-title", "Bad URL Test");
  setVal(w, "c-url", "http://[::1]/x");
  submit(w.document.getElementById("create-form"));
  await flush();
  assert.ok(lastToastIsError(w));
  assert.strictEqual(dom.window.__createCalls.length, 0);
  assert.strictEqual(w.document.getElementById("create-modal").hidden, false);
});

test("submit with a valid URL succeeds", async function () {
  const { w, dom } = boot();
  setVal(w, "c-title", "Valid URL Test");
  setVal(w, "c-url", "https://example.com/book");
  submit(w.document.getElementById("create-form"));
  await flush();
  assert.strictEqual(dom.window.__createCalls.length, 1, "createItem called once for valid URL");
  assert.strictEqual(dom.window.__createCalls[0].title, "Valid URL Test");
  assert.strictEqual(dom.window.__createCalls[0].url, "https://example.com/book");
  assert.strictEqual(w.document.getElementById("create-modal").hidden, true, "modal closes on success");
});

(async function () {
  console.log("create-modal behavioral tests:");
  for (const [name, fn] of tests) {
    await fn();
    console.log("  ok - " + name);
  }
  console.log("done.");
})().catch(function (err) {
  console.error(err);
  process.exitCode = 1;
});