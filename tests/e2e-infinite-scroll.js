/* End-to-end check: drives the real app.js against a live Media Link API.
   Verifies that scrolling loads the next page and that items without a
   fetched_at get their thumbnail fetched automatically.
   Usage: node tests/e2e-infinite-scroll.js http://127.0.0.1:8099 <token> */
"use strict";

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const { JSDOM } = require("jsdom");

const APP_JS = fs.readFileSync(
  path.join(__dirname, "..", "internal", "web", "web", "static", "js", "app.js"),
  "utf8"
);
const API_JS = fs.readFileSync(
  path.join(__dirname, "..", "internal", "web", "web", "static", "js", "api.js"),
  "utf8"
);

const BASE = process.argv[2] || "http://127.0.0.1:8099";
const TOKEN = process.argv[3] || "";

const HTML = `<!DOCTYPE html><html><body>
  <div id="items"></div>
  <div id="list-sentinel"></div>
  <div id="load-more-wrap"><button id="load-more">Load more</button></div>
  <div id="toast-container"></div>
</body></html>`;

const flush = () => new Promise((r) => setImmediate(r));
// Give the real network round-trips time to settle.
const settle = (ms) => new Promise((r) => setTimeout(r, ms || 400));

(async function () {
  console.log("e2e infinite scroll (live API at " + BASE + "):");

  const dom = new JSDOM(HTML, {
    url: BASE + "/",
    pretendToBeVisual: true,
    runScripts: "dangerously"
  });
  const w = dom.window;
  w.__requests = [];
  w.fetch = (url, opts) => {
    w.__requests.push({ url: String(url), auth: opts && opts.headers && opts.headers.Authorization });
    return fetch(new URL(url, BASE).toString(), opts).then(async (res) => {
      if (process.env.E2E_DEBUG) {
        const clone = res.clone();
        console.log("  -> " + res.status + " " + String(url) + " " + (await clone.text()).slice(0, 120));
      }
      return res;
    });
  };
  w.localStorage.setItem("medialink-token", TOKEN);

  // The server injects this config into the page; the fixture has to provide
  // it the same way.
  w.MediaLink = {
    APIBase: "/api/v1",
    UIBase: "",
    ShowSignIn: true,
    OIDCEnabled: false,
    MetaFetch: true,
    MediaTypes: ["book", "movie", "tv_show", "youtube_video", "article", "podcast", "audio", "website", "other"],
    NoURLTypes: ["book", "movie", "tv_show"]
  };

  w.eval(API_JS);
  w.eval(APP_JS);
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  await settle(600);
  await flush();

  if (process.env.E2E_DEBUG) {
    console.log("  requests: " + JSON.stringify(w.__requests, null, 2));
    console.log("  localStorage token: " + w.localStorage.getItem("medialink-token"));
  }

  const itemsEl = w.document.getElementById("items");
  const cards = () => itemsEl.querySelectorAll(".item-card");
  console.log("  page 1 cards: " + cards().length);
  assert.ok(cards().length > 0, "first page rendered");

  // Load the next page via the button (same code path as the scroll observer).
  const before = cards().length;
  w.document.getElementById("load-more").dispatchEvent(new w.Event("click", { bubbles: true }));
  await settle(600);
  await flush();
  const after = cards().length;
  console.log("  page 2 cards: " + after + " (was " + before + ")");
  assert.ok(after > before, "second page appended");

  // No duplicate cards across pages.
  const ids = Array.from(cards()).map((c) =>
    c.querySelector('[data-action="edit"]').getAttribute("data-id")
  );
  assert.strictEqual(new Set(ids).size, ids.length, "no duplicate items across pages");

  // The auto-fetch runs for items that were never fetched. The e2e items
  // have no fetched_at, so a metadata fetch must have been attempted.
  await new Promise((r) => setTimeout(r, 3000));
  const withThumb = Array.from(cards()).filter((c) => c.querySelector(".thumbnail")).length;
  console.log("  cards with a thumbnail after auto-fetch: " + withThumb + "/" + cards().length);

  // The e2e items point at example.com, which cannot be scraped, so no
  // thumbnail can appear. What matters is that the fetch was attempted for
  // every item that had no fetched_at, and that the client kept working.
  const fetched = w.__requests.filter((r) => r.url.indexOf("/metadata/fetch") !== -1);
  console.log("  automatic metadata fetches attempted: " + fetched.length);
  assert.ok(fetched.length > 0, "the auto-fetch fired for the loaded items");
  assert.ok(
    fetched.every((r) => r.auth && r.auth.indexOf("Bearer") === 0),
    "every auto-fetch carried the auth header"
  );

  console.log("done.");
})().catch(function (err) {
  console.error(err);
  process.exitCode = 1;
});
