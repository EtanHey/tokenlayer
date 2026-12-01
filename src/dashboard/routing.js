// Routing page. Reads the existing GETs (/api/state, /api/accounts, /api/recommendation, /api/metrics?window=48h,
// /api/sessions) and writes only through the existing endpoints (switch, non-fable-spill, reset-pressed, resets), with
// the same CSRF header and the same request bodies as the old page. The pure helpers come first and are exported on
// globalThis.RT for tests; the page wiring runs only when the Routing markup is present.
"use strict";
const HOUR = 3600000;
const TZ = "Asia/Jerusalem";

// Israel time with its zone beside it, from Asia/Jerusalem's offset on that date (ICU gives only "GMT+2"/"GMT+3").
// Same rule as src/dashboard/israel-time.ts; tests/dashboard/israel-time.test.ts pins both.
function israelZone(d) {
  const off = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Jerusalem", timeZoneName: "shortOffset" })
    .formatToParts(d).find((p) => p.type === "timeZoneName")?.value ?? "";
  return off === "GMT+2" ? "IST" : off === "GMT+3" ? "IDT" : off;
}
function time(v) {
  if (!v) return "UNKNOWN";
  const d = new Date(typeof v === "number" ? v : /^\d+$/.test(v) ? Number(v) * 1000 : v);
  return isNaN(d)
    ? "UNKNOWN"
    : d.toLocaleString("en-GB", { timeZone: "Asia/Jerusalem" }) + " " + israelZone(d);
}
function when(v) {
  const d = new Date(v);
  if (!v || isNaN(d)) return "UNKNOWN";
  const hours = (d - Date.now()) / 3600000;
  const rel = hours < 0 ? "passed" : hours < 1 ? "in " + Math.max(1, Math.round(hours * 60)) + " min"
    : hours < 48 ? "in " + Math.round(hours) + " h" : "in " + Math.round(hours / 24) + " d";
  return d.toLocaleString("en-GB", { timeZone: "Asia/Jerusalem", weekday: "short", day: "numeric",
    month: "short", hour: "2-digit", minute: "2-digit" }) + " " + israelZone(d) + " (" + rel + ")";
}

