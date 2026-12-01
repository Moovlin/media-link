/* Screenshot the tag UI in a real browser.
   Drives the live app against a live server, so what it captures is what a
   user would see: the items list with its tag chips, the tag dropdown open
   on a real touch-sized viewport, and the item detail page's picker.

   Usage: node tests/shot-tag-ui.js <baseUrl> <token> <outDir> */
"use strict";

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const BASE = process.argv[2];
const TOKEN = process.argv[3];
const OUT = process.argv[4] || "/tmp/media-link/shots";
if (!BASE || !TOKEN) {
  console.error("usage: node tests/shot-tag-ui.js <baseUrl> <token> <outDir>");
  process.exit(2);
}
fs.mkdirSync(OUT, { recursive: true });

const CHROME = process.env.CHROME_PATH ||
  execFileSync("bash", ["-lc", "ls ~/.cache/puppeteer/chrome/linux-*/chrome-linux64/chrome | head -1"])
    .toString().trim();

// A minimal CDP driver: no puppeteer dependency, just the DevTools protocol
// over the WebSocket that Chrome exposes.
function wsUrl(port) {
  const http = require("http");
  return new Promise(function (resolve, reject) {
    http.get("http://127.0.0.1:" + port + "/json/version", function (res) {
      let body = "";
      res.on("data", function (c) { body += c; });
      res.on("end", function () { resolve(JSON.parse(body).webSocketDebuggerUrl); });
    }).on("error", reject);
  });
}

