// Usage limits: draws GET /api/limits, one card per provider on one shared time axis. The server works out every number,
// also the forecast (src/limits/); nothing here picks a pace. Percent LEFT everywhere. An unknown number says "Not read".
// The last answer is kept in the browser and drawn before anything is asked; a new answer is drawn into the same elements,
// so an open readout, an open accounts panel and the focus stay where they are.
(function tokenlayerLimits(root) {
  "use strict";
  const H = 36e5, DAY = 24 * H;
  // The cards in their fixed order, as [provider, name, mark, its limits]: also what stands there before the first answer.
  const CARDS = [["claude", "Claude", "claude", [["weekly", "All models"], ["fable", "Fable"]]], ["codex", "Codex", "codex", [["weekly", "Codex"]]],
    ["antigravity", "Antigravity", "antigravity", [["gemini", "Gemini"], ["other", "Claude and GPT"]]], ["grok", "Grok Build", "cursor", [["weekly", "Grok Build"]]]];
  const MARK = Object.fromEntries(CARDS.map(([id, , mark]) => [id, mark]));
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const fmt = (o) => { const f = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", hourCycle: "h23", ...o }); return (t) => f.format(t); };
  const hm = fmt({ hour: "2-digit", minute: "2-digit" }), wd = fmt({ weekday: "short" }), dn = fmt({ day: "numeric" }), mon = fmt({ month: "short" });
  const ymd = fmt({ year: "numeric", month: "numeric", day: "numeric" });
  const pct = (n) => (n > 0 && n < 1 ? "<1" : Math.round(n)) + "%";

  /** "Tue 16:09"; six days or more away the weekday alone could be read as this week's, so the date comes with it. */
  const when = (t, now) => Math.abs(t - now) > 6 * DAY ? `${wd(t)} ${dn(t)}, ${hm(t)}` : `${wd(t)} ${hm(t)}`;
  /** "16:09" today, else as `when`. */
  const clock = (t, now) => ymd(t) === ymd(now) ? hm(t) : when(t, now);
  /** A forecast is not good to the minute: the hour is said, and ten minutes only when it is close. Resets are facts and keep theirs. */
  const about = (t, now) => { const q = t - now < 3 * H ? H / 6 : H; return Math.round(t / q) * q; };
  /** The line's last known point: what is said when the level now is not known. */
  const lastRead = (l) => l.past.length ? l.past[l.past.length - 1].pts.slice(-1)[0] : null;

  /** What the line says at a time. The later point wins on a step, and at Now the level itself, so a reset at this very moment counts. */
  function valueAt(l, now, t) {
    if (t === now) return typeof l.left === "number" ? { v: l.left, kind: "read" } : null;
    const run = t < now ? l.past : [{ kind: "next", pts: l.future }];
    for (let i = run.length - 1; i >= 0; i--) {
      const p = run[i].pts;
      if (!p.length || t < p[0][0] || t > p[p.length - 1][0]) continue;
      for (let k = p.length - 1; k >= 0; k--) if (p[k][0] <= t) {
        const a = p[k], b = p[k + 1];
        return { v: b && b[0] > a[0] ? a[1] + (b[1] - a[1]) * (t - a[0]) / (b[0] - a[0]) : a[1], kind: run[i].kind };
      }
    }
    return null;
  }
  /** What a reset still ahead throws away, when the server says so (one-account pools). */
  const wasted = (l, t) => l.unused_at_reset && l.unused_at_reset.t === t && l.unused_at_reset.left >= 0.5 ? l.unused_at_reset.left : 0;
  /** The two moments a card names above its line: the next reset ("Resets"), and the one that ends the first empty stretch ("Back"). */
  function moments(l, now) {
    const ahead = l.resets.filter((r) => r.t > now), next = ahead[0], out = [];
    const back = l.empty_at === null ? null : ahead.find((r) => r.t > l.empty_at);
    if (next && next !== back && next.gain >= 1) out.push({ t: next.t, word: "Resets", waste: wasted(l, next.t) });
    if (back) out.push({ t: back.t, word: "Back", waste: 0 });
    return out;
  }
  const allResets = (l) => [...(l.past_resets || []), ...l.resets];
  /** The times the readout stops at: Now, every reset, and when it runs out. */
  const stops = (l, now) => [...new Set([now, ...allResets(l).map((r) => r.t), ...(l.empty_at === null ? [] : [l.empty_at])])].sort((a, b) => a - b);
  const burnWords = (l) => l.burn ? `Burn ${l.burn.per_h.toFixed(1)}%/h` : "";
  const readWords = (l, now) => l.read_at ? `Read ${clock(l.read_at, now)}` : "Not read";
  /** The card's quiet line: what stands between him and the number above it, else the burn. */
  function noteOf(c, l, now) {
    const last = lastRead(l);
    if (l.left === null) return { icon: "", words: last ? `${pct(last[1])} left at ${when(last[0], now)}` : "" };
    if (typeof l.left !== "number") return { icon: "", words: "" };
    if (c.stale_since) return { icon: "clock", words: readWords(l, now) };
    if (l.hold) return { icon: "pause", words: `5-hour limit back ${hm(l.hold.until)}` };
    return { icon: "", words: burnWords(l) };
  }
  /** An account's name as the page shows it: the server's short name, else a stable tag of its id. */
  const nameOf = (a, provider, id) => (a.who && a.who[id] && a.who[id].name) || (provider === "claude" && id ? "Account " + String(id).slice(0, 6).toUpperCase() : "Signed-in account");

  /** Four cards with nothing known yet. `left` is undefined while the first answer is awaited, null once it failed. */
  const blank = (at, left) => ({ at, blank: true, cards: CARDS.map(([provider, name, , limits]) => ({ provider, name, accounts: 0, extra: [], stale_since: null,
    limits: limits.map(([id, label]) => ({ id, label, capacity: 100, left, read_at: null, burn: null, past: [], future: [], empty_at: null, resets: [], past_resets: [],
      unused_at_reset: null, hold: null, each: [] })) })) });
  /** An answer this page can draw, its cards in the page's order; null for anything else. */
  function usable(a) {
    if (!a || !Number.isFinite(a.at) || !Array.isArray(a.cards) || !a.cards.length) return null;
    if (!a.cards.every((c) => c.limits && c.limits.length && c.limits.every((l) => Array.isArray(l.past) && Array.isArray(l.future) && Array.isArray(l.resets) && Array.isArray(l.each)))) return null;
    const place = (c) => { const i = CARDS.findIndex(([id]) => id === c.provider); return i < 0 ? CARDS.length : i; };
    return { ...a, cards: [...a.cards].sort((x, y) => place(x) - place(y)) };
  }
  root.TLLimits = { valueAt, moments, stops, noteOf, nameOf, blank, usable, about, when, clock, pct };
  if (typeof document === "undefined" || !document.body || document.body.dataset.page !== "usage") return;

  // ---------- the page ----------
  const $ = (id) => document.getElementById(id);
  const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
  const KEPT = "tokenlayer.limits.1";
  const ICON = {
    pause: '<svg viewBox="0 0 12 12" aria-hidden="true"><rect x="1.5" y="1" width="3" height="10" rx="1" fill="currentColor"/><rect x="7.5" y="1" width="3" height="10" rx="1" fill="currentColor"/></svg>',
    clock: '<svg class="late" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 4.6V8l2.2 1.4"/></svg>',
  };
  let answer = null, text = "", now = 0, from = 0, to = 0, days = [];
  const chosen = {}; // provider -> limit id
  const limitOf = (c) => c.limits.find((l) => l.id === chosen[c.provider]) || c.limits[0];
  const cards = () => [...document.querySelectorAll(".pool")];
  const cardOf = (el) => answer.cards.find((c) => c.provider === el.dataset.p);
  const shape = (c) => c.provider + ":" + c.limits.map((l) => l.id).join();
  const put = (node, words) => { if (node.textContent !== words) node.textContent = words; };

  function build(c) {
    const el = document.createElement("article"), p = c.provider;
    el.className = "card pool";
    el.id = p;
    el.dataset.p = p;
    el.dataset.shape = shape(c);
    el.setAttribute("aria-labelledby", "h-" + p);
    const seg = c.limits.length < 2 ? "" : `<div class="seg" role="group" aria-label="${esc(c.name)} limit">` + c.limits.map((l) =>
      `<button type="button" data-limit="${esc(l.id)}">${esc(l.label)} <span class="n"></span></button>`).join("") + "</div>";
    // The panel comes right after its button, so Tab goes from the button into it.
    el.innerHTML = `<div class="facts"><div class="title">${root.TLMarks.markSvg(MARK[p])}<h2 id="h-${p}">${esc(c.name)}</h2>` +
      `<button type="button" class="accts" aria-expanded="false" aria-controls="pop-${p}"></button></div>` +
      `<div class="pop" id="pop-${p}" role="group" aria-label="${esc(c.name)} accounts"><ul></ul><p></p></div>` +
      `<p class="left"><b></b><span></span></p><p class="note"></p>${seg}</div>` +
      `<div class="plot" tabindex="0" role="slider" aria-label="${esc(c.name)}: percent left over time" aria-valuemin="0"><svg aria-hidden="true"></svg></div>`;
    wire(el);
    return el;
  }
  function fill(el) {
    const c = cardOf(el), l = limitOf(c), known = typeof l.left === "number";
    const accts = el.querySelector(".accts"), [big, unit] = el.querySelector(".left").children, note = noteOf(c, l, now), line = el.querySelector(".note");
    accts.hidden = !c.accounts;
    put(accts, `${c.accounts} account${c.accounts === 1 ? "" : "s"}`);
    big.classList.toggle("none", !known);
    put(big, known ? pct(l.left) : l.left === null ? "Not read" : "");
    put(unit, !known ? "" : l.capacity === 100 ? "left" : `left of ${l.capacity}%`);
    line.classList.toggle("wide", !!note.words && (!!note.icon || l.left === null));
    line.innerHTML = (note.icon ? ICON[note.icon] : "") + esc(note.words);
    for (const b of el.querySelectorAll(".seg button")) {
      const x = c.limits.find((q) => q.id === b.dataset.limit);
      b.setAttribute("aria-pressed", String(x === l));
      put(b.lastElementChild, typeof x.left === "number" ? pct(x.left) : "–");
    }
    people(el, c, l, note);
    draw(el, c, l);
  }

  // ---------- accounts ----------
  /** The panel keeps its rows while the accounts are the same, so a revealed address and the focus outlive a new answer. */
  function people(el, c, l, note) {
    const pop = el.querySelector(".pop"), list = pop.querySelector("ul"), extra = c.extra || [];
    const handle = (id) => (answer.who && answer.who[id] && answer.who[id].handle) || "";
    const key = JSON.stringify([l.each.map((a) => [a.account, handle(a.account)]), extra.map((x) => x.label)]);
    if (list.dataset.key !== key) {
      list.dataset.key = key;
      list.replaceChildren(...[...l.each, ...extra].map((a, i) => {
        const li = document.createElement("li");
        li.innerHTML = '<span class="name"></span><span class="amount"></span><span class="sub"></span><span class="sub end"></span>';
        if (i === l.each.length) li.className = "extra";
        else if (i < l.each.length && handle(a.account)) li.append(mail(c.provider, handle(a.account)));
        return li;
      }));
    }
    [...l.each, ...extra].forEach((a, i) => {
      const [name, amount, reset, state] = list.children[i].children, own = i < l.each.length;
      put(name, own ? nameOf(answer, c.provider, a.account) : a.label);
      put(amount, typeof a.left === "number" ? pct(a.left) : "Not read");
      put(reset, a.reset ? "Resets " + when(a.reset, now) : "Reset not known");
      put(state, !own ? "" : a.blocked_by ? "All models empty" : a.serving && l.each.length > 1 ? "In use" : "");
    });
    // The burn stands here when the card's own line has something more pressing to say.
    put(pop.querySelector("p"), readWords(l, now) + (note.icon && l.burn ? ", " + burnWords(l).toLowerCase() : ""));
  }
  /** The sign-in address, only after a deliberate press. It lives in this one element and goes when the panel closes. */
  function mail(provider, handle) {
    const row = document.createElement("span"), value = document.createElement("span"), button = document.createElement("button");
    let ask = null;
    row.className = "mail";
    button.type = "button";
    row.append(value, button);
    const say = (words, label, open) => { put(value, words); put(button, label); button.setAttribute("aria-expanded", String(open)); };
    const hide = () => { if (ask) ask.abort(); ask = null; button.removeAttribute("aria-busy"); say("", "Show email", false); };
    hide();
    row.addEventListener("shut", hide);
    button.addEventListener("click", async () => {
      if (ask || value.textContent.includes("@")) return hide();
      const mine = ask = new AbortController();
      button.setAttribute("aria-busy", "true");
      let email = null;
      try {
        const r = await post("/api/identity", { provider: provider === "grok" ? "cursor" : provider, handle }, mine.signal), body = r.ok ? await r.json() : null;
        if (body && body.status === "available" && typeof body.email === "string") email = body.email;
      } catch { /* said below */ }
      if (ask !== mine) return; // hidden, or its panel closed, while it was read
      ask = null;
      button.removeAttribute("aria-busy");
      if (email) say(email, "Hide", true); else say("Not read", "Show email", false);
    });
    return row;
  }
  const shut = (within) => { for (const row of within.querySelectorAll(".mail")) row.dispatchEvent(new Event("shut")); };
  const post = (path, body, signal) => fetch(path, { method: "POST", credentials: "same-origin", cache: "no-store", signal,
    headers: { "Content-Type": "application/json", "X-CSRF-Token": document.querySelector('meta[name="csrf-token"]').content }, body: JSON.stringify(body) });

  // ---------- the line ----------
  const TOP = 24, FOOT = 22;
  function geo(plot) {
    const w = plot.clientWidth, h = plot.firstElementChild.clientHeight, x0 = parseFloat(getComputedStyle(plot).getPropertyValue("--gut")) || 0, base = h - FOOT;
    return { w, h, x0, base, x: (t) => x0 + (t - from) / (to - from) * (w - x0), y: (v, cap) => base - v / cap * (base - TOP) };
  }
  function draw(el, c, l) {
    const plot = el.querySelector(".plot"), g = geo(plot), cap = l.capacity || 100, known = typeof l.left === "number";
    const X = (t) => g.x(t).toFixed(1), Y = (v) => g.y(v, cap).toFixed(1);
    const path = (p) => p.map(([t, v], i) => (i ? "L" : "M") + X(Math.max(from, t)) + " " + Y(v)).join("");
    let s = `<defs><linearGradient id="g-${c.provider}" x1="0" x2="0" y1="${TOP}" y2="${g.base}" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="var(--accent)" stop-opacity=".2"/><stop offset="1" stop-color="var(--accent)" stop-opacity=".02"/></linearGradient></defs>`;
    for (const t of days) s += `<path class="grid" d="M${X(t)} ${TOP}V${g.base}"/>`;
    s += `<path class="edge" d="M${g.x0} ${g.base}H${g.w}"/><path class="grid" d="M${g.x0} ${TOP}H${g.w}"/>`;
    if (c.accounts) s += `<text class="y" x="${g.x0 - 9}" y="${TOP + 4}" text-anchor="end">${cap}%</text><text class="y" x="${g.x0 - 9}" y="${g.base + 4}" text-anchor="end">0%</text>`;
    const phone = !g.x0;
    s += `<path class="today" d="M${Math.round(g.x(now)) + 0.5} ${phone ? 6 : -16}V${phone ? g.base : g.h + 14}"/>`;
    const all = l.past.flatMap((q) => q.pts);
    if (all.length) s += `<path d="${path(all)}L${X(all[all.length - 1][0])} ${g.base}L${X(Math.max(from, all[0][0]))} ${g.base}Z" fill="url(#g-${c.provider})"/>`;
    for (const q of l.past) s += `<path class="line${q.kind === "unknown" ? " gap" : ""}" d="${path(q.pts)}"/>`;
    if (l.future.length) s += `<path class="line next" d="${path(l.future)}"/>`;
    // Above the line: when it comes back. Below it: when it runs out. The two never share a lane, so they never collide.
    const label = (x, y, words, wide, cls = "") => {
      const a = x + wide / 2 > g.w ? "end" : x - wide / 2 < g.x0 ? "start" : "middle";
      return `<text class="${cls}" x="${(a === "end" ? g.w : a === "start" ? Math.max(g.x0, x - 8) : x).toFixed(1)}" y="${y.toFixed(1)}" text-anchor="${a}">${words}</text>`;
    };
    const named = moments(l, now), length = (m) => `${m.word} ${when(m.t, now)}`.length + (m.waste ? 10 : 0);
    const crowded = named.length > 1 && named.reduce((n, m) => n + length(m), 0) * 6.6 + 14 > g.w - g.x0; // a very narrow phone: the first loses its verb
    let edge = -Infinity;
    for (const m of named) {
      const words = crowded && m.waste ? when(m.t, now) : `${m.word} ${when(m.t, now)}`, wide = (words.length + (m.waste ? 10 : 0)) * 6.9, x = Math.max(g.x(m.t), edge + wide / 2 + 14);
      // It sits just above the highest point the line reaches under its own words.
      const mid = Math.max(g.x0 + wide / 2, Math.min(x, g.w - wide / 2)), reach = wide / 2 + 6;
      const ends = [mid - reach, mid + reach].map((px) => valueAt(l, now, from + (px - g.x0) / (g.w - g.x0) * (to - from))).map((v) => v ? v.v : 0);
      const under = [...all, ...l.future].filter((p) => Math.abs(g.x(p[0]) - mid) < reach).map((p) => p[1]);
      s += label(x, g.y(Math.max(...ends, ...under), cap) - 9, words + (m.waste ? ` <tspan class="waste">${pct(m.waste)} unused</tspan>` : ""), wide);
      edge = x + wide / 2;
    }
    const end = l.future[l.future.length - 1];
    if (l.empty_at !== null) {
      const x = g.x(l.empty_at), words = l.empty_at <= now ? "Empty now" : `Empty ${when(about(l.empty_at, now), now)}`;
      s += `<circle class="ring" cx="${x.toFixed(1)}" cy="${g.base}" r="4.6"/>` + label(x, g.base + 19, words, words.length * 6.9);
    } else if (end && end[0] >= to - H && l.burn) s += label(g.w, g.base + 19, `Lasts past ${wd(end[0])} ${dn(end[0])}`, 200);
    // The vendor has not named the reset: the line ends, and says why.
    if (end && end[0] < to - H) s += label(g.x(end[0]) + 62, g.y(end[1], cap) - 9, "Reset not known", 98, "soft");
    if (known && !(l.empty_at !== null && l.empty_at <= now)) s += `<circle class="dot" cx="${X(now)}" cy="${Y(l.left)}" r="5"/>`;
    plot.firstElementChild.innerHTML = s;
    plot.setAttribute("aria-valuemax", cap);
    if (known) plot.setAttribute("aria-valuenow", Math.round(l.left)); else plot.removeAttribute("aria-valuenow");
    plot.setAttribute("aria-valuetext", [known ? `${pct(l.left)} left of ${cap}%` : "Not read", l.empty_at === null ? "" : l.empty_at <= now ? "empty now" : `empty about ${when(about(l.empty_at, now), now)}`,
      ...named.map((m) => `${m.word.toLowerCase()} ${when(m.t, now)}`)].filter(Boolean).join(", "));
  }
  function ruler() {
    const box = $("days"), w = box.clientWidth, x = (t) => (t - from) / (to - from) * w, small = w / 14 < 50, nx = x(now), half = small ? 10 : 22;
    $("limits").classList.toggle("tight", small);
    const day = (cls, px, html) => { const d = document.createElement("span"); d.className = cls; d.style.left = px + "px"; d.innerHTML = html; return d; };
    const row = [day("d is-now", nx, "Now")];
    for (let i = -1; i < days.length; i++) {
      const mid = i < 0 ? days[0] - DAY / 2 : days[i] + DAY / 2, px = x(mid);
      if (px < half || px > w - half + (small ? 4 : 0)) continue;
      row.push(day("d", px, `${w / 14 < 28 ? wd(mid).slice(0, 2) : wd(mid)}${small ? "<br>" : " "}${dn(mid)}`));
    }
    box.replaceChildren(...row, $("at"));
    const own = row[0].offsetWidth; // a day that would touch "Now" gives way to it
    row.slice(1).filter((d) => Math.abs(parseFloat(d.style.left) - nx) < (own + d.offsetWidth) / 2 + 3).forEach((d) => d.remove());
    $("now-line").style.transform = `translateX(${box.offsetLeft + Math.round(nx)}px)`;
  }

  // ---------- the hand: one time, read on every card at once ----------
  let hand = null; // { t, p }: the time, and the card it is read from
  function setHand(t, p) {
    hand = t === null ? null : { t, p };
    const at = $("at"), line = $("hand-line");
    for (const v of document.querySelectorAll(".val, .plot .hand")) v.remove();
    line.hidden = at.hidden = t === null;
    $("limits").classList.toggle("reading", t !== null);
    const ds = [...document.querySelectorAll(".limits .d")];
    if (t === null) return ds.forEach((d) => d.classList.remove("under"));
    const box = $("days"), w = box.clientWidth, x = (t - from) / (to - from) * w, own = answer.cards.find((c) => c.provider === p);
    line.style.transform = `translateX(${box.offsetLeft + Math.round(x)}px)`;
    const said = own && t > now && t === limitOf(own).empty_at ? about(t, now) : t;
    at.textContent = `${wd(said)} ${dn(said)} ${mon(said)}, ${hm(said)}`;
    const half = at.offsetWidth / 2, mid = Math.min(w - half, Math.max(half, x));
    at.style.left = mid + "px";
    // A day half under the label would read as another word.
    ds.map((d) => Math.abs(parseFloat(d.style.left) - mid) < half + d.offsetWidth / 2 + 2).forEach((on, i) => ds[i].classList.toggle("under", on));
    for (const el of cards()) {
      const c = cardOf(el), l = limitOf(c), plot = el.querySelector(".plot"), g = geo(plot), v = valueAt(l, now, t), more = [];
      for (const r of allResets(l).filter((q) => q.t === t)) {
        const verb = r.used_saved ? "saved reset used" : t > now ? "resets" : "reset", words = r.account && l.each.length > 1 ? `${nameOf(answer, c.provider, r.account)} ${verb}` : verb[0].toUpperCase() + verb.slice(1);
        more.push(`${words}, +${pct(r.gain)}`);
        if (t > now && wasted(l, t)) more.push(`${pct(wasted(l, t))} unused`);
      }
      if (l.hold && c.provider === p && t >= now && t <= l.hold.until) more.push("5-hour limit empty");
      const val = document.createElement("div"), tick = document.createElement("div");
      val.className = "val";
      val.innerHTML = (v && v.kind !== "unknown" ? pct(v.v) : t <= now ? "Not read" : "Not known") + more.map((m) => `<small>${esc(m)}</small>`).join("");
      tick.className = "hand";
      plot.append(tick, val);
      const px = g.x(t), y = v ? g.y(v.v, l.capacity || 100) : g.base;
      val.style.maxWidth = Math.max(px, g.w - px) - 10 + "px"; // on a phone the words wrap beside the hand, inside the card
      const bw = val.offsetWidth, bh = val.offsetHeight;
      tick.style.transform = `translateX(${Math.round(px)}px)`;
      val.style.left = (px + 10 + bw > g.w && px > g.w - px ? px - 10 - bw : px + 10) + "px";
      val.style.top = Math.min(g.h - bh, Math.max(0, y - bh / 2)) + "px";
      if (c.provider === p) plot.setAttribute("aria-valuetext", `${at.textContent}: ${val.innerText.replace(/\n/g, ", ")}`);
    }
  }

  function wire(el) {
    const plot = el.querySelector(".plot"), pop = el.querySelector(".pop"), btn = el.querySelector(".accts"), p = el.dataset.p;
    const limit = () => limitOf(cardOf(el)), clamp = (t) => Math.min(to, Math.max(from, t));
    const read = (e) => {
      const g = geo(plot), px = e.clientX - plot.getBoundingClientRect().left;
      const near = stops(limit(), now).map((s) => [Math.abs(g.x(s) - px), s]).sort((a, b) => a[0] - b[0])[0];
      setHand(clamp(near[0] < 7 ? near[1] : Math.round((from + (px - g.x0) / (g.w - g.x0) * (to - from)) / 6e5) * 6e5), p);
    };
    plot.addEventListener("pointermove", (e) => { if (e.pointerType !== "touch" || e.buttons) read(e); });
    plot.addEventListener("pointerdown", read);
    plot.addEventListener("pointerleave", (e) => { if (e.pointerType !== "touch") setHand(null); });
    plot.addEventListener("blur", () => setHand(null));
    plot.addEventListener("focus", () => { if (plot.matches(":focus-visible") && hand === null) setHand(now, p); });
    // One hour a press, a day with Shift, Page Up and Page Down from moment to moment, Home back to now.
    plot.addEventListener("keydown", (e) => {
      const t = hand ? hand.t : now, s = stops(limit(), now), step = e.shiftKey ? DAY : H;
      const go = { ArrowLeft: t - step, ArrowDown: t - step, ArrowRight: t + step, ArrowUp: t + step, Home: now, End: to,
        PageDown: s.find((x) => x > t) ?? t, PageUp: [...s].reverse().find((x) => x < t) ?? t }[e.key];
      if (e.key === "Escape") return setHand(null);
      if (go === undefined) return;
      e.preventDefault();
      setHand(clamp(go), p);
    });

    // Accounts: a rest of the pointer, focus or a tap. The keyboard gets it at once.
    let timer = 0, pressed = "", pressing = false, quiet = false;
    const isOpen = () => pop.classList.contains("on"), ours = (n) => !!n && (btn.contains(n) || pop.contains(n));
    const show = (on, atOnce) => {
      clearTimeout(timer);
      // Beside the facts (not under them, as on a phone) the last card's panel moves up as far as the window needs.
      if (on && !isOpen()) {
        pop.style.marginTop = "";
        const top = el.getBoundingClientRect().top + pop.offsetTop, over = top + pop.offsetHeight + 12 - innerHeight;
        if (pop.offsetLeft > btn.offsetLeft + btn.offsetWidth && over > 0) pop.style.marginTop = -Math.min(over, Math.max(0, top - 12)) + "px";
      }
      pop.classList.toggle("at-once", !!atOnce);
      pop.classList.toggle("on", on);
      btn.setAttribute("aria-expanded", String(on));
      if (!on) shut(pop);
    };
    el.addEventListener("closepanel", () => show(false));
    const mouse = (fn) => (e) => { if (e.pointerType === "mouse") { clearTimeout(timer); fn(); } };
    for (const part of [el.querySelector(".title"), el.querySelector(".left")]) {
      part.addEventListener("pointerenter", mouse(() => { if (limit().each.length) timer = setTimeout(() => show(true), 120); }));
      part.addEventListener("pointerleave", mouse(() => { timer = setTimeout(() => show(false), 160); }));
    }
    pop.addEventListener("pointerenter", () => clearTimeout(timer));
    pop.addEventListener("pointerleave", mouse(() => { timer = setTimeout(() => show(false), 160); }));
    // Safari gives a pressed button no focus: a press inside the panel is not a reason to close it.
    pop.addEventListener("pointerdown", () => { pressing = true; setTimeout(() => { pressing = false; }); });
    btn.addEventListener("pointerdown", (e) => { pressed = e.pointerType; });
    btn.addEventListener("click", (e) => { show(e.detail > 0 && pressed === "mouse" ? true : !isOpen(), e.detail === 0); });
    btn.addEventListener("focus", () => { if (!quiet && btn.matches(":focus-visible")) show(true, true); });
    el.addEventListener("focusout", (e) => {
      // The browser window going to the back keeps the focus where it was, so it closes nothing.
      if (ours(e.target) && !ours(e.relatedTarget) && !pressing && document.activeElement !== e.target) show(false, true);
    });
    el.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || !ours(e.target) || !isOpen()) return;
      quiet = true;
      btn.focus({ preventScroll: true });
      quiet = false;
      show(false, true);
    });
    for (const b of el.querySelectorAll(".seg button")) b.addEventListener("click", (e) => {
      if (limit().id === b.dataset.limit) return;
      chosen[p] = b.dataset.limit;
      fill(el);
      if (e.detail && !calm()) plot.firstElementChild.animate([{ opacity: 0.25 }, { opacity: 1 }], { duration: 180, easing: "cubic-bezier(0.23, 1, 0.32, 1)" });
    });
  }
  document.addEventListener("pointerdown", (e) => {
    if (!e.target.closest(".plot")) setHand(null);
    for (const el of cards()) if (!el.contains(e.target) || !e.target.closest(".accts, .pop")) el.dispatchEvent(new Event("closepanel"));
  });

  // ---------- draw and ask ----------
  function show(a) {
    const wasNow = hand && hand.t === now;
    answer = a; now = a.at; from = now - 4 * DAY; to = now + 10 * DAY;
    days = [];
    for (let t = Math.floor(from / H) * H; t < to; t += H) if (hm(t) === "00:00") days.push(t);
    const old = new Map(cards().map((el) => [el.dataset.shape, el])), next = a.cards.map((c) => old.get(shape(c)) || build(c)), box = $("cards");
    // The same cards stay in place untouched: moving an element would drop its focus.
    if (next.length !== box.children.length || next.some((el, i) => box.children[i] !== el)) box.replaceChildren(...next);
    ruler();
    next.forEach(fill);
    if (hand) setHand(wasNow ? now : Math.min(to, Math.max(from, hand.t)), hand.p);
  }
  /** "Updated 17:00", with the clock mark when the numbers on screen could not be renewed. */
  function stamp(late) {
    const u = $("updated"), words = answer.blank ? (late ? "Not read" : "Reading…") : "Updated " + clock(now, Date.now());
    u.classList.toggle("stale", late);
    u.innerHTML = (late ? ICON.clock : "") + esc(words);
  }
  function take(body) {
    if (body === text) return;
    const a = usable(JSON.parse(body));
    if (!a) throw Error("unusable answer");
    show(a);
    text = body;
    stamp(false);
    try { localStorage.setItem(KEPT, body); } catch { /* A full or blocked store only costs the next page its head start. */ }
  }
  async function get(force) {
    const r = await fetch("/api/limits", { cache: "no-store", signal: AbortSignal.timeout(20e3), headers: force ? { "X-Tokenlayer-Refresh": "1" } : {} });
    if (!r.ok) throw Error("HTTP " + r.status);
    take(await r.text());
  }
  // The server hands out its last answer at once, however old, and works out the next one behind it: come back for that one.
  const FRESH = 20e3, LATE = 5 * 60e3, AGAIN = [400, 800, 1500, 2500, 4000];
  let turn = 0, asked = 0, running = false;
  async function ask(force) {
    const mine = ++turn;
    asked = Date.now();
    running = true;
    let failed = false;
    try {
      const since = asked;
      await get(force);
      const first = now;
      for (const ms of AGAIN) {
        if (mine !== turn || now !== first || (force ? now >= since : Date.now() - now < FRESH)) break;
        await new Promise((r) => setTimeout(r, ms));
        if (mine === turn) await get(false);
      }
    } catch { failed = true; }
    if (mine !== turn) return;
    running = false;
    if (failed && answer.blank) show(blank(Date.now(), null));
    stamp(failed || answer.blank || Date.now() - now > LATE);
  }
  const busy = (on) => $("refresh-now").setAttribute("aria-busy", String(on));
  let refreshing = false;
  /** One Refresh for everything: agy is asked too, and the cards are read again once it has answered. */
  async function refresh() {
    if (refreshing) return;
    busy(refreshing = true);
    const agy = post("/api/refresh", { provider: "antigravity" }, AbortSignal.timeout(75e3)).then((r) => r.ok, () => false);
    await ask(true);
    if (await agy) await ask(true);
    busy(refreshing = false);
  }
  const poll = () => { if (!document.hidden && !running && Date.now() - asked >= 55e3) void ask(false); };

  try { answer = usable(JSON.parse(localStorage.getItem(KEPT))); if (answer) text = localStorage.getItem(KEPT); } catch { answer = null; }
  try { show(answer || blank(Date.now())); } catch { text = ""; $("cards").replaceChildren(); show(blank(Date.now())); } // a kept answer from another version
  stamp(false);
  $("refresh-now").addEventListener("click", refresh);
  let width = $("limits").clientWidth;
  new ResizeObserver(() => {
    const w = $("limits").clientWidth;
    if (w === width) return;
    width = w;
    ruler();
    for (const el of cards()) draw(el, cardOf(el), limitOf(cardOf(el)));
    if (hand) setHand(hand.t, hand.p);
  }).observe($("limits"));
  setInterval(poll, 60e3);
  document.addEventListener("visibilitychange", () => { if (document.hidden) shut(document); else poll(); });
  root.addEventListener("pagehide", () => shut(document));
  root.addEventListener("pageshow", (e) => { if (e.persisted) poll(); });
  busy(true);
  void ask(false).then(() => busy(refreshing));
})(globalThis);