const fmt = (o) => new Intl.DateTimeFormat("en-GB", { timeZone: TZ, ...o });
const F_HM = fmt({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const F_HMS = fmt({ hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const F_WD = fmt({ weekday: "short" });
const F_DAY = fmt({ weekday: "short", day: "numeric", month: "short" });
const F_HOUR = fmt({ hour: "2-digit", hourCycle: "h23" });
const hm = (t) => F_HM.format(t);
const hms = (t) => F_HMS.format(t);
const dayLong = (t) => F_DAY.format(t);
const istHour = (t) => Number(F_HOUR.format(t)) % 24;

/** A server time: epoch seconds, ISO, or ClickHouse's "YYYY-MM-DD hh:mm:ss[.fff]" (UTC). NaN when unreadable. */
function toMs(v) {
  if (v === null || v === undefined || v === "") return NaN;
  if (typeof v === "number") return v;
  const s = String(v);
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s) * 1000;
  return Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(s) ? s : s.replace(" ", "T") + "Z");
}
/** Token counts the way the page says them: 0, 640 k, 9.8 M, 21 M, 1.2 B. */
const BILLION = 1000 ** 3; // written out so the date audit does not read it as an epoch
function tokens(n) {
  n = Number(n) || 0;
  if (n >= BILLION) return (n / BILLION).toFixed(n >= 10 * BILLION ? 0 : 1).replace(/\.0$/, "") + " B";
  if (n >= 1e7) return Math.round(n / 1e6) + " M";
  if (n >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, "") + " M";
  if (n >= 1e3) return Math.round(n / 1e3) + " k";
  return String(Math.round(n));
}
const isFable = (model) => /fable/i.test(String(model ?? ""));
/** "claude-opus-4-8" → "Opus"; unknown names stay as written. */
function family(model) {
  const m = /(fable|opus|sonnet|haiku)/i.exec(String(model ?? ""));
  return m ? m[1][0].toUpperCase() + m[1].slice(1).toLowerCase() : String(model ?? "");
}
const WEBMAIL = new Set(["gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "icloud.com", "me.com", "yahoo.com", "proton.me", "protonmail.com"]);
/** An account the page has no reading for, named as Usage limits names accounts: the domain, or the local part on webmail.
 * Event lines name accounts by credential id, which is the auth file's name: the account's address plus ".json". */
function shortName(key) {
  const s = String(key ?? "").replace(/\.json$/, "");
  const at = s.lastIndexOf("@");
  if (at < 0) return s;
  const domain = s.slice(at + 1).toLowerCase();
  return WEBMAIL.has(domain) ? s.slice(0, at) : domain;
}
/** Percent left from a 0..1 utilization, or null. */
const left = (u) => (u === null || u === undefined || !Number.isFinite(Number(u)) ? null
  : Math.max(0, Math.min(100, Math.round((1 - Number(u)) * 100))));

/** The hourly chart's model families in stacking order, baseline up. Opus, usually most of the tokens, sits on the
 * baseline, where its height reads straight off the axis; Fable, the family the split is about, sits on top, where its
 * own top edge is free; an unknown model ("Other models") sits just under Fable. The tooltip and legend list them top first. */
const FAMILIES = [
  { key: "opus", name: "Opus" }, { key: "sonnet", name: "Sonnet" }, { key: "haiku", name: "Haiku" },
  { key: "other", name: "Other models" }, { key: "fable", name: "Fable" },
];
/** "claude-opus-5-5" → "opus" by its model id prefix (older "claude-3-5-haiku-…" ids too); anything else → "other". */
function modelFamily(model) {
  const m = /^claude-(?:\d[\d.-]*-)?(fable|opus|sonnet|haiku)(?:-|$)/i.exec(String(model ?? ""));
  return m ? m[1].toLowerCase() : "other";
}
/** Hourly tokens by model family, requests and 429s per Claude account over the 48 slots from `start`. */
function foldTraffic(rows, accounts, start) {
  return accounts.map((a) => {
    // `reqBy`: requests per family that had a row this hour, so a model seen with no tokens still shows (as Other, say).
    const hours = Array.from({ length: 48 }, (_, i) => ({ t: start + i * HOUR, opus: 0, sonnet: 0, haiku: 0, other: 0, fable: 0, req: 0, e429: 0, reqBy: {} }));
    for (const r of rows) {
      if (r.account !== a.email) continue;
      const i = Math.floor((toMs(r.hour) - start) / HOUR);
      if (!(i >= 0 && i < 48)) continue;
      const h = hours[i], fam = modelFamily(r.model), req = Number(r.requests) || 0;
      h[fam] += Number(r.tokens) || 0;
      h.reqBy[fam] = (h.reqBy[fam] ?? 0) + req;
      h.req += req;
      h.e429 += Number(r.errors429) || 0;
    }
    const sum = (k) => hours.reduce((s, h) => s + h[k], 0);
    const families = Object.fromEntries(FAMILIES.map((f) => [f.key, sum(f.key)]));
    const total = FAMILIES.reduce((s, f) => s + families[f.key], 0);
    return { email: a.email, label: a.label, hours, total, families, fable: families.fable, e429: sum("e429") };
  });
}
/** An account's families by share of its 48 hours, largest first; families with no tokens are left out. Whole percents by
 * largest remainder, so the shown shares add up to 100%; a family that rounds to nothing says "<1%", and the one beside it
 * then says ">99%" rather than "100%". */
function familyShares(d) {
  if (!d.total) return [];
  const list = FAMILIES.filter((f) => d.families[f.key] > 0)
    .map((f) => ({ key: f.key, name: f.name, n: d.families[f.key], exact: (100 * d.families[f.key]) / d.total }))
    .sort((a, b) => b.n - a.n);
  list.forEach((f) => { f.pct = Math.floor(f.exact); });
  let left = 100 - list.reduce((s, f) => s + f.pct, 0);
  // Ties go to the larger family (the list's order); the sort is stable.
  for (const f of [...list].sort((a, b) => (b.exact - b.pct) - (a.exact - a.pct))) { if (left <= 0) break; f.pct++; left--; }
  return list.map((f) => ({ key: f.key, name: f.name,
    pct: f.pct === 0 ? "<1%" : f.pct === 100 && list.length > 1 ? ">99%" : f.pct + "%" }));
}
/** Whether any account had an unknown model in the window, tokens or not: "Other models" then earns its legend entry. */
const withOther = (data) => data.some((d) => d.hours.some((h) => h.other > 0 || "other" in h.reqBy));
/** The tooltip's family lines, top of the stack first. A family with no row this hour is `zero` (listed, dimmed, so the
 * lines hold still across hours); one seen with requests but no tokens is not, and carries its request count. */
function tipLines(h, other) {
  return FAMILIES.filter((f) => f.key !== "other" || other).reverse()
    .map((f) => ({ key: f.key, name: f.name, tokens: h[f.key], req: h.reqBy[f.key] ?? 0, zero: !h[f.key] && !(f.key in h.reqBy) }));
}
/** One hourly bar's segments, baseline up in FAMILIES order: `y` is each segment's bottom above the baseline, `hh` its height.
 * The bar's whole height is the hour's total on the axis scale (at least 1 px when it has any tokens), so taller always
 * means more. The 2 px gaps between segments come out of that height, shrinking to 1 or 0 px when the bar is too short;
 * every family with tokens keeps a sliver of at least 1 px (shared out when even that does not fit), taken from the
 * larger segments, which otherwise keep their ratios. */
function stackBar(h, max, plotH) {
  const MIN = 1;
  const parts = FAMILIES.filter((f) => h[f.key] > 0).map((f) => ({ key: f.key, v: h[f.key] }));
  if (!parts.length || !(max > 0)) return [];
  const n = parts.length;
  const H = Math.max(MIN, (parts.reduce((s, p) => s + p.v, 0) / max) * plotH);
  const gap = [2, 1, 0].find((g) => n * MIN + (n - 1) * g <= H) ?? 0;
  const room = H - (n - 1) * gap, floor = Math.min(MIN, room / n);
  // Water-fill: a segment whose share falls under the floor is pinned at it; the rest share what is left by value.
  const pinned = new Set();
  for (;;) {
    const free = parts.filter((p) => !pinned.has(p.key));
    const rest = room - pinned.size * floor, vsum = free.reduce((s, p) => s + p.v, 0);
    free.forEach((p) => { p.hh = (p.v / vsum) * rest; });
    const low = free.filter((p) => p.hh < floor);
    if (!low.length) break;
    low.forEach((p) => { pinned.add(p.key); p.hh = floor; });
    if (pinned.size === n) break;
  }
  let y = 0;
  return parts.map((p, k) => { if (k) y += gap; const seg = { key: p.key, y, hh: p.hh }; y += p.hh; return seg; });
}

/** Split on/off changes from the event log: a confirmed "off" readback turns it off; a confirmed restriction turns it on. */
function transitions(events) {
  const out = [];
  for (const e of events || []) {
    const t = toMs(e.at);
    if (!Number.isFinite(t) || e.status !== "readback") continue;
    if (e.stage === "off" && !e.id) out.push({ t, on: false });
    else if (e.stage === "restrict") out.push({ t, on: true });
  }
  return out.sort((a, b) => a.t - b.t);
}
/** When the split was off inside [start, end], as [from, to] pairs. Before the first change the log shows nothing is
 * claimed, unless the log has no change at all: then today's applied state has held throughout. A log whose last change
 * disagrees with today's applied state is incomplete after that change, so nothing past it is claimed. */
function offBands(events, applied, start, end) {
  const ts = transitions(events);
  let on;
  if (!ts.length) on = applied === "OFF" ? false : applied === "UNKNOWN" || !applied ? undefined : true;
  else { const before = ts.filter((x) => x.t <= start).at(-1); on = before ? before.on : undefined; }
  const bands = [];
  let from = on === false ? start : null;
  for (const x of ts) {
    if (x.t <= start || x.t > end) continue;
    if (!x.on && from === null) from = x.t;
    if (x.on && from !== null) { bands.push([from, x.t]); from = null; }
    on = x.on;
  }
  // An off with no later on reaches "now" only when the hub says the split is off now; otherwise the log missed the on
  // and nobody knows when it happened, so that stretch is not claimed.
  if (from !== null && applied === "OFF") bands.push([from, end]);
  return bands.filter(([a, b]) => b > a);
}

/** Israel-time axis ticks every `step` hours from `start` to `end` (ms): the clock under each tick, the day under
 * midnight, and "Now" with its clock at the right end. `frac` is the tick's position from 0 to 1. */
function axisTicks(start, end, step) {
  const ticks = [], span = end - start;
  for (let t = Math.ceil(start / HOUR) * HOUR; t <= end; t += HOUR) {
    const h = istHour(t);
    if (h % step) continue;
    // The day goes under each midnight, and under the first tick too, so the chart's first day is named.
    ticks.push({ t, frac: (t - start) / span, label: hm(t), day: h === 0 || !ticks.length ? dayLong(t) : null });
  }
  return { ticks, now: { frac: 1, label: "Now", clock: hm(end) } };
}

/** What a catalog change leaves the account serving, from its excluded models. */
function serves(excluded) {
  if (excluded === null || excluded === undefined || (Array.isArray(excluded) && !excluded.length)) return "every model";
  const list = Array.isArray(excluded) ? excluded : [excluded];
  if (list.some(isFable)) return list.every(isFable) ? "every model except Fable" : "some models";
  return "Fable only";
}
/** The excluded-models list an intent asks for (older log lines call it `target`). */
const excluded = (e) => (e.fields ? e.fields.excluded_models : e.target ?? null);
const SPLIT_STAGES = ["expand", "priority", "restrict", "off"];
const RESET_STAGES = ["reset-consumed", "reset-recovery", "resets-set"];

/** One log line per operation (its intent and readback folded together), newest first. `labelOf` names an account. */
function logEntries(events, labelOf, now) {
  const ops = new Map();
  (events || []).forEach((e, i) => {
    const t = toMs(e.at);
    if (!Number.isFinite(t)) return;
    const key = e.op ? "op:" + e.op : "line:" + i;
    if (!ops.has(key)) ops.set(key, []);
    ops.get(key).push({ ...e, t });
  });
  const out = [];
  for (const [key, list] of ops) {
    list.sort((a, b) => a.t - b.t);
    const first = list[0], last = list.at(-1);
    const stages = new Set(list.map((e) => e.stage));
    const kind = [...stages].some((s) => RESET_STAGES.includes(s)) ? "Reset" : [...stages].some((s) => SPLIT_STAGES.includes(s)) ? "Split" : "Other";
    const acct = (e) => labelOf(e.id ?? e.account ?? "") || "an account";
    const steps = [];
    let res = "ok", sum, confirmedAt = null;
    if (kind === "Split") {
      const intents = list.filter((e) => e.status === "intent");
      const readbacks = list.filter((e) => e.status === "readback");
      for (const e of list) {
        const words = e.stage === "priority" ? acct(e) + ": priority " + (e.fields?.priority ?? "default")
          : e.stage === "off" ? acct(e) + ": every model, default order"
          : acct(e) + " serves " + serves(excluded(e));
        if (e.status === "intent") steps.push({ t: e.t, k: "Asked", d: words });
        else steps.push({ t: e.t, k: "Read back", d: e.stage === "off" && !e.id ? "Both accounts serve every model"
          : "Matches" + (Array.isArray(e.catalog) ? ": " + e.catalog.length + " models" + (e.priority !== undefined && e.priority !== null ? ", priority " + e.priority : "") : "") });
      }
      // The readbacks that confirm this operation; it is confirmed when the last of them came back, not when it was asked.
      const proof = stages.has("off") ? readbacks.filter((e) => e.stage === "off" && !e.id)
        : intents.map((i) => readbacks.find((r) => r.stage === i.stage && r.id === i.id && r.t >= i.t));
      const done = stages.has("off") ? proof.length > 0 : proof.every(Boolean);
      if (done) confirmedAt = proof.length ? (stages.has("off") ? proof[0].t : Math.max(...proof.map((r) => r.t))) : last.t;
      res = done ? "ok" : now - last.t < 120000 ? "wait" : "bad";
      if (!done && res === "bad") steps.push({ t: last.t, k: "Read back", d: "No matching readback; the hub may still have the old routes.", bad: true });
      const restricted = intents.filter((e) => e.stage === "restrict");
      const prio = intents.filter((e) => e.stage === "priority" && e.fields && typeof e.fields.priority === "number");
      const failed = res === "bad";
      if (stages.has("off")) sum = done ? "Turned the split off: every model on both accounts"
        : failed ? "Turning the split off did not finish" : "Turning the split off";
      else if (restricted.length) {
        const words = restricted.map((e) => acct(e) + " serves " + serves(excluded(e))).join(", ");
        sum = (done ? "Turned the split on: " : failed ? "Turning the split on did not stick: " : "Turning the split on: ") + words;
      } else if (prio.length) {
        const top = [...prio].sort((a, b) => b.fields.priority - a.fields.priority)[0];
        sum = (failed ? "Not confirmed: " : "") + acct(top) + " goes first" + (prio.length > 1 ? ", then " + prio.filter((e) => e !== top).map(acct).join(", ") : "");
      } else {
        const exp = intents.filter((e) => e.stage === "expand");
        sum = exp.length ? exp.map((e) => acct(e) + " serves " + serves(excluded(e))).join(", ")
          : "Routing change";
      }
    } else if (kind === "Reset") {
      const set = list.find((e) => e.stage === "resets-set");
      const used = list.find((e) => e.stage === "reset-consumed");
      const rec = list.find((e) => e.stage === "reset-recovery");
      const who = acct(set ?? used ?? rec ?? first);
      if (set) {
        sum = who + " reset count set to " + (set.left ?? "unknown");
        steps.push({ t: set.t, k: "Saved", d: who + " resets left: " + (set.left ?? "unknown") });
        res = "saved";
      } else {
        const count = used && typeof used.count === "number" ? used.count : null;
        sum = "Recorded the reset you pressed on " + who + (count !== null ? ": " + count + " left" : "");
        if (used) steps.push({ t: used.t, k: "Counted", d: count !== null ? who + " resets left → " + count : "Count not changed (" + String(used.count ?? "unknown") + ")" });
        if (rec) {
          const ok = rec.recovery === "recovered" || rec.recovery === "not_needed";
          steps.push({ t: rec.t, k: "Recovered", d: rec.recovery === "recovered" ? "Hub cooldown cleared"
            : rec.recovery === "not_needed" ? "No hub cooldown to clear" : "The hub's cooldown did not clear; retry with the same operation.", bad: !ok });
          res = ok ? "ok" : "bad";
        } else res = now - last.t < 120000 ? "wait" : "bad";
      }
    } else {
      sum = String(first.stage);
      steps.push({ t: first.t, k: String(first.status ?? "Logged"), d: String(first.stage) });
    }
    const change = kind !== "Split" ? null : stages.has("off") ? "off" : stages.has("restrict") ? "on" : "other";
    out.push({ key, op: first.op ?? null, t: first.t, confirmedAt, kind, change, sum, res, actor: first.actor ?? "the controller", steps });
  }
  return out.sort((a, b) => b.t - a.t);
}

/** The words beside the On/Off chip. "Confirmed at" names the newest confirmed on/off change only when it matches
 * today's state, at the time the hub read it back; an older change, or a log that missed the change, never stands in. */
function confirmedLine(applied, events, labelOf, now) {
  const newest = logEntries(events, labelOf, now).find((e) => (e.change === "on" || e.change === "off") && e.res === "ok");
  if (!newest || newest.change !== (applied === "OFF" ? "off" : "on")) return "the hub reports it " + (applied === "OFF" ? "off" : "on");
  const t = newest.confirmedAt;
  return "confirmed by the hub " + (dayLong(t) === dayLong(now) ? "at " : "on " + dayLong(t) + " at ") + hm(t);
}
/** "20:44 – 23:40", with the weekday on an end that is not today (Israel time). */
function activeSpan(first, last, now) {
  const today = dayLong(now);
  const one = (t) => !Number.isFinite(t) ? "?" : (dayLong(t) === today ? "" : F_WD.format(t) + " ") + hm(t);
  return one(toMs(first)) + " – " + one(toMs(last));
}
/** The account cell: the one label, "Both" for two accounts, "N accounts" beyond that; the title lists them all. */
function accountCell(labels) {
  const list = [...new Set(labels || [])];
  return { text: list.length === 0 ? "None" : list.length === 1 ? list[0] : list.length === 2 ? "Both" : list.length + " accounts",
    title: list.join(" and "), many: list.length > 1 };
}
/** "Tue 1 Dec 01:12": a reading's time with its day, never a numeric day/month that reads both ways. */
const readWhen = (t) => dayLong(t) + " " + hm(t);
/** The suggestion line, as { lead, strong, tail } (strong is the account, set in bold), or null. A reading that is only
 * old is said as a fact, never as an instruction: the hub refreshes an account's reading only when it serves a request,
 * so an idle Fable account's reading ages while nothing is wrong (a HELD reading, #245, is not stale at all). */
function suggestion(arr, accounts, on, fableAccount, labelOf) {
  if (!arr || !accounts.length) return null;
  const name = labelOf(arr.account);
  const why = arr.why ?? (/stale/.test(arr.reason ?? "") ? "stale" : arr.keepOff ? "room" : null);
  if (arr.keepOff && why === "stale") {
    const a = accounts.find((x) => x.email === arr.account);
    const meters = [a?.weekly, a?.fable].filter((m) => m && m.stale);
    if (!a || meters.some((m) => m.utilization === null || !Number.isFinite(toMs(m.observed_at))))
      return { lead: "No reading for ", strong: name, tail: " yet; it appears when the account next serves a request." };
    const at = Math.min(...meters.map((m) => toMs(m.observed_at)));
    return { lead: "", strong: name, tail: "'s reading may be out of date: read " + readWhen(at) + ", and it has served requests since." };
  }
  if (arr.keepOff) return { lead: on ? "Suggested: turn it off. " : "Suggested: keep it off. ", strong: "",
    tail: why === "inactive" ? name + " isn't active on the hub." : "Both accounts need weekly and Fable room to split." };
  return { lead: !on ? "Suggested: turn it on with Fable on " : arr.account === fableAccount ? "Suggested: keep Fable on " : "Suggested: move Fable to ",
    strong: name, tail: ". It has the most Fable and weekly room of the two." };
}
/** The line under the chip when the hub and the log disagree: the hub says on (or off) but the log's newest confirmed
 * change says the opposite, because the change that got it there was made somewhere that does not write the log. */
function logGap(applied, events, labelOf, now) {
  if (applied !== "ON" && applied !== "OFF" && applied !== "ON_WAIT_AT_CAP" && applied !== "DEGRADED") return null;
  const hub = applied === "OFF" ? "off" : "on";
  const newest = logEntries(events, labelOf, now).find((e) => (e.change === "on" || e.change === "off") && e.res === "ok");
  if (!newest || newest.change === hub) return null;
  return "Turned " + hub + " outside this page; the log's last change (" + readWhen(newest.confirmedAt) + ") turned it " + newest.change + ".";
}
/** What the copy button copies and says, from the server's thread name. */
function copyTarget(row) {
  const c = row.name?.copy;
  if (!c) return null;
  return { value: c.value, label: c.kind === "thread" ? "Copy the T3 thread id" : "Copy the session id" };
}

globalThis.RT = { israelZone, time, when, toMs, tokens, family, left, FAMILIES, modelFamily, foldTraffic, familyShares, withOther, tipLines, stackBar, transitions, offBands, axisTicks,
  serves, logEntries, confirmedLine, logGap, suggestion, readWhen, activeSpan, accountCell, copyTarget, shortName, hm, hms, dayLong };

if (typeof document !== "undefined" && document.getElementById("routing")) routingPage();

function routingPage() {
  const $ = (s, r = document) => r.querySelector(s);
  const csrf = $('meta[name="csrf-token"]').content;
  const NS = "http://www.w3.org/2000/svg";
  // The page's CSP (style-src 'self') refuses inline style attributes, so bar widths go through the CSSOM.
  const widths = (root) => { for (const i of root.querySelectorAll("[data-w]")) i.style.width = i.dataset.w + "%"; };
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  let state = null, accounts = [], advice = null, metrics = null, threads = null;
  let ready = false, inflight = false, busy = false, lastRead = null;
  let threadWindow = "3h", logKind = "All", keyHour = null;
  const open = new Set();
  // The split options the next switch sends; filled once from the saved state, then only by the Options popover.
  const opts = { strict: false, spillover: "auto", nonFableSpill: true, allow: false };
  let retryBody = null;

  async function api(path, body, refresh = false) {
    const r = await fetch("/api/" + path, body ? { method: "POST",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf }, body: JSON.stringify(body) } : { headers: refresh ? { "X-Tokenlayer-Refresh": "1" } : {} });
    const data = await r.json();
    if (!r.ok) throw Error(data.error || "Request failed (" + r.status + ")");
    const stale = r.headers.get("X-Tokenlayer-Data-Stale");
    return stale ? { ...data, stale } : data;
  }
  const labelOf = (key) => accounts.find((a) => a.email === key || a.id === key)?.label ?? shortName(key);
  const isOn = () => ["manual", "partition"].includes(state?.state?.requested?.mode);
  const fableEmail = () => $("#fable-account").value || state?.state?.fableAccount || accounts[0]?.email || "";
  const otherEmail = (email) => accounts.find((a) => a.email !== email)?.email ?? "";

  /* ---------------- reading ---------------- */
  async function refresh(revalidate = false) {
    if (inflight) return;
    inflight = true;
    const btn = $("#read-now");
    btn.setAttribute("aria-busy", "true");
    const paths = ["state", "accounts", "recommendation", "metrics?window=48h"];
    try {
      const got = await Promise.allSettled(paths.map((p) => api(p, undefined, revalidate)));
      const [s, a, r, m] = got.map((x) => (x.status === "fulfilled" ? x.value : null));
      if (a) accounts = a;
      if (s) state = s;
      if (r) advice = r;
      if (m) metrics = m;
      if (s && !ready) {
        const st = s.state;
        Object.assign(opts, { strict: !!st.strictFableAccount, spillover: String(st.spillover ?? "auto"),
          nonFableSpill: st.nonFableSpill !== false, allow: !!st.allowNonFableOnFableAccount });
        ready = !!a;
      }
      const failed = got.map((x, i) => (x.status === "rejected" ? paths[i].split("?")[0] : null)).filter(Boolean);
      if (failed.length < paths.length) lastRead = Date.now();
      const status = $("#load-status");
      const notices = [];
      if (failed.length) notices.push((lastRead ? "Last successful read " + hm(lastRead) + "; " : "") +
        "could not read " + failed.join(", ") + " at " + hm(Date.now()));
      if (metrics?.stale) notices.push("Showing the last traffic read. " +
        (metrics.stale === "refresh-failed" ? "The refresh failed." : "Refreshing traffic."));
      status.hidden = !notices.length;
      status.textContent = notices.join(" ");
      $("#read-at").textContent = lastRead ? "read " + hm(lastRead) : "";
      drawSplit(got[0].status === "rejected" ? got[0].reason.message : null);
      drawTraffic(got[3].status === "rejected" ? got[3].reason.message : null);
      drawLog();
    } finally {
      inflight = false;
      btn.removeAttribute("aria-busy");
    }
  }
  async function refreshThreads(revalidate = false) {
    try { threads = await api("sessions?window=" + threadWindow, undefined, revalidate); drawThreads(); }
    catch (e) {
      threads = null;
      drawThreads();
      $("#threads-rows").innerHTML = `<p class="empty">Could not read the threads: ${esc(e.message)}</p>`;
    }
  }

  /* ---------------- Fable split ---------------- */
  function meterCell(label, value, quiet, title) {
    return `<div class="meter" role="cell" data-label="${label}"${title ? ` title="${esc(title)}"` : ""}>` + (value === null
      ? `<b class="quiet">${esc(quiet)}</b>` : `<b${quiet ? ' class="quiet"' : ""}>${value}%</b><span class="bar"><i data-w="${value}"></i></span>`) + "</div>";
  }
  function cooldownWords(list) {
    if (!Array.isArray(list) || !list.length) return { text: "None", title: "" };
    const one = (x) => (x.model_key ? family(x.model_key) : "All models") + (Number.isFinite(toMs(x.retry_at)) ? " until " + hm(toMs(x.retry_at)) : "");
    return { text: one(list[0]) + (list.length > 1 ? " +" + (list.length - 1) : ""), title: list.map(one).join("; ") };
  }
  function laneRow(models, color, a, fableHere) {
    const w = left(a.weekly?.utilization), f = left(a.fable?.utilization);
    const read = (m) => (m && Number.isFinite(toMs(m.observed_at)) ? "Read " + readWhen(toMs(m.observed_at)) +
      (m.held ? "; unchanged since, as nothing has gone through this account since" : m.stale ? "; may be out of date" : "") : "No reading yet");
    const count = state?.state?.resets?.[a.email]?.left;
    const cool = cooldownWords(a.cooldowns);
    return `<div class="lane" role="row">
<div class="models" role="cell"><i class="sw ${color}"></i>${esc(models)}</div>
<div class="wire" role="cell" aria-hidden="true"><i class="${color}"></i></div>
<div class="acct" role="cell" title="${esc(a.label)}"><span>${esc(a.label)}</span></div>
${meterCell("Weekly left", w, w === null ? "No reading" : a.weekly?.stale, read(a.weekly))}
${fableHere ? meterCell("Fable left", f, f === null ? "No reading" : a.fable?.stale, read(a.fable)) : meterCell("Fable left", null, "Not used here")}
<div class="resets" role="cell" data-label="Resets left"><b>${count === null || count === undefined ? "Unknown" : count + " left"}</b><button class="btn ghost small" type="button" data-reset="${esc(a.email)}" aria-expanded="false" aria-controls="pop-reset">Resets</button></div>
<div class="cool" role="cell" data-label="Hub cooldown"${cool.title ? ` title="${esc(cool.title)}"` : ""}>${esc(cool.text)}</div>
</div>`;
  }
  function familiesOf(a) {
    const names = [...new Set((a?.catalog ?? []).filter((m) => !isFable(m)).map(family))]
      .filter((n) => ["Opus", "Sonnet", "Haiku"].includes(n));
    return names.length ? ["Opus", "Sonnet", "Haiku"].filter((n) => names.includes(n)).join(", ") : "Other models";
  }
  function drawSplit(error) {
    const st = state?.state, applied = state?.applied ?? "UNKNOWN";
    // The Fable-account picker: labels shown, emails as values. Keep the person's pick across reads.
    const pick = $("#fable-account"), prior = pick.value;
    pick.replaceChildren(...accounts.map((a) => Object.assign(document.createElement("option"), { value: a.email, textContent: a.label })));
    pick.value = accounts.some((a) => a.email === prior) ? prior
      : (isOn() ? st?.fableAccount : advice?.arrangement?.account) || st?.fableAccount || accounts[0]?.email || "";
    const power = $("#power-btn");
    power.disabled = !state || !accounts.length;
    power.textContent = isOn() ? "Turn off" : "Turn on";
    // The state chip and its line.
    const chip = $("#split-state"), conf = $("#split-confirmed");
    const chips = { ON: ["On", ""], ON_WAIT_AT_CAP: ["On", ""], DEGRADED: ["On, partly", " warn"], OFF: ["Off", " off"],
      APPLYING: ["Applying", " busy"], UNKNOWN: ["Not confirmed", " warn"] };
    const [word, cls] = busy ? ["Applying", " busy"] : chips[applied] ?? ["Not confirmed", " warn"];
    chip.className = "state" + cls;
    chip.lastElementChild.textContent = state ? word : error ? "Unknown" : "Reading…";
    conf.textContent = busy || applied === "APPLYING" ? "waiting for the hub to read it back"
      : applied === "ON_WAIT_AT_CAP" ? "Fable is paused at its cap on " + labelOf(st?.fableAccount) + "; press a reset in Claude when you want more"
      : applied === "ON" || applied === "OFF" ? confirmedLine(applied, state.events, labelOf, Date.now())
      : state ? "" : error ? "Could not read the split: " + error : "";
    const notice = $("#notice");
    const problem = state && !busy && ["UNKNOWN", "DEGRADED"].includes(applied) ? state.reason : "";
    if (problem) { notice.hidden = false; notice.textContent = "The hub says: " + problem; }
    else if (!notice.dataset.sticky) notice.hidden = true;
    // Suggested: one plain sentence from the recommendation (or, for an old reading, a fact and no instruction).
    const sg = suggestion(advice?.arrangement, accounts, isOn(), st?.fableAccount, labelOf), sugg = $("#suggest");
    sugg.innerHTML = sg ? esc(sg.lead) + (sg.strong ? `<b>${esc(sg.strong)}</b>` : "") + esc(sg.tail) : "";
    sugg.title = sg ? advice.arrangement.reason : "";
    // The hub and the log disagree (the log on disk can miss a change made elsewhere): say so once, plainly.
    const gap = $("#split-gap"), gapText = state && !busy ? logGap(applied, state.events, labelOf, Date.now()) : null;
    gap.hidden = !gapText;
    gap.lastElementChild.textContent = gapText ?? "";
    // The lanes: model → account. While the split is on, Fable has its own lane; when off, every model goes to both.
    const head = `<div class="lane-head" role="row"><span role="columnheader">Models</span><span></span><span role="columnheader">Account</span><span role="columnheader">Weekly left</span><span role="columnheader">Fable left</span><span role="columnheader">Resets left</span><span role="columnheader">Hub cooldown</span></div>`;
    const lanes = $("#lanes"), spill = $("#spill");
    if (!accounts.length) { lanes.innerHTML = `<p class="empty">${error ? "Could not read the accounts." : "Reading…"}</p>`; spill.hidden = true; return; }
    const shownOn = applied === "OFF" ? false : ["ON", "ON_WAIT_AT_CAP", "DEGRADED"].includes(applied) ? true : isOn();
    if (shownOn && st?.fableAccount) {
      const fa = accounts.find((a) => a.email === st.fableAccount) ?? accounts[0];
      const others = accounts.filter((a) => a !== fa);
      lanes.innerHTML = head + laneRow("Fable", "fable", fa, true) + others.map((o) => laneRow(familiesOf(o), "other", o, false)).join("");
      widths(lanes);
      spill.hidden = false;
      const o = others[0]?.label ?? "the other account";
      spill.lastElementChild.textContent = st.nonFableSpill !== false
        ? "If " + o + " runs out, other models spill to " + fa.label + "."
        : "If " + o + " runs out, other models wait for it.";
    } else {
      const ordered = [...accounts].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
      const ranked = new Set(accounts.map((a) => a.priority ?? 0)).size > 1;
      lanes.innerHTML = head + ordered.map((a, i) => laneRow(ranked ? (i === 0 ? "Every model, first" : "Every model, then") : "Every model", "other", a, true)).join("");
      widths(lanes);
      spill.hidden = true;
    }
  }

  /* ---------------- tokens per hour ---------------- */
  const svgEl = (tag, attrs, parent) => {
    const e = document.createElementNS(NS, tag);
    for (const k in attrs) e.setAttribute(k, attrs[k]);
    if (parent) parent.append(e);
    return e;
  };
  const topPath = (x, y, w, h, r) => {
    r = Math.min(r, w / 2, h);
    return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
  };
  function niceMax(v) {
    if (v <= 0) return 1e6;
    const p = Math.pow(10, Math.floor(Math.log10(v))), n = v / p;
    return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 4 ? 4 : n <= 5 ? 5 : 10) * p;
  }
  function drawTraffic(error) {
    const box = $("#traffic-rows");
    if (!metrics) { box.innerHTML = `<p class="empty">${error ? "Could not read the hub's traffic: " + esc(error) : "Reading…"}</p>`; return; }
    if (!accounts.length) { box.innerHTML = `<p class="empty">No Claude accounts read yet.</p>`; return; }
    const now = Date.now(), start = Math.floor(now / HOUR) * HOUR - 47 * HOUR, end = now;
    const data = foldTraffic(metrics.rows || [], accounts, start);
    const bands = offBands(state?.events, state?.applied, start, end);
    // A keyboard reader's place survives the 30 s re-read: the same row keeps focus and the same hour stays shown.
    const kept = box.contains(document.activeElement) ? { row: Number(document.activeElement.dataset.row), i: keyHour } : null;
    box.replaceChildren();
    const narrow = innerWidth <= 760;
    const hourTotal = (h) => FAMILIES.reduce((s, f) => s + h[f.key], 0);
    const max = niceMax(Math.max(0, ...data.flatMap((d) => d.hours.map(hourTotal))));
    // "Other models" earns a legend entry and a tooltip line only while an unknown model appeared in the window (tokens or not).
    const other = withOther(data);
    $("#lg-other").hidden = !other;
    const padL = 40, padT = 18, padB = 4;
    data.forEach((d, row) => {
      const r = document.createElement("div");
      r.className = "traffic-row";
      const shares = familyShares(d);
      const said = shares.map((f) => f.name + " " + f.pct).join(", ");
      r.innerHTML = `<div class="t-label"><h3>${esc(d.label)}</h3><div class="n">${tokens(d.total)}</div><div class="s">tokens${d.e429 ? ", " + d.e429 + " rate-limited" : ""}</div>` +
        (shares.length ? `<div class="fam">${shares.map((f, i) => `<span><i class="sw ${f.key}"></i>${f.name} ${f.pct}${i < shares.length - 1 ? "," : ""}</span>`).join(" ")}</div>` : "") +
        `</div><div class="t-chart"></div>`;
      box.append(r);
      const wrap = $(".t-chart", r);
      const W = Math.max(200, wrap.clientWidth), Hh = narrow ? 96 : 118;
      // Focusable: ←/→ (Home/End) move the same hover column and tooltip as the pointer, for keyboard readers.
      const svg = svgEl("svg", { class: "rt-chart", width: W, height: Hh, viewBox: `0 0 ${W} ${Hh}`, role: "img", tabindex: 0,
        "data-row": row, "aria-label": `${d.label}: tokens per hour over the last 48 hours, ${tokens(d.total)} in total${said ? ": " + said.replace(/<1%/g, "under 1%") : ""}. ` +
        "Use the arrow keys to read each hour." }, wrap);
      const plotW = W - padL, plotH = Hh - padT - padB, base = padT + plotH;
      const x = (t) => padL + ((t - start) / (48 * HOUR)) * plotW;
      const y = (v) => base - (v / max) * plotH;
      for (const [a, b] of bands) {
        const bx = x(a), bw = Math.max(2, x(b) - bx);
        svgEl("rect", { class: "off-band", x: bx, y: padT - 14, width: bw, height: plotH + 14, rx: 4 }, svg);
        if (row === 0 && bw > 52) svgEl("text", { x: bx + 6, y: padT - 3, class: "band-label" }, svg).textContent = "Split off";
      }
      for (const v of [0, max / 2, max]) {
        svgEl("line", { x1: padL, x2: W, y1: y(v), y2: y(v), class: v === 0 ? "base" : "grid" }, svg);
        svgEl("text", { x: padL - 8, y: y(v) + 4, "text-anchor": "end" }, svg).textContent = v === 0 ? "0" : tokens(v);
      }
      const slot = plotW / 48, bw2 = Math.max(2, slot - (narrow ? 1.5 : 3));
      d.hours.forEach((h, i) => {
        const bx0 = padL + i * slot + (slot - bw2) / 2;
        // Baseline up (see stackBar); only the top segment gets the rounded end.
        const segs = stackBar(h, max, plotH);
        let top = base;
        segs.forEach((g, k) => {
          top = base - g.y - g.hh;
          const cls = "fam-seg m-" + g.key;
          if (k === segs.length - 1) svgEl("path", { d: topPath(bx0, top, bw2, g.hh, 2), class: cls }, svg);
          else svgEl("rect", { x: bx0, y: top, width: bw2, height: g.hh, class: cls }, svg);
        });
        if (h.e429) {
          const ty = top - 9, cx = bx0 + bw2 / 2;
          svgEl("path", { d: `M${cx},${ty} l4,7 h-8z`, class: "m-429" }, svg);
        }
      });
      const hl = svgEl("rect", { y: padT - 2, width: slot, height: plotH + 2, class: "hover-col", rx: 3, opacity: 0 }, null);
      svg.insertBefore(hl, svg.firstChild);
      const hit = svgEl("rect", { x: padL, y: 0, width: plotW, height: Hh, fill: "transparent" }, svg);
      // The keyboard focus ring wraps the plot only, clear of the y labels on its left ("500 M", "0"), which an outline on the
      // whole svg crossed. CSS shows it on :focus-visible; the svg keeps a transparent outline for forced-colours mode.
      svgEl("rect", { class: "focus-ring", x: padL - 5, y: 1, width: plotW + 6, height: Hh, rx: 6 }, svg);
      const show = (i, ev) => {
        hl.setAttribute("x", padL + i * slot);
        hl.setAttribute("opacity", 1);
        showTip(d, d.hours[i], bands, ev, end, other);
      };
      const hide = () => { hl.setAttribute("opacity", 0); $("#traffic-tip").classList.remove("on"); };
      hit.addEventListener("pointermove", (ev) => {
        const rect = svg.getBoundingClientRect();
        show(Math.max(0, Math.min(47, Math.floor((ev.clientX - rect.left - padL) / slot))), ev);
      });
      hit.addEventListener("pointerleave", hide);
      const atKey = (i) => {
        keyHour = i;
        const rect = svg.getBoundingClientRect();
        show(i, { clientX: rect.left + padL + (i + 0.5) * slot, clientY: rect.top + padT });
      };
      svg.addEventListener("focus", () => atKey(keyHour ?? 47));
      svg.addEventListener("blur", hide);
      svg.addEventListener("keydown", (ev) => {
        const i = keyHour ?? 47;
        const to = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: 47 }[ev.key];
        if (to === undefined) return;
        ev.preventDefault();
        atKey(Math.max(0, Math.min(47, to)));
      });
      if (kept && kept.row === row) queueMicrotask(() => svg.focus({ preventScroll: true }));
    });
    // One shared Israel-time axis under both rows.
    const ax = document.createElement("div");
    ax.className = "axis-row";
    ax.innerHTML = `<div></div><div class="t-chart"></div>`;
    box.append(ax);
    const wrap = $(".t-chart", ax), W = Math.max(200, wrap.clientWidth), plotW = W - padL;
    const svg = svgEl("svg", { class: "rt-chart axis", width: W, height: 38, viewBox: `0 0 ${W} 38`, "aria-hidden": "true" }, wrap);
    const { ticks, now: nowTick } = axisTicks(start, end, narrow ? 12 : 6);
    for (const t of ticks) {
      const xx = padL + t.frac * plotW;
      if (xx > W - (narrow ? 70 : 64)) continue; // the right end is "Now"
      const anchor = xx - padL < 20 ? "start" : "middle";
      svgEl("line", { x1: xx, x2: xx, y1: 0, y2: 5, class: "tick-line" }, svg);
      svgEl("text", { x: xx, y: 19, "text-anchor": anchor, class: "tick-time" }, svg).textContent = t.label;
      if (t.day) svgEl("text", { x: xx, y: 34, "text-anchor": anchor }, svg).textContent = t.day;
    }
    svgEl("text", { x: W, y: 19, "text-anchor": "end", class: "tick-time" }, svg).textContent = nowTick.label;
    svgEl("text", { x: W, y: 34, "text-anchor": "end" }, svg).textContent = nowTick.clock;
  }
  function showTip(d, h, bands, ev, end, other) {
    const tip = $("#traffic-tip");
    const off = bands.some(([a, b]) => Math.min(b, h.t + HOUR) - Math.max(a, h.t) > HOUR / 2);
    // Every family, top of the stack first (see tipLines); one seen with no tokens names its requests.
    tip.innerHTML = `<div class="t">${esc(d.label)}, ${F_WD.format(h.t)} ${hm(h.t)} to ${hm(Math.min(h.t + HOUR, end))}${off ? ", split off" : ""}</div>
${tipLines(h, other).map((f) => `<div class="r${f.zero ? " zero" : ""}" data-family="${f.key}"><i class="sw ${f.key}"></i>${f.name}` +
  (!f.tokens && f.req ? `<span class="rq">${f.req.toLocaleString("en")} request${f.req === 1 ? "" : "s"}</span>` : "") + `<b>${tokens(f.tokens)}</b></div>`).join("\n")}
<div class="r q">Requests<b>${h.req.toLocaleString("en")}</b></div>` +
      (h.e429 ? `<div class="r q"><svg class="tri" aria-hidden="true"><use href="#i-tri"/></svg>Rate-limited<b>${h.e429}</b></div>` : "");
    const host = $("#traffic").getBoundingClientRect();
    const tw = tip.offsetWidth, th = tip.offsetHeight;
    let l = ev.clientX - host.left + 14, t = ev.clientY - host.top - th - 12;
    if (t < 8) t = ev.clientY - host.top + 14;
    if (l + tw > host.width - 12) l = ev.clientX - host.left - tw - 14;
    tip.style.left = Math.max(8, l) + "px";
    tip.style.top = t + "px";
    tip.classList.add("on");
  }

  /* ---------------- top threads ---------------- */
  function drawThreads() {
    const rows = threads?.rows ?? [];
    const box = $("#threads-rows");
    // One plain line; it says how to read Active only when a row names a day.
    const dated = rows.some((r) => /^[A-Z]/.test(activeSpan(r.first_at, r.last_at, Date.now())));
    $("#threads-sub").textContent = "The 10 threads that used the most Claude tokens in the last " +
      (threadWindow === "3h" ? "3 hours" : "24 hours") + (dated ? ". Active times are today's unless a day is shown." : ".");
    if (threads?.stale) $("#threads-sub").textContent += " Showing the last read. " +
      (threads.stale === "refresh-failed" ? "The refresh failed." : "Refreshing threads.");
    if (!rows.length) { box.innerHTML = `<p class="empty">No Claude requests through the hub in the last ${threadWindow === "3h" ? "3 hours" : "24 hours"}.</p>`; return; }
    const max = Math.max(1, ...rows.map((r) => Number(r.tokens) || 0));
    const now = Date.now();
    box.innerHTML = rows.map((r) => {
      const tok = Number(r.tokens) || 0, fab = Number(r.fable_tokens) || 0;
      const w = (100 * tok) / max, f = tok ? (w * fab) / tok : 0, o = w - f;
      const acc = accountCell(r.accountLabels ?? r.accounts);
      const name = r.name ?? { title: r.session_id || "No session id", where: "", t3: false };
      const copy = copyTarget(r);
      const hover = (name.threadId ? "T3 thread " + name.threadId + "\n" : "") + (r.session_id ? "Session " + r.session_id : "No session id");
      return `<div class="th-row" role="row">
<div class="thread" role="cell">
<div class="tx" title="${esc(hover)}"><b>${esc(name.title)}</b><span class="where${name.t3 ? "" : " noid"}">${esc(name.where)}</span></div>
${copy ? `<button class="icon-btn copy" type="button" data-copy="${esc(copy.value)}" data-copy-label="${esc(copy.label)}" aria-label="${esc(copy.label)}" title="${esc(copy.label)}"><svg aria-hidden="true"><use href="#i-copy"/></svg></button>` : ""}
</div>
<div class="tok" role="cell" aria-label="${tokens(tok)} tokens"><span class="track">${o > 0.2 ? `<i class="other" data-w="${o.toFixed(2)}"></i>` : ""}${f > 0.2 ? `<i class="fable" data-w="${f.toFixed(2)}"></i>` : ""}</span><b>${tokens(tok)}</b></div>
<div class="num r" role="cell" data-label="Fable">${Math.round(Number(r.fable_pct) || 0)}%</div>
<div class="num r" role="cell" data-label="Requests">${(Number(r.requests) || 0).toLocaleString("en")}</div>
<div class="acc${acc.many ? " both" : ""}" role="cell" data-label="Account" title="${esc(acc.title)}">${esc(acc.text)}</div>
<div class="when" role="cell" data-label="Active">${activeSpan(r.first_at, r.last_at, now)}</div>
</div>`;
    }).join("");
    widths(box);
  }

  /* ---------------- event log ---------------- */
  const RES = { ok: ["Confirmed", "i-check", ""], saved: ["Saved", "i-check", ""], bad: ["Not confirmed", "i-warn", "bad"],
    wait: ["Waiting for the hub", "i-clock", "wait"] };
  function drawLog() {
    const all = logEntries(state?.events, labelOf, Date.now());
    const count = (k) => (k === "All" ? all.length : all.filter((e) => e.kind === k).length);
    $("#log-tabs").innerHTML = ["All", "Split", "Reset"].map((k) =>
      `<button class="tab" role="tab" type="button" data-kind="${k}" aria-selected="${k === logKind}">${k === "Reset" ? "Resets" : k}<span class="n">${count(k)}</span></button>`).join("");
    const list = all.filter((e) => logKind === "All" || e.kind === logKind);
    const box = $("#log-list");
    if (!state) return;
    if (!list.length) { box.innerHTML = `<p class="empty">Nothing recorded yet.</p>`; return; }
    const today = dayLong(Date.now()), yday = dayLong(Date.now() - 24 * HOUR);
    let day = "", html = "";
    for (const e of list) {
      const d = dayLong(e.t);
      if (d !== day) { day = d; html += `<div class="day">${d === today ? "Today, " + d : d === yday ? "Yesterday, " + d : d}</div>`; }
      const [rt, ri, rc] = RES[e.res] ?? RES.ok;
      const isOpen = open.has(e.key);
      html += `<div class="entry" data-key="${esc(e.key)}" data-open="${isOpen}">
<button type="button" aria-expanded="${isOpen}">
<svg class="chev" aria-hidden="true"><use href="#i-chev"/></svg>
<span class="e-time">${hms(e.t)}</span><span class="kind">${e.kind}</span><span class="e-sum">${esc(e.sum)}</span>
<span class="result ${rc}"><svg aria-hidden="true"><use href="#${ri}"/></svg>${rt}</span><span class="who">${esc(e.actor)}</span>
</button>
<div class="detail"><div><div class="steps">
${e.steps.map((s) => `<span class="s-t">${hms(s.t)}</span><span class="s-k">${esc(s.k)}</span><span class="s-d${s.bad ? " bad" : ""}">${s.bad ? '<svg aria-hidden="true"><use href="#i-warn"/></svg>' : ""}<span>${esc(s.d)}</span></span>`).join("")}
<span class="who-line">By ${esc(e.actor)}</span>
${e.op ? `<span class="op">Operation ${esc(e.op.slice(0, 8))}<button class="icon-btn copy" type="button" data-copy="${esc(e.op)}" data-copy-label="Copy the operation id" aria-label="Copy the operation id" title="Copy the operation id"><svg aria-hidden="true"><use href="#i-copy"/></svg></button></span>` : ""}
</div></div></div>
</div>`;
    }
    box.innerHTML = html;
  }

  /* ---------------- popovers (scale from their trigger) ---------------- */
  let openPop = null, openBtn = null;
  function place(pop, btn) {
    const r = btn.getBoundingClientRect(), pw = pop.offsetWidth;
    let l = r.right + scrollX - pw;
    l = Math.max(16, Math.min(l, scrollX + innerWidth - pw - 16));
    pop.style.left = l + "px";
    pop.style.top = r.bottom + scrollY + 8 + "px";
    pop.style.transformOrigin = `${r.right + scrollX - l - r.width / 2}px top`;
  }
  function closePop(revert = true) {
    if (!openPop) return;
    if (revert && openPop.id === "pop-power" && openPop.dataset.mode === "move") $("#fable-account").value = state?.state?.fableAccount ?? "";
    openPop.dataset.state = "closed";
    openBtn?.setAttribute("aria-expanded", "false");
    openBtn?.focus({ preventScroll: true });
    openPop = openBtn = null;
  }
  function showPop(pop, btn) {
    if (openPop === pop && openBtn === btn) return closePop();
    closePop();
    place(pop, btn);
    pop.dataset.state = "open";
    btn.setAttribute("aria-expanded", "true");
    openPop = pop; openBtn = btn;
    pop.querySelector("button:not([hidden]):not([disabled]), select, input")?.focus({ preventScroll: true });
  }
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closePop(); });
  document.addEventListener("click", (ev) => {
    if (openPop && !openPop.contains(ev.target) && !openBtn?.contains(ev.target) && ev.target.id !== "fable-account") closePop();
  });
  addEventListener("resize", () => { closePop(); clearTimeout(resizeTimer); resizeTimer = setTimeout(() => drawTraffic(null), 80); });
  let resizeTimer;

  /* ---------------- writes: same endpoints and bodies as before ---------------- */
  function switchBody(on, account) {
    return { account, on, mode: "partition", nonFableSpill: opts.nonFableSpill, strict: opts.strict,
      spillover: opts.spillover === "auto" ? "auto" : opts.spillover === "true", allowNonFableOnFableAccount: opts.allow };
  }
  async function applySwitch(body) {
    busy = true;
    $("#notice").hidden = true;
    delete $("#notice").dataset.sticky;
    drawSplit(null);
    try { await api("switch", body); }
    catch (e) { const n = $("#notice"); n.hidden = false; n.dataset.sticky = "1"; n.textContent = "Not applied: " + e.message; }
    finally { busy = false; await refresh(); }
  }
  function powerPop(mode, anchor) {
    const pop = $("#pop-power"), fa = fableEmail(), other = labelOf(otherEmail(fa)), fl = labelOf(fa);
    pop.dataset.mode = mode;
    const text = {
      off: ["Turn off the Fable split?", `Both accounts will serve every model. Fable can use up ${other}'s weekly room too. You can turn it back on here.`, "Turn off"],
      on: ["Turn on the Fable split?", `Fable will go to ${fl} first, and every other model to ${other}. The hub reads the change back before this page says it's on.`, "Turn on"],
      move: [`Move Fable to ${fl}?`, `Fable will go to ${fl} first, and every other model to ${other}. The hub reads the change back before this page says it's done.`, "Move Fable"],
    }[mode];
    $("#power-h").textContent = text[0];
    $("#power-body").textContent = text[1];
    $("#power-go").textContent = text[2];
    showPop(pop, anchor);
  }
  $("#power-btn").addEventListener("click", (e) => powerPop(isOn() ? "off" : "on", e.currentTarget));
  $("#fable-account").addEventListener("change", (e) => {
    if (isOn() && e.target.value !== state?.state?.fableAccount) powerPop("move", e.target);
    drawOptionWords();
  });
  $("#power-go").addEventListener("click", () => {
    const mode = $("#pop-power").dataset.mode;
    closePop(false);
    applySwitch(switchBody(mode !== "off", fableEmail()));
  });
  // Options: the cap rule and both reserve choices go with the next switch (now, if the split is on); the spill box saves at once.
  function drawOptionWords() {
    const fa = labelOf(fableEmail()), other = labelOf(otherEmail(fableEmail()));
    $("#opt-strict-t").textContent = `Keep ${fa} for Fable only`;
    $("#opt-strict-s").textContent = `Other models use ${other}.`;
    $("#opt-spill-t").textContent = `Spill other models to ${fa} when ${other} is capped`;
    $("#opt-allow-t").textContent = `Allow other models on ${fa} anyway`;
    $("#opt-note").textContent = isOn() ? "The cap rule and both reserve options apply when you press Apply; the hub reads them back."
      : "These apply when you turn the split on.";
    $("#opt-apply").textContent = isOn() ? "Apply" : "Save";
  }
  $("#options-btn").addEventListener("click", (e) => {
    $("#opt-spillover").value = opts.spillover;
    $("#opt-strict").checked = opts.strict;
    $("#opt-spill").checked = state?.state ? state.state.nonFableSpill !== false : opts.nonFableSpill;
    $("#opt-allow").checked = opts.allow;
    drawOptionWords();
    showPop($("#pop-options"), e.currentTarget);
  });
  $("#opt-spill").addEventListener("change", async (e) => {
    const box = e.target;
    try { await api("non-fable-spill", { nonFableSpill: box.checked }); opts.nonFableSpill = box.checked; await refresh(); }
    catch (err) {
      box.checked = state?.state?.nonFableSpill !== false;
      const n = $("#notice"); n.hidden = false; n.dataset.sticky = "1"; n.textContent = "Not saved: " + err.message;
    }
  });
  $("#opt-apply").addEventListener("click", () => {
    Object.assign(opts, { spillover: $("#opt-spillover").value, strict: $("#opt-strict").checked, allow: $("#opt-allow").checked });
    closePop(false);
    if (isOn()) applySwitch(switchBody(true, fableEmail()));
  });
  // Resets: a row action that opens the same two actions the old forms did.
  let resetAccount = null;
  function resetView(v) { $("#pop-reset").querySelectorAll("[data-view]").forEach((x) => { x.hidden = x.dataset.view !== v; }); }
  function fillReset() {
    const a = accounts.find((x) => x.email === resetAccount);
    const count = state?.state?.resets?.[resetAccount]?.left;
    const known = count !== null && count !== undefined;
    $("#pop-reset").querySelectorAll(".r-acct").forEach((x) => { x.textContent = labelOf(resetAccount); });
    $("#pop-reset").querySelector(".r-left").textContent = known ? count + " left" : "Count unknown";
    $("#press-body").textContent = `This clears the hub's cooldown on ${labelOf(resetAccount)} and ` +
      (known ? `changes the count from ${count} to ${Math.max(0, count - 1)}.` : "counts one down once the count is known.") +
      " It does not reset Anthropic's limit; only the button in Claude does.";
    $("#reset-policy").textContent = a?.capPolicy ?? "";
    $("#count-n").textContent = String(known ? count : 0);
  }
  document.addEventListener("click", (ev) => {
    const rb = ev.target.closest("[data-reset]");
    if (rb) {
      resetAccount = rb.dataset.reset;
      retryBody = null;
      $("#press-go").hidden = false; $("#press-retry").hidden = true; $("#press-error").hidden = true;
      $("#count-ok").checked = false; $("#count-go").disabled = true; $("#count-error").hidden = true;
      fillReset(); resetView("menu");
      return showPop($("#pop-reset"), rb);
    }
    if (ev.target.closest("[data-close]")) return closePop();
    const go = ev.target.closest("[data-go]");
    if (go) { resetView(go.dataset.go); $("#pop-reset").querySelector(`[data-view="${go.dataset.go}"] button:not([hidden])`)?.focus({ preventScroll: true }); return; }
    const st = ev.target.closest("[data-step]");
    if (st) { const n = $("#count-n"); n.textContent = String(Math.max(0, Math.min(3, Number(n.textContent) + Number(st.dataset.step)))); }
  });
  $("#count-ok").addEventListener("change", (e) => { $("#count-go").disabled = !e.target.checked; });
  async function press(body) {
    const go = $("#press-go"), retry = $("#press-retry");
    go.disabled = retry.disabled = true;
    try {
      await api("reset-pressed", body);
      retryBody = null;
      closePop(false);
      await refresh();
    } catch (e) {
      retryBody = body;
      const err = $("#press-error"); err.hidden = false; err.textContent = "Not recorded: " + e.message;
      go.hidden = true; retry.hidden = false;
    } finally { go.disabled = retry.disabled = false; }
  }
  $("#press-go").addEventListener("click", () => press({ account: resetAccount, opId: crypto.randomUUID() }));
  $("#press-retry").addEventListener("click", () => { if (retryBody) press(retryBody); });
  $("#count-go").addEventListener("click", async () => {
    const btn = $("#count-go");
    btn.disabled = true;
    try {
      await api("resets", { account: resetAccount, left: Number($("#count-n").textContent), confirmed: $("#count-ok").checked });
      closePop(false);
      await refresh();
    } catch (e) { const err = $("#count-error"); err.hidden = false; err.textContent = "Not saved: " + e.message; }
    finally { btn.disabled = !$("#count-ok").checked; }
  });

  /* ---------------- copy, tabs, window, log lines ---------------- */
  document.addEventListener("click", async (ev) => {
    const b = ev.target.closest("[data-copy]");
    if (!b) return;
    ev.stopPropagation();
    try { await navigator.clipboard.writeText(b.dataset.copy); } catch { /* clipboard refused: the id is still in the title */ }
    const u = b.querySelector("use");
    u.setAttribute("href", "#i-check");
    b.title = "Copied";
    setTimeout(() => { u.setAttribute("href", "#i-copy"); b.title = b.dataset.copyLabel; }, 1400);
  }, true);
  $("#threads-window").addEventListener("click", (ev) => {
    const b = ev.target.closest("button");
    if (!b || b.dataset.window === threadWindow) return;
    threadWindow = b.dataset.window;
    for (const x of $("#threads-window").children) x.setAttribute("aria-pressed", String(x === b));
    refreshThreads();
  });
  $("#log-tabs").addEventListener("click", (ev) => {
    const b = ev.target.closest(".tab");
    if (!b) return;
    logKind = b.dataset.kind;
    drawLog();
  });
  $("#log-list").addEventListener("click", (ev) => {
    if (ev.target.closest("[data-copy]")) return;
    const b = ev.target.closest(".entry > button");
    if (!b) return;
    const e = b.parentElement, isOpen = e.dataset.open !== "true";
    e.dataset.open = String(isOpen);
    b.setAttribute("aria-expanded", String(isOpen));
    if (isOpen) open.add(e.dataset.key); else open.delete(e.dataset.key);
  });
  $("#read-now").addEventListener("click", () => { refresh(true); refreshThreads(true); });

  refresh();
  refreshThreads();
  setInterval(refresh, 30000);
}
