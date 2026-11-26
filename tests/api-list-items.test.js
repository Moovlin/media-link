"use strict";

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

test("Plural mapping and joining", async function () {
  var env = boot();
  await flush();

  var params = {
    types: ["book"],
    statuses: ["done"],
    tag: "work",
    q: "search term"
  };

  env.window.MediaLinkAPI.listItems(params);
  await flush();

  var url = env.capturedUrls[0];
  assert.ok(url.includes("type=book"), "URL should contain type=book");
  assert.ok(url.includes("status=done"), "URL should contain status=done");
  assert.ok(url.includes("tag=work"), "URL should contain tag=work");
  assert.ok(url.includes("q=search+term"), "URL should contain q");
  assert.ok(!url.includes("types="), "URL should not contain types=");
  assert.ok(!url.includes("statuses="), "URL should not contain statuses=");
});

test("Empty array skipping", async function () {
  var env = boot();
  await flush();

  var params = {
    types: [],
    statuses: [],
    tag: "work"
  };

  env.window.MediaLinkAPI.listItems(params);
  await flush();

  var url = env.capturedUrls[0];
  assert.ok(!url.includes("type="), "URL should not contain type when types is empty");
  assert.ok(!url.includes("status="), "URL should not contain status when statuses is empty");
  assert.ok(url.includes("tag=work"), "URL should still contain tag");
});

test("Scalar values", async function () {
  var env = boot();
  await flush();

  var params = {
    type: "book",
    status: "done",
    tag: "work"
  };

  env.window.MediaLinkAPI.listItems(params);
  await flush();

  var url = env.capturedUrls[0];
  assert.ok(url.includes("type=book"));
  assert.ok(url.includes("status=done"));
  assert.ok(url.includes("tag=work"));
});

(async function () {
  console.log("api-list-items behavioral tests:");
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log("  ok - " + name);
    } catch (e) {
      console.error("  FAIL - " + name);
      console.error(e);
    }
  }
  console.log("done.");
})().catch(function (err) {
  console.error(err);
  process.exitCode = 1;
});
