"use strict";

/* Behavioral tests for the filter-aware stats client call. Loads the real
   api.js against a stubbed fetch and inspects the URL it builds. */

const fs = require("fs");
const path = require("path");
const assert = require("assert");
const { JSDOM } = require("jsdom");

const API_JS = fs.readFileSync(path.join(__dirname, "..", "internal", "web", "web", "static", "js", "api.js"), "utf8");

const tests = [];
function test(name, fn) {
  tests.push([name, fn]);
}

function boot() {
  var dom = new JSDOM("", { runScripts: "dangerously", url: "http://localhost/" });
  dom.window.setTimeout = function () { return 0; };

  var capturedUrls = [];
  dom.window.fetch = function (url, opts) {
    capturedUrls.push(url);
    return Promise.resolve({
      ok: true,
      status: 200,
      text: () => Promise.resolve('{"ok":true}'),
      headers: new Map([["content-type", "application/json"]])
    });
  };

  dom.window.MediaLink = {
    APIBase: "http://localhost/api",
    UIBase: ""
  };

  dom.window.eval(API_JS);
  return { window: dom.window, capturedUrls: capturedUrls };
}

function flush() {
  return new Promise(function (resolve) { setImmediate(resolve); });
}

function queryParam(url, name) {
  var parsed = new URL(url);
  return parsed.searchParams.get(name);
}

test("Unfiltered stats call sends no query string", async function () {
  var env = boot();
  await flush();

  env.window.MediaLinkAPI.stats();
  await flush();

  assert.strictEqual(env.capturedUrls.length, 1, "one stats request was made");
  var url = env.capturedUrls[0];
  assert.strictEqual(url, "http://localhost/api/stats");
  assert.strictEqual(url.indexOf("?"), -1, "URL should have no query string: " + url);
});

test("stats({}) and empty values send no query string", async function () {
  var env = boot();
  await flush();

  env.window.MediaLinkAPI.stats({});
  await flush();
  assert.strictEqual(env.capturedUrls[0], "http://localhost/api/stats", "empty object sends no query");

  env.window.MediaLinkAPI.stats({
    q: "",
    statuses: [],
    types: [],
    tags: [],
    tag: "",
    min_rating: "",
    max_rating: ""
  });
  await flush();
  assert.strictEqual(env.capturedUrls[1], "http://localhost/api/stats", "empty values and arrays are omitted");
});

test("stats maps filter names to the server wire names", async function () {
  var env = boot();
  await flush();

  env.window.MediaLinkAPI.stats({
    q: "search term",
    statuses: ["done"],
    types: ["book"],
    tags: ["work"],
    min_rating: 4,
    max_rating: 5
  });
  await flush();

  var url = env.capturedUrls[0];
  assert.strictEqual(queryParam(url, "q"), "search term");
  assert.strictEqual(queryParam(url, "status"), "done");
  assert.strictEqual(queryParam(url, "type"), "book");
  assert.strictEqual(queryParam(url, "tag"), "work");
  assert.strictEqual(queryParam(url, "min_rating"), "4");
  assert.strictEqual(queryParam(url, "max_rating"), "5");
  assert.ok(!url.includes("statuses="), "URL should not contain statuses=");
  assert.ok(!url.includes("types="), "URL should not contain types=");
  assert.ok(!url.includes("tags="), "URL should not contain tags=");
});

test("comma-joined multi-values", async function () {
  var env = boot();
  await flush();

  env.window.MediaLinkAPI.stats({
    statuses: ["done", "planned"],
    types: ["book", "movie"],
    tags: ["work", "fun"]
  });
  await flush();

  var url = env.capturedUrls[0];
  assert.strictEqual(queryParam(url, "status"), "done,planned");
  assert.strictEqual(queryParam(url, "type"), "book,movie");
  assert.strictEqual(queryParam(url, "tag"), "work,fun");
});

test("scalar values are sent as well", async function () {
  var env = boot();
  await flush();

  env.window.MediaLinkAPI.stats({
    type: "book",
    status: "done",
    tag: "work"
  });
  await flush();

  var url = env.capturedUrls[0];
  assert.strictEqual(queryParam(url, "type"), "book");
  assert.strictEqual(queryParam(url, "status"), "done");
  assert.strictEqual(queryParam(url, "tag"), "work");
});

test("empty entries are omitted while non-empty ones remain", async function () {
  var env = boot();
  await flush();

  env.window.MediaLinkAPI.stats({
    q: "",
    types: [],
    statuses: ["done"],
    tags: [],
    min_rating: "",
    max_rating: "5"
  });
  await flush();

  var url = env.capturedUrls[0];
  assert.ok(!url.includes("q="), "empty q omitted");
  assert.ok(!url.includes("type="), "empty types omitted");
  assert.ok(!url.includes("tag="), "empty tags omitted");
  assert.ok(!url.includes("min_rating="), "empty min_rating omitted");
  assert.strictEqual(queryParam(url, "status"), "done");
  assert.strictEqual(queryParam(url, "max_rating"), "5");
});

(async function () {
  console.log("stats-filters behavioral tests:");
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log("  ok - " + name);
    } catch (e) {
      console.error("  FAIL - " + name);
      console.error(e);
      process.exitCode = 1;
    }
  }
  console.log("done.");
})().catch(function (err) {
  console.error(err);
  process.exitCode = 1;
});
