// Spend by project: draws GET /api/spend-page, one card with the total and its bars, one with the projects. The server
// does all the counting and pricing (src/spend/answer.ts). What is not known is said in words, never drawn or read as 0.
// A click narrows the page: to a project, out of the answer that is here, or to a day, whose 24 hours are an answer of their own.
// Every range, every earlier week and every day has its own answer here, read into a checked copy (usable) before anything on the page
// or in the browser's store changes. Both cards stay from draw to draw and have their handlers from the start.
(function tokenlayerSpend(root) {
  "use strict";
  const DAY = 864e5, LATE = 5 * 60e3;
  const BARS = { week: "day", "30d": "day", "90d": "week", all: "month" };
  /** The three ways to split, each part with its name, from the foot of a bar up. Its colour is its class, k-…, in app.css. */
  const SPLITS = {
    agent: [["claude", "Claude"], ["codex", "Codex"], ["antigravity", "Antigravity"], ["other", "Other"]],
    location: [["t3", "In T3"], ["t3-or-sdk", "T3 or Agent SDK"], ["terminal", "Terminal"], ["desktop", "Desktop app"], ["headless", "Headless"], ["cloud", "Cloud"], ["unknown", "Unknown"]],
    model: [["opus", "Opus"], ["gpt", "GPT"], ["sonnet", "Sonnet"], ["haiku", "Haiku"], ["fable", "Fable"], ["other", "Unknown models"]],
  };
  const MANY = { agent: "agents", location: "places", model: "models" };
  const NAMES = { "(other)": "Other folders", "(no folder recorded)": "No folder recorded", "(no session id)": "No session id" };
  const MACS = { m1: "the M1", m4: "the M4" };
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
  const fmt = (o, timeZone = "UTC") => { const f = new Intl.DateTimeFormat("en-GB", { timeZone, hourCycle: "h23", ...o }); return (t) => f.format(t); };

  // ---------- days: plain dates, as the server says them. Noon in UTC is that same date in Israel, also when the clocks change. ----------
  const noon = (day) => Date.parse(day + "T12:00:00Z"), iso = (t) => new Date(t).toISOString().slice(0, 10), plus = (day, n) => iso(noon(day) + n * DAY);
  const wd = fmt({ weekday: "short" }), dn = fmt({ day: "numeric" }), month = fmt({ month: "long" }), mon = (t) => month(t).slice(0, 3); // "Sep", where en-GB's own short form is "Sept"
  const mondayOf = (day) => plus(day, -((new Date(noon(day)).getUTCDay() + 6) % 7)), dm = (day) => `${dn(noon(day))} ${mon(noon(day))}`;
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem", year: "numeric", month: "2-digit", day: "2-digit" });
  const today = (t) => parts.format(t);
  /** When a day begins in Israel: 22:00 UTC the evening before, or 21:00 in summer. The clocks never change at midnight there. */
  const midnight = (day) => { const t = Date.parse(day + "T00:00:00Z") - 3 * 36e5; return today(t) === day ? t : t + 36e5; };
  const hm = fmt({ hour: "2-digit", minute: "2-digit" }, "Asia/Jerusalem");
  /** "16:09" today, "Tue 16:09" this week; six days or more away the date comes with it. */
  const clock = (t, now) => today(t) === today(now) ? hm(t) : `${wd(noon(today(t)))} ${Math.abs(t - now) > 6 * DAY ? dm(today(t)) + ", " : ""}${hm(t)}`;

  // ---------- numbers ----------
  const tokParts = (n) => n / 1e6 >= 999.5 ? [(n / 1e6 / 1e3).toFixed(n >= 9.95e10 ? 0 : 1), "B"] : n >= 9.995e5 ? [(n / 1e6).toFixed(n < 9.95e6 ? 1 : 0), "M"] : n >= 1e3 ? [String(Math.round(n / 1e3)), "K"] : [String(Math.round(n)), ""];
  const tok = (n) => tokParts(n).join(" ").trim();
  /** Dollars of something that used tokens. "+": some of them have no price, so it is more than this. */
  const usd = (cost, unpriced) => cost === null ? "no price" : (cost < 1 ? "<$1" : "$" + Math.round(cost).toLocaleString("en-US")) + (unpriced ? "+" : "");
  const share = (n, all) => { const p = n / all * 100; return p >= 99.5 && n < all ? ">99%" : p < 1 ? "<1%" : Math.round(p) + "%"; };
  /** The scale's top: the next round number. */
  function nice(v) {
    const p = 10 ** Math.floor(Math.log10(Math.max(1, v)));
    return p * [1, 1.2, 1.5, 2, 3, 4, 5, 6, 8, 10].find((x) => x * p >= v * 0.999);
  }
  const sum = (list, of) => list.reduce((n, x) => n + of(x), 0);

  // ---------- an answer, checked ----------
  const bad = () => { throw TypeError("unusable answer"); };
  const isDay = (v) => typeof v === "string" && /^\d{4}-\d\d-\d\d$/.test(v) && Number.isFinite(noon(v)) && iso(noon(v)) === v;
  /** The hours of a day as the answer names them, by the clock in Israel: the date, a T and "09:00". */
  const hoursOf = (day) => Array.from({ length: 24 }, (_, h) => `${day}T${String(h).padStart(2, "0")}:00`);
  const day = (v) => isDay(v) ? v : bad(), count = (v) => Number.isFinite(v) && v >= 0 ? v : bad(), text = (v) => typeof v === "string" ? v : bad();
  const flag = (v) => typeof v === "boolean" ? v : bad(), time = (v) => Number.isFinite(v) && v > 0 ? v : bad();
  const money = (m) => ({ tokens: count(m.tokens), cost: m.cost === null ? null : count(m.cost), unpriced_tokens: count(m.unpriced_tokens) });
  /** Only parts this page has a name for; any other is said to be unknown, so no word of the answer becomes a class. */
  function split(o, by) {
    const out = {}, known = SPLITS[by].map(([k]) => k), rest = known[known.length - 1];
    for (const [k, n] of Object.entries(o)) { const key = known.includes(k) ? k : rest; out[key] = (out[key] ?? 0) + count(n); }
    return out;
  }
  /** Every way to split one number adds up to that number, or the answer is a broken one. */
  const whole = (x, ...ways) => { for (const way of ways) if (sum(Object.values(way), Number) !== x.tokens) bad(); return x; };
  // Model ids are any words at all, "__proto__" too: no prototype.
  const ids = (o) => { const out = Object.create(null); for (const [k, n] of Object.entries(o)) out[k] = count(n); return out; };
  /** A project's smallest parts, and its models' prices. However they are split they make its row, or the answer is a broken one. */
  function inside(r, row, bars, family) {
    const named = (v, by) => Object.keys(split({ [text(v)]: 0 }, by))[0];
    const costs = r.costs.map(([id, cost]) => [text(id), cost === null ? null : count(cost)]), price = new Map(costs);
    const parts = r.parts.map((p) => ({ agent: named(p.agent, "agent"), location: named(p.location, "location"), model: text(p.model), bars: p.bars.map(([i, n]) => [Number.isInteger(i) && i >= 0 && i < bars ? i : bad(), count(n)]) }));
    const sums = { agents: {}, locations: {}, families: {} };
    let unpriced = 0;
    for (const p of parts) {
      const n = sum(p.bars, ([, x]) => x);
      if (!price.has(p.model)) bad();
      if (price.get(p.model) === null) unpriced += n;
      for (const [way, k] of [["agents", p.agent], ["locations", p.location], ["families", family(p.model)]]) sums[way][k] = (sums[way][k] ?? 0) + n;
    }
    for (const way of Object.keys(sums)) for (const k of Object.keys({ ...sums[way], ...row[way] })) if ((sums[way][k] ?? 0) !== (row[way][k] ?? 0)) bad();
    if (unpriced !== row.unpriced_tokens) bad();
    return { ...row, costs, parts };
  }
  /** Whether a usable answer is all of this day: its hours, or without them one bar of that day with the day's whole total. */
  const ofDay = (a, day) => a.from === day && a.to === day && (a.bucket === "hour" || a.bucket === "day" && a.periods.length === 1 && a.periods[0].start === day && a.periods[0].tokens === a.total.tokens);
  /** A copy of the answer with only what this page draws; null when any of it is missing or not a value it can have, so a
   * half answer never reaches the page. */
  function usable(a) {
    try {
      const models = a.models.map((m) => ({ key: text(m.key), family: SPLITS.model.some(([k]) => k === m.family) ? m.family : "other", ...money(m) }));
      const hourly = a.bucket === "hour", hours = hourly ? hoursOf(a.from) : [], start = hourly ? (v) => hours.includes(v) ? v : bad() : day;
      const periods = a.periods.map((p) => ({ start: start(p.start), end: start(p.end), from: start(p.from), in_progress: flag(p.in_progress), before_records: flag(p.before_records), future: flag(p.future),
        tokens: count(p.tokens), uncovered: p.uncovered.filter((k) => SPLITS.agent.some(([x]) => x === k)), agents: split(p.agents, "agent"), locations: split(p.locations, "location"), models: ids(p.models) }));
      const families = new Map(models.map((m) => [m.key, m.family])), family = (id) => families.get(id) ?? "other";
      const rows = a.rows.map((r) => inside(r, { project: text(r.project), ...money(r), agents: split(r.agents, "agent"), locations: split(r.locations, "location"), families: split(r.families, "model") }, periods.length, family));
      for (const p of periods) whole(p, p.agents, p.locations, p.models);
      for (const r of rows) whole(r, r.agents, r.locations, r.families);
      if (!periods.length || periods.length > 1000 || periods.some((p, i) => i && p.start <= periods[i - 1].start) || !hourly && !Object.values(BARS).includes(a.bucket)) bad();
      // A day is its 24 hours, all of them, and in each hour the projects make the bar.
      if (hourly && (periods.length !== 24 || a.to !== a.from || sum(periods, (p) => p.tokens) !== a.total.tokens)) bad();
      if (hourly) {
        const made = Array(24).fill(0);
        for (const r of rows) for (const p of r.parts) for (const [i, n] of p.bars) made[i] += n;
        if (periods.some((p, i) => p.tokens !== made[i])) bad();
      }
      return { at: time(a.at), from: day(a.from), to: day(a.to), bucket: a.bucket, hourly_days: (a.hourly_days ?? []).map(day), first_day: a.first_day === null ? null : day(a.first_day),
        late: a.late.map((l) => ({ mac: Object.hasOwn(MACS, l.mac) ? l.mac : bad(), heard: l.heard === null ? null : time(l.heard) })),
        unchanged: a.unchanged === null ? null : time(a.unchanged), total: money(a.total), models, periods, rows,
        prices: a.prices.map((p) => ({ vendor: text(p.vendor), url: /^https:\/\//.test(p.url) ? p.url : bad(), checked: day(p.checked) })) };
    } catch { return null; }
  }
  /** The answer narrowed to what was chosen: its total, its bars and its models are then that project's alone, and its list
   * stays whole. Nothing chosen: the answer itself. Each filter is one field, so another one can stand beside this. */
  function scope(a, { project }) {
    if (project === null) return a;
    const row = a.rows.find((r) => r.project === project), add = (o, k, n) => { o[k] = (o[k] ?? 0) + n; };
    const periods = a.periods.map((p) => ({ ...p, tokens: 0, agents: {}, locations: {}, models: Object.create(null) }));
    const tokens = new Map(), families = new Map(a.models.map((m) => [m.key, m.family]));
    for (const p of row ? row.parts : []) for (const [i, n] of p.bars) {
      const bar = periods[i];
      bar.tokens += n;
      add(bar.agents, p.agent, n); add(bar.locations, p.location, n); add(bar.models, p.model, n);
      tokens.set(p.model, (tokens.get(p.model) ?? 0) + n);
    }
    const models = (row ? row.costs : []).map(([key, cost]) => { const n = tokens.get(key) ?? 0; return { key, family: families.get(key) ?? "other", tokens: n, cost, unpriced_tokens: cost === null ? n : 0 }; });
    const total = row ? { tokens: row.tokens, cost: row.cost, unpriced_tokens: row.unpriced_tokens } : { tokens: 0, cost: null, unpriced_tokens: 0 };
    return { ...a, project, total, models, periods };
  }
  /** The bars of a range nothing is known of yet, where its days are certain. */
  function empty(span, week, now) {
    const from = week ?? (span === "week" ? mondayOf(now) : span === "30d" ? plus(now, -29) : null);
    return Array.from({ length: from ? span === "week" ? 7 : 30 : 0 }, (_, i) => {
      const start = plus(from, i);
      return { start, end: start, from: start, in_progress: start === now, future: start > now, before_records: false, tokens: 0, uncovered: [], unread: true };
    });
  }

  // ---------- words ----------
  /** The parts of a bar or a project, in the order they are drawn: [key, name, tokens]. */
  function split3(x, by, family) {
    let of = by === "agent" ? x.agents : by === "location" ? x.locations : x.families;
    if (!of) { of = {}; for (const [id, n] of Object.entries(x.models ?? {})) { const f = family(id); of[f] = (of[f] ?? 0) + n; } }
    return SPLITS[by].map(([k, name]) => [k, name, of[k] ?? 0]).filter(([, , n]) => n > 0);
  }
  const modelName = (id) => id ? id.replace(/-20\d{6}$/, "") : "No model recorded";
  const projectName = (p) => Object.hasOwn(NAMES, p) ? NAMES[p] : p;
  function title(span, week, a, now) {
    if (span === "30d") return "Last 30 days";
    if (span === "90d") return "Last 90 days";
    if (span === "all") return a?.first_day ? `Since ${dm(a.first_day)}${a.first_day.slice(0, 4) === now.slice(0, 4) ? "" : " " + a.first_day.slice(0, 4)}` : "All";
    return !week ? "This week" : week === plus(mondayOf(now), -7) ? "Last week" : days(week, plus(week, 6), now);
  }
  /** "14 to 20 Dec", "28 Dec to 3 Jan"; with its year when that is not this one. */
  const days = (from, to, now) => `${from.slice(0, 7) === to.slice(0, 7) ? dn(noon(from)) : dm(from)} to ${dm(to)}${to.slice(0, 4) === now.slice(0, 4) ? "" : " " + to.slice(0, 4)}`;
  /** One day by its name, "Thu 31 Dec"; with its year when it is long ago. */
  const date = (day, now) => `${wd(noon(day))} ${dm(day)}${noon(now) - noon(day) > 300 * DAY ? " " + day.slice(0, 4) : ""}`;
  /** The days of one bar, or its hour. `plain`: the week on the page is this one, so the weekday and the date say it. */
  function said(p, bucket, plain) {
    const so = p.in_progress ? " so far" : "";
    if (bucket === "hour") return `${p.start.slice(11)} to ${p.in_progress ? "now" : String(Number(p.start.slice(11, 13)) + 1).padStart(2, "0") + ":00"}`;
    if (bucket === "day") return `${wd(noon(p.start))} ${plain ? dn(noon(p.start)) : dm(p.start)}${so}`;
    if (bucket === "week") return p.in_progress ? `${dm(p.from)} to now` : days(p.from, p.end, p.end);
    return `${month(noon(p.start))} ${p.start.slice(0, 4)}${so}${p.from > p.start ? `, from ${dn(noon(p.from))} ${mon(noon(p.from))}` : ""}`;
  }
  /** Why a bar has no height, or "" when it has one. */
  const without = (p) => p.unread ? "Not read" : p.future ? "Still to come" : p.before_records ? "Before the first record" : p.tokens ? "" : "No tokens recorded";
  /** The one line of doubt under the money: a Mac that has not been heard of, or numbers that have stopped moving. */
  function doubt(a, now) {
    if (a.late.length) return "No word from " + a.late.map((l) => `${MACS[l.mac]} ${l.heard === null ? "in the last 30 days" : "since " + clock(l.heard, now)}`).join(", or from ");
    return a.unchanged ? `No change to these numbers since ${clock(a.unchanged, now)}` : "";
  }
  /** What the first card says of a range: its big number with the words after it, and the money line ("" for none). */
  function facts(a, failed) {
    if (!a) return { big: failed ? "No reading" : "", unit: "", none: true, cost: "" };
    if (!a.first_day || a.to < a.first_day) return { big: "No record", unit: "", none: true, cost: "", note: a.first_day ? `The first one is of ${dm(a.first_day)} ${a.first_day.slice(0, 4)}` : "" };
    if (!a.total.tokens && a.project !== undefined) return { big: "", unit: "", none: true, cost: "" }; // a project without tokens: the chart says so
    if (!a.total.tokens) return a.late.length || a.periods.some((p) => p.uncovered.length) ? { big: "None recorded", unit: "", none: true, cost: "" } : { big: "0", unit: "tokens", cost: "" };
    return { big: tok(a.total.tokens), unit: "tokens", cost: a.total.cost === null ? "No price yet" : `${usd(a.total.cost, a.total.unpriced_tokens)} at API prices` };
  }
  /** The list as it stands, and `rest`, the projects behind "Show … smaller". On the page from the start are those with a
   * hundredth of the total, at least 8, at most 25. Tokens without a project of their own always stand, below the projects.
   * `stay`: one that stands too, however small it is. */
  function arrange(a, all, stay = null) {
    const none = (r) => Object.hasOwn(NAMES, r.project), real = a.rows.filter((r) => !none(r));
    const n = Math.min(25, Math.max(8, real.filter((r) => r.tokens >= a.total.tokens / 100).length));
    const held = (r, i) => i >= n && r.project !== stay;
    return { rows: [...all ? real : real.filter((r, i) => !held(r, i)), ...a.rows.filter(none)], rest: real.filter(held) };
  }
  /** Whether the numbers are from before: a question for new ones failed, they are minutes old, or their "today" is yesterday.
   * `day`: one day is shown; read before its midnight and looked at after it, it lacks its end. */
  const stale = (a, week, failed, now, day = null) => !!failed || !!a && (day !== null ? a.at < midnight(plus(day, 1)) && (now - a.at > LATE || now >= midnight(plus(day, 1))) : !week && (now - a.at > LATE || a.to !== today(now)));
  /** How long an answer is good for, from when it was asked for: a minute, or not at all once its last day is not today any
   * more; a closed week, or a closed day, as long as the server has it (src/limits/earlier.ts), whose days settle three days
   * after its end. The hours of a closed day that has none yet may still come. */
  function goodFor(e, week, now, day = null) {
    if (day === null && !week) return e.a && e.a.to !== today(now) ? 0 : 55e3;
    const end = midnight(day !== null ? plus(day, 1) : plus(week, 7));
    if (e.failed || !e.a || now < end) return 55e3;
    if (day !== null && e.a.at < end) return 0;
    return day !== null && e.a.bucket !== "hour" ? 55e3 : now - end < 3 * DAY ? 10 * 60e3 : DAY;
  }
  root.TLSpend = { usable, ofDay, scope, empty, tok, usd, share, nice, today, mondayOf, plus, clock, title, date, said, without, doubt, facts, arrange, stale, goodFor, split3 };
  if (typeof document === "undefined" || !document.getElementById?.("projects")) return;

  // ---------- the page ----------
  const $ = (id) => document.getElementById(id);
  const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
  const ICON = {
    warn: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M8 2.2 14.5 13.5h-13z"/><path d="M8 6.5v3.2M8 11.6v.1" stroke-linecap="round"/></svg>',
    clock: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 4.6V8l2.2 1.4"/></svg>',
    back: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3.5 5.5 8l4.5 4.5"/></svg>',
    open: '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m3.5 6 4.5 4.5L12.5 6"/></svg>',
  };
  const put = (node, words) => { if (node.textContent !== words) node.textContent = words; };
  /** Puts new markup in place only when it is new, so what the pointer or the focus is on stays. */
  const fill = (node, html) => { if (node.drawn !== html) { node.drawn = html; node.innerHTML = html; return true; } return false; };
  $("cards").innerHTML = `<article class="card pool" id="card-total" aria-labelledby="h-total"><div class="facts"><div class="title"><h2 id="h-total"></h2><button type="button" class="whole" id="whole" hidden>${ICON.back}All projects</button></div>
<p class="left"><b id="big"></b><span id="unit"></span><span id="when" hidden></span></p>
<p class="note"><button type="button" class="accts" id="money" aria-expanded="false" aria-controls="prices" hidden><span></span>${ICON.open}</button><span id="note"></span></p>
<div class="pop" id="prices" role="group" aria-label="Tokens and price of each model"><div class="models"></div><p></p></div>
<p class="note warn" id="doubt" hidden>${ICON.warn}<span></span></p>
<div class="seg" role="group" aria-label="Split by" id="by"><button type="button" data-by="agent">Agent</button><button type="button" data-by="location">Where</button><button type="button" data-by="model">Model</button></div></div>
<div class="chartcol"><ul class="key" id="key" aria-label="Parts of the total"></ul>
<div class="plot" id="plot" tabindex="0" role="slider" aria-label="Tokens over time" aria-valuemin="0"><svg aria-hidden="true"></svg></div></div></article>
<section class="card projects" id="rows" aria-label="Projects"><div id="list" role="listbox" aria-label="Projects, most tokens first" tabindex="0"></div>
<button type="button" class="more" id="more" aria-expanded="false" aria-controls="list" hidden><span></span> <span class="quiet"></span></button><div class="val" id="row-val" hidden></div></section>`;
  const box = $("projects"), plot = $("plot"), list = $("list"), rowVal = $("row-val");

  let skew = 0; // how far this device's clock is off, when that is minutes
  const now = () => Date.now() + skew, thisMonday = () => mondayOf(today(now()));
  /** What stands on the page: a range that ends today, or (`week`, its Monday) one closed week. `by`: how it is split. */
  let span = "week", week = null, by = "agent", all = false;
  /** What the page is narrowed to: a project, by its name in the answer, and a day; each or null. `order`: those that are
   * chosen, the last one last, as the address has them. Escape and the way back undo that one first. */
  const chosen = { project: null, day: null }, SPLIT = { app: "agent", location: "location", model: "model" };
  function readAddress() {
    const q = new URLSearchParams(location.search), asks = q.get("spend") ?? q.get("span"), split = q.get("by");
    span = Object.hasOwn(BARS, asks) ? asks : "week";
    week = asks === "lastweek" ? plus(thisMonday(), -7) : null;
    by = Object.hasOwn(SPLIT, split) ? SPLIT[split] : "agent";
    chosen.project = q.get("project");
    const d = q.get("day");
    // What is no day, or still to come, is not asked for. This device's clock can be a day behind: the day after its own one is the server's to refuse.
    chosen.day = isDay(d) && d.startsWith("20") && d <= plus(today(now()), 1) ? d : null;
    order = [...new Set(q.keys())].filter((k) => Object.hasOwn(chosen, k) && chosen[k] !== null);
  }
  let order = [];
  function set(k, v) {
    if (v === null || k === "project" || chosen.day === null) order = order.filter((x) => x !== k); // the next day is the same choice
    chosen[k] = v;
    if (v !== null && !order.includes(k)) order.push(k);
  }
  readAddress();
  /** A day whose answer is on its way, with what happens once it is here; until then the page stays as it is. `lost`: one that did not come. */
  let want = null, lost = null;
  const dayKey = (d) => "day=" + d, rangeKey = () => week ?? span, key = () => chosen.day !== null ? dayKey(chosen.day) : rangeKey();
  /** Of each range and week: `a`, its last good answer; `failed`, whether the last question got no new one; and its questions. */
  const held = new Map();
  const of = (k) => { if (!held.has(k)) held.set(k, { a: null, failed: false, turn: 0, asked: 0, running: false }); return held.get(k); };
  /** The answer on the page. Last Monday's "week" is not this week any more. */
  const shown = () => { const { a } = of(key()); return a && key() === "week" && a.from !== thisMonday() ? null : a; };

  /** Whether an answer here has this project, or had it when it was shown alone: one without tokens in the days on the page is
   * still a project, also when a new week has replaced the only answer with it. */
  const met = new Set();
  const known = (name) => met.has(name) || [...held.values()].some(({ a }) => a?.rows.some((r) => r.project === name)) && !!met.add(name);
  /** Whether the range behind the day has its answer of now. A copy kept from before may be older than a project. */
  const rangeRead = () => { const e = of(rangeKey()); return !!e.a && e.asked > 0 && !e.running && !e.failed && (rangeKey() !== "week" || e.a.from === thisMonday()); };
  /** Whether enough is read to say that a name is nobody's. A day alone is not: a project can rest for a day. */
  const judged = () => !!shown() && (chosen.day === null || rangeRead());
  /** The project the page shows alone, or null for all. A name from the address counts once an answer knows it. */
  const project = () => chosen.project !== null && (known(chosen.project) || !judged()) ? chosen.project : null;
  /** The range in words, as the title says it and the way back to it. */
  const range = () => title(span, week, of(rangeKey()).a ?? shown(), today(now()));
  /** What the first card draws: the shown answer, narrowed to what was chosen. */
  let view = null;

  // ---------- the bars ----------
  const TOP = 24, FOOT = 8, pen = document.createElement("canvas").getContext("2d"); // the pen only measures words
  let bars = [], bucket = "day", family = () => "other";
  /** The parts of the whole range, most tokens first: [key, name, tokens]. The legend's order, and that of every list of parts. */
  let ranked = [], overall = []; // `overall`: those of all projects, in whose order every project of the list is read
  const inOrder = (list, order = ranked) => { const rank = ([k]) => order.findIndex(([x]) => x === k); return list.sort((x, y) => rank(x) - rank(y)); };
  /** Where each bar stands, by its start: its middle, its width and its height. After a choice they go to their new places from where they are, also from the middle of a move. */
  let places = new Map(), slide = null, scaled = ""; // `scaled`: the words of the scale beside them
  const SLIDE = 200;
  /** How much of the move is still to come, from 1 to 0: fast at first, as every motion here. */
  const left = () => slide?.key === key() ? (1 - Math.min(1, (performance.now() - slide.at) / SLIDE)) ** 3 : 0;
  function place(start, to) {
    const part = left(), from = part && (slide.from.get(start) ?? { ...to, tall: 0 }), at = (k) => to[k] + (from[k] - to[k]) * part;
    return part ? { mid: at("mid"), wide: at("wide"), tall: at("tall") } : to;
  }
  /** A day's bar cut into its hours, side by side and each as high as it. And the way back: that day's bar goes from its highest
   * hour to its own height; the others stand at theirs from the start, and come in as with a step. */
  function apart(day) {
    const bar = places.get(day), step = bar && bar.wide / 24;
    return new Map(bar ? hoursOf(day).map((start, i) => [start, { mid: bar.mid - bar.wide / 2 + (i + 0.5) * step, wide: step, tall: bar.tall }]) : []);
  }
  function together(day, hours) {
    return new Map([...places].map(([start, p]) => [start, start === day ? { ...p, tall: Math.max(0, ...[...hours.values()].map((h) => h.tall)) } : p]));
  }
  /** `back`: the day this is the way back from; the bars beside it come in. */
  function move(from, scale, back = null) {
    const mine = slide = { key: key(), from, scale, back, at: performance.now() };
    draw();
    requestAnimationFrame(function step() {
      if (slide !== mine) return; // another choice has taken over from here
      const over = performance.now() - mine.at >= SLIDE;
      if (over) slide = null;
      draw();
      if (!over) requestAnimationFrame(step);
    });
  }
  function geo() {
    const w = plot.clientWidth, h = plot.firstElementChild.clientHeight, x0 = parseFloat(getComputedStyle(plot).getPropertyValue("--gut")) || 0;
    return { w, h, x0, step: (w - x0) / Math.max(1, bars.length), base: h - FOOT };
  }
  /** One bar: its parts from the foot up, 2 px between them, the top one's corners round. */
  function stack(x, w, base, k, list) {
    const on = list.filter(([, , n]) => n * k >= 0.4);
    let y = base, s = "";
    if (!on.length) on.push([list[0][0], "", 0.8 / k]); // a day with a few tokens is not an empty day
    on.forEach(([part, , n], i) => {
      const h = n * k, gap = i && w > 8 ? h > 3 ? 2 : 1 : 0, tall = Math.max(0.8, h - gap), r = i === on.length - 1 ? Math.min(4, w / 3, tall) : 0, foot = y - gap;
      s += `<path class="part k-${part}" d="M${x.toFixed(2)} ${foot.toFixed(2)}v${-(tall - r).toFixed(2)}q0 ${-r} ${r} ${-r}h${(w - 2 * r).toFixed(2)}q${r} 0 ${r} ${r}v${(tall - r).toFixed(2)}z"/>`;
      y -= h;
    });
    return s;
  }
  function draw() {
    const a = view, g = geo(), stood = new Map(), font = getComputedStyle(plot), top = Math.max(0, ...bars.map((p) => p.tokens)), max = top && nice(top), k = max && (g.base - TOP) / max;
    const long = (words, weight, size = 13) => { pen.font = `${weight} ${size}px ${font.fontFamily}`; return pen.measureText(words).width; };
    let s = `<path class="grid" d="M${g.x0} ${TOP}H${g.w}"/><path class="edge" d="M${g.x0} ${g.base}H${g.w}"/>`, data = "", words = "";
    const band = (cls, from, n) => `<rect class="${cls}" x="${(g.x0 + from * g.step).toFixed(1)}" y="${TOP}" width="${(n * g.step).toFixed(1)}" height="${g.base - TOP}"/>`;
    const middle = (say, from, n) => { if (long(say, 400) + 16 < n * g.step) words += `<text class="soft" x="${(g.x0 + (from + n / 2) * g.step).toFixed(1)}" y="${(TOP + g.base) / 2 + 5}" text-anchor="middle">${say}</text>`; };
    if (!a) {
      const lost = of(key()).failed;
      // A moving band that is drawn anew goes on where it was (its delay is set below: the page allows no style in markup).
      data += `<rect class="wait${lost ? " still" : ""}" x="${g.x0}" y="${TOP}" width="${g.w - g.x0}" height="${g.base - TOP}"/>`;
      if (lost) middle("Could not be read", 0, Math.max(1, bars.length));
    } else {
      const before = bars.filter((p) => p.before_records).length, none = facts(a).big === "No record"; // the big number has said it
      if (before) data += band("unread", 0, before);
      if (before && !none) middle("Before the first record", 0, before);
      if (!top && !none && before < bars.length) middle("No tokens recorded", before, bars.length - before);
    }
    const hi = top ? bars.findIndex((p) => p.tokens === top) : -1, wide = Math.min(72, g.step * 0.62);
    // Every bar says its number where all of them fit, or else only the highest one does.
    const each = top > 0 && bars.every((p) => long(tok(p.tokens), 500) + 6 <= g.step);
    scaled = top ? tok(max).replace(".0", "") : "";
    if (top) {
      // Another scale comes in while the bars go to it.
      const scale = scaled, clear = !g.x0 && !each ? long(scale, 400, 12) + 10 : g.x0, seen = left() && slide.scale !== scale ? ` opacity="${(1 - left()).toFixed(2)}"` : "";
      if (g.x0) s += `<text class="y" x="${g.x0 - 9}" y="${TOP + 4}" text-anchor="end"${seen}>${scale}</text><text class="y" x="${g.x0 - 9}" y="${g.base + 4}" text-anchor="end">0</text>`;
      else if (!each) s += `<text class="y" x="0" y="${TOP - 6}"${seen}>${scale}</text>`; // no room beside the bars: its own line, at the left end
      bars.forEach((p, i) => {
        if (!p.tokens) return;
        const full = p.tokens * k, stands = place(p.start, { mid: g.x0 + (i + 0.5) * g.step, wide, tall: full }), { mid, tall } = stands, y = g.base - tall - 7;
        const part = left(), dim = part && slide.back && slide.back !== p.start ? ` opacity="${(1 - 0.75 * part).toFixed(2)}"` : "";
        stood.set(p.start, stands);
        data += `<g${dim}>${stack(mid - stands.wide / 2, stands.wide, g.base, k * tall / full, split3(p, by, family))}</g>`;
        if (!each && i !== hi) return;
        const n = tok(p.tokens), half = long(n, 500) / 2 + 1, x = Math.max((y < TOP + 12 ? clear : g.x0) + half, Math.min(g.w - half, mid));
        // Beside the scale's own line the highest hour would say the same number twice.
        if (bucket === "hour" && !each && !g.x0 && n.replace(".0", "") === scaled && x - half < long(scaled, 400, 12) + 48) return;
        words += `<text class="${i === hi ? "peak" : "soft"}"${dim} x="${x.toFixed(1)}" y="${y.toFixed(1)}" text-anchor="middle">${n}</text>`;
      });
    }
    places = stood;
    plot.firstElementChild.innerHTML = `${s}<g class="data">${data}${words}</g>`;
    for (const x of plot.querySelectorAll(".wait:not(.still)")) x.style.animationDelay = `-${Date.now() % 1800}ms`;
    plot.setAttribute("aria-valuemax", Math.max(0, bars.length - 1));
    if (hand === null) {
      const f = facts(a, of(key()).failed);
      plot.setAttribute("aria-valuenow", Math.max(0, bars.length - 1));
      plot.setAttribute("aria-valuetext", [$("h-total").textContent, project() !== null && (chosen.day === null ? range() : date(chosen.day, today(now()))), `${f.big} ${f.unit}`.trim() || (a ? "No tokens recorded" : "Reading"), hi >= 0 && (chosen.day === null || bars.length > 1) ? `most ${bucket === "hour" ? "from" : "on"} ${said(bars[hi], bucket, false)}: ${tok(top)}` : ""].filter(Boolean).join(", "));
    }
  }
  function ruler() {
    // Beside the facts the days stand above the card. Where the facts stand above the bars, the days go under the bars.
    const strip = $("days").parentNode, col = plot.parentNode;
    if (geo().x0) { if (strip.parentNode !== box) box.insertBefore(strip, $("cards")); } else if (strip.parentNode !== col) col.append(strip);
    const days = $("days"), w = days.clientWidth, step = w / Math.max(1, bars.length), weekly = bars.length === 7 && bucket === "day", small = weekly && step < 50;
    box.classList.toggle("tight", small);
    if (chosen.day !== null) return hours(days, step);
    const row = bars.map((p, i) => {
      const t = noon(p.start), d = document.createElement("span");
      if (bucket === "day" && !weekly && wd(t) !== "Mon" && !p.in_progress) return null;
      d.className = "d" + (p.in_progress ? " is-now" : "");
      d.innerHTML = weekly ? `${wd(t)}${small ? "<br>" : " "}${dn(t)}` : bucket === "month" ? mon(t) : dm(p.from);
      d.style.left = (i + 0.5) * step + "px";
      d.at = t;
      return d;
    }).filter(Boolean);
    days.replaceChildren(...row, $("at"));
    if (weekly) { if (week) root.TLMonths(row, [Infinity, Infinity], small); return; } // another week: its month, as on Usage limits
    // From today back, a day that would touch the one after it, or reach over an end, gives way: today's always stays. Weeks
    // and months keep one distance: every one of them is named, or every second, or third.
    const each = bucket === "day" ? 1 : Math.ceil((Math.max(0, ...row.map((d) => d.offsetWidth)) + 8) / step);
    const over = geo().x0 ? 14 : 0; // how far a day may reach over an end: under the bars, not at all
    let edge = Infinity;
    row.reverse().forEach((d, i) => {
      const half = d.offsetWidth / 2, px = i ? parseFloat(d.style.left) : Math.min(parseFloat(d.style.left), w + over - half);
      d.style.left = px + "px";
      if (i % each || px - half < -over || px + half > Math.min(w + over, edge - 8)) d.remove(); else edge = px - half;
    });
  }

  /** The hours of a day: all of them, or where 24 do not fit every sixth and the one that runs, to which a near one gives way.
   * A day without hours has its own name under its one bar. */
  function hours(days, step) {
    const row = bars.map((p, i) => {
      const d = document.createElement("span");
      d.className = "d" + (p.in_progress ? " is-now" : "");
      d.textContent = bucket === "hour" ? String(i) : `${wd(noon(p.start))} ${dn(noon(p.start))}`;
      d.style.left = (i + 0.5) * step + "px";
      return d;
    });
    days.replaceChildren(...row, $("at"));
    const wide = Math.max(0, ...row.map((d) => d.offsetWidth)) + 8, runs = bars.findIndex((p) => p.in_progress);
    if (wide > step) row.forEach((d, i) => { if (i !== runs && (i % 6 || runs >= 0 && Math.abs(i - runs) * step < wide)) d.remove(); });
  }

  // ---------- the hand: one bar, read on the chart and on the days ----------
  let hand = null, touch = null; // the start of the bar; the finger that came down first: its id, where, and the way it went
  let finger = false, keyed = false, down = null; // whether a finger, or the keyboard, has the hand; the bar that was being read when a press began
  /** Whether a bar can be opened: one day of a range, with its hours stored. */
  const opens = (p) => !!view && !!p && chosen.day === null && bucket === "day" && shown().hourly_days.includes(p.start);
  const clamp = (i) => Math.min(bars.length - 1, Math.max(0, i));
  const parted = (rows) => rows.length ? `<ul>${rows.map(([k, name, n, more = ""]) => `<li><i class="sw k-${k}"></i><span>${esc(name)}</span><b>${n}${more && ` <em>${more}</em>`}</b></li>`).join("")}</ul>` : "";
  function setHand(i) {
    const at = $("at"), was = hand, p = i === null ? null : bars[i];
    hand = p ? p.start : null;
    for (const x of plot.querySelectorAll(".val, .hand")) x.remove();
    at.hidden = !p;
    box.classList.toggle("reading", !!p);
    const open = opens(p);
    plot.classList.toggle("opens", open);
    const ds = [...$("days").querySelectorAll(".d")];
    if (!p) {
      ds.forEach((d) => d.classList.remove("under"));
      if (was) draw(); // its words for a screen reader are the chart's own again
      return;
    }
    const w = $("days").clientWidth, g = geo(), left = g.x0 + i * g.step;
    at.textContent = said(p, bucket, span === "week" && !week && chosen.day === null);
    const half = at.offsetWidth / 2, mid = Math.min(w - half, Math.max(half, (i + 0.5) / bars.length * w));
    at.style.left = mid + "px";
    // A day half under the label would read as another word.
    ds.map((d) => Math.abs(parseFloat(d.style.left) - mid) < half + d.offsetWidth / 2 + 2).forEach((on, n) => ds[n].classList.toggle("under", on));
    const why = without(p), miss = p.uncovered.filter((k) => !p.agents[k]).map((k) => SPLITS.agent.find(([x]) => x === k)[1]);
    const rows = why ? [] : inOrder(by === "model" ? Object.entries(p.models).sort((x, y) => y[1] - x[1]).slice(0, 6).map(([id, n]) => [family(id), modelName(id), tok(n)])
      : split3(p, by, family).map(([k, name, n]) => [k, name, tok(n)]));
    const more = by === "model" && !why ? Object.keys(p.models).length - rows.length : 0, notes = [more > 0 && `and ${more} more`, miss.length && `Not recorded yet: ${miss.join(", ")}`].filter(Boolean);
    const val = document.createElement("div"), band = document.createElement("div");
    val.className = "val";
    // A pointer shows by its shape that a day opens; a finger has none.
    val.innerHTML = esc(why || `${tok(p.tokens)} tokens`) + parted(rows) + [...notes, ...open && finger && !want ? ["Tap again for its hours"] : []].map((n) => `<small>${esc(n)}</small>`).join("");
    band.className = "hand band";
    band.style.width = g.step + "px";
    band.style.transform = `translateX(${left}px)`;
    plot.append(band, val);
    const bw = val.offsetWidth, right = left + g.step + 8;
    val.style.left = Math.max(0, right + bw > g.w ? left - 8 - bw : right) + "px";
    val.style.top = "4px";
    plot.setAttribute("aria-valuenow", i);
    plot.setAttribute("aria-valuetext", `${at.textContent}: ${[why || `${tok(p.tokens)} tokens`, ...rows.map(([, name, n]) => `${name} ${n}`), ...notes, ...open ? ["Enter shows its hours"] : []].join(", ")}`);
  }
  const read = (e) => {
    const was = finger, g = geo(), i = clamp(Math.floor((e.clientX - plot.getBoundingClientRect().left - g.x0) / g.step));
    finger = e.pointerType === "touch";
    keyed = false;
    if (bars[i] && (hand !== bars[i].start || was !== finger)) setHand(i);
  };
  // A finger opens it with a tap or by moving sideways. One that scrolls opens nothing, and closes what was open.
  const mine = (fn) => (e) => { if (e.pointerType === "touch" && touch && touch.id === e.pointerId) fn(e); }; // any other finger changes nothing
  const follow = mine((e) => {
    const dx = Math.abs(e.clientX - touch.x), dy = Math.abs(e.clientY - touch.y);
    touch.way ||= Math.max(dx, dy) <= 6 ? "" : dx > dy ? "side" : "scroll"; // the first way it goes is the one it keeps
    if (touch.way === "side") read(e);
  });
  /** Opens the day being read. */
  function enter(moving) {
    if (hand === null || !opens(bars.find((p) => p.start === hand))) return false;
    toDay(hand, moving);
    return true;
  }
  plot.addEventListener("pointerdown", (e) => {
    if (e.pointerType !== "touch") { read(e); down = e.button ? null : hand; return; }
    down = null;
    if (!touch || e.isPrimary) touch = { id: e.pointerId, x: e.clientX, y: e.clientY, way: "" };
  });
  plot.addEventListener("pointermove", (e) => { if (e.pointerType === "touch") follow(e); else read(e); });
  plot.addEventListener("click", () => { if (down !== null && down === hand) enter(true); down = null; }); // pressed and let go on one bar
  // A tap reads a bar, as ever; a tap on the bar that a finger is reading already opens it.
  plot.addEventListener("pointerup", mine((e) => {
    follow(e);
    const tap = !touch.way, was = finger ? hand : null;
    touch = null;
    if (tap) { read(e); if (was !== null && was === hand) enter(true); }
  }));
  plot.addEventListener("pointercancel", mine(() => { touch = null; setHand(null); }));
  plot.addEventListener("pointerleave", (e) => { if (e.pointerType !== "touch") setHand(null); });
  plot.addEventListener("blur", () => setHand(null));
  /** Where the keyboard starts: the bar of today, or the last one. */
  const start = () => { const i = bars.findIndex((p) => p.in_progress); return i < 0 ? bars.length - 1 : i; };
  plot.addEventListener("focus", () => { if (plot.matches(":focus-visible") && hand === null && bars.length) { finger = false; keyed = true; setHand(start()); } });
  plot.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (want && keyed) return; // the wish for a day first: the page takes it back
      if (hand !== null && keyed) { e.stopPropagation(); setHand(null); } // then the hand, then the choice
      else if (hand !== null || !keyed) plot.blur(); // a pointer that lies here holds nothing back, and no ring comes around the chart
      return;
    }
    if (e.key === "Enter" || e.key === " ") { if (enter(false)) e.preventDefault(); return; }
    const i = hand === null ? start() : bars.findIndex((p) => p.start === hand), step = e.shiftKey ? 7 : 1;
    const go = { ArrowLeft: i - step, ArrowDown: i - step, ArrowRight: i + step, ArrowUp: i + step, PageUp: i - 7, PageDown: i + 7, Home: 0, End: bars.length - 1 }[e.key];
    if (go === undefined || !bars.length) return;
    e.preventDefault();
    finger = false;
    keyed = true;
    setHand(clamp(go));
  });

  // ---------- the first card's words, and its panel ----------
  function card() {
    const a = view, f = facts(a, of(key()).failed), big = $("big"), cost = $("money"), one = project(), day = chosen.day === null ? "" : date(chosen.day, today(now()));
    put($("h-total"), one !== null ? projectName(one) : day || title(span, week, a, today(now())));
    if (one === null) $("h-total").removeAttribute("title"); else $("h-total").title = projectName(one); // a long name is cut off
    // One way back, as Escape: it takes the last choice off, and says where that leads.
    $("whole").hidden = one === null && !day;
    put($("whole").lastChild, day && (one === null || order.at(-1) === "day") ? range() : "All projects");
    // With a project's name for the title, its day stands beside the number.
    $("when").hidden = one === null || !day;
    put($("when"), day);
    big.classList.toggle("none", !!f.none);
    const [n, unit] = f.none || f.big === "0" ? [f.big, ""] : tokParts(a.total.tokens);
    fill(big, esc(n) + (unit && ` <small>${unit}</small>`));
    put($("unit"), f.unit);
    if (!f.cost) panel(false, true);
    cost.hidden = !f.cost;
    put(cost.firstElementChild, f.cost);
    put($("note"), f.note ?? "");
    const say = lost ? `${date(lost, today(now()))} could not be read` : a && f.note === undefined ? doubt(a, now()) : "";
    $("doubt").hidden = !say;
    put($("doubt").lastElementChild, say);
    for (const b of $("by").children) b.setAttribute("aria-pressed", String(b.dataset.by === by));
    // A project with fewer parts keeps the room the whole legend takes, so nothing under it moves.
    $("key").style.minHeight = "";
    if (one !== null && a) { legend(overall, shown().total.tokens); $("key").style.minHeight = $("key").offsetHeight + "px"; }
    legend(ranked, a?.total.tokens ?? 0);
    if (a) pricesOf(a);
  }
  function legend(parts, T) {
    const said = parts.filter(([, , x], i) => i < 6 && (x / T > 0.001 || i === 0)), rest = parts.slice(said.length);
    fill($("key"), said.map(([k, name, x]) => `<li><i class="sw k-${k}"></i>${name} <b>${tok(x)}</b>${x / T >= 0.01 ? ` ${share(x, T)}` : ""}</li>`).join("") +
      (rest.length ? `<li class="quiet">${rest.length === 1 ? rest[0][1] : `${rest.length} more ${MANY[by]}`} ${tok(sum(rest, (x) => x[2]))}</li>` : ""));
  }
  function pricesOf(a) {
    const models = [...a.models].sort((x, y) => y.tokens - x.tokens), few = models.length > 11 ? models.slice(0, 10) : models, left = models.slice(few.length), un = a.total.unpriced_tokens;
    const line = (name, m, cls = "") => `<span${cls}>${esc(name)}</span><span${cls}>${tok(m.tokens)}</span><span${m.cost === null ? ' class="quiet"' : cls}>${usd(m.cost, m.unpriced_tokens)}</span>`;
    const priced = left.filter((m) => m.cost !== null);
    fill($("prices").firstElementChild, few.map((m) => line(modelName(m.key), m)).join("") + (left.length ? line(`${left.length} more`, { tokens: sum(left, (m) => m.tokens), cost: priced.length ? sum(priced, (m) => m.cost) : null, unpriced_tokens: sum(left, (m) => m.unpriced_tokens) }, ' class="quiet"') : ""));
    fill($("prices").lastElementChild, `${!un ? "" : a.total.cost === null ? "None of these tokens has a price yet. " : `The + means ${tok(un)} tokens have no price yet. `}Not what you pay: the plans are flat. Prices from ` +
      a.prices.map((p) => `<a href="${esc(p.url)}" rel="noreferrer">${esc(p.vendor)}</a>, ${dm(p.checked)}`).join(" and ") + ".");
  }
  // Prices: a rest of the pointer, focus or a tap, as the accounts on Usage limits. The keyboard gets them at once.
  const btn = $("money"), pop = $("prices"), isOpen = () => pop.classList.contains("on"), ours = (n) => !!n && (btn.contains(n) || pop.contains(n));
  let timer = 0, pressed = "", pressing = false, quiet = false;
  function panel(on, atOnce) {
    clearTimeout(timer);
    if (on) pop.style.top = btn.offsetTop + btn.offsetHeight + 4 + "px";
    pop.classList.toggle("at-once", !!atOnce);
    pop.classList.toggle("on", on);
    btn.setAttribute("aria-expanded", String(on));
  }
  const mouse = (fn) => (e) => { if (e.pointerType === "mouse") { clearTimeout(timer); fn(); } };
  const leave = mouse(() => { timer = setTimeout(() => panel(false), 160); });
  btn.addEventListener("pointerenter", mouse(() => { timer = setTimeout(() => panel(true), 120); }));
  btn.addEventListener("pointerleave", leave);
  pop.addEventListener("pointerenter", () => clearTimeout(timer));
  pop.addEventListener("pointerleave", leave);
  // Safari gives a pressed button no focus: a press inside the panel is not a reason to close it.
  pop.addEventListener("pointerdown", () => { pressing = true; setTimeout(() => { pressing = false; }); });
  btn.addEventListener("pointerdown", (e) => { pressed = e.pointerType; });
  btn.addEventListener("click", (e) => panel(e.detail > 0 && pressed === "mouse" ? true : !isOpen(), e.detail === 0));
  btn.addEventListener("focus", () => { if (!quiet && btn.matches(":focus-visible")) panel(true, true); });
  $("card-total").addEventListener("focusout", (e) => {
    // The browser window going to the back keeps the focus where it was, so it closes nothing.
    if (ours(e.target) && !ours(e.relatedTarget) && !pressing && document.activeElement !== e.target) panel(false, true);
  });
  $("card-total").addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || !ours(e.target) || !isOpen()) return;
    e.stopPropagation(); // the panel first, then the choice
    quiet = true;
    btn.focus({ preventScroll: true });
    quiet = false;
    panel(false, true);
  });

  // ---------- the projects ----------
  let row = null, lines = [], stay = null; // the project being read; the rows of the list, as they stand; the last one chosen from it
  function projects() {
    const one = project();
    if (one !== null) stay = one;
    const a = shown(), { rows, rest } = a ? arrange(a, all, stay) : { rows: [], rest: [] }, most = Math.max(0, ...rows.map((r) => r.tokens));
    lines = rows;
    const html = !a ? of(key()).failed ? '<p class="empty">The projects could not be read.</p>' : '<div class="project"><span class="blank"></span></div>'.repeat(6)
      : !rows.length ? `<p class="empty">${facts(a).big === "No record" ? "No project on record." : `No project with tokens ${chosen.day === null ? "in these days" : "on this day"}.`}</p>`
        : rows.map((r, i) => `<div class="project" role="option" id="p-${i}" data-i="${i}" aria-selected="false"><span class="name">${esc(projectName(r.project))}</span><span class="track">` +
          split3(r, by, family).map(([k, , x]) => [k, x / most * 100]).filter(([, x], j, on) => x > 0.1 || on.length === 1).map(([k, x]) => `<i class="k-${k}" data-w="${x.toFixed(2)}"></i>`).join("") +
          `</span><span class="n">${tok(r.tokens)}</span><span class="c${r.cost === null ? " quiet" : ""}">${usd(r.cost, r.unpriced_tokens)}</span></div>`).join("");
    if (fill(list, html)) for (const x of list.querySelectorAll(".track i")) x.style.width = x.dataset.w + "%"; // the page allows no style in markup
    // On the rows that stand: their colours can change, and what is under the pointer stays.
    for (const el of list.querySelectorAll("[data-i]")) {
      const on = one !== null && rows[el.dataset.i].project === one;
      el.classList.toggle("chosen", on);
      el.setAttribute("aria-selected", String(on));
    }
    list.classList.toggle("narrowed", !!list.querySelector(".chosen"));
    $("more").hidden = !rest.length;
    $("more").setAttribute("aria-expanded", String(all));
    put($("more").firstElementChild, all ? "Show fewer" : `Show ${rest.length} smaller ${rest.length === 1 ? "project" : "projects"}`);
    put($("more").lastElementChild, all || !rest.length ? "" : tok(sum(rest, (r) => r.tokens)));
    if (row) point(rows.findIndex((r) => r.project === row.project), row.px);
  }
  function point(i, px) {
    const el = i < 0 ? null : $("p-" + i), r = lines[i];
    list.querySelector(".on")?.classList.remove("on");
    rowVal.hidden = !el || !r;
    if (rowVal.hidden) { row = null; list.removeAttribute("aria-activedescendant"); return; }
    row = { project: r.project, px };
    el.classList.add("on");
    list.setAttribute("aria-activedescendant", el.id);
    fill(rowVal, esc(projectName(r.project)) + parted(inOrder(split3(r, by, family), overall).map(([k, name, n]) => [k, name, tok(n), share(n, r.tokens)])) + (r.unpriced_tokens ? `<small>${tok(r.unpriced_tokens)} have no price yet</small>` : ""));
    const home = $("rows"), y = list.offsetTop + el.offsetTop, down = y + el.offsetHeight + 4, tall = rowVal.offsetHeight;
    // Below its project; above it where the window ends too soon.
    const up = home.getBoundingClientRect().top + down + tall > innerHeight && y - tall - 4 > -home.offsetTop;
    rowVal.style.left = Math.max(8, Math.min(px ?? 340, home.clientWidth - rowVal.offsetWidth - 8)) + "px";
    rowVal.style.top = (up ? y - tall - 4 : down) + "px";
  }
  const at = (e) => { const el = e.target.closest(".project[data-i]"); return el ? Number(el.dataset.i) : -1; };
  const px = (e) => e.clientX - $("rows").getBoundingClientRect().left + 14;
  list.addEventListener("pointermove", (e) => { if (e.pointerType === "mouse") point(at(e), px(e)); });
  list.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse") point(-1); });
  list.addEventListener("click", (e) => {
    const i = at(e);
    point(i, px(e));
    if (!lines[i]) return;
    choose(lines[i].project, e.detail > 0);
    if (e.pointerType === "touch" && project() === null) point(-1); // the second tap puts everything back
  });
  list.addEventListener("blur", () => { pressedList = false; point(-1); });
  let pressedList = false; // a press brought the focus here, not the keyboard
  list.addEventListener("pointerdown", () => { pressedList = true; });
  list.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") pressedList = false;
    else if (pressedList) list.blur(); // or the key would put a ring around the whole list
    const last = list.querySelectorAll("[data-i]").length - 1, i = row ? Number(list.querySelector(".on")?.dataset.i ?? -1) : -1;
    if (e.key === "Escape") return point(-1); // and on to the page, which takes the choice off
    if (e.key === "Enter" || e.key === " ") { e.preventDefault(); if (lines[i]) choose(lines[i].project, false); return; }
    const go = { ArrowDown: i + 1, ArrowUp: i < 0 ? last : i - 1, Home: 0, End: last }[e.key];
    if (go === undefined || last < 0) return;
    e.preventDefault();
    point(Math.max(0, Math.min(last, go)));
    list.querySelector(".on")?.scrollIntoView({ block: "nearest" });
  });
  $("more").addEventListener("click", () => { all = !all; stay = null; point(-1); projects(); });
  document.addEventListener("pointerdown", (e) => {
    if (touch && e.pointerType === "touch" && e.pointerId !== touch.id && !e.isPrimary) return; // a second finger while the first one reads
    if (!e.target.closest(".plot")) setHand(null);
    if (!e.target.closest(".accts, .pop")) panel(false);
    if (!e.target.closest("#list")) point(-1);
  });

  // ---------- draw and ask ----------
  /** Draws what is known of the shown range at this clock's time. An answer that cannot be drawn is dropped, as one that could
   * not be read; the caller goes on to its question either way. */
  function tell() {
    try { paint(); } catch {
      const e = of(key());
      e.a = null;
      e.failed = e.asked > 0 && !e.running;
      try { paint(); } catch { /* The question still goes out, and its answer is drawn anew. */ }
    }
  }
  // The first day belongs to the whole history, even when the week on screen is older or still loading.
  function updateEarlier() {
    let newest = shown();
    for (const { a } of held.values()) if (a && (!newest || a.at > newest.at)) newest = a;
    const first = newest?.first_day, day = nextTo();
    $("earlier").setAttribute("aria-disabled", String(!first || (day !== null ? day <= first : span !== "week" || (week ?? thisMonday()) <= mondayOf(first))));
    $("later").setAttribute("aria-disabled", String(day !== null ? day >= today(now()) : !week));
  }
  /** The day the arrows step from, or null while they step by weeks: also one still on its way, so fast presses add up. */
  const nextTo = () => chosen.day === null ? null : want?.day ?? chosen.day;
  function paint() {
    const a = shown(), was = hand, one = project();
    view = a && scope(a, { project: one });
    bars = view ? view.periods : chosen.day !== null ? [] : empty(span, week, today(now()));
    bucket = view ? view.bucket : BARS[span];
    const families = new Map(a?.models.map((m) => [m.key, m.family]));
    family = (id) => families.get(id) ?? "other";
    const ranking = (rows) => {
      const totals = new Map();
      for (const r of rows) for (const [k, name, n] of split3(r, by, family)) totals.set(k, [k, name, (totals.get(k)?.[2] ?? 0) + n]);
      return [...totals.values()].sort((x, y) => y[2] - x[2]);
    };
    overall = ranking(a ? a.rows : []);
    ranked = a && one !== null ? ranking(a.rows.filter((r) => r.project === one)) : overall;
    for (const b of $("span").children) b.setAttribute("aria-pressed", String(b.dataset.value === span && chosen.day === null));
    $("to-now").hidden = !week || chosen.day !== null;
    for (const id of ["earlier", "later"]) $(id).setAttribute("aria-label", `One ${chosen.day === null ? "week" : "day"} ${id}`);
    updateEarlier();
    if (chosen.day !== null || week || $("shown").textContent) put($("shown"), chosen.day !== null ? date(chosen.day, today(now())) : week ? days(week, plus(week, 6), today(now())) : "Now");
    ruler();
    card();
    draw();
    projects();
    const i = was === null ? -1 : bars.findIndex((p) => p.start === was);
    if (was !== null) setHand(i < 0 ? null : i);
    stamp();
  }
  /** "Updated 17:00", with the clock mark when the numbers on screen could not be renewed. A closed week is good for longer. */
  function stamp() {
    const a = shown(), { failed } = of(key()), late = stale(a, week, failed, now(), chosen.day), u = $("updated");
    u.classList.toggle("stale", late);
    fill(u, (late ? ICON.clock : "") + esc(a ? "Updated " + clock(a.at, now()) : failed ? "No reading" : "Reading…"));
    $("refresh-now").setAttribute("aria-busy", String(want !== null || of(key()).running && (busy || !a)));
    plot.classList.toggle("opening", want !== null);
  }
  let busy = false; // a Refresh, or the first question, is out: the minute's own questions turn no icon
  /** A name in the address that no answer knows: all projects, and the address says so too. Where a day alone cannot tell, its range is asked. */
  function judge() {
    if (chosen.project === null || known(chosen.project)) return;
    if (judged()) { set("project", null); address(); }
    else if (shown() && !of(rangeKey()).running && Date.now() - of(rangeKey()).asked >= 55e3) void ask(rangeKey(), false);
  }
  /** Asks once for one range, week or day. Only the last question asked for it is listened to, and no answer from before the drawn one is taken. */
  async function ask(k, force) {
    if (document.hidden) return;
    const e = of(k), turn = ++e.turn;
    e.asked = Date.now();
    e.running = true;
    if (k === key()) stamp();
    let failed = false, refused = false;
    const ranged = Object.hasOwn(BARS, k), one = !ranged && k.startsWith("day=") ? k.slice(4) : null;
    try {
      const r = await fetch(`/api/spend-page?${one ? k : `${ranged ? "span" : "week"}=${k}`}`, { cache: "no-store", signal: AbortSignal.timeout(30e3), headers: force ? { "X-Tokenlayer-Refresh": "1" } : {} });
      refused = one !== null && r.status === 400;
      if (!r.ok) throw Error("HTTP " + r.status);
      const got = usable(await r.json());
      if (!got || (ranged ? got.bucket !== BARS[k] : one ? !ofDay(got, one) : got.from !== k || got.bucket !== "day")) bad();
      if (turn !== e.turn) return;
      failed = r.headers.get("X-Tokenlayer-Old") === "1"; // the new count failed: these are the numbers from before it
      if (!failed && (ranged || one && got.periods.some((p) => p.in_progress))) { const off = got.at - Date.now(); skew = Math.abs(off) > 2 * 60e3 ? off : 0; }
      if (!e.a || got.at >= e.a.at) { e.a = got; if (ranged) keep(k, got); }
    } catch { failed = true; }
    if (turn !== e.turn) return;
    e.running = false;
    e.failed = failed;
    // A day from the address that the server calls none, or still to come: the range, as for any other that is no day.
    if (refused && k === key()) { set("day", null); address(); turnTo(); return; }
    if (want && k === dayKey(want.day)) {
      const { day, moving, side } = want;
      if (e.a) land(day, moving, side);
      else { want = null; lost = day; tell(); } // the page is as it was, and says it
    } else if (k === key() || k === rangeKey()) {
      if (k === key()) busy = false;
      if (!failed) judge();
      tell();
    }
    else updateEarlier();
  }
  const good = (e) => goodFor(e, week, now(), chosen.day);
  /** The page's minute: its clock moves on, whether or not an answer comes. */
  const minute = () => {
    if (document.hidden) return;
    tell();
    const e = of(key());
    if (!e.running && Date.now() - e.asked >= good(e)) void ask(key(), false);
  };
  /** For another range or week, and for a page looked at again: draws what is there and asks for what is not, or not new. */
  function turnTo() {
    const e = of(key());
    if (!shown() && !e.running) e.failed = false; // asked for anew: on its way again
    busy = !shown();
    tell();
    if (!e.running && (!shown() || Date.now() - e.asked >= Math.min(good(e), (chosen.day !== null ? chosen.day < today(now()) : week) ? Infinity : 15e3))) void ask(key(), false);
  }

  // ---------- the copies kept in the browser: the four ranges, per login ----------
  const login = document.querySelector('meta[name="copies"]')?.content, KEPT = "tokenlayer.spend.1.";
  function kept(k) {
    try {
      const a = usable(JSON.parse(localStorage.getItem(KEPT + login))?.[k]), age = a && Date.now() - a.at;
      return a && a.bucket === BARS[k] && age < 4 * DAY && age > -LATE ? a : null; // too old to help, or from a clock that was wrong
    } catch { return null; }
  }
  function keep(k, a) {
    if (!login) return;
    try {
      const out = {};
      for (const x of Object.keys(BARS)) { const c = kept(x); if (c) out[x] = c; } // another tab may have kept a newer one
      if (!out[k] || out[k].at <= a.at) out[k] = a;
      localStorage.setItem(KEPT + login, JSON.stringify(out));
    } catch { /* A full or blocked store only costs the next page its head start. */ }
  }
  try { for (const k of Object.keys(localStorage)) if (k.startsWith("tokenlayer.spend.") && k !== KEPT + login) localStorage.removeItem(k); } catch { /* No store: the page starts without one. */ }
  if (login) for (const k of Object.keys(BARS)) of(k).a = kept(k);

  // ---------- the choices ----------
  const fade = (e, side = 0) => {
    for (const x of $("days").getAnimations()) x.cancel(); // the ruler stays from draw to draw; the bars are new each time
    // Other days come in from the side they lie on; by keyboard they are just there.
    if (e.detail && !calm()) for (const x of side ? [$("days"), plot.querySelector(".data")] : [plot.querySelector(".data")])
      x.animate([{ opacity: 0.25, transform: `translateX(${side}px)` }, { opacity: 1, transform: "none" }], { duration: 180, easing: "cubic-bezier(0.23, 1, 0.32, 1)" });
  };
  /** The address keeps the range, the split, the project and the day, so a reload or a saved link opens the same ones. A step to
   * another week is not in it; the browser's history has that, for its back button. */
  function address(push) {
    const url = new URL(location.href), q = url.searchParams;
    q.delete("spend");
    if (span === "week") q.delete("span"); else q.set("span", span);
    if (by === "agent") q.delete("by"); else q.set("by", by);
    for (const k of Object.keys(chosen)) q.delete(k);
    for (const k of order) q.set(k, chosen[k]);
    if (push) history.replaceState({ week }, ""); // where Back leads, as it stands now
    history[push ? "pushState" : "replaceState"]({ week }, "", url);
  }
  /** One project alone; all of them again for null, and for the one that is chosen already. */
  function choose(name, moving) {
    const from = places, scale = scaled, focused = document.activeElement === $("whole"), motion = moving && !calm();
    set("project", name === project() ? null : name);
    slide = lost = null;
    address(true);
    tell();
    if (motion) move(from, scale);
    if (focused) list.focus({ preventScroll: true }); // the button has gone
    // On a phone the list can fill the screen: what was chosen comes into sight.
    if (chosen.project !== null && plot.getBoundingClientRect().top < 44) $("card-total").scrollIntoView({ block: "start", behavior: motion ? "smooth" : "instant" });
  }
  /** One day, or null for the range it was opened from. Nothing changes before the day's answer is here: the last day asked
   * for is the one that counts. `side`: a step to the day beside it, and where that lies. */
  function toDay(day, moving, side = 0) {
    lost = null;
    if (day === chosen.day) { want = null; stamp(); updateEarlier(); return; }
    if (day === null || of(dayKey(day)).a) return land(day, moving, side);
    want = { day, moving, side };
    if (!of(dayKey(day)).running) void ask(dayKey(day), false);
    tell();
  }
  function land(day, moving, side) {
    const was = chosen.day, scale = scaled, focused = document.activeElement === $("whole"), motion = moving && !calm(), stood = places, hours = was === null ? apart(day) : null;
    want = lost = slide = null;
    set("day", day);
    address(day === null || was === null); // steps from day to day are one place in the browser's history, as those of the weeks
    judge();
    point(-1);
    turnTo();
    if (day !== null && was !== null) fade({ detail: moving ? 1 : 0 }, side);
    else if (motion && shown()) move(hours ?? together(was, stood), scale, hours ? null : was);
    if (focused && $("whole").hidden) plot.focus({ preventScroll: true }); // the button has gone
    // Back by keyboard, the hand stands on the day that was open.
    const i = day === null && !moving && keyed && document.activeElement === plot ? bars.findIndex((p) => p.start === was) : -1;
    if (i >= 0) setHand(i);
  }
  /** Takes the last choice off, or the wish for a day that is still on its way. */
  function undo(moving) {
    if (want) { want = null; tell(); } else if (order.at(-1) === "day") toDay(null, moving); else if (chosen.project !== null) choose(null, moving);
  }
  $("whole").addEventListener("click", (e) => { want = null; undo(e.detail > 0); });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !e.defaultPrevented) undo(false); });
  root.addEventListener("popstate", (e) => {
    readAddress();
    week = e.state?.week ?? week;
    slide = stay = want = lost = null;
    point(-1);
    turnTo();
  });
  function go(to, e) {
    const side = (to ?? "9") < (week ?? "9") ? -16 : 16, focused = document.activeElement === $("to-now");
    week = to;
    stay = want = lost = null;
    address();
    point(-1);
    turnTo();
    if (focused && !week) $("earlier").focus({ preventScroll: true }); // its own button has gone
    fade(e, side);
  }
  const steps = (id, to, by = 0) => $(id).addEventListener("click", (e) => {
    if ($(id).getAttribute("aria-disabled") === "true") return;
    const day = nextTo();
    if (day === null) go(to(), e); else toDay(plus(day, by), e.detail > 0, by * 16);
  });
  steps("earlier", () => plus(week ?? thisMonday(), -7), -1);
  steps("later", () => { const next = plus(week, 7); return next >= thisMonday() ? null : next; }, 1);
  steps("to-now", () => null);
  $("span").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b || (b.dataset.value === span && !week && chosen.day === null)) return;
    span = b.dataset.value;
    week = null;
    all = false;
    stay = want = lost = null;
    set("day", null);
    address();
    point(-1);
    turnTo();
    fade(e);
  });
  $("by").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b || b.dataset.by === by) return;
    by = b.dataset.by;
    address();
    tell();
    fade(e);
  });
  $("refresh-now").addEventListener("click", () => { busy = true; void ask(key(), true); });

  if (chosen.day === null && new URLSearchParams(location.search).has("day")) address(); // one that is no day
  turnTo();
  let width = box.clientWidth;
  new ResizeObserver(() => {
    if (box.clientWidth === width) return;
    width = box.clientWidth;
    point(-1);
    tell();
  }).observe(box);
  setInterval(minute, 60e3);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) turnTo(); });
  root.addEventListener("pageshow", (e) => { if (e.persisted) turnTo(); });
})(globalThis);
