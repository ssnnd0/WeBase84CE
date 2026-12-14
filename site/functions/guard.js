"use strict";
const dns = require("node:dns");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const zlib = require("node:zlib");

/* true when an IP address must never be fetched on a visitor's behalf */
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return (
      a === 0 || a === 10 || a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (net.isIPv6(ip)) {
    const l = ip.toLowerCase();
    if (l === "::" || l === "::1") return true;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(l);
    if (mapped) return isPrivateIp(mapped[1]);
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(l);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16), lo = parseInt(mappedHex[2], 16);
      return isPrivateIp(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    if (/^64:ff9b:/.test(l) || /^2002:/.test(l)) return true; /* NAT64 and 6to4 can wrap a private v4 */
    return /^f[cd]/.test(l) || /^fe[89ab]/.test(l) || /^ff/.test(l);
  }
  return true; /* not an IP at all */
}

/* cheap checks on the URL itself. Throws on anything that is not a plain public web address. */
function checkUrlShape(raw, ports = ["80", "443", ""]) {
  let u;
  try { u = new URL(raw); } catch { throw new Error("bad url"); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("only http and https");
  if (u.username || u.password) throw new Error("credentials in url");
  if (!ports.includes(u.port)) throw new Error("port not allowed");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || /\.(localhost|internal|local|lan|home|corp)$/.test(host)) throw new Error("private host");
  if (net.isIP(host) && isPrivateIp(host)) throw new Error("private address");
  return u;
}

/* Same checks plus a DNS look-up, for callers that want an answer before connecting. */
async function assertPublicUrl(raw, lookup = (h, o) => dns.promises.lookup(h, o), isBlocked = isPrivateIp) {
  const u = checkUrlShape(raw);
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host)) return u;
  const addrs = await lookup(host, { all: true });
  if (!addrs.length) throw new Error("no address");
  for (const a of addrs) if (isBlocked(a.address)) throw new Error("private address");
  return u;
}

/*
 * The look-up the socket itself uses. Checking the address here, at connect time, means a host
 * that answers with a public address for a pre-check and a private one a moment later (DNS rebinding)
 * still cannot get through.
 */
function guardedLookup(isBlocked, baseLookup) {
  return (hostname, opts, cb) => {
    baseLookup(hostname, { all: true, verbatim: true }, (err, addrs) => {
      if (err) return cb(err);
      if (!addrs || !addrs.length) return cb(new Error("no address"));
      for (const a of addrs) if (isBlocked(a.address)) return cb(new Error("private address"));
      if (opts && opts.all) return cb(null, addrs);
      return cb(null, addrs[0].address, addrs[0].family);
    });
  };
}

function pickDecoder(contentType, head) {
  let label = (/charset\s*=\s*["']?([\w-]+)/i.exec(contentType) || [])[1];
  if (!label) {
    const m = /<meta[^>]+charset\s*=\s*["']?([\w-]+)/i.exec(head.toString("latin1", 0, 2048));
    label = m && m[1];
  }
  try { return new TextDecoder(label || "utf-8"); } catch { return new TextDecoder("utf-8"); }
}

/* one HTTP request, no redirects. Resolves with status, headers and a size-capped body Buffer. */
function requestOnce(u, o) {
  return new Promise((resolve, reject) => {
    const mod = u.protocol === "https:" ? https : http;
    const req = mod.request(u, {
      method: "GET",
      lookup: guardedLookup(o.isBlocked, o.baseLookup),
      headers: {
        "user-agent": "Mozilla/5.0 (compatible; WebcalcBridge/2.0)",
        accept: "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.1",
        "accept-encoding": "gzip, deflate, br",
        "accept-language": "en",
      },
    });
    const timer = setTimeout(() => req.destroy(new Error("timed out")), o.timeoutMs);
    const done = (fn, v) => { clearTimeout(timer); fn(v); };
    req.on("error", (e) => done(reject, e));
    req.on("response", (res) => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400) { res.resume(); return done(resolve, { status, headers: res.headers, body: Buffer.alloc(0) }); }
      const type = String(res.headers["content-type"] || "").toLowerCase();
      if (!/^(text\/|application\/(json|xml|xhtml\+xml))/.test(type)) { res.destroy(); return done(reject, new Error("not a text page")); }
      const enc = String(res.headers["content-encoding"] || "").toLowerCase();
      let src = res;
      if (enc === "gzip" || enc === "x-gzip") src = res.pipe(zlib.createGunzip());
      else if (enc === "deflate") src = res.pipe(zlib.createInflate());
      else if (enc === "br") src = res.pipe(zlib.createBrotliDecompress());
      else if (enc && enc !== "identity") { res.destroy(); return done(reject, new Error("unsupported encoding")); }
      const chunks = [];
      let total = 0, ended = false;
      const finish = () => { if (ended) return; ended = true; done(resolve, { status, headers: res.headers, body: Buffer.concat(chunks) }); };
      src.on("data", (c) => {
        if (ended) return;
        if (total + c.length >= o.maxBytes) {
          chunks.push(c.subarray(0, o.maxBytes - total));
          total = o.maxBytes;
          res.destroy(); src.destroy();
          return finish();
        }
        total += c.length; chunks.push(c);
      });
      src.on("end", finish);
      src.on("error", (e) => { if (!ended) { ended = true; done(reject, new Error("bad response body")); } });
      res.on("error", () => {});
    });
    req.end();
  });
}

/* fetch a public page: every redirect re-checked, size and time capped, charset decoded */
async function safeFetch(raw, { maxBytes = 1_500_000, timeoutMs = 8000, maxRedirects = 4, isBlocked = isPrivateIp, baseLookup = dns.lookup, requestImpl = requestOnce, ports } = {}) {
  const deadline = Date.now() + timeoutMs;
  let url = raw;
  for (let i = 0; i <= maxRedirects; i++) {
    const u = checkUrlShape(url, ports);
    const left = deadline - Date.now();
    if (left <= 0) throw new Error("timed out");
    const r = await requestImpl(u, { maxBytes, timeoutMs: left, isBlocked, baseLookup });
    if (r.status >= 300 && r.status < 400 && r.headers.location) { url = new URL(r.headers.location, u).href; continue; }
    if (r.status >= 400) throw new Error("site answered " + r.status);
    const type = String(r.headers["content-type"] || "").toLowerCase();
    return { status: r.status, type, finalUrl: u.href, body: pickDecoder(type, r.body).decode(r.body) };
  }
  throw new Error("too many redirects");
}

/* shrink a page for the trip: drop things the calculator never shows */
function slim(html) {
  return html
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<(script|style|noscript|svg|template|iframe)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/\s{2,}/g, " ");
}

module.exports = { isPrivateIp, checkUrlShape, assertPublicUrl, guardedLookup, safeFetch, slim };
