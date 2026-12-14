/*
 * WEBCALC bridge core: protocol v1 handler, HTML -> 39 column text, presets.
 * Pure logic. The browser glue (Web Serial, UI) lives in app.js, and the tests
 * in test/ run this file in Node with a fake environment.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.WebcalcBridge = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const COLS = 39, MAX_ROWS = 300, MAX_SPANS = 200, MAX_LINKS = 255, MAX_TABS = 5;

  /* ------------------------------------------------------------ text utils */
  const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "-", mdash: "--",
    hellip: "...", lsquo: "'", rsquo: "'", ldquo: '"', rdquo: '"', copy: "(c)", reg: "(R)", trade: "(TM)",
    bull: "*", middot: "*", laquo: "<<", raquo: ">>", times: "x", deg: " deg", euro: "EUR", pound: "GBP" };

  function decode(s) {
    return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
      if (e[0] === "#") {
        const cp = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return String.fromCodePoint(cp > 0 && cp < 0x110000 ? cp : 63);
      }
      const v = ENT[e.toLowerCase()];
      return v === undefined ? m : v;
    });
  }

  const MAP = { "‘": "'", "’": "'", "“": '"', "”": '"', "–": "-", "—": "--",
    "…": "...", " ": " ", "•": "*", "·": "*", "×": "x", "−": "-", "°": " deg",
    "→": "->", "←": "<-", "é": "e", "è": "e", "à": "a", "á": "a", "ó": "o",
    "í": "i", "ú": "u", "ñ": "n", "ü": "u", "ö": "o", "ä": "a", "ç": "c" };

  function ascii(s) {
    let out = "";
    for (const ch of s.normalize("NFC")) {
      const c = ch.codePointAt(0);
      if (c === 9 || c === 10 || c === 13) out += " ";
      else if (c >= 32 && c < 127) out += ch;
      else if (MAP[ch]) out += MAP[ch];
      else {
        const base = ch.normalize("NFD").replace(/[̀-ͯ]/g, "");
        out += base.length && base.charCodeAt(0) < 127 && base.charCodeAt(0) >= 32 ? base : "?";
      }
    }
    return out;
  }

  /* ----------------------------------------------------- page layout engine */
  class Layout {
    constructor() { this.rows = []; this.spans = []; this.cur = null; this.pend = 0; this.indent = ""; this.style = " "; }
    /* words: array of {t, link} */
    _flush() { if (this.cur && this.cur.text.trim() !== "") this._push(); this.cur = null; }
    _push() {
      const row = { style: this.cur.style, text: this.cur.text.replace(/\s+$/, "") };
      this.rows.push(row);
      for (const sp of this.cur.spans) {
        const c1 = Math.min(sp.c1, row.text.length);
        if (c1 > sp.c0) this.spans.push({ line: this.rows.length - 1, c0: sp.c0, c1, n: sp.n });
      }
    }
    blank() {
      this._flush();
      if (this.rows.length && this.rows[this.rows.length - 1].text !== "") this.rows.push({ style: " ", text: "" });
    }
    /* add a styled paragraph made of words */
    para(words, style, indent, firstIndent) {
      this._flush();
      const ind = indent || "", first = firstIndent === undefined ? ind : firstIndent;
      let lineIndent = first;
      this.cur = { style, text: lineIndent, spans: [] };
      const room = () => COLS - this.cur.text.length;
      for (const w of words) {
        let t = w.t;
        while (t.length) {
          const empty = this.cur.text.length === lineIndent.length;
          const need = (empty ? 0 : 1) + t.length;
          if (need <= room()) {
            if (!empty) this.cur.text += " ";
            const c0 = this.cur.text.length;
            this.cur.text += t;
            if (w.link) this._span(c0, c0 + t.length, w.link, !empty);
            t = "";
          } else if (empty) {
            const chunk = t.slice(0, room());
            const c0 = this.cur.text.length;
            this.cur.text += chunk;
            if (w.link) this._span(c0, c0 + chunk.length, w.link, false);
            t = t.slice(chunk.length);
            this._push(); lineIndent = ind; this.cur = { style, text: ind, spans: [] };
          } else {
            this._push(); lineIndent = ind; this.cur = { style, text: ind, spans: [] };
          }
        }
      }
      this._flush();
    }
    _span(c0, c1, n, joinPrev) {
      const s = this.cur.spans, last = s[s.length - 1];
      /* join consecutive words of one link on a line into a single span */
      if (joinPrev && last && last.n === n && last.c1 === c0 - 1) last.c1 = c1;
      else s.push({ c0, c1, n });
    }
    pre(lines, style) {
      this._flush();
      for (const l of lines) this.rows.push({ style, text: l.slice(0, COLS) });
    }
    finish() {
      this._flush();
      while (this.rows.length && this.rows[this.rows.length - 1].text === "") this.rows.pop();
      if (this.rows.length > MAX_ROWS) this.rows.length = MAX_ROWS;
      const spans = this.spans.filter((s) => s.line < this.rows.length).slice(0, MAX_SPANS);
      return { rows: this.rows, spans };
    }
  }

  function resolveUrl(href, base) {
    try { return new URL(href, base).href; } catch (e) { return null; }
  }

  function unwrapRedirect(u) {
    try {
      const x = new URL(u);
      if (/duckduckgo\.com$/.test(x.hostname) && x.pathname === "/l/" && x.searchParams.get("uddg")) return x.searchParams.get("uddg");
    } catch (e) { /* ignore */ }
    return u;
  }

  /* html -> {title, rows, spans, links} */
  function htmlToPage(html, baseUrl) {
    html = String(html).slice(0, 600000);
    let title = "";
    const tm = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
    if (tm) title = ascii(decode(tm[1])).replace(/\s+/g, " ").trim();
    html = html.replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(script|style|noscript|svg|head|template|iframe|nav|footer)\b[\s\S]*?<\/\1\s*>/gi, " ");
    const body = /<body[^>]*>([\s\S]*)/i.exec(html);
    if (body) html = body[1];

    const L = new Layout();
    const links = [];
    let words = [], style = " ", indent = "", firstIndent, link = 0, inPre = false, preBuf = "", listStack = [];
    const flushPara = () => {
      if (words.length) L.para(words, style, indent, firstIndent);
      words = []; firstIndent = undefined;
    };
    const addText = (txt) => {
      if (inPre) { preBuf += decode(txt).split("\n").map(ascii).join("\n"); return; }
      txt = ascii(decode(txt));
      for (const t of txt.split(/\s+/)) if (t) words.push({ t, link });
    };

    const re = /<(\/?)([a-z][a-z0-9]*)\b([^>]*)>|([^<]+)|</gi;
    let m;
    while ((m = re.exec(html))) {
      if (m[4] !== undefined) { addText(m[4]); continue; }
      if (!m[2]) continue;
      const closing = m[1] === "/", tag = m[2].toLowerCase(), attrs = m[3] || "";
      switch (tag) {
        case "br": flushPara(); break;
        case "p": case "div": case "section": case "article": case "table": case "tr": case "ul": case "ol":
        case "dl": case "figure": case "header": case "main": case "form":
          flushPara(); L.blank();
          if (tag === "ul") { if (closing) listStack.pop(); else listStack.push({ ordered: false, n: 0 }); }
          if (tag === "ol") { if (closing) listStack.pop(); else listStack.push({ ordered: true, n: 0 }); }
          break;
        case "h1": case "h2": case "h3": case "h4": case "h5": case "h6":
          flushPara(); L.blank();
          style = closing ? " " : (tag <= "h3" ? "#" : " ");
          break;
        case "blockquote":
          flushPara(); L.blank(); style = closing ? " " : ">"; break;
        case "li": case "dt": case "dd": {
          flushPara();
          if (!closing) {
            const top = listStack[listStack.length - 1];
            let mark = "* ";
            if (top && top.ordered) mark = ++top.n + ". ";
            indent = " ".repeat(mark.length); firstIndent = mark;
          } else { indent = ""; }
          break;
        }
        case "pre":
          if (closing) { L.pre(preBuf.split("\n"), "-"); inPre = false; preBuf = ""; L.blank(); }
          else { flushPara(); L.blank(); inPre = true; preBuf = ""; }
          break;
        case "td": case "th": if (closing) words.push({ t: "|", link: 0 }); break;
        case "a":
          if (closing) { link = 0; }
          else {
            const hm = /href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs);
            const raw = hm ? decode(hm[1] || hm[2] || hm[3] || "") : "";
            if (raw && !/^(javascript:|mailto:|tel:|#)/i.test(raw)) {
              const abs = resolveUrl(raw, baseUrl);
              if (abs && /^https?:/i.test(abs) && links.length < MAX_LINKS) { links.push(unwrapRedirect(abs)); link = links.length; }
              else link = 0;
            } else link = 0;
          }
          break;
        case "img": {
          const am = /alt\s*=\s*"([^"]*)"/i.exec(attrs);
          if (am && am[1].trim()) words.push({ t: "[" + ascii(decode(am[1])).trim().slice(0, 30) + "]", link });
          break;
        }
        case "hr": flushPara(); L.pre(["-".repeat(COLS)], "-"); break;
        default: break;
      }
    }
    flushPara();
    const { rows, spans } = L.finish();
    return { title: title.slice(0, 38) || baseUrl || "page", rows, spans, links };
  }

  /* plain text paragraphs -> page (wikipedia etc.) */
  function textPage(title, blocks) {
    const L = new Layout();
    for (const b of blocks) {
      L.blank();
      const style = b.style || " ";
      const words = ascii(b.text).split(/\s+/).filter(Boolean).map((t) => ({ t, link: b.link || 0 }));
      L.para(words, style, b.indent || "", b.first);
    }
    const { rows, spans } = L.finish();
    return { title, rows, spans, links: blocks.links || [] };
  }

  /* --------------------------------------------------------------- presets */
  const WMO = { 0: "Clear", 1: "Mostly clear", 2: "Partly cloudy", 3: "Overcast", 45: "Fog", 48: "Rime fog",
    51: "Light drizzle", 53: "Drizzle", 55: "Heavy drizzle", 61: "Light rain", 63: "Rain", 65: "Heavy rain",
    71: "Light snow", 73: "Snow", 75: "Heavy snow", 80: "Rain showers", 81: "Rain showers", 82: "Violent showers",
    95: "Thunderstorm", 96: "Thunderstorm, hail", 99: "Thunderstorm, hail" };

  const TILES = [
    { kind: "U", glyph: "u", prompt: "Go to address", label: "Address" },
    { kind: "O", glyph: "s", prompt: "Search the web", label: "Search", id: "search" },
    { kind: "O", glyph: "w", prompt: "Search Wikipedia", label: "Wiki", id: "wiki" },
    { kind: "O", glyph: "h", prompt: "", label: "Hacker News", id: "hn" },
    { kind: "O", glyph: "c", prompt: "City name", label: "Weather", id: "weather" },
    { kind: "O", glyph: "m", prompt: "Expression, e.g. 2*(7-3)", label: "Math solver", id: "math" },
    { kind: "O", glyph: "a", prompt: "Ask Wolfram Alpha", label: "Wolfram Alpha", id: "wolfram" },
    { kind: "O", glyph: "n", prompt: "", label: "NPR News", id: "npr" },
    { kind: "O", glyph: "g", prompt: "Word to define", label: "Define", id: "define" },
    { kind: "B", glyph: "b", prompt: "", label: "Marks" },
    { kind: "Y", glyph: "y", prompt: "", label: "History" },
    { kind: "A", glyph: "i", prompt: "", label: "About" },
  ];

  const enc = encodeURIComponent;

  /* --------------------------------------------------------------- Bridge */
  class Bridge {
    /*
     * env: { write(line), fetchText(url, {via}) -> Promise<string>, fetchJson(url) -> Promise<any>,
     *        math(expr) -> string, wolfram(q) -> Promise<string>, store {get,set}, units: 'c'|'f', log(msg) }
     */
    constructor(env) {
      this.env = env;
      this.tabs = [this.newTab()];   /* each tab: page {title,url,rows,spans,links}, back stack, cur (how to redo it) */
      this.ti = 0;
      this.queue = Promise.resolve();
    }

    newTab() { return { page: null, back: [], cur: null }; }
    get page() { return this.tabs[this.ti].page; }
    set page(v) { this.tabs[this.ti].page = v; }
    get back() { return this.tabs[this.ti].back; }
    get cur() { return this.tabs[this.ti].cur; }
    set cur(v) { this.tabs[this.ti].cur = v; }

    /* Q <active>|<title>|<title>...  (titles cut to 8 characters, at most 5 tabs) */
    sendTabs() {
      const t = this.tabs.map((x) => ascii(x.page ? x.page.title : "New").replace(/\|/g, "/").slice(0, 8));
      this.send("Q " + this.ti + "|" + t.join("|"));
    }

    newTabCmd() {
      if (this.tabs.length >= MAX_TABS) return this.fail("5 tabs is the limit");
      this.tabs.push(this.newTab());
      this.ti = this.tabs.length - 1;
      this.sendTabs(); this.send("W"); this.ok();
    }

    switchTab(i) {
      if (!(i >= 0 && i < this.tabs.length)) return this.fail("no such tab");
      this.ti = i;
      this.showCurrent();
    }

    closeTab(i) {
      if (!(i >= 0 && i < this.tabs.length)) return this.fail("no such tab");
      if (this.tabs.length === 1) this.tabs[0] = this.newTab();
      else {
        this.tabs.splice(i, 1);
        if (this.ti > i || this.ti >= this.tabs.length) this.ti = Math.max(0, this.ti - 1);
      }
      this.showCurrent();
    }

    /* show whatever the active tab holds: its page again, or the home grid when empty */
    showCurrent() {
      const p = this.page;
      if (p) this.showPage(p, this.cur);
      else { this.sendTabs(); this.send("W"); this.ok(); }
    }

    send(s) { this.env.write(s); }
    ok() { this.send("E"); }
    fail(msg) { this.send("X " + ascii(String(msg)).slice(0, 38)); }

    store(key, def) { try { const v = this.env.store.get(key); return v ? JSON.parse(v) : def; } catch (e) { return def; } }
    save(key, v) { try { this.env.store.set(key, JSON.stringify(v)); } catch (e) { /* ignore */ } }

    /* one command at a time, in order */
    handle(line) {
      this.queue = this.queue.then(() => this._handle(line)).catch((e) => { this.env.log("error: " + (e && e.message)); this.fail(e && e.message ? e.message : "error"); });
      return this.queue;
    }

    async _handle(line) {
      line = line.replace(/[\r\n]+$/, "");
      const sp = line.indexOf(" ");
      const cmd = sp < 0 ? line : line.slice(0, sp), arg = sp < 0 ? "" : line.slice(sp + 1);
      this.env.log("< " + line);
      switch (cmd) {
        case "HI": this.hello(); break;
        case "O": await this.openTile(arg); break;
        case "G": await this.go(arg.trim(), true); break;
        case "L": await this.follow(parseInt(arg, 10)); break;
        case "Z": await this.goBack(); break;
        case "F": await this.reload(); break;
        case "B+": this.addBookmark(); break;
        case "B?": this.sendList("Bookmarks", this.store("marks", []).map((b) => b.title || b.url)); break;
        case "BO": await this.openMark(parseInt(arg, 10)); break;
        case "BD": this.delMark(parseInt(arg, 10)); break;
        case "Y?": this.sendList("History", this.store("hist", []).map((b) => b.title || b.url)); break;
        case "YO": await this.openHist(parseInt(arg, 10)); break;
        case "YD": this.delHist(parseInt(arg, 10)); break;
        case "M": this.about(); break;
        case "TA": this.newTabCmd(); break;
        case "TW": this.switchTab(parseInt(arg, 10)); break;
        case "TX": this.closeTab(parseInt(arg, 10)); break;
        default: this.fail("unknown command");
      }
    }

    hello() {
      this.send("V WEBCALC bridge 1");
      this.sendTabs();
      this.send("H " + TILES.length);
      for (const t of TILES) this.send("I " + t.kind + t.glyph + "|" + t.prompt + "|" + t.label);
      this.ok();
    }

    /* ---- sending pages ---- */
    showPage(p, redo) {
      this.page = p;
      this.cur = redo;
      this.sendTabs();
      this.send("T " + ascii(p.title).slice(0, 38));
      if (p.url) this.send("U " + ascii(p.url).slice(0, 60));
      for (const r of p.rows) this.send("R " + (r.style || " ") + r.text);
      for (const s of p.spans) this.send(`L ${s.line} ${s.c0} ${s.c1} ${s.n}`);
      this.ok();
    }

    sendList(title, items) {
      this.send("A " + title);
      items.slice(0, 24).forEach((t, i) => this.send(`K ${i} ${ascii(t).slice(0, 38)}`));
      this.ok();
    }

    pushHistory(p) {
      if (!p.url) return;
      const h = this.store("hist", []).filter((x) => x.url !== p.url);
      h.unshift({ url: p.url, title: p.title });
      this.save("hist", h.slice(0, 24));
    }

    /* ---- navigation ---- */
    /* fetchText may return a string or {text, finalUrl}; links on a redirected page resolve against finalUrl */
    async getHtml(url, opts) {
      const r = await this.env.fetchText(url, opts);
      return typeof r === "string" ? { text: r, finalUrl: url } : { text: r.text, finalUrl: r.finalUrl || url };
    }

    normalizeUrl(s) {
      s = s.trim();
      if (!s) return null;
      if (/^https?:\/\//i.test(s)) return s;
      if (/^[^\s]+\.[a-z]{2,}([\/?#:].*)?$/i.test(s)) return "https://" + s;
      return null; /* not a url */
    }

    async go(input, pushBack) {
      let url = this.normalizeUrl(input);
      if (!url) { await this.search(input); return; }
      const got = await this.getHtml(url, { via: "proxy" });
      const p = htmlToPage(got.text, got.finalUrl);
      p.url = got.finalUrl;
      if (pushBack && this.cur) this.back.push(this.cur);
      this.pushHistory(p);
      this.showPage(p, { type: "url", url: got.finalUrl });
    }

    async follow(n) {
      const url = this.page && this.page.links && this.page.links[n - 1];
      if (!url) return this.fail("no such link");
      await this.go(url, true);
    }

    async goBack() {
      const prev = this.back.pop();
      if (!prev) return this.fail("nothing to go back to");
      await this.redo(prev);
    }

    async reload() {
      if (!this.cur) return this.fail("nothing to reload");
      await this.redo(this.cur);
    }

    async redo(c) {
      if (c.type === "url") {
        const got = await this.getHtml(c.url, { via: "proxy", fresh: true });
        const p = htmlToPage(got.text, got.finalUrl); p.url = got.finalUrl;
        this.showPage(p, c);
      } else if (c.type === "preset") {
        await this.runPreset(c.id, c.arg, false);
      }
    }

    /* ---- tiles ---- */
    async openTile(arg) {
      const m = /^(\d+)(?: ([\s\S]*))?$/.exec(arg);
      if (!m) return this.fail("bad tile");
      const t = TILES[parseInt(m[1], 10)];
      if (!t || !t.id) return this.fail("bad tile");
      const text = (m[2] || "").trim();
      if (t.prompt && !text) return this.fail("type something first");
      await this.runPreset(t.id, text, true);
    }

    async runPreset(id, arg, pushBack) {
      let p;
      switch (id) {
        case "search": p = await this.search(arg, true); break;
        case "wiki": p = await this.wiki(arg); break;
        case "hn": p = await this.hn(); break;
        case "weather": p = await this.weather(arg); break;
        case "math": p = this.math(arg); break;
        case "wolfram": p = await this.wolfram(arg); break;
        case "npr": p = await this.npr(); break;
        case "define": p = await this.define(arg); break;
        default: return this.fail("bad tile");
      }
      if (!p) return;
      if (pushBack && this.cur) this.back.push(this.cur);
      this.showPage(p, { type: "preset", id, arg });
    }

    async search(q, quiet) {
      if (!q) return this.fail("empty search");
      const url = "https://html.duckduckgo.com/html/?q=" + enc(q);
      const got = await this.getHtml(url, { via: "proxy" });
      const p = htmlToPage(got.text, got.finalUrl);
      p.title = "Search: " + q;
      p.url = null;
      if (quiet) return p;
      if (this.cur) this.back.push(this.cur);
      this.showPage(p, { type: "preset", id: "search", arg: q });
    }

    async wiki(q) {
      const u = "https://en.wikipedia.org/w/api.php?action=query&format=json&origin=*&redirects=1&prop=extracts&explaintext=1&exchars=5000" +
        "&generator=search&gsrlimit=1&gsrsearch=" + enc(q);
      const j = await this.env.fetchJson(u);
      const pages = j && j.query && j.query.pages ? Object.values(j.query.pages) : [];
      if (!pages.length) return this.fail("no article found") || null;
      const pg = pages[0];
      const blocks = [{ text: pg.title, style: "#" }];
      for (const para of String(pg.extract || "").split(/\n+/)) {
        const t = para.trim();
        if (!t) continue;
        const h = /^=+\s*(.*?)\s*=+$/.exec(t);
        blocks.push(h ? { text: h[1], style: "#" } : { text: t });
      }
      const p = textPage("Wikipedia: " + pg.title, blocks);
      p.url = "https://en.wikipedia.org/wiki/" + enc(pg.title.replace(/ /g, "_"));
      return p;
    }

    async hn() {
      const ids = (await this.env.fetchJson("https://hacker-news.firebaseio.com/v0/topstories.json")).slice(0, 15);
      const items = await Promise.all(ids.map((id) => this.env.fetchJson("https://hacker-news.firebaseio.com/v0/item/" + id + ".json")));
      const L = new Layout(), links = [];
      L.para([{ t: "Hacker News: top stories", link: 0 }], "#");
      items.forEach((it, i) => {
        if (!it) return;
        const url = it.url || "https://news.ycombinator.com/item?id=" + it.id;
        links.push(url);
        L.blank();
        const words = ascii(it.title || "").split(/\s+/).filter(Boolean).map((t) => ({ t, link: links.length }));
        L.para(words, " ", "    ", String(i + 1).padStart(2) + ". ");
        L.para([{ t: `${it.score || 0} pts, ${it.descendants || 0} comments`, link: 0 }], "-", "    ");
      });
      const { rows, spans } = L.finish();
      return { title: "Hacker News", rows, spans, links, url: "https://news.ycombinator.com" };
    }

    async weather(city) {
      const g = await this.env.fetchJson("https://geocoding-api.open-meteo.com/v1/search?count=1&name=" + enc(city));
      if (!g.results || !g.results.length) return this.fail("city not found") || null;
      const r = g.results[0], f = this.env.units === "f";
      const u = "https://api.open-meteo.com/v1/forecast?latitude=" + r.latitude + "&longitude=" + r.longitude +
        "&current=temperature_2m,apparent_temperature,wind_speed_10m,weather_code&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max,weather_code" +
        "&timezone=auto&forecast_days=5" + (f ? "&temperature_unit=fahrenheit&wind_speed_unit=mph" : "");
      const w = await this.env.fetchJson(u);
      const T = f ? "F" : "C", S = f ? "mph" : "km/h", d = w.daily, c = w.current;
      const rows = [];
      const place = [r.name, r.admin1, r.country_code].filter(Boolean).join(", ");
      rows.push({ style: "#", text: ascii(place).slice(0, COLS) });
      rows.push({ style: " ", text: "" });
      rows.push({ style: "=", text: `${Math.round(c.temperature_2m)} ${T}  ${WMO[c.weather_code] || ""}`.slice(0, COLS) });
      rows.push({ style: " ", text: `Feels like ${Math.round(c.apparent_temperature)} ${T}, wind ${Math.round(c.wind_speed_10m)} ${S}` });
      rows.push({ style: " ", text: "" });
      rows.push({ style: "#", text: "Next 5 days" });
      for (let i = 0; i < d.time.length; i++) {
        const day = new Date(d.time[i] + "T12:00:00").toLocaleDateString("en-US", { weekday: "short" });
        const line = `${day} ${String(Math.round(d.temperature_2m_min[i])).padStart(3)}/${String(Math.round(d.temperature_2m_max[i])).padStart(3)}  ${WMO[d.weather_code[i]] || ""}`;
        rows.push({ style: " ", text: line.slice(0, COLS) });
        const pp = d.precipitation_probability_max && d.precipitation_probability_max[i];
        if (pp != null) rows.push({ style: "-", text: `    rain chance ${pp}%` });
      }
      return { title: "Weather: " + r.name, rows, spans: [], links: [] };
    }

    math(expr) {
      let res;
      try { res = this.env.math(expr); } catch (e) { return this.fail("math: " + (e.message || "error").slice(0, 30)) || null; }
      const L = new Layout();
      L.para([{ t: "Math solver", link: 0 }], "#");
      L.blank();
      L.para(ascii(expr).split(/\s+/).filter(Boolean).map((t) => ({ t, link: 0 })), "-");
      L.blank();
      L.para(ascii(res).split(/\s+/).filter(Boolean).map((t) => ({ t: "= " === t ? t : t, link: 0 })), "=", "  ", "= ");
      const { rows, spans } = L.finish();
      return { title: "Math", rows, spans, links: [] };
    }

    async wolfram(q) {
      const ans = await this.env.wolfram(q);
      const L = new Layout();
      L.para([{ t: "Wolfram|Alpha", link: 0 }], "#");
      L.blank();
      L.para(ascii(q).split(/\s+/).filter(Boolean).map((t) => ({ t, link: 0 })), "-");
      L.blank();
      L.para(ascii(ans).split(/\s+/).filter(Boolean).map((t) => ({ t, link: 0 })), "=");
      const { rows, spans } = L.finish();
      return { title: "Wolfram: " + q, rows, spans, links: [] };
    }

    async npr() {
      const url = "https://text.npr.org/";
      const got = await this.getHtml(url, { via: "proxy" });
      const p = htmlToPage(got.text, got.finalUrl);
      p.title = "NPR News"; p.url = got.finalUrl;
      return p;
    }

    async define(word) {
      const j = await this.env.fetchJson("https://api.dictionaryapi.dev/api/v2/entries/en/" + enc(word.trim().split(/\s+/)[0]));
      if (!Array.isArray(j) || !j.length) return this.fail("no definition") || null;
      const blocks = [{ text: j[0].word, style: "#" }];
      for (const m of (j[0].meanings || []).slice(0, 3)) {
        blocks.push({ text: m.partOfSpeech, style: "-" });
        (m.definitions || []).slice(0, 2).forEach((d, i) => blocks.push({ text: d.definition, indent: "   ", first: (i + 1) + ". " }));
      }
      return textPage("Define: " + j[0].word, blocks);
    }

    /* ---- bookmarks, history, about ---- */
    addBookmark() {
      const p = this.page;
      if (!p || !p.url) return this.fail("nothing to bookmark here");
      const m = this.store("marks", []);
      if (m.some((x) => x.url === p.url)) { this.send("S Already bookmarked"); return this.ok(); }
      m.unshift({ url: p.url, title: p.title });
      this.save("marks", m.slice(0, 24));
      this.send("S Bookmarked");
      this.ok();
    }
    async openMark(i) { const b = this.store("marks", [])[i]; if (!b) return this.fail("gone"); await this.go(b.url, true); }
    delMark(i) { const m = this.store("marks", []); m.splice(i, 1); this.save("marks", m); this.sendList("Bookmarks", m.map((b) => b.title || b.url)); }
    async openHist(i) { const b = this.store("hist", [])[i]; if (!b) return this.fail("gone"); await this.go(b.url, true); }
    delHist(i) { const m = this.store("hist", []); m.splice(i, 1); this.save("hist", m); this.sendList("History", m.map((b) => b.title || b.url)); }

    about() {
      const rows = [
        { style: "#", text: "WEBCALC" }, { style: " ", text: "" },
        { style: " ", text: "Browser for the TI-84 Plus CE." },
        { style: " ", text: "The calculator draws, this page" },
        { style: " ", text: "does the networking." }, { style: " ", text: "" },
        { style: "#", text: "Keys" },
        { style: " ", text: "Up/Down   pick a link" },
        { style: " ", text: "Right/Enter  follow it" },
        { style: " ", text: "Left      back" },
        { style: " ", text: "+ and -   page down / up" },
        { style: " ", text: "Y=        type an address" },
        { style: " ", text: "Clear/Graph  home" }, { style: " ", text: "" },
        { style: "-", text: this.env.proxyOn ? "Proxy: on (any site works)" : this.env.readerOn ? "Reader: on (no proxy needed)" : "Proxy and Reader: off" },
        { style: "-", text: "Protocol v1" },
      ];
      this.showPage({ title: "About", rows, spans: [], links: [], url: null }, this.cur);
    }
  }

  /*
   * Reader mode, for use without the proxy: r.jina.ai returns a page as markdown and allows browser requests.
   * This turns that markdown back into simple HTML so htmlToPage can lay it out. No script ever runs: it is text only.
   */
  function readerToHtml(md, fallbackUrl) {
    md = String(md).replace(/\r/g, "");
    let title = "", source = fallbackUrl;
    const head = /^(?:Title|URL Source|Published Time|Warning|Markdown Content):.*$/;
    const lines = md.split("\n");
    let i = 0;
    for (; i < lines.length && i < 12; i++) {
      const l = lines[i];
      if (l.trim() === "") continue;
      if (!head.test(l)) break;
      let m;
      if ((m = /^Title:\s*(.*)$/.exec(l))) title = m[1].trim();
      if ((m = /^URL Source:\s*(\S+)/.exec(l))) source = m[1];
    }
    const esc = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const inline = (t) => {
      t = esc(t);
      t = t.replace(/!\[([^\]]*)\]\([^)]*\)/g, (m, alt) => (alt.trim() ? "[" + alt.trim().slice(0, 30) + "]" : ""));
      t = t.replace(/\[((?:[^\[\]]|\[[^\]]*\])*)\]\(([^)\s]+)(?:\s+&quot;[^)]*?&quot;|\s+"[^)]*?")?\)/g, (m, text, url) => `<a href="${url.replace(/"/g, "%22")}">${text}</a>`);
      return t.replace(/(\*\*|__)(.+?)\1/g, "$2").replace(/(^|[^\w*])\*([^*\s][^*]*)\*(?!\w)/g, "$1$2").replace(/`([^`]*)`/g, "$1");
    };
    const out = [];
    let fence = false, para = [];
    const flush = () => { if (para.length) out.push("<p>" + para.join(" ") + "</p>"); para = []; };
    for (; i < lines.length; i++) {
      const l = lines[i];
      if (/^\s*```/.test(l)) { flush(); out.push(fence ? "</pre>" : "<pre>"); fence = !fence; continue; }
      if (fence) { out.push(esc(l)); continue; }
      let m;
      if (l.trim() === "") { flush(); continue; }
      if ((m = /^(#{1,6})\s+(.*)$/.exec(l))) { flush(); out.push(`<h${m[1].length}>${inline(m[2].replace(/\s*#+\s*$/, ""))}</h${m[1].length}>`); continue; }
      if ((m = /^\s*>\s?(.*)$/.exec(l))) { flush(); out.push("<blockquote>" + inline(m[1]) + "</blockquote>"); continue; }
      if ((m = /^\s*(?:[*+-]|\d+\.)\s+(.*)$/.exec(l))) { flush(); out.push("<li>" + inline(m[1]) + "</li>"); continue; }
      if (/^\s*(?:-{3,}|={3,}|\*{3,})\s*$/.test(l)) { flush(); out.push("<hr>"); continue; }
      para.push(inline(l.trim()));
    }
    flush();
    if (fence) out.push("</pre>");
    return { text: `<html><head><title>${esc(title)}</title></head><body>${out.join("\n")}</body></html>`, finalUrl: source };
  }

  return { Bridge, htmlToPage, textPage, readerToHtml, ascii, decode, TILES, COLS };
});
