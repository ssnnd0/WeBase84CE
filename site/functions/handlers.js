"use strict";
const { safeFetch, slim } = require("./guard");

/* tiny TTL cache with a byte budget; per instance and best effort */
class TtlCache {
  constructor(ttlMs, maxBytes, now) { this.m = new Map(); this.ttl = ttlMs; this.max = maxBytes; this.bytes = 0; this.now = now; }
  get(k) {
    const e = this.m.get(k);
    if (!e) return undefined;
    if (e.t < this.now()) { this._del(k); return undefined; }
    this.m.delete(k); this.m.set(k, e); /* most recently used goes last */
    return e.v;
  }
  set(k, v) {
    const size = (v.body ? v.body.length : String(v).length) + 200;
    if (size > this.max / 4) return;
    this._del(k);
    this.m.set(k, { v, t: this.now() + this.ttl, size });
    this.bytes += size;
    while (this.bytes > this.max) this._del(this.m.keys().next().value);
  }
  _del(k) { const e = this.m.get(k); if (e) { this.bytes -= e.size; this.m.delete(k); } }
}

/* sliding window limiter keyed by caller */
class RateLimit {
  constructor(max, windowMs, now) { this.max = max; this.win = windowMs; this.now = now; this.hits = new Map(); }
  allow(key) {
    const t = this.now(), cut = t - this.win;
    const arr = (this.hits.get(key) || []).filter((x) => x > cut);
    if (arr.length >= this.max) { this.hits.set(key, arr); return Math.ceil((arr[0] + this.win - t) / 1000); }
    arr.push(t);
    this.hits.set(key, arr);
    if (this.hits.size > 5000) for (const k of this.hits.keys()) { if (!this.hits.get(k).some((x) => x > cut)) this.hits.delete(k); }
    return 0;
  }
}

function status(msg) {
  if (/private|credentials|port not allowed|only http/.test(msg)) return 403;
  if (/timed out/.test(msg)) return 504;
  if (/bad url|too long/.test(msg)) return 400;
  return 502;
}

function makeHandlers({ accessKey, wolframId, fetchImpl = fetch, fetchPageImpl = safeFetch, now = Date.now, perMinute = 40 }) {
  const pages = new TtlCache(60_000, 4_000_000, now);
  const answers = new TtlCache(10 * 60_000, 200_000, now);
  const limiter = new RateLimit(perMinute, 60_000, now);

  function authorised(req) {
    const want = accessKey();
    const got = req.get("x-webcalc-key") || "";
    if (!want || got.length !== want.length) return false;
    let diff = 0;
    for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ got.charCodeAt(i);
    return diff === 0;
  }

  /* wrong keys are counted too, so guessing the key is slow */
  function gate(req, res) {
    if (req.method !== "GET") { res.status(405).send("GET only"); return false; }
    const who = (req.get("x-forwarded-for") || req.ip || "?").split(",")[0].trim();
    const ok = authorised(req);
    const wait = limiter.allow((ok ? "k:" : "bad:") + who);
    if (wait) { res.set("retry-after", String(wait)); res.status(429).send("slow down, try again in " + wait + "s"); return false; }
    if (!ok) { res.status(401).send("bad access key"); return false; }
    return true;
  }

  /* GET /api/fetch?url=...  ->  the page as text, with the final URL in x-final-url */
  async function fetchPage(req, res) {
    if (!gate(req, res)) return;
    const url = String(req.query.url || "");
    if (url.length > 2000) return res.status(400).send("url too long");
    const fresh = req.query.fresh === "1";
    try {
      let r = fresh ? undefined : pages.get(url);
      res.set("x-cache", r ? "hit" : "miss");
      if (!r) {
        r = await fetchPageImpl(url);
        r = { finalUrl: r.finalUrl, body: /html/.test(r.type || "") ? slim(r.body) : r.body };
        pages.set(url, r);
      }
      res.set("x-final-url", r.finalUrl);
      res.set("access-control-expose-headers", "x-final-url, x-cache");
      res.set("cache-control", "no-store");
      res.type("text/plain").send(r.body);
    } catch (e) {
      const msg = String((e && e.message) || e).slice(0, 120);
      res.status(status(msg)).send(msg);
    }
  }

  /* GET /api/wolfram?i=... -> short answer text. The app id never leaves the server. */
  async function wolfram(req, res) {
    if (!gate(req, res)) return;
    const q = String(req.query.i || "").trim().slice(0, 300);
    if (!q) return res.status(400).send("empty question");
    res.set("cache-control", "no-store");
    const hit = answers.get(q.toLowerCase());
    if (hit !== undefined) return res.status(200).type("text/plain").send(hit);
    try {
      const r = await fetchImpl("https://api.wolframalpha.com/v1/result?appid=" + encodeURIComponent(wolframId()) + "&i=" + encodeURIComponent(q) + "&units=metric", { signal: AbortSignal.timeout(10000) });
      const text = (await r.text()).slice(0, 2000);
      if (r.status === 501) return res.status(200).type("text/plain").send("No short answer for that.");
      if (r.status === 403) return res.status(502).send("wolfram rejected the app id");
      if (r.status === 200) answers.set(q.toLowerCase(), text);
      res.status(r.status).type("text/plain").send(text);
    } catch (e) {
      res.status(504).send("wolfram unreachable");
    }
  }
  return { fetchPage, wolfram };
}
module.exports = { makeHandlers, TtlCache, RateLimit };
