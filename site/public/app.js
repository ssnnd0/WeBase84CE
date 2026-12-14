/* Browser glue: Web Serial <-> WebcalcBridge. */
(function () {
  "use strict";
  const $ = (id) => document.getElementById(id);
  const ls = {
    get(k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* private mode */ } },
  };

  const logEl = $("log");
  function log(msg) {
    const t = new Date().toLocaleTimeString([], { hour12: false });
    logEl.textContent += t + "  " + msg + "\n";
    if (logEl.textContent.length > 20000) logEl.textContent = logEl.textContent.slice(-12000);
    logEl.scrollTop = logEl.scrollHeight;
  }

  function setStatus(kind, text) {
    $("dot").className = "dot " + kind;
    $("status").textContent = text;
  }

  /* ---- settings ---- */
  const keyInput = $("key"), unitsSel = $("units");
  keyInput.value = ls.get("webcalc.key") || "";
  unitsSel.value = ls.get("webcalc.units") || ((navigator.language || "").toLowerCase() === "en-us" ? "f" : "c");
  keyInput.addEventListener("change", () => { ls.set("webcalc.key", keyInput.value.trim()); probeProxy(); });
  const readerBox = $("reader");
  readerBox.checked = ls.get("webcalc.reader") !== "0";
  readerBox.addEventListener("change", () => { ls.set("webcalc.reader", readerBox.checked ? "1" : "0"); env.readerOn = readerBox.checked; });
  unitsSel.addEventListener("change", () => { ls.set("webcalc.units", unitsSel.value); bridge.env.units = unitsSel.value; });

  /* ---- fetch helpers ---- */
  const env = {
    units: unitsSel.value,
    proxyOn: false,
    readerOn: readerBox.checked,
    store: { get: (k) => ls.get("webcalc." + k), set: (k, v) => ls.set("webcalc." + k, v) },
    log,
    write: (line) => writeLine(line),
    math(expr) {
      if (!window.math) throw new Error("math.js missing");
      const r = window.math.evaluate(expr);
      return typeof r === "function" ? "function" : window.math.format(r, { precision: 12 });
    },
    /* Direct first (fast, no proxy cost). If the network refuses it, say a school filter, go through the proxy,
       so the computer only ever needs to reach this site. */
    async fetchJson(url) {
      try {
        const r = await fetch(url);
        if (!r.ok) throw new Error("HTTP " + r.status);
        return await r.json();
      } catch (e) {
        if (!env.proxyOn || /^HTTP 4/.test(e.message)) throw e;
        log("direct fetch failed, using proxy: " + url.slice(0, 60));
        const got = await env.fetchText(url);
        return JSON.parse(got.text);
      }
    },
    /* one retry for a flaky network or a 502/504 from the proxy; never for a wrong key or a refused address */
    async fetchText(url, opts) {
      if (!env.proxyOn) {
        if (!env.readerOn) throw new Error("Turn on Reader or the proxy");
        return readerFetch(url);
      }
      const q = "/api/fetch?url=" + encodeURIComponent(url) + (opts && opts.fresh ? "&fresh=1" : "");
      for (let attempt = 0; ; attempt++) {
        let r;
        try { r = await fetch(q, { headers: { "x-webcalc-key": keyInput.value.trim() } }); }
        catch (e) { if (attempt === 0) continue; throw new Error("network error"); }
        const t = await r.text();
        if (r.ok) return { text: t, finalUrl: r.headers.get("x-final-url") || url };
        if ((r.status === 502 || r.status === 504) && attempt === 0) continue;
        if (r.status === 401) throw new Error("access key wrong");
        if (r.status === 429) throw new Error("too fast, wait a bit");
        throw new Error(t.slice(0, 36) || "HTTP " + r.status);
      }
    },
    async wolfram(q) {
      if (!env.proxyOn) throw new Error("Wolfram needs the proxy");
      const r = await fetch("/api/wolfram?i=" + encodeURIComponent(q), { headers: { "x-webcalc-key": keyInput.value.trim() } });
      const t = await r.text();
      if (!r.ok) throw new Error(r.status === 401 ? "access key wrong" : r.status === 429 ? "too fast, wait a bit" : t.slice(0, 36));
      return t;
    },
  };
  /* No proxy: the free Reader service fetches the page and returns markdown. It sees the addresses you visit. */
  async function readerFetch(url) {
    let r;
    try { r = await fetch("https://r.jina.ai/" + url); }
    catch (e) { throw new Error("Reader unreachable"); }
    const t = await r.text();
    if (r.status === 429) throw new Error("Reader busy, wait a minute");
    if (!r.ok) throw new Error("Reader error " + r.status);
    return WebcalcBridge.readerToHtml(t, url);
  }

  const bridge = new WebcalcBridge.Bridge(env);

  /* The proxy only exists once the Functions are deployed, so find out whether it answers. */
  async function probeProxy() {
    env.proxyOn = false;
    $("proxy").textContent = "checking...";
    try {
      const r = await fetch("/api/fetch?url=" + encodeURIComponent("https://example.com/"), { headers: { "x-webcalc-key": keyInput.value.trim() } });
      if (r.ok) { env.proxyOn = true; $("proxy").textContent = "on"; }
      else if (r.status === 401) $("proxy").textContent = "deployed, access key needed";
      else $("proxy").textContent = "off (not deployed)";
    } catch (e) { $("proxy").textContent = "off (not deployed)"; }
  }

  /* ---- serial ---- */
  let port = null, writer = null, reading = false;
  let outQueue = Promise.resolve();
  const encoder = new TextEncoder();

  function writeLine(line) {
    const data = encoder.encode(line + "\n");
    outQueue = outQueue.then(async () => {
      if (!writer) return;
      /* small chunks: the calculator's receive buffer is 512 bytes */
      for (let i = 0; i < data.length; i += 64) await writer.write(data.slice(i, i + 64));
    }).catch((e) => log("write failed: " + e.message));
  }

  async function readLoop() {
    const dec = new TextDecoder();
    let buf = "";
    reading = true;
    while (port && port.readable && reading) {
      const reader = port.readable.getReader();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, i).replace(/\r$/, "");
            buf = buf.slice(i + 1);
            if (line) bridge.handle(line);
          }
          if (buf.length > 400) buf = "";
        }
      } catch (e) { log("read error: " + e.message); }
      finally { reader.releaseLock(); }
      break;
    }
    reading = false;
    await disconnect(true);
  }

  async function connect() {
    if (!("serial" in navigator)) { setStatus("bad", "This browser has no Web Serial. Use Chrome or Edge on a computer."); return; }
    try {
      port = await navigator.serial.requestPort();
      await port.open({ baudRate: 115200 });
    } catch (e) {
      port = null;
      if (e.name !== "NotFoundError") setStatus("bad", "Could not open the port: " + e.message);
      return;
    }
    writer = port.writable.getWriter();
    setStatus("ok", "Connected. Look at the calculator.");
    $("connect").hidden = true;
    $("disconnect").hidden = false;
    log("port open");
    readLoop();
  }

  async function disconnect(fromRead) {
    reading = false;
    try { if (writer) { writer.releaseLock(); } } catch (e) { /* ignore */ }
    writer = null;
    try { if (port) await port.close(); } catch (e) { /* ignore */ }
    port = null;
    $("connect").hidden = false;
    $("disconnect").hidden = true;
    setStatus("idle", fromRead ? "Calculator unplugged or app closed." : "Disconnected.");
    log("port closed");
  }

  $("connect").addEventListener("click", connect);
  $("disconnect").addEventListener("click", () => disconnect(false));
  $("clearlog").addEventListener("click", () => { logEl.textContent = ""; });

  if ("serial" in navigator) {
    setStatus("idle", "Ready. Start WEBCALC on the calculator, then click Connect.");
    navigator.serial.addEventListener("disconnect", () => { if (port) disconnect(true); });
  } else {
    setStatus("bad", "This browser has no Web Serial. Use Chrome or Edge on a computer.");
    $("connect").disabled = true;
  }
  probeProxy();
})();
