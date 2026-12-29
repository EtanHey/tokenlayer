// Usage limits: draws GET /api/limits, one card per provider on one shared time axis. The server works out every number,
// also the forecast (src/limits/); nothing here picks a pace. Percent LEFT everywhere. An unknown number says "No reading".
// An answer is read into a checked copy (usable) before anything on the page or in the browser's store changes. The last
// copy is kept there and drawn before anything is asked; a new one is drawn into the same elements, so an open readout,
// an open accounts panel and the focus stay where they are.
(function tokenlayerLimits(root) {
  "use strict";
  const H = 36e5, DAY = 24 * H, WEEK = 7 * DAY, BEFORE = 4 * DAY; // the last: how much of the past today's view shows
  // The cards in their fixed order, as [provider, name, mark, its limits]: also what stands there before the first answer.
  const CARDS = [["claude", "Claude", "claude", [["weekly", "All models"], ["fable", "Fable"]]], ["codex", "Codex", "codex", [["weekly", "Codex"]]],
    ["antigravity", "Antigravity", "antigravity", [["gemini", "Gemini"], ["other", "Claude and GPT"]]], ["grok", "Grok Build", "cursor", [["weekly", "Grok Build"]]]];
  const MARK = Object.fromEntries(CARDS.map(([id, , mark]) => [id, mark]));
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const fmt = (o) => { const f = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", hourCycle: "h23", ...o }); return (t) => f.format(t); };
  const hm = fmt({ hour: "2-digit", minute: "2-digit" }), wd = fmt({ weekday: "short" }), dn = fmt({ day: "numeric" }), month = fmt({ month: "long" }), mon = (t) => month(t).slice(0, 3); // "Sep", as months.js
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

  /** Where a limit's forecast begins: the time its number is from. On a kept card that is before the answer's own time. */
  const since = (l) => l.future.length ? l.future[0][0] : Infinity;
  /** What the line says at a time. The later point wins on a step, so a reset at this very moment counts. */
  function valueAt(l, t) {
    const run = t < since(l) ? l.past : [{ kind: "next", pts: l.future }];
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
  /** When the given line is above 0 again after its first empty stretch. A reset inside it that gives nothing is not it. */
  function backAt(l) {
    const dry = l.empty_at === null ? -1 : l.future.findIndex(([t, v]) => t >= l.empty_at && v <= 0);
    const up = dry < 0 ? null : l.future.slice(dry).find(([, v]) => v > 0);
    return up ? up[0] : null;
  }
  /** The two moments a card names above its line: the next reset ("Resets"), and the end of the first empty stretch ("Back"). */
  function moments(l, now) {
    const next = l.resets.find((r) => r.t > now), back = backAt(l), out = [];
    if (next && next.t !== back && next.gain >= 1) out.push({ t: next.t, word: "Resets", waste: wasted(l, next.t) });
    if (back > now) out.push({ t: back, word: "Back", waste: 0 });
    return out.sort((a, b) => a.t - b.t);
  }
  /** The dotted line: the same forecast at the pace of an average week. None at 0%, as with the burn. */
  const averageOf = (l) => l.average && l.left > 0 && l.average.future.length > 1 ? l.average : null;
  /** Whether the dots end at a reset. A reset further away than the ruler is not reached: then they go on to its end. */
  const tillReset = (l) => { const end = l.average.future[l.average.future.length - 1][0]; return l.average.empty_at === null && l.resets.some((r) => Math.abs(r.t - end) < 1000); };
  const notEmptyBy = (t, n = "n") => `${n}ot empty by ${wd(t)} ${dn(t)}`;
  /** What an average week leaves at its last reset; in a pool of several accounts nobody can say how much of it is lost. */
  const spare = (l, v) => `${pct(v)} ${l.each.length > 1 ? "left" : "unused"}`;
  const allResets = (l) => [...l.past_resets, ...l.resets];
  /** The times the readout stops at: Now, every reset, when it runs out (also on average) and when it is back. */
  const stops = (l, now) => [...new Set([now, ...allResets(l).map((r) => r.t), ...[l.empty_at, backAt(l), averageOf(l) && l.average.empty_at].filter((t) => t !== null)])].sort((a, b) => a - b);
  /** No pace is said out of nothing: not at 0%. */
  const burnWords = (l) => l.burn && l.left > 0 ? `Burn ${l.burn.per_h.toFixed(1)}%/h` : "";
  const usualWords = (l) => averageOf(l) && burnWords(l) ? `${l.average.per_h.toFixed(1)} on average` : "";
  const readWords = (l, now) => l.read_at ? `Read ${clock(l.read_at, now)}` : "No reading";
  /** Amber has one meaning: something to act on within two days. */
  const soon = (t, now) => t - now < 48 * H;
  /** The card's line under its number: what stands between him and that number, else the burn. */
  function noteOf(c, l, now) {
    const last = lastRead(l);
    if (l.left === null) return { icon: "", words: last ? `${pct(last[1])} left at ${when(last[0], now)}` : "" };
    if (typeof l.left !== "number") return { icon: "", words: "" };
    if (c.stale_since) return { icon: "clock", words: readWords(l, now) };
    if (l.left <= 0) { const back = backAt(l); return { icon: "", words: back > now ? `Back ${when(back, now)}` : "" }; }
    if (l.hold && l.hold.until > now) return { icon: "pause", words: `Paused until ${hm(l.hold.until)}, 5-hour limit` };
    return { icon: "", words: burnWords(l) };
  }
  /** An account's next reset. The one it was read with may have passed since: then the next one the forecast names. */
  const nextReset = (l, a, now) => a.reset === null || a.reset > now ? a.reset : (l.resets.find((r) => r.account === a.account && r.t > now) || { t: null }).t;
  /** Only a reset the vendor never named is not known. One that has passed, with no next one in the forecast, has passed. */
  const resetWords = (l, a, now) => { const t = nextReset(l, a, now); return t ? "Resets " + when(t, now) : a.reset === null ? "Reset not known" : "Reset passed"; };
  /** An account's name as the page shows it: the server's short name, else a stable tag of its id. */
  const nameOf = (c, id) => (c.who[id] && c.who[id].name) || (c.provider === "claude" && id ? "Account " + String(id).slice(0, 6).toUpperCase() : "Signed-in account");

  // ---------- going back ----------
  /** A line cut to the time from `a` to `b`. Of a reset at `b` only the level before it: the step belongs to what comes after. */
  const cut = (line, a, b) => line.flatMap((q) => {
    const out = [], at = (p, n, t) => p[1] + (n[1] - p[1]) * (t - p[0]) / (n[0] - p[0]);
    if (q.pts.length && q.pts[0][0] < b) q.pts.forEach((n, i) => {
      const p = q.pts[i - 1], end = out[out.length - 1];
      if (p && p[0] < a && n[0] > a) out.push([a, at(p, n, a)]);
      if (n[0] >= a && n[0] <= b && !(end && end[0] === b)) out.push(n);
      if (p && p[0] < b && n[0] > b) out.push([b, at(p, n, b)]);
    });
    return out.length ? [{ kind: q.kind, pts: out }] : [];
  });
  /** Which of the earlier stretches read so far cover the days from `from` to `start`, where the answer's own line begins,
   * and in `open` the time before which something is still to be read. */
  function strip(held, start, from) {
    const got = [];
    let t = start;
    while (t > from) {
      const s = held.find((x) => x.from < t && x.before >= t);
      if (!s) break;
      got.unshift({ s, until: got.length ? t : s.before });
      t = s.from;
    }
    return { got, open: t > from ? t : null };
  }
  /** The day an earlier stretch is asked up to. The first one overlaps the answer's line, which moves on with the clock. */
  const askUpTo = (t) => t % DAY ? Math.floor(t / DAY) * DAY + 2 * DAY : t;
  /** A limit as the earlier days show it: the stretches, then the answer's own line, every reset once, and no forecast.
   * `lost`: the time before which this limit could not be read, though the others could. */
  function pastOnly(l, stretches) {
    const gone = stretches.filter((s) => !s.past).pop();
    const all = [...stretches, { ...l, from: stretches.length ? stretches[stretches.length - 1].until : -Infinity, until: Infinity }];
    return { ...l, lost: gone ? gone.until : null, past: all.flatMap((s) => cut(s.past || [], s.from, s.until)), past_resets: all.flatMap((s) => s.past_resets.filter((r) => r.t >= s.from && r.t < s.until)),
      future: [], resets: [], burn: null, empty_at: null, unused_at_reset: null, hold: null, average: null };
  }

  /** Four cards with nothing known yet. `left` is undefined while the first answer is awaited, null once it failed. */
  const blank = (at, left) => ({ at, blank: true, cards: CARDS.map(([provider, name, , limits]) => ({ provider, name, accounts: 0, extra: [], who: {}, stale_since: null,
    limits: limits.map(([id, label]) => ({ id, label, capacity: 100, left, read_at: null, burn: null, past: [], future: [], empty_at: null, resets: [], past_resets: [],
      unused_at_reset: null, hold: null, average: null, each: [] })) })) });

  // ---------- an answer, checked ----------
  const bad = () => { throw TypeError("unusable answer"); };
  const num = (v) => Number.isFinite(v) ? v : bad(), time = (v) => Number.isFinite(new Date(num(v)).getTime()) ? v : bad();
  const str = (v) => typeof v === "string" ? v : bad(), orNull = (v, read) => v === null ? null : read(v);
  const list = (v, read) => Array.isArray(v) ? v.map(read) : bad(), line = (pts) => list(pts, (p) => [time(p[0]), num(p[1])]);
  const only = (all, key, id) => list(all, (x) => x).find((x) => x && x[key] === id) || bad();
  // Words that are shown or kept never hold an address; a value from a fixed list is one of that list; a missing one stays missing.
  const word = (v) => str(v).includes("@") ? bad() : v, flag = (v) => typeof v === "boolean" ? v : bad();
  const oneOf = (all) => (v) => all.includes(v) ? v : bad(), kind = oneOf(["read", "same", "unknown"]), blocker = oneOf([undefined, "all"]);
  const account = ([id, w]) => [word(id), { name: w.name === undefined ? w.name : word(w.name), handle: w.handle === undefined ? w.handle : orNull(w.handle, word) }];
  const pastOf = (l) => ({ past: list(l.past, (q) => ({ kind: kind(q.kind), pts: line(q.pts) })),
    past_resets: list(l.past_resets, (r) => ({ account: word(r.account), t: time(r.t), gain: num(r.gain), used_saved: flag(r.used_saved) })) });
  const meterOf = (l) => l.meter === undefined ? {} : { meter: word(l.meter) }; // which one the line is of, where an account can change it
  const reading = (l, id, label) => ({ id, label, capacity: num(l.capacity) > 0 ? l.capacity : 100, left: orNull(l.left, num), read_at: orNull(l.read_at, time),
    burn: orNull(l.burn, (b) => ({ per_h: num(b.per_h) })), ...pastOf(l), future: line(l.future),
    resets: list(l.resets, (r) => ({ account: word(r.account), t: time(r.t), gain: num(r.gain) })), empty_at: orNull(l.empty_at, time),
    unused_at_reset: orNull(l.unused_at_reset, (u) => ({ t: time(u.t), left: num(u.left) })), hold: orNull(l.hold, (h) => ({ until: time(h.until) })),
    each: list(l.each, (e) => ({ account: word(e.account), left: orNull(e.left, num), reset: orNull(e.reset, time), serving: flag(e.serving), blocked_by: blocker(e.blocked_by) })),
    ...meterOf(l),
    // An answer kept from before there was an average week has none.
    average: orNull(l.average ?? null, (a) => ({ weeks: num(a.weeks), per_h: num(a.per_h), empty_at: orNull(a.empty_at, time), future: line(a.future) })) });
  /** A copy of the answer with only the fields this page draws, its cards in the page's order; null when any of them is
   * missing, of the wrong kind or not a value it can have, so a half answer never reaches the page. The ids of cards and limits are the page's own. */
  function usable(a) {
    try {
      return { at: time(a.at), cards: CARDS.map(([provider, name, , limits]) => {
        const c = only(a.cards, "provider", provider);
        return { provider, name, accounts: num(c.accounts), stale_since: orNull(c.stale_since, time), who: Object.fromEntries(Object.entries(c.who).map(account)),
          extra: list(c.extra, (x) => ({ label: word(x.label), left: orNull(x.left, num), reset: orNull(x.reset, time) })),
          limits: limits.map(([id, label]) => reading(only(c.limits, "id", id), id, label)) };
      }) };
    } catch { return null; }
  }
  const lineOf = (l) => ({ ...(l.past === null ? { past: null, past_resets: [] } : pastOf(l)), ...meterOf(l) });
  /** The same for an earlier stretch: what was read up to `before`, by card and limit (null: that one could not be read).
   * It reaches back at least a week. */
  function usableEarlier(a, before) {
    try {
      if (a.before !== before || time(a.from) > before - WEEK) bad();
      return { before, from: a.from, oldest: orNull(a.oldest, time), cards: Object.fromEntries(CARDS.map(([provider, , , limits]) => {
        const c = only(a.cards, "provider", provider);
        return [provider, Object.fromEntries(limits.map(([id]) => [id, lineOf(only(c.limits, "id", id))]))];
      })) };
    } catch { return null; }
  }
  /** How long an earlier stretch on the page is good for: as the server's days (src/limits/earlier.ts), which change with late rows. */
  const goodFor = (s, now) => now - s.before < 3 * DAY ? H / 6 : DAY;
  const metersOf = (limits) => limits.map((l) => l.meter || "").join();
  /** Whose limits an answer tells of, by provider: `size` is what its lines are drawn on, `meter` which ones they
   * are of, `who` its accounts. */
  const poolsOf = (a) => Object.fromEntries(a.cards.map((c) => [c.provider, { size: [c.accounts, ...c.limits.map((l) => l.capacity)].join(), meter: metersOf(c.limits),
    who: Object.entries(c.who).map(([id, w]) => `${id} ${w.handle || ""}`).sort().join() }]));
  /** Whether both are the same accounts and meters. An answer that names nobody, or no meter, says nothing against it. */
  const samePools = (a, b) => Object.keys(b).every((p) => !a[p] || a[p].size === b[p].size && ["who", "meter"].every((k) => !a[p][k] || !b[p][k] || a[p][k] === b[p][k]));
  /** Whether an earlier stretch is of the meters in `pools`. One that names none, as from a server of before, says nothing against it. */
  const sameMeter = (pools, s) => Object.entries(s.cards).every(([p, c]) => { const m = metersOf(Object.values(c)); return !m || !pools[p].meter || m === pools[p].meter; });
  /** The furthest step back that has a day with a reading in it. */
  const furthest = (now, oldest) => Math.max(0, Math.ceil((now - BEFORE - oldest) / WEEK));
  /** The two weeks on the ruler, `weeks` weeks before today's, and the midnights in them. */
  function windowAt(now, weeks) {
    const from = now - BEFORE - weeks * WEEK, to = from + 14 * DAY, days = [];
    for (let t = Math.floor(from / H) * H; t < to; t += H) if (hm(t) === "00:00") days.push(t);
    return { from, to, days };
  }
  root.TLLimits = { valueAt, moments, stops, noteOf, nameOf, nextReset, resetWords, blank, usable, usableEarlier, cut, strip, askUpTo, pastOnly, goodFor, poolsOf, samePools, sameMeter, furthest, windowAt, about, when, clock, pct };
  if (typeof document === "undefined" || !document.body || document.body.dataset.page !== "usage") return;

  // ---------- the page ----------
  const $ = (id) => document.getElementById(id);
  const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
  const KEPT = "tokenlayer.limits.1";
  const ICON = {
    pause: '<svg viewBox="0 0 12 12" aria-hidden="true"><rect x="1.5" y="1" width="3" height="10" rx="1" fill="currentColor"/><rect x="7.5" y="1" width="3" height="10" rx="1" fill="currentColor"/></svg>',
    open: '<svg viewBox="0 0 10 10" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 3.8 5 6.8 8 3.8"/></svg>',
    clock: '<svg class="late" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 4.6V8l2.2 1.4"/></svg>',
  };
  // `now` is this clock's time, where the Now line stands. `answer.at` is when the numbers are from: there the read line ends and the forecast begins.
  let answer = null, now = 0, from = 0, to = 0, days = [];
  // Going back: how many weeks, the stretches read so far, and what the shown days are made of. `end` is where the readout stops.
  let weeks = 0, held = [], got = [], open = null, failed = false, oldest = -Infinity, end = 0, drawn = new Map();
  const chosen = {}; // provider -> limit id
  const limitOf = (c) => c.limits.find((l) => l.id === chosen[c.provider]) || c.limits[0];
  /** The limit as the shown days have it. The facts beside the line always tell of now. */
  const shownOf = (c) => {
    const l = limitOf(c);
    if (weeks && !drawn.has(l)) drawn.set(l, pastOnly(l, got.map(({ s, until }) => ({ ...s.cards[c.provider][l.id], from: s.from, until }))));
    return weeks ? drawn.get(l) : l;
  };
  /** Up to when a limit's shown days are missing (null: they are all there), and whether they could not be read. */
  const missing = (l) => weeks && l.lost ? [l.lost, true] : [open, failed];
  const daysSaid = () => `${dn(from)} ${mon(from)} to ${dn(end)} ${mon(end)}`;
  const cards = () => [...document.querySelectorAll(".pool")];
  const cardOf = (el) => answer.cards.find((c) => c.provider === el.dataset.p);
  const put = (node, words) => { if (node.textContent !== words) node.textContent = words; };

  function build(c) {
    const el = document.createElement("article"), p = c.provider;
    el.className = "card pool";
    el.id = p;
    el.dataset.p = p;
    el.setAttribute("aria-labelledby", "h-" + p);
    const seg = c.limits.length < 2 ? "" : `<div class="seg" role="group" aria-label="${esc(c.name)} limit">` + c.limits.map((l) =>
      `<button type="button" data-limit="${esc(l.id)}">${esc(l.label)} <span class="n"></span></button>`).join("") + "</div>";
    // The panel comes right after its button, so Tab goes from the button into it.
    el.innerHTML = `<div class="facts"><div class="title">${root.TLMarks.markSvg(MARK[p])}<h2 id="h-${p}">${esc(c.name)}</h2>` +
      `<button type="button" class="accts" aria-expanded="false" aria-controls="pop-${p}"><span></span>${ICON.open}</button></div>` +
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
    put(accts.firstElementChild, `${c.accounts} account${c.accounts === 1 ? "" : "s"}`);
    big.classList.toggle("none", !known);
    put(big, known ? pct(l.left) : l.left === null ? "No reading" : "");
    // The same words on every week: one more would take a second line, and every card below would move.
    put(unit, !known ? "" : l.capacity === 100 ? "left" : `left of ${l.capacity}%`);
    line.classList.toggle("wide", !!note.words && (!!note.icon || l.left === null));
    line.classList.toggle("paused", note.icon === "pause");
    const usual = note.words && note.words === burnWords(l) ? usualWords(l) : "";
    line.innerHTML = (note.icon ? ICON[note.icon] : "") + esc(note.words) + (usual && ` <i>${usual}</i>`);
    for (const b of el.querySelectorAll(".seg button")) {
      const x = c.limits.find((q) => q.id === b.dataset.limit);
      b.setAttribute("aria-pressed", String(x === l));
      put(b.lastElementChild, typeof x.left === "number" ? pct(x.left) : "–");
    }
    people(el, c, l, note);
    draw(el, c, shownOf(c));
  }

  // ---------- accounts ----------
  /** An account keeps its row, so a revealed address and the focus outlive a new answer, also one in another order. */
  function people(el, c, l, note) {
    const pop = el.querySelector(".pop"), rows = pop.querySelector("ul"), old = new Map([...rows.children].map((li) => [li.dataset.key, li]));
    // Grok's plan total is the account's own number: it is said once.
    const twice = l.each.length === 1 ? c.extra.findIndex((x) => x.left !== null && l.each[0].left !== null && pct(x.left) === pct(l.each[0].left)) : -1;
    const next = [...l.each, ...c.extra.filter((_, i) => i !== twice)].map((a, i) => {
      const own = i < l.each.length, handle = own && c.who[a.account] && c.who[a.account].handle, key = JSON.stringify([own, own ? a.account : a.label, handle]);
      const li = old.get(key) || document.createElement("li");
      if (!old.delete(key)) {
        li.dataset.key = key;
        li.innerHTML = '<span class="name"></span><span class="amount"></span><span class="sub"></span><span class="sub end"></span>';
        if (handle) li.append(mail(c.provider, handle));
      }
      li.className = i === l.each.length ? "extra" : "";
      const [name, amount, reset, state] = li.children;
      put(name, own ? nameOf(c, a.account) : a.label);
      put(amount, typeof a.left === "number" ? pct(a.left) : "No reading");
      put(reset, resetWords(l, a, now));
      put(state, a.blocked_by ? "All models empty" : a.serving && l.each.length > 1 ? "In use" : "");
      return li;
    });
    for (const li of old.values()) { shut(li); li.remove(); }
    if (next.some((li, i) => rows.children[i] !== li)) {
      // Moving an element drops its focus: the row that holds it stays, and the others go around it.
      const held = next.findIndex((li) => li.contains(document.activeElement));
      next.forEach((li, i) => { if (i < held) next[held].before(li); else if (i !== held) rows.append(li); });
    }
    // The burn stands here when the card's own line has something more pressing to say.
    put(pop.querySelector("p"), [readWords(l, now), ...(note.icon ? [burnWords(l).toLowerCase(), usualWords(l)] : [])].filter(Boolean).join(", ") +
      (averageOf(l) ? `\nAverage: last ${l.average.weeks} weeks` : ""));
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
      if (email) say(email, "Hide", true); else say("No reading", "Show email", false);
    });
    return row;
  }
  const shut = (within) => { for (const row of within.querySelectorAll(".mail")) row.dispatchEvent(new Event("shut")); };
  const post = (path, body, signal) => fetch(path, { method: "POST", credentials: "same-origin", cache: "no-store", signal,
    headers: { "Content-Type": "application/json", "X-CSRF-Token": document.querySelector('meta[name="csrf-token"]').content }, body: JSON.stringify(body) });

  // ---------- the line ----------
  const TOP = 24, FOOT = 22, pen = document.createElement("canvas").getContext("2d"); // the pen only measures words
  function geo(plot) {
    const w = plot.clientWidth, h = plot.firstElementChild.clientHeight, x0 = parseFloat(getComputedStyle(plot).getPropertyValue("--gut")) || 0, base = h - FOOT;
    return { w, h, x0, base, x: (t) => x0 + (t - from) / (to - from) * (w - x0), y: (v, cap) => base - v / cap * (base - TOP) };
  }
  function draw(el, c, l) {
    const plot = el.querySelector(".plot"), g = geo(plot), cap = l.capacity, known = typeof l.left === "number";
    const X = (t) => g.x(t).toFixed(1), Y = (v) => g.y(v, cap).toFixed(1);
    const path = (p) => p.map(([t, v], i) => (i ? "L" : "M") + X(t) + " " + Y(v)).join("");
    // The ruler moves on while the readings stay at their times: a line is cut where it leaves.
    const past = cut(l.past, from, to), all = past.flatMap((q) => q.pts), future = cut([{ pts: l.future }], from, Infinity).flatMap((q) => q.pts);
    const usual = averageOf(l), dots = usual ? cut([{ pts: usual.future }], from, Infinity).flatMap((q) => q.pts) : [];
    const phone = !g.x0, nx = g.x(now), font = getComputedStyle(plot);
    let axis = `<defs><linearGradient id="g-${c.provider}" x1="0" x2="0" y1="${TOP}" y2="${g.base}" gradientUnits="userSpaceOnUse"><stop offset="0" stop-color="var(--accent)" stop-opacity=".2"/><stop offset="1" stop-color="var(--accent)" stop-opacity=".02"/></linearGradient></defs>`;
    for (const t of days) axis += `<path class="grid" d="M${X(t)} ${TOP}V${g.base}"/>`;
    axis += `<path class="edge" d="M${g.x0} ${g.base}H${g.w}"/><path class="grid" d="M${g.x0} ${TOP}H${g.w}"/>`;
    if (c.accounts) axis += `<text class="y" x="${g.x0 - 9}" y="${TOP + 4}" text-anchor="end">${cap}%</text><text class="y" x="${g.x0 - 9}" y="${g.base + 4}" text-anchor="end">0%</text>`;
    if (now <= to) axis += `<path class="today" d="M${Math.round(nx) + 0.5} ${phone ? 6 : -16}V${phone ? g.base : g.h + 14}"/>`;
    let s = "";
    // Days still to be read, or that could not be: a band where their line will be.
    const [until, still] = missing(l), edgeOf = (t) => Math.min(g.x(t), g.w); // they may be all the shown days, and more
    if (until !== null) s += `<rect class="wait${still ? " still" : ""}" x="${g.x0}" y="${TOP}" width="${(edgeOf(until) - g.x0).toFixed(1)}" height="${g.base - TOP}"/>`;
    const runs = []; // nothing is filled where no line is
    for (const { pts } of past) {
      const run = runs[runs.length - 1];
      if (run && run[run.length - 1][0] >= pts[0][0]) run.push(...pts); else runs.push([...pts]);
    }
    for (const p of runs) s += `<path d="${path(p)}L${X(p[p.length - 1][0])} ${g.base}L${X(p[0][0])} ${g.base}Z" fill="url(#g-${c.provider})"/>`;
    for (const q of past) s += `<path class="line${q.kind === "unknown" ? " gap" : ""}" d="${path(q.pts)}"/>`;
    if (dots.length) s += `<path class="line usual" d="${path(dots)}"/>`;
    if (future.length) s += `<path class="line next" d="${path(future)}"/>`;

    // The words. Above the line: when it comes back. Below it: when it runs out. What is ahead stands right of the Now line.
    const taken = [], ahead = Math.max(g.x0, nx + 7);
    const QUIET = "400 12px", USUAL = "400 13px", width = (words, face = "500 13px") => {
      pen.font = `${face} ${font.fontFamily}`;
      return pen.measureText(words).width + words.length * (parseFloat(font.letterSpacing) || 0) + 3;
    };
    const near = (x, wide) => Math.max(ahead, Math.min(x - wide / 2, g.w - wide));
    const write = (x, y, words, wide, cls = "") => { taken.push([x, x + wide, y]); s += `<text class="${cls}" x="${x.toFixed(1)}" y="${y.toFixed(1)}">${words}</text>`; };
    // Just above the highest point a line reaches under these words.
    const over = (x, wide) => {
      const ends = [x - 6, x + wide + 6], at = (px) => from + (px - g.x0) / (g.w - g.x0) * (to - from);
      const v = ends.flatMap((px) => [valueAt(l, at(px)), valueAt({ past: [], future: dots }, at(px))]).map((q) => q ? q.v : 0);
      return g.y(Math.max(...v, ...[...all, ...future, ...dots].filter((p) => g.x(p[0]) > ends[0] && g.x(p[0]) < ends[1]).map((p) => p[1])), cap) - 9;
    };
    const named = moments(l, now).map((m) => ({ t: m.t, said: `${m.word} ${when(m.t, now)}`, rest: m.waste ? ` ${pct(m.waste)} unused` : "" }));
    const room = () => named.reduce((n, m) => n + (m.wide = width(m.said + m.rest)) + 12, -12) <= g.w - ahead;
    if (named.length && !room()) { named[0].said = when(named[0].t, now); room(); } // a very narrow phone: the first loses its verb
    let edge = ahead;
    for (const m of named) { m.x = Math.max(edge, near(g.x(m.t), m.wide)); edge = m.x + m.wide + 12; }
    edge = g.w;
    for (const m of [...named].reverse()) { m.x = Math.min(m.x, edge - m.wide); edge = m.x - 12; }
    for (const m of named) write(m.x, over(m.x, m.wide), m.said + (m.rest && ` <tspan class="waste${soon(m.t, now) ? " act" : ""}">${m.rest.trim()}</tspan>`), m.wide);

    // Empty now: the answer says so, and its own line has not come back since.
    const at = valueAt(l, now), dry = l.empty_at !== null && l.empty_at <= since(l) && !(at && at.v > 0), last = future[future.length - 1];
    const empty = l.empty_at === null ? "" : dry ? "Empty now" : `Empty ${when(about(l.empty_at, now), now)}`, unnamed = l.each.some((a) => a.reset === null);
    const gone = !dry && l.empty_at !== null && l.empty_at <= now, stop = dots[dots.length - 1];
    const onward = !!stop && usual.empty_at === null && !tillReset(l); // the dots go on past the ruler: no ring, as nothing ends there
    if (stop && stop[0] <= to && !onward) s += `<circle class="ring usual" cx="${X(stop[0])}" cy="${Y(stop[1])}" r="3.6"/>`;
    // The words under the axis: when it runs out, and beside them when it does on average.
    let main = null, second = null, unsaid = []; // the last: what found no room there
    if (empty && l.empty_at >= from) {
      const x = g.x(l.empty_at), wide = width(empty);
      s += `<circle class="ring" cx="${x.toFixed(1)}" cy="${g.base}" r="4.6"/>`;
      main = { t: l.empty_at, x: gone ? Math.max(g.x0, x - wide / 2) : near(x, wide), words: empty, wide, cls: !gone && soon(l.empty_at, now) ? "act" : "" };
    } else if (!empty && last && !unnamed && l.burn) {
      const words = notEmptyBy(last[0], "N"), wide = width(words);
      main = { t: last[0], x: near(g.x(last[0]), wide), words, wide, cls: "" };
    }
    // Lasting past the ruler is said only where the dashed line does not.
    if (usual && (usual.empty_at > now || onward && empty)) {
      const t = onward ? stop[0] : usual.empty_at, own = about(t, now), wideToo = width(`${empty}, on average too`);
      // The day is enough, unless it is today or the one the other line ends on.
      const day = own - now > 6 * DAY ? `${wd(own)} ${dn(own)}` : [now, ...(empty ? [about(l.empty_at, now)] : [])].some((d) => ymd(d) === ymd(own)) ? when(own, now) : wd(own);
      const said = onward ? notEmptyBy(t) : (empty ? "" : "empty ") + day;
      if (!onward && !gone && empty && Math.abs(t - l.empty_at) < 6 * H) {
        // Amber is for what today's pace says: the average's part stays grey.
        if (wideToo <= g.w - ahead) main = { ...main, x: near(g.x(l.empty_at), wideToo), words: `${empty}<tspan class="usual">, on average too</tspan>`, wide: wideToo };
      } else for (const words of unsaid = phone ? [`Average ${said}`, `Avg ${said}`] : [`On average ${said}`, `Average ${said}`]) {
        // They stand in the order of their times. The first words keep their place as far as both find room.
        const wide = width(words, USUAL), least = gone && main ? Math.max(ahead, main.x + main.wide + 12) : ahead;
        let x = Math.max(least, near(g.x(t), wide)), moved = main && main.x;
        if (main && !gone) {
          if (t < main.t) { x = Math.max(least, Math.min(x, moved - 12 - wide)); moved = Math.max(moved, x + wide + 12); }
          else { x = Math.min(g.w - wide, Math.max(x, moved + main.wide + 12)); moved = Math.min(moved, x - 12 - main.wide); }
          if (moved < ahead || moved + main.wide > g.w + 0.5) continue;
        }
        if (x + wide > g.w + 0.5) continue;
        second = { x, words, wide, cls: "usual" };
        if (main) main.x = moved;
        break;
      }
    }
    for (const m of [main, second]) if (m) write(m.x, g.base + 19, m.words, m.wide, m.cls);
    // The vendor has not named a reset: the line ends there, and says why.
    if (last && unnamed) { const words = "Reset not known", wide = width(words); write(Math.min(g.x(last[0]) + 13, g.w - wide), g.y(last[1], cap) - 9, words, wide, "soft"); }
    // Every later reset that lifts the line, quieter and only where there is room for it.
    for (const r of l.resets) {
      if (r.t <= now || r.gain < 1 || named.some((m) => m.t === r.t)) continue;
      // First with the size of its jump, then without: on a phone only the time may fit.
      for (const words of new Set([when(r.t, now) + (l.each.length > 1 ? ` +${pct(r.gain)}` : ""), when(r.t, now)])) {
        const wide = width(words, QUIET);
        let x = near(g.x(r.t), wide), y = over(x, wide);
        const beside = taken.find(([a, b, h]) => a < x && x < b + 10 && Math.abs(h - y) < 18);
        if (beside) { x = Math.min(beside[1] + 10, g.w - wide); y = over(x, wide); } // it moves aside, as far as its reset stays under it
        if (g.x(r.t) < x - 4 || g.x(r.t) > x + wide + 4 || taken.some(([a, b, h]) => a < x + wide + 10 && x < b + 10 && Math.abs(h - y) < 18)) continue;
        write(x, y, words, wide, "quiet");
        break;
      }
    }
    // On average it lasts: what is left at the reset, beside the end of the dots, or under the axis below it, where no line and
    // no words are. Beside the end too: when it runs out, if there was no room under the axis.
    const lasts = usual && usual.empty_at === null && !onward;
    if (stop && !onward && (lasts || unsaid.length && !second) && stop[0] > now && stop[0] <= to) {
      const lines = [...past.map((q) => q.pts), future, dots].map((p) => p.map(([t, v]) => [g.x(t), g.y(v, cap)]));
      const free = (x, y, wide) => x >= ahead && x + wide <= g.w && y >= 12 && (y <= g.base - 6 || y === g.base + 19) &&
        !taken.some(([a, b, h]) => a < x + wide + 10 && x < b + 10 && Math.abs(h - y) < 18) &&
        !lines.some((p) => p.some(([bx, by], i) => {
          if (!i || bx < x - 4 || p[i - 1][0] > x + wide + 4) return false;
          const [ax, ay] = p[i - 1], at = (px) => ay + (by - ay) * (Math.min(bx, Math.max(ax, px)) - ax) / (bx - ax);
          const ys = bx > ax ? [at(x - 4), at(x + wide + 4)] : [ay, by];
          return Math.max(...ys) > y - 13 && Math.min(...ys) < y + 5;
        }));
      const x = g.x(stop[0]), y = g.y(stop[1], cap);
      // Beside the end or under the axis, there also next to the dashed line's words, as long as it can say what the number is;
      // the bare number only when none of these has room for that.
      const said = [...(phone ? [] : [`On average ${spare(l, stop[1])}`]), `Average ${spare(l, stop[1])}`], short = phone ? [[`Avg ${spare(l, stop[1])}`]] : [], bare = [`Average ${pct(stop[1])}`];
      const aside = (wide) => main ? [stop[0] < main.t ? main.x - 10 - wide : main.x + main.wide + 10] : [];
      const spot = (lasts ? [said, ...short, bare] : unsaid.map((words) => [words])).flatMap((forms) => {
        const all = forms.map((words) => [words, width(words, USUAL)]);
        return [...all.flatMap(([words, wide]) => [4, -8, -6, 16, -20, 28].flatMap((dy) => [[x + 9, y + dy, words, wide], [x - 9 - wide, y + dy, words, wide]])),
          ...all.flatMap(([words, wide]) => [near(x, wide), ...aside(wide)].map((left) => [left, g.base + 19, words, wide]))];
      }).find(([a, b, , wide]) => free(a, b, wide));
      if (spot) write(...spot, "usual");
    }
    const tip = future.length ? [since(l), l.left] : weeks && now <= to && all[all.length - 1];
    if (known && !dry && tip && tip[0] >= from) s += `<circle class="dot" cx="${X(tip[0])}" cy="${Y(tip[1])}" r="5"/>`;
    const none = until !== null ? still && "Could not be read" : weeks && !all.length && "No reading";
    if (none) { const wide = width(none); write(Math.max(g.x0, (g.x0 + edgeOf(until ?? end) - wide) / 2), (TOP + g.base) / 2 + 5, none, wide, "soft"); }
    plot.firstElementChild.innerHTML = `${axis}<g class="data">${s}</g>`;
    plot.setAttribute("aria-valuemax", cap);
    if (known) plot.setAttribute("aria-valuenow", Math.round(l.left)); else plot.removeAttribute("aria-valuenow");
    plot.setAttribute("aria-valuetext", weeks ? daysSaid() : [known ? `${pct(l.left)} left of ${cap}%` : "No reading", dry ? "empty now" : empty.replace("Empty", "empty about"),
      ...moments(l, now).map((m) => `${m.word.toLowerCase()} ${when(m.t, now)}`),
      usual && stop && stop[0] > now && `on average ${onward ? notEmptyBy(stop[0]) : usual.empty_at === null ? spare(l, stop[1]) : `empty about ${when(about(usual.empty_at, now), now)}`}`].filter(Boolean).join(", "));
  }
  function ruler() {
    const box = $("days"), w = box.clientWidth, x = (t) => (t - from) / (to - from) * w, small = w / 14 < 50, nx = x(now), today = now <= to, half = small ? 10 : 22;
    $("limits").classList.toggle("tight", small);
    const day = (cls, px, html) => { const d = document.createElement("span"); d.className = cls; d.style.left = px + "px"; d.innerHTML = html; return d; };
    const row = today ? [day("d is-now", nx, "Now")] : [];
    for (let i = -1; i < days.length; i++) {
      const mid = i < 0 ? days[0] - DAY / 2 : days[i] + DAY / 2, px = x(mid);
      if (px < half || px > w - half + (small ? 4 : 0)) continue;
      const d = day("d", px, `${w / 14 < 28 ? wd(mid).slice(0, 2) : wd(mid)}${small ? "<br>" : " "}${dn(mid)}`);
      d.dataset.day = ymd(mid);
      d.at = mid;
      row.push(d);
    }
    box.replaceChildren(...row, $("at"));
    // A day that would touch "Now" gives way to it, but a day on which a card says "Empty", "Back" or "Resets" moves aside.
    const said = new Set(answer.cards.map(shownOf).flatMap((l) => [...moments(l, now).map((m) => m.t), ...[l.empty_at, averageOf(l) && l.average.empty_at].filter((t) => t > now).map((t) => about(t, now))]).map((t) => ymd(t)));
    const reach = today ? row[0].offsetWidth / 2 + 3 : -Infinity;
    let edge = nx + reach;
    for (const d of row.slice(today ? 1 : 0)) {
      const px = parseFloat(d.style.left), own = d.offsetWidth / 2;
      if (px <= nx ? px + own > nx - reach : px - own < edge && !said.has(d.dataset.day)) d.remove();
      else if (px > nx) { const x = Math.max(px, edge + own); d.style.left = x + "px"; edge = x + own + 2; }
    }
    if (weeks) root.TLMonths(row, today ? [nx - reach, nx + reach] : [Infinity, Infinity], small);
    $("now-line").hidden = !today;
    $("now-line").style.transform = `translateX(${box.offsetLeft + Math.round(nx)}px)`;
  }

  // ---------- the hand: one time, read on every card at once ----------
  let hand = null; // { t, p }: the time, and the card it is read from
  let touch = null; // the finger that came down first on a chart: its id, where, and the way it went: "", "side" or "scroll"
  function setHand(t, p) {
    hand = t === null ? null : { t, p };
    const at = $("at"), line = $("hand-line");
    for (const v of document.querySelectorAll(".val, .plot .hand, .plot .meet, .plot .meet-usual")) v.remove();
    line.hidden = at.hidden = t === null;
    $("limits").classList.toggle("reading", t !== null);
    const ds = [...document.querySelectorAll(".limits .d")];
    if (t === null) return ds.forEach((d) => d.classList.remove("under"));
    const box = $("days"), w = box.clientWidth, x = (t - from) / (to - from) * w, own = answer.cards.find((c) => c.provider === p);
    line.style.transform = `translateX(${box.offsetLeft + Math.round(x)}px)`;
    const its = own && shownOf(own), said = its && t > now && (t === its.empty_at || averageOf(its) && t === its.average.empty_at) ? about(t, now) : t;
    at.textContent = `${wd(said)} ${dn(said)} ${mon(said)}, ${hm(said)}`;
    const half = at.offsetWidth / 2, mid = Math.min(w - half, Math.max(half, x));
    at.style.left = mid + "px";
    // A day half under the label would read as another word.
    ds.map((d) => Math.abs(parseFloat(d.style.left) - mid) < half + d.offsetWidth / 2 + 2).forEach((on, i) => ds[i].classList.toggle("under", on));
    for (const el of cards()) {
      const c = cardOf(el), l = shownOf(c), plot = el.querySelector(".plot"), g = geo(plot), more = [], [until, still] = missing(l);
      const v = t !== now ? valueAt(l, t) : typeof l.left === "number" ? { v: l.left, kind: "read" } : null; // at Now: what the card says, also when that is nothing
      for (const r of allResets(l).filter((q) => q.t === t)) {
        const verb = r.used_saved ? "saved reset used" : t > now ? "resets" : "reset", words = r.account && l.each.length > 1 ? `${nameOf(c, r.account)} ${verb}` : verb[0].toUpperCase() + verb.slice(1);
        more.push(`${words}, +${pct(r.gain)}`);
        if (t > now && wasted(l, t)) more.push(`${pct(wasted(l, t))} unused`);
      }
      const usual = averageOf(l), then = usual && t > now ? valueAt({ past: [], future: usual.future }, t) : null;
      // At the reset itself the big number is from after it, an average week's from before it.
      if (then) more.push(tillReset(l) && t === usual.future[usual.future.length - 1][0] ? `On average ${spare(l, then.v)}` : `${pct(then.v)} on average`);
      if (l.hold && c.provider === p && t >= now && t <= l.hold.until) more.push("5-hour limit empty");
      const val = document.createElement("div"), tick = document.createElement("div");
      val.className = "val";
      val.innerHTML = (v && v.kind !== "unknown" ? pct(v.v) : until !== null && t < until ? (still ? "Could not be read" : "Reading…") : t <= now ? "No reading" : "Not known") + more.map((m) => `<small>${esc(m)}</small>`).join("");
      tick.className = "hand";
      plot.append(tick, val);
      const px = g.x(t), y = v ? g.y(v.v, l.capacity) : g.base;
      const mark = (cls, h) => { const m = document.createElement("div"); m.className = cls; m.style.transform = `translate(${px}px, ${h}px)`; plot.append(m); };
      // The average's number has its own place, a small ring on the dots; none where the dot of the first one would cover it.
      const yThen = then && g.y(then.v, l.capacity);
      if (then && Math.abs(yThen - y) >= 4) mark("meet-usual", yThen);
      if (v && v.kind !== "unknown") mark("meet", y);
      val.style.maxWidth = Math.max(px, g.w - px) - 10 + "px"; // on a phone the words wrap beside the hand, inside the card
      const bw = val.offsetWidth, bh = val.offsetHeight;
      tick.style.transform = `translateX(${Math.round(px)}px)`;
      val.style.left = (px + 10 + bw > g.w && px > g.w - px ? px - 10 - bw : px + 10) + "px";
      val.style.top = Math.min(g.h - bh, Math.max(0, y - bh / 2)) + "px";
      if (c.provider === p) plot.setAttribute("aria-valuetext", `${at.textContent}: ${val.innerText.replace(/\n/g, ", ")}`);
    }
  }

  const clamp = (t) => Math.min(end, Math.max(from, t));
  function wire(el) {
    const plot = el.querySelector(".plot"), pop = el.querySelector(".pop"), btn = el.querySelector(".accts"), p = el.dataset.p;
    const limit = () => shownOf(cardOf(el));
    const read = (e) => {
      const g = geo(plot), px = e.clientX - plot.getBoundingClientRect().left;
      const near = stops(limit(), now).map((s) => [Math.abs(g.x(s) - px), s]).sort((a, b) => a[0] - b[0])[0];
      setHand(clamp(near[0] < 7 ? near[1] : Math.round((from + (px - g.x0) / (g.w - g.x0) * (to - from)) / 6e5) * 6e5), p);
    };
    // A finger opens it with a tap or by moving sideways. One that scrolls opens nothing, and closes what was open.
    const mine = (fn) => (e) => { if (e.pointerType === "touch" && touch && touch.id === e.pointerId) fn(e); }; // any other finger changes nothing
    const follow = mine((e) => {
      const dx = Math.abs(e.clientX - touch.x), dy = Math.abs(e.clientY - touch.y);
      touch.way ||= Math.max(dx, dy) <= 6 ? "" : dx > dy ? "side" : "scroll"; // the first way it goes is the one it keeps
      if (touch.way === "side") read(e);
    });
    plot.addEventListener("pointerdown", (e) => {
      if (e.pointerType !== "touch") return read(e);
      // A first finger is always "primary": one that never came back up (its element went) holds nothing back.
      if (!touch || e.isPrimary) touch = { id: e.pointerId, x: e.clientX, y: e.clientY, way: "" };
    });
    plot.addEventListener("pointermove", (e) => { if (e.pointerType === "touch") follow(e); else read(e); });
    plot.addEventListener("pointerup", mine((e) => { follow(e); if (!touch.way) read(e); touch = null; }));
    plot.addEventListener("pointercancel", mine(() => { touch = null; setHand(null); }));
    plot.addEventListener("pointerleave", (e) => { if (e.pointerType !== "touch") setHand(null); });
    plot.addEventListener("blur", () => setHand(null));
    plot.addEventListener("focus", () => { if (plot.matches(":focus-visible") && hand === null) setHand(clamp(now), p); });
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
      // Beside a chart it lies over the facts, under its button; above the card where the window ends too soon below.
      if (on && !isOpen()) {
        pop.classList.remove("up");
        const top = el.getBoundingClientRect().top, tall = pop.offsetHeight + 12;
        pop.classList.toggle("up", plot.offsetLeft > btn.offsetLeft && top + pop.offsetTop + tall > innerHeight && top > tall);
      }
      pop.classList.toggle("at-once", !!atOnce);
      pop.classList.toggle("on", on);
      btn.setAttribute("aria-expanded", String(on));
      if (!on) shut(pop);
    };
    el.addEventListener("closepanel", () => show(false));
    const mouse = (fn) => (e) => { if (e.pointerType === "mouse") { clearTimeout(timer); fn(); } };
    btn.addEventListener("pointerenter", mouse(() => { timer = setTimeout(() => show(true), 120); }));
    btn.addEventListener("pointerleave", mouse(() => { timer = setTimeout(() => show(false), 160); }));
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
      ruler(); // its words may stand on other days
      fill(el);
      if (e.detail && !calm()) plot.querySelector(".data").animate([{ opacity: 0.25 }, { opacity: 1 }], { duration: 180, easing: "cubic-bezier(0.23, 1, 0.32, 1)" });
    });
  }
  document.addEventListener("pointerdown", (e) => {
    if (touch && e.pointerType === "touch" && e.pointerId !== touch.id && !e.isPrimary) return; // a second finger while the first one reads
    if (!e.target.closest(".plot")) setHand(null);
    for (const el of cards()) if (!el.contains(e.target) || !e.target.closest(".accts, .pop")) el.dispatchEvent(new Event("closepanel"));
  });

  // ---------- draw and ask ----------
  let pools = {}, onWay = null; // whose days `held` has; the question for earlier days that is on its way
  const again = new Set(); // the earlier stretches a Refresh wants anew, by where they end
  const tried = new Set(); // those that failed in this round of reading: the others have their turn first
  function show(a) {
    answer = a;
    // Other accounts are other pools: all that was read for the old ones goes, also what is still on its way.
    const next = poolsOf(a);
    if (!samePools(pools, next)) {
      held = [];
      oldest = -Infinity;
      failed = false;
      again.clear();
      tried.clear();
      if (onWay) onWay.abort();
    }
    for (const p of Object.keys(next)) { const { size, who, meter } = next[p], was = pools[p] || { who: "", meter: "" }; pools[p] = { size, who: who || was.who, meter: meter || was.meter }; }
    if (!cards().length) $("cards").replaceChildren(...a.cards.map(build)); // always the same four: they stay, and are filled anew
    tell();
    void readEarlier();
  }
  /** Puts the page at this clock's time: for a new answer, and for a minute gone by without one. */
  function tell() {
    const wasNow = hand && hand.t === now;
    now = Math.max(answer.at, Date.now());
    const last = furthest(now, oldest), focused = document.activeElement === $("to-now");
    if (weeks > last) weeks = last; // stepped on before it was known where the readings begin
    ({ from, to, days } = windowAt(now, weeks));
    end = weeks ? Math.min(to, now) : to;
    ({ got, open } = strip(held, answer.at - 4 * DAY, weeks ? from : Infinity));
    if (open !== null && open <= oldest) open = null; // nothing was ever read before it
    drawn = new Map();
    $("to-now").hidden = !weeks;
    if (focused && !weeks) $("earlier").focus({ preventScroll: true }); // its own button has gone
    $("later").setAttribute("aria-disabled", String(!weeks));
    $("earlier").setAttribute("aria-disabled", String(from <= oldest));
    if (weeks || $("shown").textContent) put($("shown"), weeks ? daysSaid() : "Now");
    ruler();
    cards().forEach(fill);
    if (hand) setHand(clamp(wasNow ? now : hand.t), hand.p);
    if (!answer.blank) stamp($("updated").classList.contains("stale") || Date.now() - answer.at > LATE);
  }
  /** "Updated 17:00", with the clock mark when the numbers on screen could not be renewed. */
  function stamp(late) {
    const u = $("updated"), words = answer.blank ? (late ? "No reading" : "Reading…") : "Updated " + clock(answer.at, now);
    u.classList.toggle("stale", late);
    u.innerHTML = (late ? ICON.clock : "") + esc(words);
  }
  /** Reads once. True while the server works on a newer answer than the one it gave. */
  async function get(force, mine) {
    const r = await fetch("/api/limits", { cache: "no-store", signal: AbortSignal.timeout(20e3), headers: force ? { "X-Tokenlayer-Refresh": "1" } : {} });
    if (!r.ok) throw Error("HTTP " + r.status);
    const a = usable(await r.json()) || bad();
    // A late answer changes nothing: not when something was asked after it, and not when it is from before what is drawn.
    if (mine !== turn || (!answer.blank && a.at < answer.at)) return false;
    show(a);
    stamp(false);
    try {
      const other = kept(); // another tab may have kept a newer one
      if (!other || other.at <= a.at) localStorage.setItem(KEPT, JSON.stringify(a));
    } catch { /* A full or blocked store only costs the next page its head start. */ }
    return r.headers.get("X-Tokenlayer-Pending") === "1";
  }
  // The server hands out its last answer at once, however old, and works out the next one behind it: come back for that one.
  const LATE = 5 * 60e3, AGAIN = [400, 800, 1500, 2500, 4000];
  let turn = 0, asked = 0, running = false, asking = Promise.resolve();
  function ask(force) { return asking = asks(force); }
  /** A hidden page asks for nothing: not at its first load, and not between two tries. */
  async function asks(force) {
    if (document.hidden) return;
    const mine = ++turn;
    asked = Date.now();
    running = true;
    let failed = false;
    try {
      let more = await get(force, mine);
      for (const ms of AGAIN) {
        if (!more || mine !== turn) break;
        await new Promise((r) => setTimeout(r, ms));
        if (mine !== turn || document.hidden) break;
        more = await get(false, mine);
      }
    } catch { failed = true; }
    if (mine !== turn) return;
    running = false;
    if (failed && answer.blank) show(blank(Date.now(), null));
    stamp(failed || answer.blank || Date.now() - answer.at > LATE);
  }
  let fetching = false, reread = 0; // `reread`: when the cards were last asked for because earlier days were of another meter
  /** A stretch in which a limit could not be read, though a newer answer than the one it was asked under may know more. Once a minute. */
  const lacks = (s) => answer.at > s.under && Date.now() - s.asked >= 55e3 && Object.values(s.cards).some((c) => Object.values(c).some((l) => !l.past));
  /** The stretches to keep good: those on the page. With no reading in the store none can be shown, and the one that said so
   * is asked again in their place, or Earlier stayed off for good. */
  const looked = () => oldest === Infinity ? held : got.map(({ s }) => s);
  /** The next stretch to ask for, by where it ends: what the shown days still miss, else one of them that is wanted anew, lacks a limit or is too old. */
  function nextEarlier() {
    if (open !== null && !tried.has(askUpTo(open))) return askUpTo(open);
    const old = looked().find((s) => !tried.has(s.before) && (again.has(s.before) || lacks(s) || Date.now() - s.read >= goodFor(s, Date.now())));
    return old ? old.before : null;
  }
  /** Reads what `nextEarlier` names, one stretch after the other. One that failed is asked for again with the next minute,
   * step or Refresh. What was read stays drawn until its new answer is there, so the same days are there at once the next time. */
  async function readEarlier() {
    if (fetching || document.hidden) return;
    fetching = true;
    tried.clear();
    for (let before = nextEarlier(); before !== null; before = nextEarlier()) {
      const mine = onWay = new AbortController(), missing = open !== null && askUpTo(open) === before, forced = again.delete(before);
      const mark = { asked: Date.now(), under: answer.at }, old = held.find((x) => x.before === before);
      if (old) old.asked = mark.asked;
      let s = null;
      try {
        const r = await fetch("/api/limits?before=" + before, { cache: "no-store", signal: AbortSignal.any([mine.signal, AbortSignal.timeout(20e3)]),
          headers: forced ? { "X-Tokenlayer-Refresh": "1" } : {} });
        if (r.ok) s = usableEarlier(await r.json(), before);
      } catch { /* said below */ }
      if (mine.signal.aborted) continue; // it was for other accounts
      if (s && !sameMeter(pools, s)) {
        // The server reads another meter than the cards show. The whole stretch goes, the cards are read once, and the stretch
        // is asked for again under what they show then. Within a minute of that it only counts as one that failed.
        s = null;
        if (Math.abs(Date.now() - reread) >= 55e3) {
          reread = Date.now();
          if (forced) again.add(before);
          await Promise.race([running ? asking : ask(false), new Promise((gone) => mine.signal.addEventListener("abort", gone, { once: true }))]);
          continue;
        }
      }
      if (s) {
        held = [...held.filter((x) => x.before !== before), { ...s, ...mark, read: Date.now() }];
        oldest = s.oldest ?? Infinity;
      } else {
        tried.add(before);
        if (forced) again.add(before);
      }
      if (missing) failed = !s;
      tell();
    }
    onWay = null;
    fetching = false;
  }
  /** Shows the days `n` weeks before today's, on all cards at once. They come from the side they lie on; by keyboard they are just there, even in the middle of a slide. */
  function go(n, e) {
    const side = n > weeks ? -16 : 16;
    weeks = n;
    failed = false;
    tried.clear();
    tell();
    for (const x of $("days").getAnimations()) x.cancel(); // the ruler stays from draw to draw; the lines are new each time
    if (e.detail && !calm()) for (const x of [$("days"), ...document.querySelectorAll(".plot .data")])
      x.animate([{ opacity: 0.25, transform: `translateX(${side}px)` }, { opacity: 1, transform: "none" }], { duration: 180, easing: "cubic-bezier(0.23, 1, 0.32, 1)" });
    void readEarlier();
  }
  const steps = (id, to) => $(id).addEventListener("click", (e) => { if ($(id).getAttribute("aria-disabled") !== "true") go(to(), e); });
  steps("earlier", () => weeks + 1);
  steps("later", () => weeks - 1);
  steps("to-now", () => 0);
  const busy = (on) => $("refresh-now").setAttribute("aria-busy", String(on));
  let refreshing = false;
  /** One Refresh for everything: agy is asked too, and the cards are read again once it has answered. */
  async function refresh() {
    if (refreshing) return;
    busy(refreshing = true);
    for (const s of looked()) again.add(s.before);
    void readEarlier();
    const agy = post("/api/refresh", { provider: "antigravity" }, AbortSignal.timeout(75e3)).then((r) => r.ok, () => false);
    await ask(true);
    if (await agy) await ask(true);
    busy(refreshing = false);
  }
  /** The page's minute: its clock moves on, whether or not an answer comes. */
  const minute = () => {
    if (document.hidden) return;
    tell();
    void readEarlier();
    if (!running && Date.now() - asked >= 55e3) void ask(false);
  };
  /** Looked at again: the clock is put right, and an answer older than 15 seconds is asked for anew at once. */
  const back = () => {
    tell();
    void readEarlier();
    if (!running && (answer.blank || Date.now() - answer.at > 15e3)) void ask(false);
  };
  /** The answer of the last visit, unless it is older than the line is long or from a clock that was wrong. */
  function kept() {
    try {
      const a = usable(JSON.parse(localStorage.getItem(KEPT))), age = a && Date.now() - a.at;
      if (a && age < 4 * DAY && age > -LATE) return a;
      localStorage.removeItem(KEPT);
    } catch { /* No store: the page starts without one. */ }
    return null;
  }

  show(kept() || blank(Date.now()));
  stamp(false);
  $("refresh-now").addEventListener("click", refresh);
  let width = $("limits").clientWidth;
  new ResizeObserver(() => {
    const w = $("limits").clientWidth;
    if (w === width) return;
    width = w;
    ruler();
    for (const el of cards()) draw(el, cardOf(el), shownOf(cardOf(el)));
    if (hand) setHand(hand.t, hand.p);
  }).observe($("limits"));
  setInterval(minute, 60e3);
  document.addEventListener("visibilitychange", () => { if (document.hidden) shut(document); else back(); });
  root.addEventListener("pagehide", () => shut(document));
  root.addEventListener("pageshow", (e) => { if (e.persisted) back(); });
  busy(true);
  void ask(false).then(() => busy(refreshing));
})(globalThis);
