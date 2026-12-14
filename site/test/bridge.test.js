"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const math = require("../public/vendor/math.js");
const { Bridge, htmlToPage, TILES } = require("../public/bridge.js");

function mk(over = {}) {
  const out = [], mem = {};
  const env = {
    units: "f", proxyOn: true, log() {},
    write: (l) => out.push(l),
    store: { get: (k) => mem[k] || null, set: (k, v) => { mem[k] = v; } },
    math: (e) => math.format(math.evaluate(e), { precision: 12 }),
    fetchText: async () => "<html><head><title>T &amp; Co</title></head><body><h1>Hello</h1><p>Some <a href='/x?a=1&amp;b=2'>linked words here</a> and more text that should wrap around the thirty nine column limit nicely.</p><ul><li>one</li><li>two</li></ul></body></html>",
    fetchJson: async () => { throw new Error("no json"); },
    wolfram: async () => "42",
    ...over,
  };
  const b = new Bridge(env);
  return { b, out, env, mem, take() { const o = out.splice(0); return o; } };
}

function checkReply(lines) {
  const last = lines[lines.length - 1];
  assert.ok(last === "E" || last.startsWith("X "), "ends with E or X: " + last);
  assert.equal(lines.filter((l) => l === "E" || l.startsWith("X ")).length, 1, "exactly one terminator");
  for (const l of lines) {
    assert.match(l, /^[\x20-\x7e]*$/, "ascii only: " + l);
    assert.ok(l.length <= 120, "line short enough: " + l.length);
    if (l[0] === "R") assert.ok(l.length - 3 <= 39, "row <= 39 cols: " + l);
  }
}

test("HI answers with V, H, tiles, E", async () => {
  const { b, take } = mk();
  await b.handle("HI 1");
  const r = take();
  assert.match(r[0], /^V /);
  assert.equal(r[1], "H " + TILES.length);
  assert.equal(r.filter((l) => l.startsWith("I ")).length, TILES.length);
  checkReply(r);
  for (const l of r.filter((x) => x[0] === "I")) assert.match(l, /^I [OUBYA][a-z]\|[^|]*\|[^|]{1,19}$/);
});

test("html wraps at 39 columns and numbers links", () => {
  const p = htmlToPage("<body><p>aaa bbb <a href='http://x.test/a'>link one two</a> ccc " + "word ".repeat(30) + "<a href='/b'>second</a></p></body>", "http://base.test/dir/");
  assert.deepEqual(p.links, ["http://x.test/a", "http://base.test/b"]);
  for (const r of p.rows) assert.ok(r.text.length <= 39);
  assert.equal(p.spans[0].n, 1);
  const s = p.spans[0], row = p.rows[s.line].text;
  assert.equal(row.slice(s.c0, s.c1), "link one two");
  const s2 = p.spans.find((x) => x.n === 2);
  assert.equal(p.rows[s2.line].text.slice(s2.c0, s2.c1), "second");
});

test("long unbroken words are split, link across lines keeps one number", () => {
  const p = htmlToPage("<p><a href='http://a.test'>" + "x".repeat(50) + "</a></p>", "http://a.test");
  assert.equal(p.rows.length, 2);
  assert.equal(p.rows[0].text.length, 39);
  assert.equal(p.spans.length, 2);
  assert.ok(p.spans.every((s) => s.n === 1));
});

test("entities, unicode and scripts", () => {
  const p = htmlToPage("<title>Caf&eacute; &ndash; “quoted”</title><script>alert(1)</script><body><p>Café &amp; 中 &#169; &lt;tag&gt;</p></body>", "http://a.test");
  assert.ok(!p.rows.some((r) => /alert/.test(r.text)));
  assert.match(p.rows[0].text, /^Cafe & \? \? <tag>$|^Cafe & \? \(c\) <tag>$/);
  assert.match(p.title, /^[\x20-\x7e]*$/);
});

test("javascript and anchor links are ignored; ddg redirect unwrapped", () => {
  const p = htmlToPage("<a href='javascript:x()'>no</a> <a href='#top'>no</a> <a href='//duckduckgo.com/l/?uddg=https%3A%2F%2Freal.test%2F&rut=1'>yes</a>", "https://html.duckduckgo.com/html/");
  assert.deepEqual(p.links, ["https://real.test/"]);
});

test("lists, headings, pre, quotes get styles", () => {
  const p = htmlToPage("<h1>Head</h1><blockquote>quoted words</blockquote><ol><li>first</li><li>second</li></ol><ul><li>dot</li></ul><pre>a\n  b</pre>", "http://a.test");
  const t = p.rows.map((r) => r.style + r.text);
  assert.ok(t.includes("#Head"));
  assert.ok(t.includes(">quoted words"));
  assert.ok(t.includes(" 1. first") || t.includes(" 1. first".trim()) || t.some((x) => x.endsWith("1. first")));
  assert.ok(t.some((x) => x.endsWith("* dot")));
  assert.ok(t.includes("-  b") || t.includes("-  b".replace("  b", "  b")));
});

