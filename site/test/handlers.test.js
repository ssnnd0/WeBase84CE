"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { makeHandlers } = require("../functions/handlers");

function call(fn, q, key, method = "GET") {
  return new Promise((resolve) => {
    const res = { c: 200, h: {}, set(k, v) { this.h[k] = v; }, status(c) { this.c = c; return this; }, type() { return this; }, send(b) { resolve([this.c, String(b), this.h]); } };
    fn({ method, query: q, get: () => key }, res);
  });
}
const h = makeHandlers({
  accessKey: () => "s3cret", wolframId: () => "APPID123",
  fetchImpl: async (u) => ({ status: /bad/.test(u) ? 501 : 200, text: async () => "ans " + (u.includes("APPID123") ? "usedkey" : "nokey") }),
  fetchPageImpl: async (u) => { if (/10\.0/.test(u)) throw new Error("private address"); return { finalUrl: u, body: "<p>ok</p>" }; },
});

test("access key required, constant shape", async () => {
  assert.equal((await call(h.fetchPage, { url: "http://a.test" }, "wrong!"))[0], 401);
  assert.equal((await call(h.fetchPage, { url: "http://a.test" }, ""))[0], 401);
  assert.equal((await call(h.fetchPage, { url: "http://a.test" }, "s3cret"))[0], 200);
  assert.equal((await call(h.wolfram, { i: "x" }, "nope"))[0], 401);
});
test("only GET", async () => assert.equal((await call(h.fetchPage, {}, "s3cret", "POST"))[0], 405));
test("guard errors become 502 with a short message", async () => {
  const r = await call(h.fetchPage, { url: "http://10.0.0.1" }, "s3cret");
  assert.deepEqual([r[0], r[1]], [502, "private address"]);
});
test("url length cap", async () => assert.equal((await call(h.fetchPage, { url: "http://a.test/" + "x".repeat(2100) }, "s3cret"))[0], 400));
test("wolfram: key is used server side, 501 handled, empty rejected", async () => {
  assert.deepEqual((await call(h.wolfram, { i: "mass of earth" }, "s3cret")).slice(0, 2), [200, "ans usedkey"]);
  assert.deepEqual((await call(h.wolfram, { i: "bad" }, "s3cret")).slice(0, 2), [200, "No short answer for that."]);
  assert.equal((await call(h.wolfram, { i: "" }, "s3cret"))[0], 400);
});
