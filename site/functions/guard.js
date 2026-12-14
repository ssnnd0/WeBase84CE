"use strict";
const dns = require("node:dns").promises;
const net = require("node:net");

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
    return /^f[cd]/.test(l) || /^fe[89ab]/.test(l) || /^ff/.test(l);
  }
  return true; /* not an IP at all */
}

/* throws if the URL is not a public http(s) address */
async function assertPublicUrl(raw, lookup = dns.lookup.bind(dns)) {
  let u;
  try { u = new URL(raw); } catch { throw new Error("bad url"); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("only http and https");
  if (u.username || u.password) throw new Error("credentials in url");
  if (u.port && !["80", "443", ""].includes(u.port)) throw new Error("port not allowed");
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local"))
    throw new Error("private host");
  const addrs = net.isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
  if (!addrs.length) throw new Error("no address");
  for (const a of addrs) if (isPrivateIp(a.address)) throw new Error("private address");
  return u;
}

/* fetch with a size cap, a timeout, and every redirect re-checked */
async function safeFetch(raw, { maxBytes = 1_500_000, timeoutMs = 8000, maxRedirects = 4, fetchImpl = fetch, lookup } = {}) {
  let url = raw;
  for (let i = 0; i <= maxRedirects; i++) {
    const u = await assertPublicUrl(url, lookup);
    const res = await fetchImpl(u.href, {
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { "user-agent": "Mozilla/5.0 (compatible; WebcalcBridge/1.0)", accept: "text/html,text/plain,application/json;q=0.9,*/*;q=0.1" },
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      url = new URL(res.headers.get("location"), u).href;
      continue;
    }
    const type = (res.headers.get("content-type") || "").toLowerCase();
    if (!/^(text\/|application\/(json|xml|xhtml\+xml))/.test(type)) throw new Error("not a text page");
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (total + value.length > maxBytes) {
        chunks.push(value.subarray(0, maxBytes - total));
        await reader.cancel();
        break;
      }
      total += value.length;
      chunks.push(value);
    }
    return { status: res.status, type, finalUrl: u.href, body: Buffer.concat(chunks).toString("utf8") };
  }
  throw new Error("too many redirects");
}

module.exports = { isPrivateIp, assertPublicUrl, safeFetch };
