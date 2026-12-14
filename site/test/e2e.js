// Headless check of the Connect page: serves public/ with the CSP from firebase.json, fakes navigator.serial.
const http = require("http"), fs = require("fs"), path = require("path");
const { chromium } = require("playwright");
const cfg = JSON.parse(fs.readFileSync(path.join(__dirname, "../firebase.json")));
const csp = cfg.hosting.headers[0].headers.find((h) => h.key === "Content-Security-Policy").value;
const root = path.join(__dirname, "../public");
const types = { ".html": "text/html", ".js": "text/javascript" };
const srv = http.createServer((q, r) => {
  const f = path.join(root, q.url === "/" ? "index.html" : q.url.split("?")[0]);
  if (!f.startsWith(root) || !fs.existsSync(f)) { r.statusCode = 404; return r.end("nope"); }
  r.setHeader("content-type", types[path.extname(f)] || "text/plain"); r.setHeader("content-security-policy", csp);
  r.end(fs.readFileSync(f));
});
(async () => {
  await new Promise((r) => srv.listen(0, r));
  const b = await chromium.launch(); const pg = await b.newPage({ viewport: { width: 760, height: 900 } });
  const errs = []; pg.on("pageerror", (e) => errs.push(String(e))); pg.on("console", (m) => m.type() === "error" && errs.push(m.text()));
  await pg.addInitScript(() => {
    const sent = []; window.__sent = sent; let push;
    const readable = new ReadableStream({ start(c) { push = (s) => c.enqueue(new TextEncoder().encode(s)); } });
    window.__push = (s) => push(s);
    const port = { readable, writable: new WritableStream({ write(ch) { sent.push(new TextDecoder().decode(ch)); } }), open: async () => {}, close: async () => {} };
    Object.defineProperty(navigator, "serial", { value: { requestPort: async () => port, addEventListener() {} }, configurable: true });
  });
  await pg.goto("http://localhost:" + srv.address().port + "/");
  await pg.click("#connect");
  await pg.evaluate(() => window.__push("HI 1\n"));
  await pg.waitForFunction(() => window.__sent.join("").includes("\nE\n"), null, { timeout: 5000 });
  let out = await pg.evaluate(() => window.__sent.join(""));
  console.log("hello reply lines:", out.split("\n").length - 1, "starts:", JSON.stringify(out.split("\n").slice(0, 3)));
  await pg.evaluate(() => { window.__sent.length = 0; window.__push("O 5 2*(7-3)+sqrt(16)\n"); });
  await pg.waitForFunction(() => window.__sent.join("").includes("\nE\n"), null, { timeout: 5000 });
  out = await pg.evaluate(() => window.__sent.join(""));
  console.log("math reply:", JSON.stringify(out.split("\n").filter((l) => l[0] === "R")));
  await pg.evaluate(() => { window.__sent.length = 0; window.__push("G https://example.com\n"); });
  await pg.waitForFunction(() => window.__sent.join("").length > 0, null, { timeout: 5000 });
  console.log("no-proxy fetch:", JSON.stringify(await pg.evaluate(() => window.__sent.join(""))));
  console.log("proxy label:", await pg.textContent("#proxy"));
  await pg.screenshot({ path: process.argv[2] || "page.png" });
  console.log("page errors:", JSON.stringify(errs));
  await b.close(); srv.close();
})().catch((e) => { console.error(e); process.exit(1); });
