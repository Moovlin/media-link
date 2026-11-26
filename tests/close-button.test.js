/* Behavioral test for the modal close buttons (× / Cancel / overlay click).
   Loads the real app.js in a jsdom DOM and verifies that dismissing a modal
   actually sets its `hidden` property. Run with `npm test:js`. */
"use strict";

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const { JSDOM } = require("jsdom");

const APP_JS = fs.readFileSync(path.join(__dirname, "..", "internal", "web", "web", "static", "js", "app.js"), "utf8");

// Stubs so app.js boot (route -> renderList -> API.listItems and
// MediaLinkToken) does not throw in the headless DOM.
const STUBS = [
  "window.MediaLinkAPI = { listItems: function () { return Promise.resolve({ ok: true, data: { items: [], cursor: '' } }); } };",
  "window.MediaLinkToken = function () { return ''; };",
  "window.toast = function() {};"
];

// Minimal markup: an items region (route() renders into it) and a New-item
// modal with a ×, a Cancel button and the overlay itself.
const HTML = `<!DOCTYPE html><html><head><title>t</title></head><body>
  <div id="items"></div>
  <div id="new-item" class="btn">New item</div>
  <div id="create-modal" class="modal-overlay">
    <div class="modal">
      <div class="modal-header">
        <h2>New item</h2>
        <button class="icon-btn" data-close="create-modal">&times;</button>
      </div>
      <form id="create-form" class="modal-body">
        <div class="modal-actions">
          <button type="submit" class="btn primary">Create</button>
          <button type="button" class="btn" data-close="create-modal">Cancel</button>
        </div>
      </form>
    </div>
  </div>
</body></html>`;

// Build a fresh DOM, boot app.js, and run init(). Returns the jsdom window.
function boot() {
  const dom = new JSDOM(HTML, { runScripts: "dangerously", url: "http://localhost/" });
  dom.window.eval(STUBS.join("\n"));
  dom.window.eval(APP_JS);
  // DOMContentLoaded already fired at parse time (before app.js registered its
  // listener), so dispatch it manually to trigger the boot sequence.
  dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded"));
  return dom.window;
}

function click(node) {
  node.dispatchEvent(new node.ownerDocument.defaultView.Event("click", { bubbles: true }));
}

function test(name, fn) {
  fn();
  console.log("  ok - " + name);
}

console.log("close-button behavioral tests:");

test("× button hides the New item modal", function () {
  const w = boot();
  const modal = w.document.getElementById("create-modal");
  assert.strictEqual(modal.hidden, false, "modal should start visible");
  click(modal.querySelector(".icon-btn")); // the ×
  assert.strictEqual(modal.hidden, true, "modal should be hidden after clicking ×");
});

test("Cancel button hides the New item modal", function () {
  const w = boot();
  const modal = w.document.getElementById("create-modal");
  assert.strictEqual(modal.hidden, false);
  click(modal.querySelector("button[data-close='create-modal']")); // Cancel
  assert.strictEqual(modal.hidden, true, "modal should be hidden after clicking Cancel");
});

test("clicking the overlay hides the modal", function () {
  const w = boot();
  const modal = w.document.getElementById("create-modal");
  assert.strictEqual(modal.hidden, false);
  click(modal); // the .modal-overlay itself
  assert.strictEqual(modal.hidden, true, "modal should be hidden when clicking its overlay");
});

console.log("done.");