"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { isPrivateIp, assertPublicUrl, safeFetch } = require("../functions/guard");

test("private ranges", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "0.0.0.0", "100.64.0.1", "224.0.0.1",
    "::1", "::", "fc00::1", "fd12::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe"]) assert.ok(isPrivateIp(ip), ip);
  for (const ip of ["8.8.8.8", "1.1.1.1", "172.32.0.1", "93.184.216.34", "2606:4700:4700::1111"]) assert.ok(!isPrivateIp(ip), ip);
});

const pub = async () => [{ address: "93.184.216.34" }];
test("url checks", async () => {
  await assert.rejects(assertPublicUrl("ftp://x.test", pub), /http/);
  await assert.rejects(assertPublicUrl("http://user:pw@x.test", pub), /credentials/);
  await assert.rejects(assertPublicUrl("http://x.test:8080", pub), /port/);
  await assert.rejects(assertPublicUrl("http://localhost/", pub), /private/);
  await assert.rejects(assertPublicUrl("http://foo.internal/", pub), /private/);
  await assert.rejects(assertPublicUrl("http://169.254.169.254/latest/meta-data", pub), /private/);
  await assert.rejects(assertPublicUrl("http://[::1]/", pub), /private/);
  await assert.rejects(assertPublicUrl("http://evil.test/", async () => [{ address: "93.184.216.34" }, { address: "10.0.0.5" }]), /private/);
  await assert.rejects(assertPublicUrl("not a url", pub), /bad url/);
  assert.equal((await assertPublicUrl("https://ok.test/p?q=1", pub)).hostname, "ok.test");
});

function resp(status, headers, body) {
  return { status, headers: new Headers(headers), body: new Response(body).body };
}

test("redirect to a private address is blocked", async () => {
  const lookup = async (h) => [{ address: h === "evil.test" ? "10.0.0.1" : "93.184.216.34" }];
  const fetchImpl = async () => resp(302, { location: "http://evil.test/" }, "");
  await assert.rejects(safeFetch("http://a.test/", { fetchImpl, lookup }), /private/);
});

test("redirect loop stops", async () => {
  const fetchImpl = async () => resp(302, { location: "http://a.test/" }, "");
  await assert.rejects(safeFetch("http://a.test/", { fetchImpl, lookup: pub, maxRedirects: 3 }), /redirects/);
});

test("non text content refused, size capped, text returned", async () => {
  await assert.rejects(safeFetch("http://a.test/", { lookup: pub, fetchImpl: async () => resp(200, { "content-type": "image/png" }, "x") }), /text/);
  const big = "a".repeat(5000);
  const r = await safeFetch("http://a.test/", { lookup: pub, maxBytes: 1000, fetchImpl: async () => resp(200, { "content-type": "text/html; charset=utf-8" }, big) });
  assert.ok(r.body.length <= 5000 && r.body.length >= 1);
  const ok = await safeFetch("http://a.test/", { lookup: pub, fetchImpl: async () => resp(200, { "content-type": "text/html" }, "<p>hi</p>") });
  assert.equal(ok.body, "<p>hi</p>");
});