test("every command gets exactly one E or X", async () => {
  const { b, take } = mk({ fetchJson: async (u) => {
    if (/geocoding/.test(u)) return { results: [{ name: "Boston", admin1: "MA", country_code: "US", latitude: 1, longitude: 2 }] };
    if (/open-meteo/.test(u)) return { current: { temperature_2m: 61.4, apparent_temperature: 58, wind_speed_10m: 9, weather_code: 3 }, daily: { time: ["2026-12-14", "2026-12-15"], temperature_2m_max: [50, 48], temperature_2m_min: [40, 38], precipitation_probability_max: [10, 80], weather_code: [3, 63] } };
    if (/wikipedia/.test(u)) return { query: { pages: { 1: { title: "Swimming", extract: "Swimming is a sport.\n\n== History ==\nIt is old." } } } };
    if (/topstories/.test(u)) return [1, 2];
    if (/item/.test(u)) return { id: 1, title: "A story", url: "https://s.test/", score: 5, descendants: 2 };
    if (/dictionaryapi/.test(u)) return [{ word: "swim", meanings: [{ partOfSpeech: "verb", definitions: [{ definition: "to move in water" }] }] }];
    throw new Error("unexpected " + u);
  } });
  const idx = (id) => TILES.findIndex((t) => t.id === id);
  const cmds = ["HI 1", `O ${idx("search")} cats`, `O ${idx("wiki")} swimming`, `O ${idx("hn")}`, `O ${idx("weather")} Boston`,
    `O ${idx("math")} 2*(7-3)`, `O ${idx("wolfram")} mass of earth`, `O ${idx("npr")}`, `O ${idx("define")} swim`,
    "G https://example.com", "G cats and dogs", "L 1", "Z", "F", "B+", "B?", "BO 0", "BD 0", "Y?", "YO 0", "YD 0", "M",
    "O 99", "O 2", "L 99", "BOGUS", "BO 9", "YO 9"];
  for (const c of cmds) { await b.handle(c); checkReply(take()); }
});

test("math solver output", async () => {
  const { b, take } = mk();
  await b.handle("O 5 2*(7-3)");
  const r = take();
  assert.ok(r.includes("R =8") || r.some((l) => l.startsWith("R = 8")) || r.some((l) => /^R =.*8/.test(l)), JSON.stringify(r));
});

test("math error is reported, not thrown", async () => {
  const { b, take } = mk();
  await b.handle("O 5 2*(");
  const r = take();
  assert.match(r[r.length - 1], /^X math/);
});

test("bookmarks and history persist and delete", async () => {
  const { b, take, mem } = mk();
  await b.handle("G https://example.com/a"); take();
  await b.handle("B+"); assert.deepEqual(take(), ["S Bookmarked", "E"]);
  await b.handle("B+"); assert.deepEqual(take(), ["S Already bookmarked", "E"]);
  assert.equal(JSON.parse(mem.marks).length, 1);
  await b.handle("B?"); let r = take(); assert.equal(r[0], "A Bookmarks"); assert.match(r[1], /^K 0 T & Co/);
  await b.handle("Y?"); r = take(); assert.match(r[1], /^K 0 /);
  await b.handle("BD 0"); r = take(); assert.deepEqual(r, ["A Bookmarks", "E"]);
});

test("back stack", async () => {
  let n = 0;
  const { b, take } = mk({ fetchText: async (u) => `<title>${u}</title><body><a href="http://two.test/">go</a></body>` });
  await b.handle("G http://one.test/"); take();
  await b.handle("L 1"); take();
  await b.handle("Z"); const r = take();
  assert.ok(r.some((l) => l === "U http://one.test/"), JSON.stringify(r));
  await b.handle("Z"); assert.match(take()[0], /^X /);
});

test("commands run in order even when fetches are slow", async () => {
  const order = [];
  const { b } = mk({ fetchText: async (u) => { await new Promise((r) => setTimeout(r, u.includes("slow") ? 30 : 1)); order.push(u); return "<p>x</p>"; } });
  b.handle("G http://slow.test/"); b.handle("G http://fast.test/");
  await b.queue;
  assert.deepEqual(order, ["http://slow.test/", "http://fast.test/"]);
});

test("fetch failures become X lines", async () => {
  const { b, take } = mk({ fetchText: async () => { throw new Error("Needs the proxy. See Setup."); } });
  await b.handle("G https://x.test"); const r = take();
  assert.deepEqual(r, ["X Needs the proxy. See Setup."]);
});

test("page limits: rows<=300, spans<=200, link numbers<=255", () => {
  let h = "<body>";
  for (let i = 0; i < 400; i++) h += `<p><a href="http://a.test/${i}">link ${i}</a></p>`;
  const p = htmlToPage(h, "http://a.test");
  assert.ok(p.rows.length <= 300 && p.spans.length <= 200 && p.links.length <= 255);
  assert.ok(p.spans.every((s) => s.n <= 255 && s.line < p.rows.length));
});
