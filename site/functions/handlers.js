"use strict";
const { safeFetch } = require("./guard");

function makeHandlers({ accessKey, wolframId, fetchImpl = fetch, fetchPageImpl = safeFetch }) {
  function authorised(req) {
    const want = accessKey();
    const got = req.get("x-webcalc-key") || "";
    if (!want || got.length !== want.length) return false;
    let diff = 0;
    for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ got.charCodeAt(i);
    return diff === 0;
  }

  /* GET /api/fetch?url=...  ->  the page text, so the browser can skip CORS */
  async function fetchPage(req, res) {
    if (req.method !== "GET") return res.status(405).send("GET only");
    if (!authorised(req)) return res.status(401).send("bad access key");
    const url = String(req.query.url || "");
    if (url.length > 2000) return res.status(400).send("url too long");
    try {
      const r = await fetchPageImpl(url);
      res.set("x-final-url", r.finalUrl);
      res.set("cache-control", "no-store");
      res.type("text/plain").send(r.body);
    } catch (e) {
      res.status(502).send(String(e.message || e).slice(0, 120));
    }
  }

  /* GET /api/wolfram?i=... -> short answer text. The app id never leaves the server. */
  async function wolfram(req, res) {
    if (req.method !== "GET") return res.status(405).send("GET only");
    if (!authorised(req)) return res.status(401).send("bad access key");
    const q = String(req.query.i || "").slice(0, 300);
    if (!q) return res.status(400).send("empty question");
    try {
      const r = await fetchImpl("https://api.wolframalpha.com/v1/result?appid=" + encodeURIComponent(wolframId()) + "&i=" + encodeURIComponent(q), { signal: AbortSignal.timeout(10000) });
      const text = await r.text();
      res.set("cache-control", "no-store");
      if (r.status === 501) return res.status(200).type("text/plain").send("No short answer for that.");
      res.status(r.status).type("text/plain").send(text.slice(0, 2000));
    } catch (e) {
      res.status(502).send("wolfram unreachable");
    }
  }
  return { fetchPage, wolfram };
}
module.exports = { makeHandlers };
