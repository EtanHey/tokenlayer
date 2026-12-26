// The hub routes automatically when the Fable split is on. The pure helpers are exported on globalThis.RT for tests.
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
const F_DM = fmt({ day: "numeric", month: "short" });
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
// Exactly the controller's rule (src/fable/core.ts isFable): only `claude-fable-…` ids are Fable (R-258b).
const isFable = (model) => String(model ?? "").startsWith("claude-fable-");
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

const { FAMILIES, modelFamily, namedModels, tokenSegments, tokenDetails, tokenBar } = globalThis.ModelFamilies;
/** The span picker on Tokens per hour: what each span reads and how its title, bars and axis read. The default is 48 h.
 * `late` is the age from which its read counts as late. The server shares one copy for a while (METRICS_TTL in server.ts:
 * 15 s, 1 min, 2 min), so in normal use the shown copy gets one such life plus two polls old: 75 s, 2 min, 3 min. */
const TOKEN_SPANS = {
  "48h": { label: "48 h", title: "Tokens per hour, last 48 hours", per: "hour", over: "the last 48 hours", late: 2 * 60000 },
  "7d": { label: "7 d", title: "Tokens per 6 hours, last 7 days", per: "6 hours", over: "the last 7 days", late: 3 * 60000 },
  "30d": { label: "30 d", title: "Tokens per day, last 30 days", per: "day", over: "the last 30 days", late: 4 * 60000 },
};
const DEFAULT_TOKEN_SPAN = "48h";
/** Top threads' window (`?threads=`), in the same words the feedback line uses. The default is 3 h. */
const THREAD_WINDOWS = { "3h": { label: "3 h" }, "24h": { label: "24 h" } };
const DEFAULT_THREAD_WINDOW = "3h";
/** The span a page URL asks for (`?span=`, or `key`), or the default when it names none or one this view does not have. */
function spanFromURL(search, allowed, fallback, key = "span") {
  let v = null;
  try { v = new URLSearchParams(search || "").get(key); } catch { v = null; }
  return v !== null && Object.prototype.hasOwnProperty.call(allowed, v) ? v : fallback;
}
/** The same query with `key` set, or dropped when it is the default (so the plain address stays the default view). */
function spanQuery(search, span, fallback, key = "span") {
  const q = new URLSearchParams(search || "");
  if (span === fallback) q.delete(key); else q.set(key, span);
  const out = q.toString();
  return out ? "?" + out : "";
}
const F_HMS_N = fmt({ hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
/** Israel clock of t as numbers. */
function ilClock(t) {
  const p = {};
  for (const x of F_HMS_N.formatToParts(t)) p[x.type] = Number(x.value);
  return { h: p.hour % 24, m: p.minute, s: p.second };
}
/** The start of the Israel-clock bar of `bucketHours` (1, 6 or 24) holding t: the same rule as the server's
 * spanBuckets() in src/dashboard/overview.ts (tests/dashboard/spans-ui.test.ts holds them equal). */
function barStart(t, bucketHours) {
  if (bucketHours === 1) return Math.floor(t / HOUR) * HOUR;
  const c = ilClock(t), floor = c.h - (c.h % bucketHours);
  let at = t - (((c.h - floor) * 60 + c.m) * 60 + c.s) * 1000 - (((t % 1000) + 1000) % 1000);
  for (let guard = 0; guard < 2 && ilClock(at).h !== floor; guard++) at += (ilClock(at).h === (floor + 23) % 24 ? 1 : -1) * HOUR;
  return at;
}
/** Where the bar starting at `t` ends: the next bar's start. On a clock-change day a 6-hour bar is 5 or 7 hours long and a
 * day is 23 or 25 (one hour past the plain length is always inside the next bar). */
function barEnd(t, bucketHours) {
  return bucketHours === 1 ? t + HOUR : barStart(t + (bucketHours + 1) * HOUR, bucketHours);
}
/** The `count` bars ending with the one holding `now`, oldest first. The page draws on its own clock, so a cached read
 * never shifts the chart. */
function spanBars(bucketHours, count, now) {
  const out = [barStart(now, bucketHours)];
  while (out.length < count) out.unshift(barStart(out[0] - 1, bucketHours));
  return out;
}
/** Index of the bar holding t: the last bar starting at or before it; -1 before the first. */
function barIndex(bars, t) {
  if (!Number.isFinite(t) || !bars.length || t < bars[0]) return -1;
  let lo = 0, hi = bars.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (bars[mid] <= t) lo = mid; else hi = mid - 1; }
  return lo;
}
/** Tokens by model family, requests and 429s per Claude account in each bar. `bars` is the bar starts (spanBars); a
 * number is the older form, 48 hourly bars from that start. A bar that ends before `firstAt` (where
 * the hub's records begin) is `none`: drawn as "no records", never as a quiet zero. */
function foldTraffic(rows, accounts, bars, firstAt) {
  const starts = Array.isArray(bars) ? bars : Array.from({ length: 48 }, (_, i) => bars + i * HOUR);
  const first = toMs(firstAt);
  // A row from after the last bar is outside the window (a day bar is allowed its 25th hour on the autumn clock change).
  const step = starts.length > 1 ? starts[starts.length - 1] - starts[starts.length - 2] : HOUR;
  const lastEnd = starts[starts.length - 1] + step + (step >= 24 * HOUR ? HOUR : 0);
  return accounts.map((a) => {
    // `reqBy`: requests per family that had a row this bar, so a model seen with no tokens still shows (as Other, say).
    const hours = starts.map((t, i) => ({ t, end: starts[i + 1] ?? Infinity, opus: 0, sonnet: 0, haiku: 0, other: 0, fable: 0, req: 0, e429: 0, reqBy: {},
      none: Number.isFinite(first) && (starts[i + 1] ?? Infinity) <= first }));
    for (const r of rows) {
      if (r.account !== a.email) continue;
      const t = toMs(r.hour), i = t < lastEnd ? barIndex(starts, t) : -1;
      if (i < 0) continue;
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
/** Whether any account had an unknown model in the window, tokens or not: "Unknown models" then earns its legend entry. */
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
    else if (e.stage === "partition" || e.stage === "restrict") out.push({ t, on: true, observed: e.observed === true });
  }
  return out.sort((a, b) => a.t - b.t);
}
/** A second OFF readback without a recorded ON leaves the interval between them unknown.
 * An ON observation without a known transition also leaves the preceding interval unknown. */
function offBands(events, applied, start, end) {
  const bands = [];
  let from = null;
  for (const x of transitions(events)) {
    if (x.t > end) break;
    if (x.on) {
      if (from !== null && !x.observed) bands.push([from, x.t]);
      from = null;
    } else {
      from = Math.max(start, x.t);
    }
  }
  // An off with no later on reaches "now" only when the hub says the split is off now; otherwise the log missed the on
  // and nobody knows when it happened, so that stretch is not claimed.
  if (from !== null && applied === "OFF") bands.push([from, end]);
  return bands.filter(([a, b]) => b > a);
}

/** Israel-time axis ticks every `step` hours from `start` to `end` (ms): the clock under each tick, the day under
 * midnight, and "Now" with its clock at the right end. `frac` is the tick's position from 0 to 1. A step of 24 h or more
 * ticks every `step / 24`-th midnight and names the day ("Mon 30 Nov") instead of the clock. */
function axisTicks(start, end, step) {
  const ticks = [], span = end - start;
  if (step >= 24) {
    const every = Math.round(step / 24);
    let n = 0;
    for (let t = Math.ceil(start / HOUR) * HOUR; t <= end; t += HOUR) {
      if (istHour(t)) continue;
      if (n++ % every) continue;
      ticks.push({ t, frac: (t - start) / span, label: F_WD.format(t), day: F_DM.format(t) });
    }
    return { ticks, now: { frac: 1, label: "Now", clock: hm(end) } };
  }
  for (let t = Math.ceil(start / HOUR) * HOUR; t <= end; t += HOUR) {
    const h = istHour(t);
    if (h % step) continue;
    // The day goes under each midnight, and under the first tick too, so the chart's first day is named.
    ticks.push({ t, frac: (t - start) / span, label: hm(t), day: h === 0 || !ticks.length ? dayLong(t) : null });
  }
  return { ticks, now: { frac: 1, label: "Now", clock: hm(end) } };
}

/** A bar's time in words for the tooltip: "Mon 14:00 to 15:00", "Mon 12:00 to 18:00", or "Mon 30 Nov" for a day (with
 * "so far" while it is still going). `end` is where the chart ends; a bar never claims time after it. `read` is that end's
 * readUpTo(): a late read's last day goes "up to" its time, and an older copy's last bar only says it is not complete. */
function barWords(t, bucketHours, end, read = "now") {
  const next = barEnd(t, bucketHours), cut = next > end, unknown = cut && read === null;
  if (bucketHours >= 24) return dayLong(t) + (!cut ? "" : unknown ? ", not complete" : read === "now" ? ", so far" : ", up to " + hm(end));
  return `${F_WD.format(t)} ${hm(t)} to ${hm(cut && !unknown ? end : next)}` + (unknown ? ", not complete" : "");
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
const SPLIT_STAGES = ["expand", "priority", "restrict", "off", "partition"];
const RESET_STAGES = ["reset-consumed", "reset-recovery", "resets-set", "reset-used"];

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
          : e.stage === "partition" ? "Use automatic Fable routing"
          : acct(e) + " serves " + serves(excluded(e));
        if (e.status === "intent") steps.push({ t: e.t, k: "Asked", d: words });
        else steps.push({ t: e.t, k: "Read back", d: e.stage === "off" && !e.id ? "Both accounts serve every model"
          : e.stage === "partition" ? "Automatic Fable routing is on"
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
      else if (stages.has("partition")) sum = done
        ? readbacks.some((e) => e.stage === "partition" && e.observed) ? "Confirmed that Fable routing is on" : "Turned the split on"
        : failed ? "Turning the split on did not finish" : "Turning the split on";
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
      const seen = list.find((e) => e.stage === "reset-used");
      const used = list.find((e) => e.stage === "reset-consumed");
      const rec = list.find((e) => e.stage === "reset-recovery");
      const who = acct(set ?? seen ?? used ?? rec ?? first);
      const kindWord = (k) => (k === "fable" ? "Fable" : k === "weekly" ? "weekly" : "");
      if (set) {
        const k = kindWord(set.kind);
        sum = who + " reset count set to " + (set.left ?? "unknown") + (k ? " (" + k[0].toUpperCase() + k.slice(1) + ")" : "");
        steps.push({ t: set.t, k: "Saved", d: who + " resets left: " + (set.left ?? "unknown") });
        res = "saved";
      } else if (seen) {
        // The controller saw a meter fall to near 0 inside the same window (V9): a reset was used, and it counted it down.
        const k = kindWord(seen.kind);
        sum = (k ? "A " + k + " reset" : "A reset") + " was used on " + who + (seen.source === "detected" ? "; detected from the meters" : "");
        const n = typeof seen.left === "number" ? seen.left : null;
        steps.push({ t: seen.t, k: "Detected", d: n !== null ? who + " resets left → " + n : who + " count unknown, so it stays unknown" });
        res = "detected";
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
    const change = kind !== "Split" ? null : stages.has("off") ? "off" : stages.has("partition") || stages.has("restrict") ? "on" : "other";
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
  const actor = newest.actor === "the controller" ? "" : " · " + newest.actor;
  return "confirmed by the hub " + (dayLong(t) === dayLong(now) ? "at " : "on " + dayLong(t) + " at ") + hm(t) + actor;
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
/* ---------------- the automatic rule, what the hub does now, and resets as facts ---------------- */
/** Which rule the controller's plan() runs (src/fable/core.ts): "reset" (the account whose week resets first takes every
 * model), "no-clock" (the same setting, but no reset time is known, so it falls back to the fixed split), "split" (the
 * fixed split, set with --fable-on-a), or null when the setting or the reset times could not be read. */
function ruleNow(split, accounts) {
  if (split === "fable-on-a") return "split";
  if (split !== "reset-first") return null;
  const orders = (accounts ?? []).map((a) => a.order);
  if (!orders.length || !orders.every(Boolean)) return null;
  return orders.some((o) => Number.isFinite(o.week) || Number.isFinite(o.five)) ? "reset" : "no-clock";
}
const RESET_RULE = "to the account whose week resets first. When it runs out, the other takes over.";
/** The rule, one line: the controller runs it by itself. `split` is the state's fableSplit. */
function ruleLine(split, fableLabel, otherLabel, off = false) {
  const lead = off ? "When on: " : "Automatic: ";
  if (split === "reset-first") return lead + "everything goes " + RESET_RULE;
  if (split !== "fable-on-a") return lead + "the hub did not say which rule it uses.";
  return lead + "Fable goes to " + fableLabel + " first, everything else to " + otherLabel + " first. When one runs out, the other takes over.";
}
/** What the button will do, said before it is pressed. */
function powerWords(on, split, rule, fableLabel, otherLabel) {
  if (!on) return "Every model will use both accounts at normal priority. " + (split === "reset-first"
    ? "The account whose week resets first will no longer go first." : split === "fable-on-a"
    ? "Fable can use the other account’s weekly allowance too." : "The hub did not say which rule this turns off.");
  if (split === "reset-first") return "Everything will go " + RESET_RULE + (rule === "no-clock"
    ? " No reset time is known now. Until one is, Fable goes to " + fableLabel + " first and everything else to " + otherLabel + " first." : "");
  if (split === "fable-on-a") return "Fable will prefer the Fable account, and other models will prefer the other account. If one runs out, the other takes over.";
  return "The hub did not say which rule this turns on.";
}
/** The hub's own reason, when a person should see it: any unconfirmed or partial state, and a routing that is on but has
 * not yet released the sessions bound to the old order (src/fable/README.md, "affinity refresh pending"). */
function noticeWords(applied, reason) {
  if (["UNKNOWN", "DEGRADED"].includes(applied)) return reason ? "The hub says: " + reason : "";
  const waiting = /(?:affinity refresh|routing reload retry) pending(?: \((.+)\))?$/.exec(reason ?? "");
  if (!waiting || applied === "OFF") return "";
  return "Sessions that are already open may stay on their old account for now: the hub has not released them yet." +
    (waiting[1] ? " The hub says: " + waiting[1] + "." : "");
}
/** Where each model goes first now, resolved per model from the hub's read-back catalogs and priorities (the applied
 * plan): the one highest-priority account whose catalog has it, or null when two tie (no account is first). `home` is
 * where the rule sends Fable and the other models when nothing is out. */
function routesNow(accounts, fableAccount) {
  const models = [...new Set(accounts.flatMap((a) => a.catalog ?? []))];
  const to = {};
  for (const m of models) {
    const serving = accounts.filter((a) => (a.catalog ?? []).includes(m));
    const top = Math.max(...serving.map((a) => a.priority ?? 0));
    const first = serving.filter((a) => (a.priority ?? 0) === top);
    to[m] = first.length === 1 ? first[0].email : null;
  }
  const home = accounts.find((a) => a.email === fableAccount || a.id === fableAccount);
  return { home: { fable: home?.email ?? null, other: accounts.find((a) => a !== home)?.email ?? null }, to };
}
/** "Opus and Sonnet" in a sentence, out of `all` the models in play: a divided family is named by its models ("Opus 5.5"). */
function families(models, all) {
  const names = namedModels(models, all).map((f) => f.name);
  return names.length > 1 ? names.slice(0, -1).join(", ") + " and " + names[names.length - 1] : names[0] ?? "Unknown models";
}
const several = (models, all) => namedModels(models, all).length > 1;
/** "Fable is on ", "Opus and Sonnet are on ". */
const areOn = (models, all) => families(models, all) + (several(models, all) ? " are on " : " is on ");
/** A lane group's model families, in the order its name lists them, keyed exactly like the hourly chart (modelFamily's
 * id prefixes, never a substring): the lanes paint each with the chart's colour, so grey ("other") means an unknown model
 * on the whole page. An unknown model keeps its literal id as its name ("vendor-opus-preview" is not Opus). */
const laneFamilies = (models, all) => namedModels(models, all);
/** A group's arrow colour: its one family's, or a neutral ink ("mixed") for more than one. */
const laneColor = (fams) => (new Set(fams.map((f) => f.key)).size === 1 ? fams[0].key : "mixed");
/** The account the reset order puts first when nothing is out: earliest week, then earliest five-hour limit, then the
 * Fable account (compareWeekly in src/steer/weekly-order.ts, without its "out" tier). */
function resetHome(accounts, fableAccount) {
  const at = (t) => (Number.isFinite(t) ? t : Infinity), order = (a, b) => (at(a) === at(b) ? 0 : at(a) - at(b));
  const fable = (a) => a.email === fableAccount || a.id === fableAccount;
  return [...accounts].sort((x, y) => order(x.order?.week, y.order?.week) || order(x.order?.five, y.order?.five) ||
    Number(fable(y)) - Number(fable(x)))[0];
}
/** One row per account (the Fable account, the other, then any more): what it serves first now, grouped. A group that
 * left its home account carries `from`, that account's label. Under the reset order all models share one home, so a row
 * is one group; with no rule read (`rule` null) nothing is called a spill. Resolved per model, so a single-model spill moves only it.
 * `kind` is the routing group ("fable" or "other", by the hub's own Fable test, which decides routing and spill
 * ownership); `fams`, `name` and `color` describe its models the chart's way (laneFamilies, laneColor), so a lookalike id
 * the hub routes with Fable is still drawn and named as an unknown model. */
function lanesNow(accounts, fableAccount, labelOf, rule = "split") {
  const r = routesNow(accounts, fableAccount);
  const A = accounts.find((a) => a.email === r.home.fable), B = accounts.find((a) => a.email === r.home.other);
  const ordered = [A, B, ...accounts.filter((a) => a !== A && a !== B)].filter(Boolean);
  const models = Object.keys(r.to);
  return ordered.map((a) => {
    const here = models.filter((m) => r.to[m] === a.email);
    const fable = here.filter(isFable), other = here.filter((m) => !isFable(m));
    const groups = [];
    const group = (kind, list, home) => {
      const fams = laneFamilies(list, models);
      return { kind, name: fams.map((f) => f.name).join(", "), color: laneColor(fams), fams, from: a === home || !home ? null : labelOf(home.email), models: list };
    };
    if (rule === "reset" || rule === null) {
      if (!here.length) return { email: a.email, groups };
      const g = group("all", here, rule && resetHome(accounts, fableAccount));
      return { email: a.email, groups: [here.length === models.length ? { ...g, name: "Every model", named: false } : g] };
    }
    if (fable.length) groups.push(group("fable", fable, A));
    if (other.length) groups.push(group("other", other, B));
    return { email: a.email, groups };
  });
}
/** A meter the planner would act on: present and current. A stale reading is neutral (#254's planner ignores it); a held
 * one (the account was idle, so the reading is true until its reset) counts. */
const current = (m) => !!m && m.utilization !== null && m.utilization !== undefined && !(m.stale === true && !m.held);
const rejected = (m) => String(m.status).toLowerCase() === "rejected";
const atCap = (m, now, limit = 1) => current(m) && !(toMs(m.reset) <= now) && (rejected(m) || Number(m.utilization) >= limit);
/** Whether Fable's own limit keeps it off account `a`: the controller's answer (`order.fable`, from its plan()). Without
 * one, only a fresh reading says so; a held refusal does not show that Claude still refuses. */
const fableLimited = (a, now, limit) => (typeof a.order?.fable === "boolean" ? a.order.fable : !a.fable?.held && atCap(a.fable, now, limit));
/** What blocks account `a` for one model now, from current evidence only: [{ wide, cause, until }]. `wide` is true when
 * it blocks the whole lane (status, a credential cooldown, the weekly cap, or for Fable its own meter), false for a
 * cooldown on that one model. `until` is NaN when nothing says. `limits` are the fixed split's own thresholds, which move
 * traffic before a limit is reached; `near` is then the share used. */
function blockers(a, model, now, limits) {
  const out = [];
  if (a.status && a.status !== "active") out.push({ wide: true, cause: "account", until: NaN });
  const retry = toMs(a.next_retry_after);
  if (a.quota_blocked || retry > now) out.push({ wide: true, cause: "account", until: retry });
  for (const c of a.cooldowns ?? []) {
    const t = toMs(c.retry_at);
    if (!(t > now) && !(Number(c.remaining_seconds) > 0)) continue;
    const wide = c.scope === "credential" || (!c.scope && !c.model_key);
    if (!wide && c.model_key !== model) continue;
    out.push({ wide, cause: wide ? "account" : "model", until: t > now ? t : NaN });
  }
  const near = (m) => (rejected(m) || Number(m.utilization) >= 1 ? undefined : Number(m.utilization));
  if (atCap(a.weekly, now, limits?.weeklyExhaustedAt)) out.push({ wide: true, cause: "account", until: toMs(a.weekly.reset), near: near(a.weekly) });
  // The controller's answer can rest on a reading the page does not draw: then it is said without a time.
  if (isFable(model) && fableLimited(a, now, limits?.fableCapAt)) out.push(atCap(a.fable, now, limits?.fableCapAt)
    ? { wide: true, cause: "fable", until: toMs(a.fable.reset), near: near(a.fable) } : { wide: true, cause: "fable", until: NaN });
  return out;
}
/** The time every one of these blocks clears, or NaN when one has no time (or it is not ahead). */
const clears = (list, now) => list.some((b) => !(b.until > now)) ? NaN : Math.max(...list.map((b) => b.until));
/** Whether account `a` is out for these models now, why, and until when (ms, or NaN when it can't be attributed). Every
 * model needs current evidence, or it is not called out. The answer is the strongest true cause, with its own end: the
 * account is out, or Fable is, or only the fixed split's own early limit is passed, or every model has its own cooldown
 * (one time only when they agree). When another of these ends later, or at no known time, `last` is that one, so that the
 * time that is said is never before the lane can come back. A cooldown of some of the models never counts for the lane. */
function laneOut(a, models, now, limits) {
  const none = { out: false, cause: null, until: NaN };
  if (!a || !models.length) return none;
  const each = models.map((m) => blockers(a, m, now, limits));
  if (each.some((b) => !b.length)) return none;
  const wide = each[0].filter((b) => b.wide), own = each.map((list) => list.filter((b) => !b.wide)), causes = [];
  for (const [cause, early] of [["account", false], ["fable", false], ["account", true], ["fable", true]]) {
    const those = wide.filter((b) => b.cause === cause && !!b.near === early);
    if (those.length) causes.push({ cause, until: clears(those, now), ...(early ? { near: Math.max(...those.map((b) => b.near)) } : {}) });
  }
  if (own.every((list) => list.length)) {
    const times = own.map((list) => clears(list, now));
    causes.push({ cause: "model", until: times.every((t) => t === times[0]) ? times[0] : NaN });
  }
  const [first, ...rest] = causes, end = (c) => (Number.isFinite(c.until) ? c.until : Infinity);
  const last = rest.filter((c) => end(c) > end(first)).sort((x, y) => end(y) - end(x) || 0)[0];
  return { out: true, ...first, ...(last ? { last } : {}) };
}
/** "Thu 09:00", "09:00 today", "9 Dec 09:00" a week or more out. */
const dayTime = (t, now) => dayLong(t) === dayLong(now) ? hm(t) + " today" : t - now < 6 * 24 * HOUR ? F_WD.format(t) + " " + hm(t)
  : F_DM.format(t) + " " + hm(t);
/** " until Thu 09:00"; "" when unknown. */
const untilWords = (t, now) => (Number.isFinite(t) ? " until " + dayTime(t, now) : "");
/** "heyman is out of Fable until Thu 09:00", or "heyman has used 96% of its week" when the fixed split moves early; with a
 * limit that ends later, "heyman is out until 15:00 today and out of Fable until Thu 09:00". `names` are the models this
 * is about, said when only they are out (`some`: when the account's other models are not). */
function outWords(label, why, now, names, some = false) {
  const one = (c) => c.near ? "has used " + Math.floor(c.near * 100) + "% of its " + (c.cause === "fable" ? "Fable week" : "week") +
      (Number.isFinite(c.until) ? " (resets " + dayTime(c.until, now) + ")" : "")
    : "is out" + (c.cause === "fable" ? " of Fable" : some || c.cause === "model" ? " for " + names : "") + untilWords(c.until, now);
  return label + " " + one(why) + (why.last ? " and " + one(why.last).replace(why.near ? /^has used / : /^is /, "") : "");
}
/** The pair the lanes and the now line are drawn from: state and accounts from the SAME refresh. When either read
 * fails, or comes back marked stale by the server's read cache (#252), the last full pair is kept (as last read,
 * `current` false); a new state never meets old catalogs. */
function routingRead(prev, s, a, at) {
  const kept = { state: prev?.state ?? null, accounts: prev?.accounts ?? [], at: prev?.at ?? null, current: false };
  if (!(s && a && !s.stale && !a.stale)) return kept;
  // The two reads are separate requests: if the controller changed the routing between them, the state's plan and the
  // accounts' catalogs disagree (R-255b #2). Then no route is claimed until a read finds them in agreement.
  if (!planMatches(s.routing?.desired, a)) return { ...kept, changing: true };
  return { state: s, accounts: a, at, current: true };
}
/** Whether the controller's desired plan (per credential id: priority, excluded models) is what the accounts read back.
 * No plan (OFF, an older state) cannot disagree. A null exclusion list means the account serves every model any account
 * serves (both Claude accounts share one catalog). */
function planMatches(desired, accounts) {
  if (!desired || typeof desired !== "object") return true;
  const every = new Set(accounts.flatMap((x) => x.catalog ?? []));
  return accounts.every((x) => {
    const d = desired[x.id];
    if (!d) return true;
    const cat = new Set(x.catalog ?? []);
    if (d.priority !== null && d.priority !== undefined && x.priority !== d.priority) return false;
    if (Array.isArray(d.excluded_models)) return d.excluded_models.every((m) => !cat.has(m));
    return [...every].every((m) => cat.has(m));
  });
}
/** The "now" line: what the hub is doing, in plain words, from its read-back routing (resolved per model); the meters
 * only say why and until when, and only from current readings. `read` says whether this refresh read both routing
 * sources; without that, no route is claimed. */
function nowLine({ applied, mode, split, limits, accounts, fableAccount, labelOf, now, read }) {
  if (read && !read.current && read.changing)
    return "Now: the routing changed while it was being read at " + readTime(read.at ?? now, now) + "; reading again.";
  if (read && !read.current) {
    const what = (read.failed ?? []).map((p) => "the " + p).join(" and ") || "the hub";
    return "Now: not confirmed. Could not read " + what + " at " + readTime(read.at ?? now, now) +
      (Number.isFinite(read.last) ? "; the lanes below are as last read at " + readTime(read.last, now) + "." : ".");
  }
  if (applied === "OFF")
    return "Now: the split is off, so both accounts serve every model.";
  if (mode === "off")
    return "Now: turning off, but the hub hasn't confirmed it yet. The lanes show the routing it still reads back.";
  const unconfirmed = "Now: not confirmed. The hub has not read back where traffic goes.";
  if (!accounts?.length || !["ON", "ON_WAIT_AT_CAP", "DEGRADED"].includes(applied)) return unconfirmed;
  const r = routesNow(accounts, fableAccount);
  const models = Object.keys(r.to);
  if (mode !== "partition") {
    const firsts = [...new Set(models.map((m) => r.to[m]))];
    return firsts.length === 1 && firsts[0] ? "Now: every model goes to " + labelOf(firsts[0]) + " first." : unconfirmed;
  }
  const rule = ruleNow(split, accounts);
  if (rule === "reset") return resetLine(accounts, r.to, fableAccount, labelOf, now) ?? unconfirmed;
  if (!rule) {
    if (!models.length || models.some((m) => !r.to[m])) return unconfirmed;
    const goes = accounts.map((x) => [x, models.filter((m) => r.to[m] === x.email)]).filter(([, list]) => list.length)
      .map(([x, list]) => (list.length === models.length ? "everything is on " : areOn(list, models)) + labelOf(x.email));
    return "Now: " + goes.join(", ") + ". " + (split === "reset-first" ? "The reset times could not be read" : "The hub did not say which rule it uses") +
      ", so this page can't say why.";
  }
  const A = accounts.find((x) => x.email === r.home.fable), B = accounts.find((x) => x.email === r.home.other);
  const fm = models.filter(isFable), om = models.filter((m) => !isFable(m));
  if (!A || !B || !fm.length || fm.some((m) => !r.to[m])) return unconfirmed;
  const a = labelOf(A.email), b = labelOf(B.email);
  const fableMoved = fm.filter((m) => r.to[m] !== A.email);
  const otherMoved = om.filter((m) => r.to[m] && r.to[m] !== B.email), otherStay = om.filter((m) => r.to[m] === B.email);
  // The reset order with no reset time to order by runs the fixed split: say so first, as the rule line says otherwise.
  const noClock = rule === "no-clock";
  // One Fable model out on its account waits there: this rule moves Fable only as a whole.
  const waits = fm.filter((m) => r.to[m] === A.email && laneOut(A, [m], now, limits).out);
  const wait = waits.length && waits.length < fm.length
    ? " " + outWords(a, laneOut(A, waits, now, limits), now, families(waits, models)) + "; Fable moves only when every Fable model is out." : "";
  if (!fableMoved.length && !otherMoved.length) return (noClock
    ? "Now: no reset time is known, so Fable is on " + a + " and everything else on " + b + "."
    : "Now: " + (wait ? "" : "normal. ") + "Fable is on " + a + ", everything else on " + b + ".") + wait;
  const lead = "Now: " + (noClock ? "no reset time is known, so Fable goes to " + a + " first and everything else to " + b + " first. " : "");
  const aOut = laneOut(A, fm, now, limits), bOut = laneOut(B, om, now, limits);
  if (aOut.out && bOut.out) {
    const firsts = [...new Set(models.map((m) => r.to[m]))];
    // An account is out only when it can take nothing: not for Fable's limit alone, nor for the split's own early limit.
    const dead = (why) => why.cause === "account" && !why.near;
    const tries = firsts.length === 1 && firsts[0]
      ? "Everything " + (dead(firsts[0] === A.email ? aOut : bOut) ? "tries " : "goes to ") + labelOf(firsts[0]) + " first."
      : "Fable goes to " + labelOf(r.to[fm[0]]) + " first, everything else to " + (otherStay.length ? b : a) + ".";
    if (!dead(aOut) || !dead(bOut) || aOut.last || bOut.last)
      return lead + outWords(a, aOut, now, "Fable") + ", and " + outWords(b, bOut, now, families(om, models)) + ". " + tries;
    return lead + (noClock ? "Both" : "both") + " accounts are out (" + a + untilWords(aOut.until, now) + ", " + b + untilWords(bOut.until, now) + "). " + tries;
  }
  const said = [];
  if (fableMoved.length) {
    const why = laneOut(A, fableMoved, now, limits);
    const on = areOn(fableMoved, models) + b;
    said.push(why.out ? outWords(a, why, now, families(fableMoved, models)) + ", so " + on + "."
      : on + ". The hub moved it off " + a + "; its current readings don't say why.");
  }
  if (otherMoved.length) {
    const why = laneOut(B, otherMoved, now, limits);
    const on = (otherStay.length ? areOn(otherMoved, models) : "everything is on ") + a;
    const stays = otherStay.length ? "; " + families(otherStay, models) + (several(otherStay, models) ? " stay on " : " stays on ") + b : "";
    said.push(why.out ? outWords(b, why, now, families(otherMoved, models), otherStay.length > 0) +
        ", so " + on + stays + "."
      : (said.length || noClock ? on[0].toUpperCase() + on.slice(1) : on) + stays + ". The hub moved " +
        (otherStay.length && several(otherMoved, models) ? "them" : "it") + " off " + b + "; its current readings don't say why.");
  }
  return lead + said.join(" ") + wait;
}
/** What blocks these models alone on account `a` under the reset order, in words, or null: a cooldown on the model, or a
 * refusal of Fable that the controller counts now (a full Fable meter without one moves nothing here). `all` is every
 * model in play, for the names. */
function modelsOut(a, models, all, now) {
  const each = models.map((m) => blockers(a, m, now).filter((b) => b.cause === "model" || b.cause === "fable"));
  if (!each.length || each.some((b) => !b.length)) return null;
  const ends = each.map((b) => clears(b, now));
  return " is out " + (each.flat().every((b) => b.cause === "fable") ? "of Fable" : "for " + families(models, all)) +
    untilWords(ends.every((t) => t === ends[0]) ? ends[0] : NaN, now);
}
/** The now line under the reset order: who serves, and why. Each account's `order` is what the controller's own ranking
 * reads (drainRank): whether the account is out, and its next weekly and five-hour resets. A cause is said only when that
 * or a current meter shows it. Null when no single account is first. */
function resetLine(accounts, to, fableAccount, labelOf, now) {
  const models = Object.keys(to), best = Math.max(...accounts.map((a) => a.priority ?? 0));
  const firsts = accounts.filter((a) => (a.priority ?? 0) === best), top = firsts[0], other = accounts.find((a) => a !== top);
  if (firsts.length !== 1 || !other || !models.length || models.some((m) => !to[m])) return null;
  const t = labelOf(top.email), o = labelOf(other.email), home = resetHome(accounts, fableAccount);
  // Out as the controller ranks it. The time comes from the meters, and only while the weekly one is current: an unread
  // week could be what really holds the account back. A refusal of Fable that ends after the account is back is said too.
  const outWhy = (a) => {
    const wide = blockers(a, "", now).filter((b) => b.wide), until = wide.length && current(a.weekly) ? clears(wide, now) : NaN;
    const fable = models.some(isFable) && fableLimited(a, now) ? { cause: "fable", until: atCap(a.fable, now) ? toMs(a.fable.reset) : NaN } : null;
    return { cause: "account", until, ...(fable && Number.isFinite(until) && !(fable.until <= until) ? { last: fable } : {}) };
  };
  const out = (a) => outWords(labelOf(a.email), outWhy(a), now);
  const topOut = top.order?.out === true, otherOut = other.order?.out === true;
  if (topOut && otherOut) {
    const x = outWhy(top), y = outWhy(other), tries = "Everything tries " + t + " first.";
    return "Now: " + (x.last || y.last ? out(top) + ", and " + out(other) + ". "
      : "both accounts are out (" + t + untilWords(x.until, now) + ", " + o + untilWords(y.until, now) + "). ") + tries;
  }
  const kinds = (list) => [list.filter(isFable), list.filter((m) => !isFable(m))].filter((x) => x.length);
  const moved = models.filter((m) => to[m] !== top.email), stay = models.filter((m) => to[m] === top.email);
  const said = kinds(moved).map((list) => {
    const why = modelsOut(top, list, models, now), on = areOn(list, models) + o + ".";
    return why ? t + why + ", so " + on : on + " The hub moved " + (several(list, models) ? "them" : "it") + " off " + t + "; its current readings don't say why.";
  });
  if (!stay.length) return "Now: " + said.join(" ");
  // Out on the first account too, but the other can't take them either, so they stay.
  const stuck = topOut ? [] : stay.filter((m) => modelsOut(top, [m], models, now) && (otherOut || modelsOut(other, [m], models, now)));
  const rest = moved.length ? "everything else" : "everything", Rest = moved.length ? "Everything else" : rest;
  if (topOut) said.push(out(top) + ", but the hub still sends " + rest + " there.");
  else if (home !== top) said.push(otherOut ? out(other) + ", so " + rest + " is on " + t + "."
    : Rest + " is on " + t + ". " + o + " should go first by its reset time; the readings don't say why it doesn't.");
  else {
    const at = (v) => (Number.isFinite(v) ? v : Infinity);
    const week = at(top.order.week), five = at(top.order.five);
    const why = week < at(other.order?.week)
      ? (at(other.order?.week) < Infinity ? "whose week resets first (" : "the only account with a known weekly reset (") + dayTime(week, now) + ")"
      : five < at(other.order?.five) ? "whose five-hour limit resets first (" + dayTime(five, now) + "); " +
        (week < Infinity ? "both weeks reset at the same time" : "no weekly reset is known")
      : "the Fable account; both accounts reset at the same time";
    const normal = !moved.length && !otherOut && !stuck.length;
    said.push((normal ? "normal. Everything" : Rest) + " is on " + t + ", " + why + ".");
    if (otherOut) said.push(out(other) + ", so it can't take over.");
  }
  for (const list of kinds(stuck)) {
    const part = isFable(list[0]) && list.length < models.filter(isFable).length;
    said.push(t + modelsOut(top, list, models, now) + ", and " + o + " can't take " + (part ? families(list, models) : several(list, models) ? "them" : "it") + " now.");
  }
  return "Now: " + said.join(" ");
}
/** "just now", "2 min ago", "3 h ago", "4 d ago". */
function ago(t, now) {
  const m = (now - t) / 60000;
  return m < 1 ? "just now" : m < 60 ? Math.round(m) + " min ago" : m < 48 * 60 ? Math.round(m / 60) + " h ago" : Math.round(m / 1440) + " d ago";
}
/** One account's resets as a fact (BRIEF-V9 § State contract): { text, sub, title }. A count nobody confirmed is Unknown,
 * never a bare guess; after its expiry the count is 0 (computed); old entries without a kind read as kind unknown. */
function resetFact(r, now) {
  const checked = toMs(r?.checkedAt);
  const sub = "Watched automatically · " + (Number.isFinite(checked) ? "checked " + ago(checked, now) : "not checked yet");
  const used = toMs(r?.lastUsedAt);
  const usedLine = Number.isFinite(used) ? "Last used " + readWhen(used) + (r.source === "detected" ? ", detected from the meters." : ".") : "";
  let n = null;
  if (r && r.confirmedByEtan === true && typeof r.left === "number" && Number.isFinite(r.left)) n = Math.max(0, Math.floor(r.left));
  else if (r && r.left === null && r.confirmedZero === true) n = 0;
  if (n === null) return { text: "Unknown", sub, title: "No count has been confirmed yet." };
  const exp = toMs(r.expiresAt);
  const expired = Number.isFinite(exp) && exp <= now;
  if (expired || n === 0)
    return { text: "None", sub, title: [expired ? "Expired " + readWhen(exp) + " " + israelZone(new Date(exp)) + "." : "", usedLine].filter(Boolean).join(" ") };
  const kind = r.kind === "fable" ? "Fable " : r.kind === "weekly" ? "weekly " : "";
  const noun = n === 1 ? "reset" : "resets";
  const text = (kind ? n + " " + kind + noun : n + " " + noun + " (kind unknown)") + (Number.isFinite(exp) ? " ·\u00a0until\u00a0" + F_DM.format(exp).replace(" ", "\u00a0") : "");
  return { text, sub, title: [Number.isFinite(exp) ? "Expires " + readWhen(exp) + " " + israelZone(new Date(exp)) + "." : "", usedLine].filter(Boolean).join(" ") };
}
/** What the copy button copies and says, from the server's thread name. */
function copyTarget(row) {
  const c = row.name?.copy;
  if (!c) return null;
  return { value: c.value, label: c.kind === "thread" ? "Copy the T3 thread id" : "Copy the session id" };
}

/* ---------------- how old each part is ---------------- */
/** Routing is read every 30 s; Top threads every second time, so once a minute. Everything that card says is to the minute
 * ("last 3 hours", Active 13:05 – 15:58, the page's own clock), so a slower beat would let it disagree with that clock,
 * and a faster one would change nothing a reader can see. */
const BEAT = 30000, THREAD_BEATS = 2;
/** Two minutes without a new read is two missed readings of the slowest part: from then on a part says when it was read. */
const LATE = 2 * 60000;
const isLate = (at, now, late = LATE) => at !== null && now - at >= late;
/** "15:58", with its day when that is not today. */
const readTime = (at, now) => (dayLong(at) === dayLong(now) ? hm(at) : readWhen(at));
/** Up to when the traffic chart is read: "now", a late read's time, or null when only the server knows (an older copy). */
const readUpTo = (at, now, late) => (at === null ? null : isLate(at, now, late) ? readTime(at, now) : "now");
/** The legend beside the lighter last bar, and the stretch a chart's own label names, for each of those. */
function lastBarWords(bucketHours, read) {
  if (read === "now") return bucketHours === 1 ? "Current hour so far" : bucketHours === 6 ? "Current 6 hours so far" : "Today so far";
  return "Last bar: " + (read === null ? "not complete" : "up to " + read);
}
function overWords(over, read) {
  if (read === "now") return over;
  return over.replace("the last ", read === null ? "" : "the ") + (read === null ? ", from an older copy" : " to " + read);
}
/** The line under Tokens per hour. `at` is when the shown answer was read, null when only the server knows. */
function trafficWords(at, stale, now, late) {
  const failed = stale === "refresh-failed" ? " The refresh failed." : "";
  return "Every Claude request through the hub, by the account that served it." +
    (isLate(at, now, late) ? " Last read at " + readTime(at, now) + "." + failed
      : stale ? " Showing the last traffic read." + (failed || " Refreshing traffic.") : "");
}
/** The stretch the thread rows cover: "the last 3 hours", or "the 3 hours to 15:58" once that is no longer the last. */
function threadsSpan(window, at, now) {
  const hours = window === "24h" ? "24 hours" : "3 hours";
  return isLate(at, now) ? "the " + hours + " to " + readTime(at, now) : "the last " + hours;
}
/** The line under Top threads. It says how to read Active only when a row names a day (`dated`). */
function threadsWords(window, at, stale, dated, now) {
  const late = isLate(at, now), failed = stale === "refresh-failed" ? " The refresh failed." : "";
  return "The 10 threads that used the most Claude tokens in " + threadsSpan(window, at, now) + (late ? ", when they were last read" : "") +
    (dated ? ". Active times are today's unless a day is shown." : ".") +
    (late ? failed : stale ? " Showing the last read." + (failed || " Refreshing threads.") : "");
}

globalThis.RT = { trafficWords, readUpTo, lastBarWords, overWords, threadsSpan, threadsWords, israelZone, time, when, toMs, tokens, family, left, FAMILIES, modelFamily, laneFamilies, TOKEN_SPANS, THREAD_WINDOWS, spanFromURL, spanQuery, spanBars, barStart, barEnd, barIndex, barWords, foldTraffic, familyShares, withOther, tipLines, stackBar, transitions, offBands, axisTicks,
  serves, logEntries, confirmedLine, ruleLine, ruleNow, powerWords, noticeWords, routesNow, lanesNow, laneOut, routingRead, nowLine, resetFact, readWhen, activeSpan, accountCell, copyTarget, shortName, hm, hms, dayLong };

if (typeof document !== "undefined" && document.getElementById("routing")) routingPage();

function routingPage() {
  const $ = (s, r = document) => r.querySelector(s);
  const NS = "http://www.w3.org/2000/svg";
  // The page's CSP (style-src 'self') refuses inline style attributes, so bar widths go through the CSSOM.
  const widths = (root) => { for (const i of root.querySelectorAll("[data-w]")) i.style.width = i.dataset.w + "%"; };
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  let state = null, accounts = [], metrics = null, threads = null;
  // `route`: the state and accounts read together by one refresh (R-255 #4); the lanes and the now line come from it.
  let route = routingRead(null, null, null, null), routeMiss = { failed: [], at: null, changing: false }, changeRetry = null;
  let inflight = null, writing = false, lastRead = null;
  let logKind = "All";
  // When the shown traffic and thread answers were read, as the server says it. An older server says nothing: then it is
  // when they came, and an answer marked as an older copy does not move them.
  let trafficAt = null, threadsAt = null;
  // Where the traffic chart ends: when its answer was read, or for an older copy when it came, which is that or later. It
  // only keeps the chart from drawing hours nobody read; it never says how old the answer is.
  let chartEnd = null;
  // The traffic chart: the hour the arrow keys are on (the bar's start time) and the open readout (its account and that
  // time), so both stay when the chart is drawn again; what is on the page now; and an answer still to be drawn, because
  // it came while the tab was hidden.
  let keyHour = null, readout = null, redrawing = false, drawn = null, owed = false;
  const open = new Set();

  // `refresh` (Read now) asks the server to skip its short read cache (#252).
  async function api(path, refresh = false, signal) {
    const r = await fetch("/api/" + path, { signal, headers: refresh ? { "X-Tokenlayer-Refresh": "1" } : {} });
    const stale = r.headers.get("X-Tokenlayer-Data-Stale"), age = r.headers.get("X-Tokenlayer-Data-Age"), came = Date.now();
    const data = await r.json();
    if (!r.ok) throw Error(data.error || "Request failed (" + r.status + ")");
    if (stale) data.stale = stale;
    if (age !== null) data.readAt = came - Number(age);
    return data;
  }
  const labelOf = (key) => accounts.find((a) => a.email === key || a.id === key)?.label ?? shortName(key);

  /* ---------------- reading ---------------- */
  function refresh(revalidate = false, withThreads = false) {
    // Whatever is behind the page's clock by now says so first: a read that fails, or never ends, cannot hold that back.
    sayTraffic();
    drawThreads();
    if (writing) return;
    trafficPicker.refresh(revalidate);
    if (withThreads) threadsPicker.refresh(revalidate);
    return inflight ??= readRouting(revalidate).finally(() => { inflight = null; });
  }
  /** When an answer was read. If the server does not say: now, or for an older copy the time already known for that window. */
  const readAt = (before, response, same) => response.readAt ?? (!response.stale ? Date.now() : same ? before : null);
  /** The server could not read and sent the copy this part already shows: there is nothing new to draw. A copy read more
   * than a second later is another one; the same copy's time moves by less, with each answer's way here. */
  const nothingNew = (before, response, same) => same && response.stale === "refresh-failed" && !(response.readAt - before > 1000);
  async function readRouting(revalidate) {
    const btn = $("#refresh-now");
    btn.setAttribute("aria-busy", "true");
    const paths = ["state", "accounts"];
    try {
      const got = await Promise.allSettled(paths.map((p) => api(p, revalidate)));
      const [s, a] = got.map((x) => (x.status === "fulfilled" ? x.value : null));
      const at = Date.now();
      if (a) accounts = a;
      if (s) state = s;
      route = routingRead(route, s, a, at);
      routeMiss = { failed: [s ? null : "state", a ? null : "accounts"].filter(Boolean), at, changing: !!route.changing,
        error: s ? null : got[0].reason.message };
      // Caught mid-change (R-255b #2): read once more shortly, rather than waiting for the next poll.
      if (route.changing && !changeRetry) changeRetry = setTimeout(() => { changeRetry = null; if (!document.hidden) refresh(true); }, 3000);
      // The read clock is the last time the routing (state and accounts together) was read, never a metrics-only read.
      if (route.current) lastRead = at;
      drawRouting();
    } finally {
      btn.removeAttribute("aria-busy");
    }
  }
  /** Everything the last routing read says: the clock, what could not be read, the split and the log. */
  function drawRouting() {
    if (document.hidden || routeMiss.at === null) return;
    const { failed, at, error } = routeMiss, now = Date.now();
    const status = $("#load-status");
    const notices = [];
    if (failed.length) notices.push((lastRead ? "Last full read " + readTime(lastRead, now) + "; " : "") +
      "could not read " + failed.join(", ") + " at " + readTime(at, now));
    status.hidden = !notices.length;
    // The same banner as every page: the warning mark, then what failed.
    status.innerHTML = notices.length ? `<svg aria-hidden="true"><use href="#i-warn"/></svg>${esc(notices.join(" "))}` : "";
    const updated = $("#updated");
    updated.className = "updated" + (failed.length ? " stale" : "");
    updated.innerHTML = (failed.length ? `<svg aria-hidden="true"><use href="#i-clock"/></svg>` : "") +
      esc(lastRead ? "Updated " + readTime(lastRead, now) : failed.length ? "Not read" : "Reading…");
    drawSplit(error);
    // The traffic read draws the chart. This one draws it only when it changed what the chart takes from it.
    if (drawn && fromRouting(drawn.start, drawn.end) !== drawn.routing) drawTraffic();
    drawLog();
  }
  /* ---------------- Fable split ---------------- */
  function meterCell(label, value, quiet, title, unused) {
    return `<div class="meter" role="cell" data-label="${label}"${title ? ` title="${esc(title)}"` : ""}>` + (value === null
      ? `<b class="quiet">${esc(quiet)}</b>` : `<b${quiet ? ' class="quiet"' : ""}>${value}%</b><span class="bar"><i data-w="${value}"></i></span>`) +
      (unused && !quiet ? "<small>Nothing used yet</small>" : "") + "</div>";
  }
  function cooldownWords(list) {
    if (!Array.isArray(list) || !list.length) return { text: "None", title: "" };
    const one = (x) => (x.model_key ? family(x.model_key) : "All models") + (Number.isFinite(toMs(x.retry_at)) ? " until " + hm(toMs(x.retry_at)) : "");
    return { text: one(list[0]) + (list.length > 1 ? " +" + (list.length - 1) : ""), title: list.map(one).join("; ") };
  }
  /** One account's row. `groups` is what it serves first now: [{ name, color, fams, from }] (`from` names the account a
   * spilled group left). Each family is named beside its own swatch in the chart's colour ("● Opus, ● Sonnet"); a group
   * with no names ("Every model") shows its families' swatches before its text. An empty list draws an idle dashed wire
   * and "Nothing first right now". */
  function laneRow(groups, a, fableHere) {
    const w = left(a.weekly?.utilization), f = left(a.fable?.utilization);
    const read = (m) => (m && Number.isFinite(toMs(m.observed_at)) ? "Read " + readWhen(toMs(m.observed_at)) +
      (m.held ? "; unchanged since, as nothing has gone through this account since" : m.stale ? "; may be out of date"
        : m.idle ? "; nothing used yet" + (a.weekly?.idle ? ", the week starts with the next request" : "") : "") : "No reading yet");
    const rs = resetFact(state?.state?.resets?.[a.email] ?? a.resets, Date.now());
    const cool = cooldownWords(a.cooldowns);
    // A name wraps inside its own mark (a long unknown id breaks at its hyphens, or anywhere), never past the column.
    const fam = (f, comma) => `<span class="fam" data-family="${f.key}"><i class="sw ${f.key}"></i><span>${esc(f.name)}${comma ? "," : ""}</span></span>`;
    // "Every model": one swatch per chart family key (two unknown ids are one grey swatch, as the chart's one "Unknown models").
    const label = (g) => g.named === false
      ? `<span class="fam" title="${esc(g.fams.map((f) => f.name).join(", "))}">${[...new Set(g.fams.map((f) => f.key))].map((k) => `<i class="sw ${k}"></i>`).join("")}<span>${esc(g.name)}</span></span>`
      : `<span class="names">${g.fams.map((f, i) => fam(f, i < g.fams.length - 1)).join(" ")}</span>`;
    const models = groups.length ? groups.map((g) => `<span class="grp${g.from ? " moved" : ""}"><span>${label(g)}` +
      (g.from ? `<small>spilled from ${esc(g.from)}</small>` : "") + "</span></span>").join("")
      : `<span class="grp idle">Nothing first right now</span>`;
    // Each arrow sits in a box shaped like its group (one line, plus the "spilled from" line), so it meets its label.
    const wires = (groups.length ? groups : [{ color: "idle" }]).map((g) =>
      `<span class="w${g.from ? " moved" : ""}"><i class="${g.color}${g.from ? " moved" : ""}"></i></span>`).join("");
    return `<div class="lane${groups.length ? "" : " is-idle"}" role="row">
<div class="models" role="cell">${models}</div>
<div class="wire" role="cell" aria-hidden="true">${wires}</div>
<div class="acct" role="cell" title="${esc(a.label)}"><span>${esc(a.label)}</span></div>
${meterCell("Weekly left", w, w === null ? "No reading" : a.weekly?.stale, read(a.weekly), a.weekly?.idle)}
${fableHere ? meterCell("Fable left", f, f === null ? "No reading" : a.fable?.stale, read(a.fable), a.fable?.idle) : meterCell("Fable left", null, "Not used here")}
<div class="resets" role="cell" data-label="Resets"${rs.title ? ` title="${esc(rs.title)}"` : ""}><b>${esc(rs.text)}</b><small>${esc(rs.sub)}</small></div>
<div class="cool" role="cell" data-label="Hub cooldown"${cool.title ? ` title="${esc(cool.title)}"` : ""}>${esc(cool.text)}</div>
</div>`;
  }
  function drawSplit(error) {
    const st = state?.state, applied = state?.applied ?? "UNKNOWN", now = Date.now();
    // The state chip and its line.
    const chip = $("#split-state"), conf = $("#split-confirmed");
    const chips = { ON: ["On", ""], ON_WAIT_AT_CAP: ["On", ""], DEGRADED: ["On, partly", " warn"], OFF: ["Off", " off"],
      APPLYING: ["Applying", " busy"], UNKNOWN: ["Not confirmed", " warn"] };
    const [word, cls] = chips[applied] ?? ["Not confirmed", " warn"];
    chip.className = "state" + cls;
    chip.lastElementChild.textContent = state ? word : error ? "Unknown" : "Reading…";
    conf.textContent = writing || applied === "APPLYING" ? "waiting for the hub to read it back"
      : ["ON", "ON_WAIT_AT_CAP", "DEGRADED", "OFF"].includes(applied) ? confirmedLine(applied, state.events, labelOf, now)
      : state ? "" : error ? "Could not read the split: " + error : "";
    const power = $("#power-btn");
    power.hidden = !state;
    power.textContent = applied === "OFF" ? "Turn on" : "Turn off";
    const notice = $("#notice");
    const problem = state ? noticeWords(applied, state.reason) : "";
    notice.hidden = !problem;
    notice.textContent = problem;
    // The rule and what is happening now: one plain line each. Both come from the routing pair one refresh read together;
    // when this refresh missed either half, the lanes stay as last read and the now line says so (R-255 #4).
    const ra = route.accounts, rst = route.state?.state, rApplied = route.state?.applied ?? "UNKNOWN";
    const r = routesNow(ra, rst?.fableAccount);
    const fa = ra.find((a) => a.email === r.home.fable), ob = ra.find((a) => a.email === r.home.other);
    const off = rApplied === "OFF", split = (rst ?? st)?.fableSplit, rule = ruleNow(split, ra), pair = fa && ob;
    $("#rule").textContent = st ? ruleLine(split, pair ? fa.label : "the Fable account", pair ? ob.label : "the other account", off) : "";
    const read = { current: route.current, changing: routeMiss.changing, failed: routeMiss.failed, at: routeMiss.at, last: route.at };
    $("#now").textContent = route.current ? nowLine({ applied: rApplied, mode: rst?.mode, split, limits: rst?.thresholds, accounts: ra, fableAccount: rst?.fableAccount, labelOf, now, read })
      : routeMiss.at ? nowLine({ now, read }) : "";
    // The lanes, one row per account: what it serves first now, resolved per model (R-255 #2), so a spill moves exactly
    // the models that moved. OFF is drawn only when the hub confirms OFF (R-255 #1); a requested OFF the hub has not
    // confirmed draws the catalogs it still reads back.
    const head = `<div class="lane-head" role="row"><span role="columnheader">Models</span><span></span><span role="columnheader">Account</span><span role="columnheader">Weekly left</span><span role="columnheader">Fable left</span><span role="columnheader">Resets</span><span role="columnheader">Hub cooldown</span></div>`;
    const lanes = $("#lanes");
    lanes.toggleAttribute("data-stale", !route.current && ra.length > 0);
    lanes.setAttribute("aria-label", route.current || !route.at ? "Where each model goes" : "Where each model went, as last read at " + readTime(route.at, now));
    if (!ra.length) { lanes.innerHTML = `<p class="empty">${error || routeMiss.failed.length ? "Could not read the accounts." : "Reading…"}</p>`; return; }
    if (rApplied !== "OFF" && (rst?.mode === "partition" || rst?.mode === "off") && fa && ob) {
      const byEmail = new Map(ra.map((a) => [a.email, a]));
      lanes.innerHTML = head + lanesNow(ra, rst.fableAccount, labelOf, rule).map((l) =>
        laneRow(l.groups, byEmail.get(l.email), rule === "reset" || rule === null || l.email === fa.email || l.groups.some((g) => g.kind === "fable"))).join("");
    } else {
      const ordered = [...ra].sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
      const ranked = rApplied !== "OFF" && new Set(ra.map((a) => a.priority ?? 0)).size > 1;
      lanes.innerHTML = head + ordered.map((a, i) => {
        const fams = laneFamilies(a.catalog ?? []);
        return laneRow([{ name: ranked ? (i === 0 ? "Every model, first" : "Every model, then") : "Every model", named: false, fams, color: laneColor(fams) }], a, true);
      }).join("");
    }
    widths(lanes);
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
  /** What the chart takes from the routing read: the accounts' names and the stretches with the split off. */
  const fromRouting = (start, end) => JSON.stringify([accounts.map((a) => [a.email, a.label]), offBands(state?.events, state?.applied, start, end)]);
  /** Changes the chart without its own focus and leave handlers opening or closing the readout. */
  function quietly(change) {
    redrawing = true;
    try { change(); } finally { redrawing = false; }
  }
  // An older server answers without `span`: 48 hourly bars.
  const tokenSpan = () => metrics.span ?? { id: DEFAULT_TOKEN_SPAN, bucket_hours: 1, bars: 48 };
  /** How old the shown traffic is, everywhere the card says it: its line, the legend, and what the chart itself says. */
  function sayTraffic() {
    if (!metrics || document.hidden) return;
    const { late } = TOKEN_SPANS[tokenSpan().id] ?? TOKEN_SPANS[DEFAULT_TOKEN_SPAN], now = Date.now(), read = readUpTo(trafficAt, now, late);
    $("#traffic-sub").textContent = trafficWords(trafficAt, metrics.stale, now, late);
    $("#lg-sofar").lastChild.textContent = lastBarWords(tokenSpan().bucket_hours, read);
    // Only when it changed: an open readout is read out again each time it is written.
    if (!drawn || drawn.read === read) return;
    drawn.read = read;
    drawn.say?.(read);
  }
  function closeReadout() {
    readout = null;
    $("#traffic-tip").classList.remove("on");
  }
  function drawTraffic() {
    const box = $("#traffic-rows");
    if (!metrics) return;
    owed = document.hidden;
    if (owed) return;
    // Later hours were not read, so they are not drawn as hours without use.
    const end = chartEnd;
    const sp = tokenSpan();
    const words = TOKEN_SPANS[sp.id] ?? TOKEN_SPANS[DEFAULT_TOKEN_SPAN];
    const bars = spanBars(sp.bucket_hours, sp.bars, end), n = bars.length, barMs = sp.bucket_hours * HOUR, start = bars[0];
    $("#traffic-h").textContent = words.title;
    // A reader's place survives the re-read: the same account keeps focus, and an open readout stays on its hour.
    const focused = [...(drawn?.charts ?? [])].find(([, c]) => c.svg === document.activeElement)?.[0], kept = readout, charts = new Map();
    drawn = { start, end, charts, routing: fromRouting(start, end) };
    if (!accounts.length) {
      quietly(() => { box.innerHTML = `<p class="empty">No Claude accounts read yet.</p>`; });
      closeReadout();
      sayTraffic();
      return;
    }
    const data = foldTraffic(metrics.rows || [], accounts, bars, metrics.freshness?.[0]?.first_at);
    const bands = offBands(state?.events, state?.applied, start, end);
    // Bars before the hub's first record: said once, over the empty stretch, never drawn as zeros.
    const noneBars = data[0] ? data[0].hours.findIndex((h) => !h.none) : 0;
    const firstAt = toMs(metrics.freshness?.[0]?.first_at);
    quietly(() => box.replaceChildren());
    const narrow = innerWidth <= 760;
    const hourTotal = (h) => FAMILIES.reduce((s, f) => s + h[f.key], 0);
    const max = niceMax(Math.max(0, ...data.flatMap((d) => d.hours.map(hourTotal))));
    // "Unknown models" earns a legend entry and a tooltip line only while an unknown model appeared in the window (tokens or not).
    const other = withOther(data);
    $("#lg-other").hidden = !other;
    const padL = 40, padT = 18, padB = 4;
    data.forEach((d, row) => {
      const r = document.createElement("div");
      r.className = "traffic-row";
      const shares = familyShares(d);
      const said = shares.map((f) => f.name + " " + f.pct).join(", ");
      // The account's busiest bar, said under its total (D2: the peak lives in the header, never over the bars).
      let peakI = -1;
      d.hours.forEach((h, i) => { if (!h.none && hourTotal(h) > 0 && (peakI < 0 || hourTotal(h) > hourTotal(d.hours[peakI]))) peakI = i; });
      const peakAt = peakI >= 0 ? d.hours[peakI].t : NaN;
      r.innerHTML = `<div class="t-label"><h3>${esc(d.label)}</h3><div class="n">${tokens(d.total)}</div><div class="s">tokens${d.e429 ? ", " + d.e429 + " rate-limited" : ""}</div>` +
        (shares.length ? `<div class="fam">${shares.map((f, i) => `<span><i class="sw ${f.key}"></i>${f.name} ${f.pct}${i < shares.length - 1 ? "," : ""}</span>`).join(" ")}</div>` : "") +
        (peakI >= 0 ? `<div class="pk"><span class="peak-pill">Peak <b>${tokens(hourTotal(d.hours[peakI]))}</b> · ${esc(F_WD.format(peakAt) + " " + hm(peakAt))}</span></div>` : "") +
        `</div><div class="t-chart"></div>`;
      box.append(r);
      const wrap = $(".t-chart", r);
      const W = Math.max(200, wrap.clientWidth), Hh = narrow ? 96 : 118;
      // Focusable: ←/→ (Home/End) move the same hover column and tooltip as the pointer, for keyboard readers.
      const svg = svgEl("svg", { class: "rt-chart", width: W, height: Hh, viewBox: `0 0 ${W} ${Hh}`, role: "img", tabindex: 0,
        "data-row": row }, wrap);
      const name = (read) => svg.setAttribute("aria-label", `${d.label}: tokens per ${words.per} over ${overWords(words.over, read)}, ${tokens(d.total)} in total${said ? ": " + said.replace(/<1%/g, "under 1%") : ""}. ` +
        `Use the arrow keys to read each ${sp.bucket_hours === 1 ? "hour" : "bar"}.`);
      const plotW = W - padL, plotH = Hh - padT - padB, base = padT + plotH;
      const x = (t) => padL + ((t - start) / (n * barMs)) * plotW;
      const y = (v) => base - (v / max) * plotH;
      for (const [a, b] of bands) {
        const bx = x(a), bw = Math.max(2, x(b) - bx);
        svgEl("rect", { class: "off-band", x: bx, y: padT - 14, width: bw, height: plotH + 14, rx: 4 }, svg);
        if (row === 0 && bw > 100) svgEl("text", { x: bx + 6, y: padT - 3, class: "band-label" }, svg).textContent = "Fable routing off";
      }
      for (const v of [0, max / 2, max]) {
        svgEl("line", { x1: padL, x2: W, y1: y(v), y2: y(v), class: v === 0 ? "base" : "grid" }, svg);
        svgEl("text", { x: padL - 8, y: y(v) + 4, "text-anchor": "end" }, svg).textContent = v === 0 ? "0" : tokens(v);
      }
      const slot = plotW / n, bw2 = Math.max(2, slot - (narrow ? 1.5 : 3));
      if (noneBars > 0) {
        svgEl("rect", { class: "no-records", x: padL, y: padT, width: noneBars * slot, height: plotH, rx: 4 }, svg);
        if (row === 0 && noneBars * slot > 150)
          svgEl("text", { x: padL + 8, y: padT + 14, class: "band-label" }, svg).textContent = "Records start " + dayLong(firstAt);
      }
      d.hours.forEach((h, i) => {
        const bx0 = padL + i * slot + (slot - bw2) / 2;
        // Baseline up (see stackBar); only the top segment gets the rounded end.
        const segs = stackBar(h, max, plotH);
        let top = base;
        segs.forEach((g, k) => {
          top = base - g.y - g.hh;
          // The bar still filling (it holds now) is drawn lighter, so a short last bar reads as "so far", not as a drop.
          const cls = "fam-seg m-" + g.key, now = i === n - 1 ? { "data-so-far": "" } : {};
          if (k === segs.length - 1) svgEl("path", { d: topPath(bx0, top, bw2, g.hh, 2), class: cls, ...now }, svg);
          else svgEl("rect", { x: bx0, y: top, width: bw2, height: g.hh, class: cls, ...now }, svg);
        });
        if (h.e429) {
          const ty = top - 9, cx = bx0 + bw2 / 2;
          svgEl("path", { d: `M${cx},${ty} l4,7 h-8z`, class: "m-429" }, svg);
        }
      });
      if (peakI >= 0) svgEl("circle", { class: "peak-dot", cx: padL + (peakI + 0.5) * slot, cy: y(hourTotal(d.hours[peakI])) - (d.hours[peakI].e429 ? 14 : 5), r: 2.2 }, svg);
      const hl = svgEl("rect", { y: padT - 2, width: slot, height: plotH + 2, class: "hover-col", rx: 3, opacity: 0 }, null);
      svg.insertBefore(hl, svg.firstChild);
      const hit = svgEl("rect", { x: padL, y: 0, width: plotW, height: Hh, fill: "transparent" }, svg);
      // The keyboard focus ring wraps the plot only, clear of the y labels on its left ("500 M", "0"), which an outline on the
      // whole svg crossed. CSS shows it on :focus-visible; the svg keeps a transparent outline for forced-colours mode.
      svgEl("rect", { class: "focus-ring", x: padL - 5, y: 1, width: plotW + 6, height: Hh, rx: 6 }, svg);
      // `pointer` is the pointer's place inside the chart; the keyboard's readout sits over its bar.
      const show = (i, pointer) => {
        hl.setAttribute("x", padL + i * slot);
        hl.setAttribute("opacity", 1);
        readout = { account: d.email, t: bars[i], pointer };
        const rect = svg.getBoundingClientRect(), at = pointer ?? { x: padL + (i + 0.5) * slot, y: padT };
        showTip(d, d.hours[i], barWords(bars[i], sp.bucket_hours, end, drawn.read), bands, { clientX: rect.left + at.x, clientY: rect.top + at.y }, other, sp.bucket_hours, firstAt);
      };
      const hide = () => {
        if (redrawing) return;
        hl.setAttribute("opacity", 0);
        closeReadout();
      };
      hit.addEventListener("pointermove", (ev) => {
        const rect = svg.getBoundingClientRect(), pointer = { x: ev.clientX - rect.left, y: ev.clientY - rect.top };
        show(Math.max(0, Math.min(n - 1, Math.floor((pointer.x - padL) / slot))), pointer);
      });
      hit.addEventListener("pointerleave", hide);
      const atKey = (i) => {
        keyHour = bars[i];
        show(i, null);
      };
      // The hour the keys are on: the current one until a key is pressed, the first once it has left the chart.
      const keyIndex = () => (keyHour === null ? n - 1 : Math.max(0, bars.indexOf(keyHour)));
      svg.addEventListener("focus", () => { if (!redrawing) atKey(keyIndex()); });
      svg.addEventListener("blur", hide);
      svg.addEventListener("keydown", (ev) => {
        const i = keyIndex();
        const to = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: n - 1 }[ev.key];
        if (to === undefined) return;
        ev.preventDefault();
        atKey(Math.max(0, Math.min(n - 1, to)));
      });
      charts.set(d.email, { svg, show, name });
    });
    // One shared Israel-time axis under both rows.
    const ax = document.createElement("div");
    ax.className = "axis-row";
    ax.innerHTML = `<div></div><div class="t-chart"></div>`;
    box.append(ax);
    const wrap = $(".t-chart", ax), W = Math.max(200, wrap.clientWidth), plotW = W - padL;
    const svg = svgEl("svg", { class: "rt-chart axis", width: W, height: 38, viewBox: `0 0 ${W} 38`, "aria-hidden": "true" }, wrap);
    // Hours under the 48 h chart; midnights under 7 d (every day, every other on a phone) and 30 d (every 5th, 10th).
    const step = sp.bucket_hours === 1 ? (narrow ? 12 : 6) : sp.bucket_hours === 6 ? (narrow ? 48 : 24) : (narrow ? 240 : 120);
    const { ticks, now: nowTick } = axisTicks(start, start + n * barMs, step);
    for (const t of ticks) {
      const xx = padL + t.frac * plotW;
      if (xx > W - (narrow ? 70 : 64)) continue; // the right end has its own words
      const anchor = xx - padL < 20 ? "start" : "middle";
      svgEl("line", { x1: xx, x2: xx, y1: 0, y2: 5, class: "tick-line" }, svg);
      svgEl("text", { x: xx, y: 19, "text-anchor": anchor, class: "tick-time" }, svg).textContent = t.label;
      if (t.day) svgEl("text", { x: xx, y: 34, "text-anchor": anchor }, svg).textContent = t.day;
    }
    // The bars run to the end of the last bar; the words at its end tell up to when it was read. "Now" stands over the
    // time now, a late read's own time stands alone like every other tick, and an older copy names no time.
    const endWord = svgEl("text", { x: W, y: 19, "text-anchor": "end", class: "tick-time" }, svg), endClock = svgEl("text", { x: W, y: 34, "text-anchor": "end" }, svg);
    drawn.say = (read) => {
      endWord.textContent = read === "now" ? nowTick.label : read === null ? "" : hm(end);
      endClock.textContent = read === "now" ? hm(end) : "";
      for (const c of charts.values()) c.name(read);
      const at = readout ? bars.indexOf(readout.t) : -1, chart = at < 0 ? null : charts.get(readout.account);
      if (chart) chart.show(at, readout.pointer); else closeReadout();
    };
    quietly(() => charts.get(focused)?.svg.focus({ preventScroll: true }));
    readout = kept;
    sayTraffic();
  }
  /** `when` is the bar's time in words (barWords). */
  function showTip(d, h, when, bands, ev, other, bucketHours = 1, firstAt = NaN) {
    const tip = $("#traffic-tip"), barMs = bucketHours * HOUR;
    const off = bands.some(([a, b]) => Math.min(b, h.t + barMs) - Math.max(a, h.t) > barMs / 2);
    // Every family, top of the stack first (see tipLines); one seen with no tokens names its requests.
    tip.innerHTML = h.none ? `<div class="t">${esc(d.label)}, ${esc(when)}</div>
<div class="r q">No records yet: the hub's records start ${esc(dayLong(firstAt))}</div>`
      : `<div class="t">${esc(d.label)}, ${esc(when)}${off ? ", Fable routing off" : ""}</div>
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
    if (!threads || document.hidden) return;
    const rows = threads.rows, now = Date.now();
    const box = $("#threads-rows");
    const dated = rows.some((r) => /^[A-Z]/.test(activeSpan(r.first_at, r.last_at, now)));
    $("#threads-sub").textContent = threadsWords(threads.window, threadsAt, threads.stale, dated, now);
    if (!rows.length) { setList(box, `<p class="empty">No Claude requests through the hub in ${threadsSpan(threads.window, threadsAt, now)}.</p>`); return; }
    const max = Math.max(1, ...rows.map((r) => Number(r.tokens) || 0));
    setList(box, rows.map((r) => {
      const tok = Number(r.tokens) || 0, segments = tokenSegments(r);
      const details = [`${tokens(tok)} tokens`, tokenDetails(segments, tokens)].filter(Boolean).join(": ");
      const fablePercent = r.family_fable_tokens == null ? Number(r.fable_pct) || 0
        : tok > 0 ? 100 * Number(r.family_fable_tokens) / tok : 0;
      const acc = accountCell(r.accountLabels ?? r.accounts);
      const name = r.name ?? { title: r.session_id || "No session id", where: "", t3: false };
      const copy = copyTarget(r);
      const hover = (name.threadId ? "T3 thread " + name.threadId + "\n" : "") + (r.session_id ? "Session " + r.session_id : "No session id");
      return `<div class="th-row" role="row">
<div class="thread" role="cell">
<div class="tx" title="${esc(hover)}"><b>${esc(name.title)}</b><span class="where${name.t3 ? "" : " noid"}">${esc(name.where)}</span></div>
${copy ? `<button class="icon-btn copy" type="button" data-copy="${esc(copy.value)}" data-copy-label="${esc(copy.label)}" aria-label="${esc(copy.label)}" title="${esc(copy.label)}"><svg aria-hidden="true"><use href="#i-copy"/></svg></button>` : ""}
</div>
<div class="tok" role="cell" aria-label="${esc(details)}" title="${esc(details)}"><span class="track" aria-hidden="true">${tokenBar(segments, max)}</span><b>${tokens(tok)}</b></div>
<div class="num r" role="cell" data-label="Fable">${Math.round(fablePercent)}%</div>
<div class="num r" role="cell" data-label="Requests">${(Number(r.requests) || 0).toLocaleString("en")}</div>
<div class="acc${acc.many ? " both" : ""}" role="cell" data-label="Account" title="${esc(acc.title)}">${esc(acc.text)}</div>
<div class="when" role="cell" data-label="Active">${activeSpan(r.first_at, r.last_at, now)}</div>
</div>`;
    }).join(""));
    widths(box);
  }

  /* ---------------- event log ---------------- */
  const RES = { ok: ["Confirmed", "i-check", ""], saved: ["Saved", "i-check", ""], detected: ["Detected", "i-check", ""], bad: ["Not confirmed", "i-warn", "bad"],
    wait: ["Waiting for the hub", "i-clock", "wait"] };
  function drawLog() {
    const all = logEntries(state?.events, labelOf, Date.now());
    const count = (k) => (k === "All" ? all.length : all.filter((e) => e.kind === k).length);
    $("#log-tabs").innerHTML = ["All", "Split", "Reset"].map((k) =>
      `<button class="tab" role="tab" type="button" data-kind="${k}" aria-selected="${k === logKind}">${k === "Reset" ? "Resets" : k}<span class="n">${count(k)}</span></button>`).join("");
    const list = all.filter((e) => logKind === "All" || e.kind === logKind);
    const box = $("#log-list");
    if (!state) return;
    if (!list.length) { setList(box, `<p class="empty">Nothing recorded yet.</p>`); return; }
    // Yesterday ends where today starts in Israel. "24 hours ago" misses it around a 23- or 25-hour clock-change day.
    const now = Date.now(), today = dayLong(now), yday = dayLong(barStart(now, 24) - 1);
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
    setList(box, html);
  }

  let resizeTimer;
  addEventListener("resize", () => { clearTimeout(resizeTimer); resizeTimer = setTimeout(drawTraffic, 80); });

  /* ---------------- copy, tabs, window, log lines ---------------- */
  // How the last copy ended, by the id it was for: a list drawn again meanwhile shows the same end on its new button.
  let copied = null, copyTry = 0, copyTimer;
  document.addEventListener("click", async (ev) => {
    const b = ev.target.closest("[data-copy]");
    if (!b) return;
    ev.stopPropagation();
    const value = b.dataset.copy, mine = ++copyTry;
    let ok = true;
    // Refused, or no clipboard at all (a page not served over https).
    try { await navigator.clipboard.writeText(value); } catch { ok = false; }
    if (mine !== copyTry) return; // a later click tells how it ended
    clearTimeout(copyTimer);
    copied = { value, ok, said: false };
    paintCopies();
    // "Copied" passes by itself. A failure stays until the next copy: the reader still has to take the id by hand.
    if (ok) copyTimer = setTimeout(() => { copied = null; paintCopies(); }, 1400);
    else selectId($("[data-copy-id]"));
  }, true);
  function selectId(id) { if (id) getSelection().selectAllChildren(id); }
  /** Puts the last copy's end on its button: a check and "Copied", or beside it the id itself, ready to be copied by hand. */
  function paintCopies(root = document) {
    for (const b of root.querySelectorAll("[data-copy]")) {
      const end = copied?.value === b.dataset.copy ? copied : null, box = b.parentElement, failed = end?.ok === false;
      b.querySelector("use").setAttribute("href", end?.ok ? "#i-check" : "#i-copy");
      b.title = end?.ok ? "Copied" : b.dataset.copyLabel;
      b.setAttribute("aria-label", b.title);
      // In a thread's row the note takes the place of the line that says where the thread ran.
      const where = box.querySelector(".where"), old = box.querySelector(".copy-failed");
      if (where) where.hidden = failed;
      if (!failed) { old?.remove(); continue; }
      if (old) continue;
      const note = document.createElement("span");
      note.className = "copy-failed" + (where ? "" : " s-d");
      if (!end.said) note.setAttribute("role", "alert"); // read out once, not again with every redraw
      end.said = true;
      note.innerHTML = `Couldn't copy. Copy it by hand: <span data-copy-id>${esc(end.value)}</span>`;
      Object.assign(note.style, { display: "block", fontSize: "13px", overflowWrap: "anywhere" });
      Object.assign(note.lastElementChild.style, { display: "block", userSelect: "all", webkitUserSelect: "all" });
      if (where) where.after(note); else b.after(note);
    }
  }
  /** Draws a list only when it changed. The copy button in focus and an id selected to be copied by hand are kept. */
  const lists = new Map();
  function setList(box, html) {
    if (lists.get(box) === html) return;
    lists.set(box, html);
    const focus = box.contains(document.activeElement) ? document.activeElement.dataset.copy : undefined;
    const id = $("[data-copy-id]", box), selection = getSelection();
    const selected = !!id && !selection.isCollapsed && selection.containsNode(id, true);
    box.innerHTML = html;
    paintCopies(box);
    if (focus !== undefined) [...box.querySelectorAll("[data-copy]")].find((b) => b.dataset.copy === focus)?.focus({ preventScroll: true });
    if (selected) selectId($("[data-copy-id]", box));
  }
  // Every span picker keeps its choice in the address: `?span=` for Tokens per hour, `?threads=` for Top threads.
  function routingPicker(control, field, id, spans, fallback, param, path, show) {
    const group = $(control), buttons = [...group.children];
    const buttonFor = (key) => buttons.find((button) => button.dataset[field] === key);
    const initial = spanFromURL(location.search, spans, fallback, param);
    const picker = globalThis.spanPicker({
      initial, show, feedback: $(`#${id}-feedback`), targets: [$(`#${id}-rows`)],
      label: (key) => spans[key].label,
      focus: (key) => buttonFor(key).focus({ preventScroll: true }),
      segment: (key) => buttonFor(key) || null,
      sync(key) {
        for (const button of buttons) button.setAttribute("aria-pressed", String(button === buttonFor(key)));
        if (param === "span") keyHour = null;
        history.replaceState(null, "", location.pathname + spanQuery(location.search, key, fallback, param) + location.hash);
      },
      read: (key, force, signal) => api(path + "?window=" + key, force, signal),
    });
    group.addEventListener("click", (event) => {
      const button = event.target.closest("button");
      if (button) picker.select(button.dataset[field]);
    });
    return picker;
  }
  const threadsPicker = routingPicker("#threads-window", "window", "threads", THREAD_WINDOWS, DEFAULT_THREAD_WINDOW, "threads", "sessions", (response, key, shown) => {
    if (response.window !== key || (response.stale === "refresh-failed" && key !== shown)) return false;
    const same = key === shown;
    if (nothingNew(threadsAt, response, same)) threads.stale = response.stale;
    else {
      threadsAt = readAt(threadsAt, response, same);
      threads = response;
    }
    drawThreads();
    return true;
  });
  const trafficPicker = routingPicker("#traffic-span", "span", "traffic", TOKEN_SPANS, DEFAULT_TOKEN_SPAN, "span", "metrics", (response, key, shown) => {
    if ((response.span?.id ?? DEFAULT_TOKEN_SPAN) !== key || (response.stale === "refresh-failed" && key !== shown)) return false;
    const same = key === shown;
    if (nothingNew(trafficAt, response, same)) {
      metrics.stale = response.stale;
      sayTraffic();
      return true;
    }
    trafficAt = readAt(trafficAt, response, same);
    // Without a time, the same older copy sent again is not newer for having come later.
    const again = () => same && JSON.stringify(response.rows) === JSON.stringify(metrics.rows);
    chartEnd = trafficAt ?? (again() ? chartEnd : Date.now());
    if (!same) readout = null; // another span has other bars
    metrics = response;
    drawTraffic();
    return true;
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
  const power = $("#power-btn"), dialog = $("#power-dialog"), confirmPower = $("#power-go");
  power.addEventListener("click", () => {
    if (writing) return;
    const on = state.applied === "OFF";
    confirmPower.value = on ? "partition" : "off";
    confirmPower.textContent = power.textContent;
    $("#power-h").textContent = power.textContent + " the Fable split?";
    const split = state.state?.fableSplit, home = routesNow(accounts, state.state?.fableAccount).home;
    $("#power-body").textContent = powerWords(on, split, ruleNow(split, accounts),
      home.fable ? labelOf(home.fable) : "the Fable account", home.other ? labelOf(home.other) : "the other account");
    dialog.showModal();
  });
  dialog.addEventListener("close", () => power.focus());
  dialog.addEventListener("submit", async (e) => {
    if (e.submitter !== confirmPower) return;
    e.preventDefault();
    const mode = confirmPower.value;
    dialog.close();
    writing = true;
    power.setAttribute("aria-busy", "true");
    power.setAttribute("aria-disabled", "true");
    const error = $("#power-error");
    error.hidden = true;
    $("#split-confirmed").textContent = "waiting for the hub to read it back";
    try {
      // Let any earlier read finish before writing so it cannot replace the confirmed state.
      await inflight;
      const response = await fetch("/api/fable-split", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": $('meta[name="csrf-token"]').content },
        body: JSON.stringify({ mode }),
      });
      if (!response.ok) throw Error();
      state = await response.json();
    } catch {
      error.textContent = "Could not confirm the change. Check the split status before trying again.";
      error.hidden = false;
    } finally {
      writing = false;
      power.removeAttribute("aria-busy");
      power.removeAttribute("aria-disabled");
      if (!document.hidden) drawSplit(null);
      await refresh(true);
    }
  });
  $("#refresh-now").addEventListener("click", () => refresh(true, true));
  // A hidden tab reads and draws nothing: an answer still on its way is kept. Coming back draws what was kept (the traffic
  // first: it takes the accounts' new names with it), reads everything once, and the beat starts again from there.
  let timer;
  function keepCurrent() {
    let beats = 0;
    clearInterval(timer);
    if (!document.hidden) timer = setInterval(() => refresh(false, ++beats % THREAD_BEATS === 0), BEAT);
  }
  document.addEventListener("visibilitychange", () => {
    keepCurrent();
    if (document.hidden) return;
    if (owed) drawTraffic();
    drawRouting();
    refresh(false, true);
  });
  refresh(false, true);
  keepCurrent();
}
