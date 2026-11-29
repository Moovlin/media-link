"use strict";

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const { JSDOM } = require("jsdom");

const APP_JS = fs.readFileSync(path.join(__dirname, "..", "internal", "web", "web", "static", "js", "app.js"), "utf8");

const HTML = `<!DOCTYPE html><html><head><title>t</title></head><body>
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
</body></html>`;

var metadataResolvers = {};

function boot() {
  const dom = new JSDOM(HTML, { runScripts: "dangerously", url: "http://localhost/" });
  
  var timers = [];
  dom.window.setTimeout = function (fn, ms) {
    var id = timers.length + 1;
    timers.push({ id: id, fn: fn, ms: ms });
    return id;
  };
  dom.window.clearTimeout = function (id) {
    timers = timers.filter(function (t) { return t.id !== id; });
  };
  dom.window.runTimers = function (ms) {
    var due = timers.filter(function (t) { return t.ms <= ms; });
    timers = timers.filter(function (t) { return t.ms > ms; });
    due.forEach(function (t) { t.fn(); });
  };

  dom.window.metadataResolvers = metadataResolvers;

  dom.window.eval(`
    window.MediaLink = { MetaFetch: true, NoURLTypes: ['book', 'movie', 'tv_show'] };
    window.MediaLinkAPI = {
      listItems: function () { return Promise.resolve({ ok: true, data: { items: [], cursor: '' } }); },
      createItem: function (body) { window.__createCalls.push(body); return Promise.resolve({ ok: true, data: {} }); },
      fetchMetadata: function (req) {
        return new Promise(function (resolve) {
          window.metadataResolvers[req.url] = resolve;
        });
      }
    };
    window.MediaLinkToken = function () { return ''; };
    window.__createCalls = [];
  `);
  
  dom.window.eval(APP_JS);
  dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded"));
  click(dom.window.document.getElementById("new-item"));
  return { w: dom.window, dom: dom, timers: timers };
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

// --- Tests ---

test("No fetch for invalid URLs", async function () {
  const urls = [
    "example.com/x",
    "ftp://example.com/x",
    "https://user:pass@example.com/x",
    "https://example.com:8443/x",
    "https://localhost/x",
    "https://intranet/x",
    "https://foo.local/x",
    "http://127.0.0.1/x",
    "http://192.168.1.10/x",
    "http://[::1]/x",
    "http://[::ffff:127.0.0.1]/x"
  ];
  
  for (const url of urls) {
    metadataResolvers = {};
    const { w, dom } = boot();
    setVal(w, "c-url", url);
    w.document.getElementById("c-url").dispatchEvent(new w.document.defaultView.Event("input", { bubbles: true }));
    
    w.runTimers(500);
    await flush();
    
    assert.strictEqual(Object.keys(metadataResolvers).length, 0, "Should not fetch for: " + url);
  }
});

test("Fetch waits 500 ms", async function () {
  metadataResolvers = {};
  const { w, dom } = boot();
  setVal(w, "c-url", "https://example.com/article");
  w.document.getElementById("c-url").dispatchEvent(new w.document.defaultView.Event("input", { bubbles: true }));
  
  w.runTimers(400);
  await flush();
  assert.strictEqual(Object.keys(metadataResolvers).length, 0, "Should not fetch before 500ms");
  
  w.runTimers(500);
  await flush();
  assert.strictEqual(Object.keys(metadataResolvers).length, 1, "Should fetch after 500ms");
  
  const resolver = metadataResolvers["https://example.com/article"];
  resolver({ ok: true, data: { title: "Fetched" } });
  await flush();
  assert.strictEqual(w.document.getElementById("c-title").value, "Fetched");
});

test("Debounce keeps only the final URL", async function () {
  metadataResolvers = {};
  const { w, dom } = boot();
  setVal(w, "c-url", "https://example.com/a");
  w.document.getElementById("c-url").dispatchEvent(new w.document.defaultView.Event("input", { bubbles: true }));
  
  setVal(w, "c-url", "https://example.com/ab");
  w.document.getElementById("c-url").dispatchEvent(new w.document.defaultView.Event("input", { bubbles: true }));
  
  w.runTimers(500);
  await flush();
  
  assert.strictEqual(Object.keys(metadataResolvers).length, 1, "Should only fetch final URL");
  const requested = Object.keys(metadataResolvers);
  assert.strictEqual(requested[0], "https://example.com/ab");
});

test("Empty input cancels", async function () {
  metadataResolvers = {};
  const { w, dom } = boot();
  setVal(w, "c-url", "https://example.com/article");
  w.document.getElementById("c-url").dispatchEvent(new w.document.defaultView.Event("input", { bubbles: true }));
  
  setVal(w, "c-url", "");
  w.document.getElementById("c-url").dispatchEvent(new w.document.defaultView.Event("input", { bubbles: true }));
  
  w.runTimers(500);
  await flush();
  assert.strictEqual(Object.keys(metadataResolvers).length, 0, "Empty input should not fetch");
});

test("Fills empty title/description", async function () {
  metadataResolvers = {};
  const { w, dom } = boot();
  setVal(w, "c-url", "https://example.com/article");
  w.document.getElementById("c-url").dispatchEvent(new w.document.defaultView.Event("input", { bubbles: true }));
  
  w.runTimers(500);
  await flush();
  
  const resolver = metadataResolvers["https://example.com/article"];
  resolver({ ok: true, data: { title: "Fetched Title", description: "Fetched Description" } });
  await flush();
  
  assert.strictEqual(w.document.getElementById("c-title").value, "Fetched Title");
  assert.strictEqual(w.document.getElementById("c-description").value, "Fetched Description");
});

test("Does not overwrite user input", async function () {
  metadataResolvers = {};
  const { w, dom } = boot();
  setVal(w, "c-title", "User Title");
  setVal(w, "c-url", "https://example.com/article");
  w.document.getElementById("c-url").dispatchEvent(new w.document.defaultView.Event("input", { bubbles: true }));
  
  w.runTimers(500);
  await flush();
  
  const resolver = metadataResolvers["https://example.com/article"];
  resolver({ ok: true, data: { title: "Fetched Title", description: "Fetched Description" } });
  await flush();
  
  assert.strictEqual(w.document.getElementById("c-title").value, "User Title", "User title should be preserved");
  assert.strictEqual(w.document.getElementById("c-description").value, "Fetched Description");
});

test("Suggests media type only when other", async function () {
  metadataResolvers = {};
  const { w, dom } = boot();
  setVal(w, "c-media-type", "other");
  setVal(w, "c-url", "https://example.com/article");
  w.document.getElementById("c-url").dispatchEvent(new w.document.defaultView.Event("input", { bubbles: true }));
  
  w.runTimers(500);
  await flush();
  
  const resolver = metadataResolvers["https://example.com/article"];
  resolver({ ok: true, data: { suggested_type: "article" } });
  await flush();
  
  assert.strictEqual(w.document.getElementById("c-media-type").value, "article", "Should suggest article");
  
  metadataResolvers = {};
  const { w: w2, dom: dom2 } = boot();
  setVal(w2, "c-media-type", "website");
  setVal(w2, "c-url", "https://example.com/article");
  w2.document.getElementById("c-url").dispatchEvent(new w2.document.defaultView.Event("input", { bubbles: true }));
  
  w2.runTimers(500);
  await flush();
  
  const resolver2 = metadataResolvers["https://example.com/article"];
  resolver2({ ok: true, data: { suggested_type: "article" } });
  await flush();
  
  assert.strictEqual(w2.document.getElementById("c-media-type").value, "website", "Should not override website");
});

test("Hidden URL field does not fetch", async function () {
  metadataResolvers = {};
  const { w, dom } = boot();
  
  const type = w.document.getElementById("c-media-type");
  type.value = "book";
  change(type);
  
  setVal(w, "c-url", "https://example.com/article");
  w.document.getElementById("c-url").dispatchEvent(new w.document.defaultView.Event("input", { bubbles: true }));
  
  w.runTimers(500);
  await flush();
  
  assert.strictEqual(Object.keys(metadataResolvers).length, 0, "Should not fetch when URL field is hidden");
});

test("MetaFetch: false does not fetch", async function () {
  metadataResolvers = {};
  const { w, dom } = boot();
  
  w.eval("window.MediaLink.MetaFetch = false;");
  
  setVal(w, "c-url", "https://example.com/article");
  w.document.getElementById("c-url").dispatchEvent(new w.document.defaultView.Event("input", { bubbles: true }));
  
  w.runTimers(500);
  await flush();
  
  assert.strictEqual(Object.keys(metadataResolvers).length, 0, "Should not fetch when MetaFetch is false");
});

test("Same URL is not fetched twice", async function () {
  metadataResolvers = {};
  const { w, dom } = boot();
  setVal(w, "c-url", "https://example.com/article");
  w.document.getElementById("c-url").dispatchEvent(new w.document.defaultView.Event("input", { bubbles: true }));
  
  w.runTimers(500);
  await flush();
  
  const url = "https://example.com/article";
  assert.strictEqual(Object.keys(metadataResolvers).length, 1, "Should fetch once");
  
  setVal(w, "c-url", url);
  w.document.getElementById("c-url").dispatchEvent(new w.document.defaultView.Event("input", { bubbles: true }));
  
  w.runTimers(500);
  await flush();
  
  assert.strictEqual(Object.keys(metadataResolvers).length, 1, "Should not fetch again for same URL");
});

test("Stale response is ignored", async function () {
  metadataResolvers = {};
  const { w, dom } = boot();
  
  setVal(w, "c-url", "https://example.com/a");
  w.document.getElementById("c-url").dispatchEvent(new w.document.defaultView.Event("input", { bubbles: true }));
  
  w.runTimers(500);
  await flush();
  
  setVal(w, "c-url", "https://example.com/b");
  w.document.getElementById("c-url").dispatchEvent(new w.document.defaultView.Event("input", { bubbles: true }));
  
  w.runTimers(500);
  await flush();
  
  const urlA = "https://example.com/a";
  const urlB = "https://example.com/b";
  
  assert.strictEqual(Object.keys(metadataResolvers).length, 2);
  
  metadataResolvers[urlA]({ ok: true, data: { title: "Title A" } });
  await flush();
  assert.strictEqual(w.document.getElementById("c-title").value, "", "Title A should not be applied");
  
  metadataResolvers[urlB]({ ok: true, data: { title: "Title B" } });
  await flush();
  assert.strictEqual(w.document.getElementById("c-title").value, "Title B", "Title B should be applied");
});

test("Auto-filled value can be replaced by a longer URL", async function () {
  metadataResolvers = {};
  const { w, dom } = boot();
  
  setVal(w, "c-url", "https://example.com");
  w.document.getElementById("c-url").dispatchEvent(new w.document.defaultView.Event("input", { bubbles: true }));
  w.runTimers(500);
  await flush();
  metadataResolvers["https://example.com"]({ ok: true, data: { title: "Home" } });
  await flush();
  assert.strictEqual(w.document.getElementById("c-title").value, "Home");
  
  setVal(w, "c-url", "https://example.com/article");
  w.document.getElementById("c-url").dispatchEvent(new w.document.defaultView.Event("input", { bubbles: true }));
  w.runTimers(500);
  await flush();
  metadataResolvers["https://example.com/article"]({ ok: true, data: { title: "Article" } });
  await flush();
  assert.strictEqual(w.document.getElementById("c-title").value, "Article", "Should replace Home with Article");
});

test("User-edited auto-filled value is preserved", async function () {
  metadataResolvers = {};
  const { w, dom } = boot();
  
  setVal(w, "c-url", "https://example.com");
  w.document.getElementById("c-url").dispatchEvent(new w.document.defaultView.Event("input", { bubbles: true }));
  w.runTimers(500);
  await flush();
  metadataResolvers["https://example.com"]({ ok: true, data: { title: "Home" } });
  await flush();
  
  setVal(w, "c-title", "My Home");
  w.document.getElementById("c-title").dispatchEvent(new w.document.defaultView.Event("input", { bubbles: true }));
  
  setVal(w, "c-url", "https://example.com/article");
  w.document.getElementById("c-url").dispatchEvent(new w.document.defaultView.Event("input", { bubbles: true }));
  w.runTimers(500);
  await flush();
  metadataResolvers["https://example.com/article"]({ ok: true, data: { title: "Article" } });
  await flush();
  
  assert.strictEqual(w.document.getElementById("c-title").value, "My Home", "User edit should be preserved");
});

test("Silent auto-failure", async function () {
  metadataResolvers = {};
  const { w, dom } = boot();
  setVal(w, "c-url", "https://example.com/article");
  w.document.getElementById("c-url").dispatchEvent(new w.document.defaultView.Event("input", { bubbles: true }));
  w.runTimers(500);
  await flush();
  
  const resolver = metadataResolvers["https://example.com/article"];
  resolver({ ok: false, text: "Error" });
  await flush();
  
  assert.strictEqual(lastToastIsError(w), false, "Auto-fetch failure should be silent");
});

(async function () {
  console.log("url-scrape behavioral tests:");
  for (const [name, fn] of tests) {
    await fn();
    console.log("  ok - " + name);
  }
  console.log("done.");
})().catch(function (err) {
  console.error(err);
  process.exitCode = 1;
});