(async function () {
  const port = 9333;
  const userDir = "/tmp/media-link/chrome-profile";
  fs.rmSync(userDir, { recursive: true, force: true });
  const chrome = execFileSync("bash", ["-lc",
    `nohup "${CHROME}" --headless=new --disable-gpu --no-sandbox --hide-scrollbars ` +
    `--remote-debugging-port=${port} --user-data-dir=${userDir} about:blank > /tmp/media-link/chrome.log 2>&1 & echo started`
  ]).toString();
  // Give Chrome a moment to come up.
  await new Promise(function (r) { setTimeout(r, 2500); });

  const wsModule = await import("ws").catch(function () { return null; });
  if (!wsModule) {
    console.error("the 'ws' module is required for this script");
    process.exit(3);
  }
  // The module exports the constructor as the default export.
  const WebSocket = wsModule.default || wsModule;
  const url = await wsUrl(port);
  const ws = new WebSocket(url);
  let id = 0;
  const pending = new Map();
  const sessions = new Map();

  ws.on("message", function (data) {
    const msg = JSON.parse(data.toString());
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(JSON.stringify(msg.error)));
      else p.resolve(msg.result);
    }
  });
  await new Promise(function (r) { ws.on("open", r); });

  function send(method, params, sessionId) {
    const mid = ++id;
    return new Promise(function (resolve, reject) {
      pending.set(mid, { resolve: resolve, reject: reject });
      ws.send(JSON.stringify({ id: mid, method: method, params: params || {}, sessionId: sessionId }));
    });
  }

  const { targetId } = await send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await send("Target.attachToTarget", { targetId: targetId, flatten: true });
  sessions.set(targetId, sessionId);

  async function evaluate(expression) {
    const r = await send("Runtime.evaluate",
      { expression: expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r.result.value;
  }

  async function shot(name, width, height) {
    await send("Emulation.setDeviceMetricsOverride",
      { width: width, height: height, deviceScaleFactor: 2, mobile: width < 500 }, sessionId);
    await new Promise(function (r) { setTimeout(r, 700); });
    const { data } = await send("Page.captureScreenshot", { format: "png" }, sessionId);
    const file = path.join(OUT, name + ".png");
    fs.writeFileSync(file, Buffer.from(data, "base64"));
    console.log("  wrote " + file);
  }

  await send("Page.enable", {}, sessionId);
  await send("Runtime.enable", {}, sessionId);

  // The page request needs a credential the server can see. With the proxy
  // auth strategy that is a header, so it is sent on every request —
  // including the ones for the assets and the API.
  if (process.env.PROXY_USER) {
    await send("Network.enable", {}, sessionId);
    await send("Network.setExtraHTTPHeaders", {
      headers: { "Remote-User": process.env.PROXY_USER }
    }, sessionId);
  }

  await send("Page.navigate", { url: BASE + "/" }, sessionId);
  await new Promise(function (r) { setTimeout(r, 2500); });
  const signedIn = await evaluate(
    `!!document.querySelector("#items .item-card") ? "list" : location.pathname`);
  console.log("  loaded: " + signedIn);

  // The items list, with the tag chips on the cards.
  await shot("01-items-list-desktop", 900, 800);

  // The tag dropdown open, on a phone-sized viewport: the options have to be
  // big enough to tap.
  await send("Emulation.setDeviceMetricsOverride",
    { width: 390, height: 780, deviceScaleFactor: 2, mobile: true }, sessionId);
  await new Promise(function (r) { setTimeout(r, 800); });
  await shot("02-items-list-mobile", 390, 780);

  // Open the edit modal and its tag search, then type so the results show.
  await evaluate(`
    (function () {
      var card = document.querySelector("#items .item-card");
      var btn = card && card.querySelector('[data-action="edit"]');
      if (btn) btn.click();
      return !!btn;
    })()
  `);
  await new Promise(function (r) { setTimeout(r, 1500); });

  await evaluate(`
    (function () {
      var input = document.querySelector('[data-tag-search-scope="e"]');
      if (!input) return false;
      input.focus();
      input.value = "t";
      input.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    })()
  `);
  await new Promise(function (r) { setTimeout(r, 1200); });
  await shot("03-tag-dropdown-mobile", 390, 780);

  // The same dropdown on a desktop viewport.
  await send("Emulation.setDeviceMetricsOverride",
    { width: 900, height: 800, deviceScaleFactor: 2, mobile: false }, sessionId);
  await new Promise(function (r) { setTimeout(r, 800); });
  await shot("04-tag-dropdown-desktop", 900, 800);

  // The item detail page and its picker. The server only serves the exact
  // path "/item/", so the page is loaded there and the id is put into the
  // URL afterwards — which is what the client's own route reads.
  const itemId = await evaluate(`
    (function () {
      var btn = document.querySelector('#items [data-action="details"]');
      return btn ? btn.getAttribute("data-id") : "";
    })()
  `);
  await send("Page.navigate", { url: BASE + "/item/" }, sessionId);
  await new Promise(function (r) { setTimeout(r, 1500); });
  // The id goes into the URL and the popstate handler re-routes, which is
  // how the app navigates between its own pages.
  await evaluate(`
    (function () {
      history.pushState({}, "", "/item/" + ${JSON.stringify(itemId)});
      window.dispatchEvent(new PopStateEvent("popstate"));
      return location.pathname;
    })()
  `);
  await new Promise(function (r) { setTimeout(r, 2500); });
  const detailReady = await evaluate(
    `!!document.getElementById("tag-picker-d") ? "picker" : location.pathname`);
  console.log("  detail page: " + detailReady);
  await shot("05-item-detail-desktop", 900, 800);

  await send("Emulation.setDeviceMetricsOverride",
    { width: 390, height: 780, deviceScaleFactor: 2, mobile: true }, sessionId);
  await new Promise(function (r) { setTimeout(r, 800); });
  await shot("06-item-detail-mobile", 390, 780);

  // The items list filtered by a tag chip.
  await send("Page.navigate", { url: BASE + "/" }, sessionId);
  await new Promise(function (r) { setTimeout(r, 2000); });
  await evaluate(`
    (function () {
      var chip = document.querySelector("#items .chip[data-tag]");
      if (chip) chip.click();
      return !!chip;
    })()
  `);
  await new Promise(function (r) { setTimeout(r, 1500); });
  await shot("07-filtered-by-tag-mobile", 390, 780);

  ws.close();
  console.log("done.");
  process.exit(0);
})().catch(function (err) {
  console.error(err);
  process.exitCode = 1;
});
