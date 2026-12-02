/* Screenshot the items list in a real browser, to see the card as a user does.
   It also prints what each card actually shows, so the screenshot can be
   checked against the rendered text rather than only against the picture.

   Usage: node tests/shot-card.js <baseUrl> <token> <outDir>

   The server needs proxy auth (MEDIALINK_AUTH_STRATEGIES=proxy with
   MEDIALINK_TRUSTED_PROXIES set), because the page request itself must
   carry the principal: with token auth the server cannot see the token in
   localStorage and redirects every page to the sign-in form. The token is
   still needed for the API calls the page makes. */
"use strict";

const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const BASE = process.argv[2];
const TOKEN = process.argv[3];
const OUT = process.argv[4] || "/tmp/media-link/shots";
if (!BASE || !TOKEN) {
  console.error("usage: node tests/shot-card.js <baseUrl> <token> <outDir>");
  process.exit(2);
}
fs.mkdirSync(OUT, { recursive: true });

const CHROME = process.env.CHROME_PATH ||
  execFileSync("bash", ["-lc", "ls ~/.cache/puppeteer/chrome/linux-*/chrome-linux64/chrome | head -1"])
    .toString().trim();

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
  const port = 9345;
  const userDir = "/tmp/media-link/chrome-profile-card";
  fs.rmSync(userDir, { recursive: true, force: true });
  execFileSync("bash", ["-lc",
    `nohup "${CHROME}" --headless=new --disable-gpu --no-sandbox --hide-scrollbars ` +
    `--remote-debugging-port=${port} --user-data-dir=${userDir} about:blank > /tmp/media-link/chrome-card.log 2>&1 & echo started`
  ]).toString();
  await new Promise(function (r) { setTimeout(r, 2500); });

  const wsModule = await import("ws").catch(function () { return null; });
  if (!wsModule) { console.error("the 'ws' module is required"); process.exit(3); }
  const WebSocket = wsModule.default || wsModule;
  const url = await wsUrl(port);
  const ws = new WebSocket(url);
  let id = 0;
  const pending = new Map();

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

  async function evaluate(expression) {
    const r = await send("Runtime.evaluate",
      { expression: expression, awaitPromise: true, returnByValue: true }, sessionId);
    if (r.exceptionDetails) throw new Error(JSON.stringify(r.exceptionDetails));
    return r.result.value;
  }

  await send("Page.enable", {}, sessionId);
  await send("Runtime.enable", {}, sessionId);
  await send("Network.enable", {}, sessionId);
  // With proxy auth the server reads the principal from a request header, so
  // the page request carries it and the index page is served (instead of the
  // sign-in redirect). With token auth this header is simply ignored.
  await send("Network.setExtraHTTPHeaders", {
    headers: { "Remote-User": "screenshot" }
  }, sessionId);
  await send("Emulation.setDeviceMetricsOverride",
    { width: 1100, height: 900, deviceScaleFactor: 2, mobile: false }, sessionId);

  // The web UI keeps its token in localStorage. It has to be there BEFORE the
  // app boots: a boot without a token gets a 401 from /me, and the 401 handler
  // deletes the stored token and bounces to the sign-in page. Seeding it with
  // addScriptToEvaluateOnNewDocument puts it in place on every document, so
  // the app boots signed in.
  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `try { localStorage.setItem("medialink-token", ${JSON.stringify(TOKEN)}); } catch (e) {}`
  }, sessionId);
  await send("Page.navigate", { url: BASE + "/" }, sessionId);
  await new Promise(function (r) { setTimeout(r, 4500); });

  // Report what the card actually shows, so the screenshot can be checked
  // against the text rather than only against the picture.
  const report = await evaluate(`(function () {
    var cards = document.querySelectorAll("#items .item-card");
    var out = [];
    for (var i = 0; i < cards.length; i++) {
      var c = cards[i];
      var t = c.querySelector(".card-body time");
      out.push({
        title: (c.querySelector(".card-body > h3 a, .card-body > h3 button") || {}).textContent,
        hasURLblock: !!c.querySelector(".url"),
        cardText: c.querySelector(".card-body").textContent.replace(/\\s+/g, " ").trim(),
        timeText: t ? t.textContent : null,
        timeDateTime: t ? t.getAttribute("datetime") : null,
        timeTitle: t ? t.getAttribute("title") : null
      });
    }
    return JSON.stringify(out, null, 2);
  })()`);
  console.log("--- rendered cards ---");
  console.log(report);

  const { data } = await send("Page.captureScreenshot", { format: "png" }, sessionId);
  const file = path.join(OUT, "cards.png");
  fs.writeFileSync(file, Buffer.from(data, "base64"));
  console.log("wrote " + file);

  ws.close();
  try {
    execFileSync("bash", ["-lc", `pkill -f "remote-debugging-port=${port}" || true`]);
  } catch (e) { /* pkill returns non-zero when nothing matched */ }
})().catch(function (err) {
  console.error(err);
  process.exit(1);
});
