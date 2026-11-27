/* End-to-end check that a successful auto-fetch actually renders a
   thumbnail in the card. Requires a live server and a scrapable URL.
   Usage: node tests/e2e-thumbnail.js <baseUrl> <token> <scrapableUrl> */
"use strict";

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const { JSDOM } = require("jsdom");

const APP_JS = fs.readFileSync(
  path.join(__dirname, "..", "internal", "web", "web", "static", "js", "app.js"), "utf8");
const API_JS = fs.readFileSync(
  path.join(__dirname, "..", "internal", "web", "web", "static", "js", "api.js"), "utf8");

const BASE = process.argv[2] || "http://127.0.0.1:8099";
const TOKEN = process.argv[3] || "";
const TARGET = process.argv[4] || "https://en.wikipedia.org/wiki/Main_Page";

const HTML = `<!DOCTYPE html><html><body>
  <div id="items"></div><div id="list-sentinel"></div>
  <div id="load-more-wrap"><button id="load-more">Load more</button></div>
  <div id="toast-container"></div></body></html>`;

const settle = (ms) => new Promise((r) => setTimeout(r, ms || 500));

(async function () {
  console.log("e2e thumbnail (live API, " + TARGET + "):");

  // Create an item that has never been fetched.
  const created = await fetch(new URL("/api/v1/items", BASE), {
    method: "POST",
    headers: { "Authorization": "Bearer " + TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify({ title: "E2E thumb", url: TARGET, media_type: "website" })
  }).then((r) => r.json());
  assert.strictEqual(created.fetched_at, null, "the new item starts unfetched");

  const dom = new JSDOM(HTML, { url: BASE + "/", pretendToBeVisual: true, runScripts: "dangerously" });
  const w = dom.window;
  w.fetch = (url, opts) => fetch(new URL(url, BASE).toString(), opts);
  w.localStorage.setItem("medialink-token", TOKEN);
  w.MediaLink = {
    APIBase: "/api/v1", UIBase: "", ShowSignIn: true, OIDCEnabled: false, MetaFetch: true,
    MediaTypes: ["article", "website", "other"], NoURLTypes: []
  };
  w.eval(API_JS);
  w.eval(APP_JS);
  w.document.dispatchEvent(new w.Event("DOMContentLoaded"));
  await settle(1200);

  const card = w.document.querySelector('[data-id="' + created.id + '"]');
  assert.ok(card, "the new item is on the page");
  const cardEl = card.closest(".item-card");
  assert.ok(cardEl, "the new item is rendered as a card");

  // The auto-fetch runs a couple of items at a time, so the card may already
  // have been updated by the time the first page renders. Either way the
  // end state must be a card with a thumbnail.
  for (let i = 0; i < 40 && !cardEl.querySelector(".thumbnail"); i++) {
    await settle(500);
  }

  const img = cardEl.querySelector(".thumbnail");
  console.log("  thumbnail src: " + (img ? img.getAttribute("src").slice(0, 80) : "(none)"));
  assert.ok(img, "the auto-fetch inserted a thumbnail into the card");
  assert.ok(cardEl.querySelector(".card-media .skeleton"), "the shimmer is present while loading");
  assert.strictEqual(cardEl.querySelector(".thumbnail").getAttribute("loading"), "lazy",
    "the thumbnail loads lazily");

  // The server recorded the fetch, so the item will not be fetched again.
  const after = await fetch(new URL("/api/v1/items?limit=100", BASE), {
    headers: { "Authorization": "Bearer " + TOKEN }
  }).then((r) => r.json());
  const stored = after.items.find((i) => i.id === created.id);
  console.log("  stored fetched_at: " + (stored.fetched_at || "(null)"));
  console.log("  stored thumbnail_url: " + (stored.thumbnail_url || "(empty)"));
  assert.ok(stored.fetched_at, "the server stamped fetched_at");
  assert.ok(stored.thumbnail_url, "the server stored the thumbnail url");

  console.log("done.");
})().catch(function (err) {
  console.error(err);
  process.exitCode = 1;
});
